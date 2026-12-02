/**
 * Free-tier eligibility gate: Cloud Functions wiring (todo337).
 *
 * Design (decided, do not re-litigate): AI extracts, code decides; identifier first, name never;
 * unverifiable => grant + flag; nothing is gated at signup. No model is called from this file.
 * The decision logic lives in the pure modules next to it; this file only reads and writes state.
 *
 * Server-only collections (no client rules, so default-deny):
 *   eligibilityDecisions/{key}            current decision; key = `${uid}-education` | `org-${orgId}`
 *   eligibilityDecisions/{key}/history/*  every decision with its evidence (identifier, method, date, verdict)
 *   eligibilityTokens/{sha256(token)}     emailed confirmation links
 *   freeOrgMemberships/{uid}              the one free org a person currently holds
 *   identities/{TW-统編 | US-EIN}         per-legal-identity AI pool + re-verify clock
 *   systemHealth/eligibilityRegisters     last result of the register contract checks
 * No document upload is requested from the applicant at any point.
 */

import { createHash, randomBytes } from "node:crypto";
import { onCall, onRequest, HttpsError, Request, Response } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import * as logger from "firebase-functions/logger";
import { Firestore, FieldValue, getFirestore } from "firebase-admin/firestore";
import { sendTransactionalEmail, escapeHtml, DEFAULT_BASE_URL } from "../notifications/transactionalEmail";
import { CircuitBreaker, CircuitOpenError } from "../utils/circuitBreaker";
import { getEligibilityConfig } from "./config";
import { DecisionRecord, RegisterPort, decideEducation, decideNonprofit } from "./decision";
import { emailDomain, isAcademicDomain } from "./domains";
import { IdentifierKind } from "./identifiers";
import { planCreateFreeOrg, FreeOrgKind, memberGroupDomain } from "./groups";
import { hasOrgCapability } from "../rbac";
import { isReverifyDue, reverifyAction } from "./identityPool";
import {
  FetchLike,
  RegisterContractError,
  RegisterLookup,
  TW_MOF_REGISTER_ID,
  TW_XHR_CONTRACTS,
  TwNonprofitIndex,
  US_REGISTER_ID,
  checkHtmlRegisterContract,
  loadTwNonprofitIndex,
  lookupTwBan,
  lookupUsEin
} from "./registers";
import { withCorrelation } from "../utils/logger";

const TOKEN_TTL_MS = 24 * 3_600_000;
const TW_INDEX_TTL_MS = 24 * 3_600_000;

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

let twIndexCache: { at: number; index: TwNonprofitIndex } | null = null;

/** One breaker per register family so an outage in one never blocks the other. */
const registerBreakers = new Map<string, CircuitBreaker>();

export function getRegisterBreaker(key: string): CircuitBreaker {
  let b = registerBreakers.get(key);
  if (!b) {
    b = new CircuitBreaker({
      name: `register:${key}`,
      failureThreshold: 3,
      cooldownMs: 60_000,
      onStateChange: ({ name, from, to }) => logger.warn("Register circuit changed state", { name, from, to })
    });
    registerBreakers.set(key, b);
  }
  return b;
}

export function resetRegisterBreakers(): void {
  registerBreakers.clear();
}

class RegisterUnavailableSignal extends Error {
  constructor(public readonly lookup: Extract<RegisterLookup, { status: "unavailable" }>) {
    super(lookup.reason);
  }
}

/**
 * Runs a register lookup behind a circuit breaker. FAIL OPEN: an outage, or an open circuit, is
 * returned as `unavailable` (the decision grants + flags for re-verification, with the reason
 * kept as the audit note) and never as a miss, so legitimate users are not blocked.
 */
async function guardedLookup(key: string, registerId: string, run: () => Promise<RegisterLookup>): Promise<RegisterLookup> {
  return getRegisterBreaker(key).exec(
    async () => {
      const result = await run();
      if (result.status === "unavailable") throw new RegisterUnavailableSignal(result);
      return result;
    },
    (err): RegisterLookup => {
      if (err instanceof RegisterUnavailableSignal) return err.lookup;
      const reason =
        err instanceof CircuitOpenError
          ? `register circuit open (failing open; retry in ${err.retryAfterMs} ms)`
          : `lookup failed: ${err.message}`;
      logger.warn("Register lookup unavailable; failing open", { registerId, reason });
      return { status: "unavailable", registerId, reason };
    }
  ) as Promise<RegisterLookup>;
}

/** Register port backed by the real registers. Failures surface as `unavailable`, never as a miss. */
export function buildRegisterPort(fetchFn: FetchLike = fetch as unknown as FetchLike): RegisterPort {
  return async ({ kind, value }: { kind: IdentifierKind; value: string }): Promise<RegisterLookup> => {
    if (kind === "US_EIN") {
      return guardedLookup("us", US_REGISTER_ID, () => lookupUsEin(value, fetchFn));
    }
    return guardedLookup("tw", TW_MOF_REGISTER_ID, async () => {
      if (!twIndexCache || Date.now() - twIndexCache.at > TW_INDEX_TTL_MS) {
        const loaded = await loadTwNonprofitIndex(fetchFn);
        if ("unavailable" in loaded) {
          return { status: "unavailable", registerId: TW_MOF_REGISTER_ID, reason: loaded.unavailable };
        }
        twIndexCache = { at: Date.now(), index: loaded.index };
      }
      return lookupTwBan(value, twIndexCache.index);
    });
  };
}

export function clearRegisterCache(): void {
  twIndexCache = null;
}

async function recordDecision(db: Firestore, key: string, d: DecisionRecord, extra: Record<string, unknown> = {}): Promise<void> {
  const ref = db.doc(`eligibilityDecisions/${key}`);
  const payload = { ...d, ...extra, updatedAt: FieldValue.serverTimestamp() };
  const batch = db.batch();
  batch.set(ref, payload);
  batch.set(ref.collection("history").doc(), payload);
  await batch.commit();
}

// ---------- education: emailed link ----------

export interface StartAcademicParams {
  uid: string;
  email: string;
  baseUrl?: string;
}

export async function startAcademicVerification(
  db: Firestore,
  p: StartAcademicParams,
  send: typeof sendTransactionalEmail = sendTransactionalEmail
): Promise<{ sent: boolean; reason?: string }> {
  const email = p.email.trim().toLowerCase();
  const domain = emailDomain(email);
  if (!domain || !isAcademicDomain(domain)) {
    // Not an error for the user: they keep the individual free allowance.
    return { sent: false, reason: "domain_not_allowlisted" };
  }
  const token = randomBytes(32).toString("hex");
  await db.doc(`eligibilityTokens/${hashToken(token)}`).set({
    uid: p.uid,
    email,
    purpose: "academic",
    expiresAt: Date.now() + TOKEN_TTL_MS,
    usedAt: null,
    createdAt: FieldValue.serverTimestamp()
  });
  const base = (p.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const link = `${base}/api/confirm-academic?token=${token}`;
  const res = await send(db, {
    to: email,
    subject: "Confirm your school address / 請確認您的學校信箱",
    html: `<p>Click to confirm this address belongs to you:</p><p><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p><p>請點擊連結確認此信箱屬於您。</p>`,
    text: `Confirm this address belongs to you: ${link}\n請點擊連結確認此信箱屬於您。`,
    category: "transactional",
    actorId: p.uid
  });
  return res.sent ? { sent: true } : { sent: false, reason: res.error || "send_failed" };
}

export type ConfirmOutcome = "confirmed" | "invalid" | "expired" | "used";

export async function confirmAcademicToken(db: Firestore, token: string, now: Date = new Date()): Promise<ConfirmOutcome> {
  if (!/^[0-9a-f]{64}$/.test(token)) return "invalid";
  const ref = db.doc(`eligibilityTokens/${hashToken(token)}`);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || snap.get("purpose") !== "academic") return "invalid" as const;
    if (snap.get("usedAt")) return "used" as const;
    if (Number(snap.get("expiresAt")) < now.getTime()) return "expired" as const;
    const uid = snap.get("uid") as string;
    const email = snap.get("email") as string;
    const decision = decideEducation({ email, emailLinkClicked: true, now, config: getEligibilityConfig() });
    const decRef = db.doc(`eligibilityDecisions/${uid}-education`);
    const payload = { ...decision, uid, updatedAt: FieldValue.serverTimestamp() };
    tx.update(ref, { usedAt: now.getTime() });
    tx.set(decRef, payload);
    tx.set(decRef.collection("history").doc(), payload);
    return "confirmed" as const;
  });
}

// A GET must never confirm: mail scanners prefetch links and would "prove" a mailbox they do not
// control. GET renders a button; the POST from that button confirms.
export const confirmAcademicEmail = onRequest(async (req: Request, res: Response) => {
  const token = String((req.method === "POST" ? req.body?.token : req.query.token) ?? "");
  res.set("Cache-Control", "no-store");
  if (req.method === "GET") {
    res.status(200).send(
      `<!doctype html><meta charset="utf-8"><title>Confirm</title><form method="POST"><input type="hidden" name="token" value="${escapeHtml(token)}"><button type="submit">Confirm my school address / 確認我的學校信箱</button></form>`
    );
    return;
  }
  if (req.method !== "POST") {
    res.status(405).send("Method not allowed");
    return;
  }
  const outcome = await confirmAcademicToken(getFirestore(), token);
  res.status(outcome === "confirmed" ? 200 : 400).send(
    `<!doctype html><meta charset="utf-8"><p>${outcome === "confirmed" ? "Confirmed. 已確認。 You can return to Longecho." : `Link ${outcome}. 連結無效或已過期。 Request a new one in Settings.`}</p>`
  );
});

export const sendAcademicVerification = onCall(withCorrelation("sendAcademicVerification", async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Please sign in.");
  const email = request.data?.email;
  if (typeof email !== "string" || !email.includes("@")) {
    throw new HttpsError("invalid-argument", "email is required.");
  }
  return startAcademicVerification(getFirestore(), { uid: request.auth.uid, email });
}));

// ---------- claiming a free org ----------

export interface ClaimParams {
  uid: string;
  email: string;
  emailVerified: boolean;
  orgId: string;
  kind: FreeOrgKind;
  country?: string;
  identifier?: unknown;
}

export type ClaimResult =
  | { granted: true; verdict: DecisionRecord["verdict"]; flags: string[]; identityKey: string | null }
  | { granted: false; reason: string; fallback: "individual_free" };

/**
 * Turns an existing org the caller administers into a free group. Existing members must all
 * hold the same group domain and fit in the seat cap; there is no limit on how many free orgs
 * a domain has. Grants even when the register is down (the decision is flagged instead).
 */
export async function claimFreeOrg(
  db: Firestore,
  p: ClaimParams,
  port: RegisterPort = buildRegisterPort(),
  now: Date = new Date()
): Promise<ClaimResult> {
  const config = getEligibilityConfig();
  const orgRef = db.doc(`orgs/${p.orgId}`);
  const orgSnap = await orgRef.get();
  if (!orgSnap.exists) return { granted: false, reason: "org_not_found", fallback: "individual_free" };
  const users = (orgSnap.get("users") as string[]) || [];
  if (!hasOrgCapability(orgSnap.data(), p.uid, "manageBilling")) return { granted: false, reason: "not_org_admin", fallback: "individual_free" };
  if (users.length > config.seatCap) return { granted: false, reason: "org_full", fallback: "individual_free" };

  // Every existing member must share the group domain (members/{uid}.email, written at join time).
  const creatorDomain = memberGroupDomain(p.kind, p.email);
  if ("reason" in creatorDomain) return { granted: false, reason: creatorDomain.reason, fallback: "individual_free" };
  const memberDocs = await orgRef.collection("members").get();
  for (const m of memberDocs.docs) {
    const g = memberGroupDomain(p.kind, String(m.get("email") || ""));
    if ("reason" in g || g.domain !== creatorDomain.domain) {
      return { granted: false, reason: "domain_mismatch", fallback: "individual_free" };
    }
  }

  let decision: DecisionRecord;
  if (p.kind === "education") {
    const prior = await db.doc(`eligibilityDecisions/${p.uid}-education`).get();
    decision = (prior.exists ? (prior.data() as DecisionRecord) : null) ?? decideEducation({ email: p.email, emailLinkClicked: false, now, config });
  } else {
    decision = await decideNonprofit(
      { country: p.country ?? "", identifier: p.identifier, confirmedEmailDomain: p.emailVerified ? emailDomain(p.email) : null, now, config },
      port
    );
  }

  const membershipRef = db.doc(`freeOrgMemberships/${p.uid}`);
  const current = await membershipRef.get();
  const plan = planCreateFreeOrg({
    kind: p.kind,
    creatorUid: p.uid,
    creatorEmail: p.email,
    creatorEmailVerified: p.emailVerified,
    decision,
    currentFreeOrgId: current.exists ? (current.get("orgId") as string) : null
  });
  if (!plan.allowed) {
    await recordDecision(db, `org-${p.orgId}`, decision, { orgId: p.orgId, uid: p.uid, denial: plan.reason });
    return { granted: false, reason: plan.reason, fallback: plan.fallback };
  }

  await recordDecision(db, `org-${p.orgId}`, decision, { orgId: p.orgId, uid: p.uid });
  const batch = db.batch();
  batch.set(
    orgRef,
    {
      freeTier: { kind: p.kind, domain: plan.domain, grantedAt: now.toISOString(), verdict: decision.verdict },
      seatLimit: config.seatCap,
      ...(decision.identityKey ? { verifiedIdentityKey: decision.identityKey } : {})
    },
    { merge: true }
  );
  batch.set(membershipRef, { orgId: p.orgId, since: now.toISOString() });
  if (decision.identityKey) {
    batch.set(
      db.doc(`identities/${decision.identityKey}`),
      {
        identifier: decision.identifier,
        identifierKind: decision.identifierKind,
        reverifyDueAt: decision.reverifyDueAt,
        revokedAt: null,
        flags: decision.flags,
        lastVerdict: decision.verdict
      },
      { merge: true } // never resets monthlyAiUsage: a second chapter joins the same pool
    );
  }
  await batch.commit();
  return { granted: true, verdict: decision.verdict, flags: decision.flags, identityKey: decision.identityKey };
}

export const claimFreeOrgCallable = onCall(withCorrelation("claimFreeOrgCallable", async (request) => {
  const auth = request.auth;
  if (!auth) throw new HttpsError("unauthenticated", "Please sign in.");
  const { orgId, kind, country, identifier } = request.data || {};
  if (typeof orgId !== "string" || !orgId) throw new HttpsError("invalid-argument", "orgId is required.");
  if (kind !== "education" && kind !== "nonprofit") throw new HttpsError("invalid-argument", "kind must be education or nonprofit.");
  // Note: the applicant's free text (org name, self-description) is never read here.
  return claimFreeOrg(getFirestore(), {
    uid: auth.uid,
    email: String(auth.token.email || "").toLowerCase(),
    emailVerified: Boolean(auth.token.email_verified),
    orgId,
    kind,
    country: typeof country === "string" ? country : undefined,
    identifier
  });
}));

// ---------- annual re-verification (enforced in code, daily) ----------

export interface ReverifyReport {
  checked: number;
  renewed: number;
  flagged: number;
  revoked: number;
}

/** Re-checks every identity whose clock has run out. Only an authoritative miss revokes. */
export async function runReverification(
  db: Firestore,
  port: RegisterPort = buildRegisterPort(),
  now: Date = new Date()
): Promise<ReverifyReport> {
  const config = getEligibilityConfig();
  const report: ReverifyReport = { checked: 0, renewed: 0, flagged: 0, revoked: 0 };
  const due = await db.collection("identities").where("reverifyDueAt", "<=", now.toISOString()).get();
  for (const doc of due.docs) {
    if (doc.get("revokedAt") || !isReverifyDue(doc.get("reverifyDueAt"), now)) continue;
    report.checked++;
    const country = doc.get("identifierKind") === "TW_BAN" ? "TW" : "US";
    const d = await decideNonprofit({ country, identifier: doc.get("identifier"), now, config }, port);
    const action = reverifyAction(d.verdict);
    await recordDecision(db, `identity-${doc.id}`, d, { reverify: true });
    if (action === "revoke") {
      report.revoked++;
      await doc.ref.set({ revokedAt: now.toISOString(), lastVerdict: d.verdict, flags: d.flags }, { merge: true });
    } else {
      if (action === "renew") report.renewed++; else report.flagged++;
      await doc.ref.set({ reverifyDueAt: d.reverifyDueAt, lastVerdict: d.verdict, flags: d.flags }, { merge: true });
    }
  }
  return report;
}

/** Checks the pinned JS/XHR register contracts. Returns the failures; also stores them. */
export async function checkRegisterContracts(db: Firestore, fetchFn: FetchLike = fetch as unknown as FetchLike): Promise<string[]> {
  const failures: string[] = [];
  for (const c of TW_XHR_CONTRACTS) {
    try {
      await checkHtmlRegisterContract(c, fetchFn);
    } catch (e) {
      failures.push(e instanceof RegisterContractError ? e.message : `[${c.registerId}] unreachable: ${(e as Error).message}`);
    }
  }
  await db.doc("systemHealth/eligibilityRegisters").set({ checkedAt: new Date().toISOString(), failures, ok: failures.length === 0 });
  return failures;
}

export const dailyEligibilityMaintenance = onSchedule({ schedule: "every day 03:30", timeZone: "Asia/Taipei" }, async () => {
  const db = getFirestore();
  const failures = await checkRegisterContracts(db);
  // Loud, not silent: a drifted register must page someone.
  for (const f of failures) logger.error("Eligibility register contract failure", { failure: f });
  const report = await runReverification(db);
  logger.info("Eligibility re-verification", { ...report });
});
