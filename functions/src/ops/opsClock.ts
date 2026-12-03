import { onSchedule } from "firebase-functions/v2/scheduler";
import { Firestore, FieldValue, Timestamp, Query, QuerySnapshot } from "firebase-admin/firestore";
import { getFirestore } from "firebase-admin/firestore";
import { logger, runWithContext } from "../utils/logger";
import { isFeatureEnabled } from "../utils/featureFlags";
import {
  OPS_ITEMS_COLLECTION,
  OPS_TRANSITIONS_COLLECTION,
  OPS_DIGEST_DOC_PATH,
  sha256Hex,
  sanitizeDocKey
} from "./opsStoreManager";

export const OPS_CLAIMS_COLLECTION = "ops/claims/all";
export const OPS_LEDGER_COLLECTION = "ops/ledger/all";
export const OPS_SNAPSHOT_DOC_PATH = "ops/views/meta/snapshot";
export const OPS_VIOLATIONS_DOC_PATH = "ops/views/meta/violations";

export const DEFAULT_OPS_CLOCK_SCHEDULE = "*/5 * * * *";
export const OPEN_OPS_STAGES = [
  "discovered",
  "triaged",
  "queued",
  "claimed",
  "working",
  "verifiable",
  "blocked"
] as const;
export const ACTIVE_CLAIMS_LIMIT = 200;
export const OPEN_ITEMS_LIMIT = 500;
export const CLOSED_SEED_LIMIT = 1000;

/**
 * Holder-aware TTL specifications in seconds (todo431 practice 8 & 9)
 */
export const HOLDER_TTLS: Record<string, number> = {
  worker: 180, // 3 minutes (worker heartbeat)
  shift: 2700, // 45 minutes (shift session)
  default: 600 // 10 minutes default
};

export interface OpsClaimRecord {
  code: string;
  holder: string;
  claimed_at: string | number | Timestamp | { _seconds: number; _nanoseconds: number };
  updated_at?: string | number | Timestamp | { _seconds: number; _nanoseconds: number };
  beat_at?: string | number | Timestamp | { _seconds: number; _nanoseconds: number };
  ttl_seconds?: number;
  note?: string;
  expired?: boolean;
  expired_at?: string | number;
  expired_reason?: string;
}

export interface OpsViolation {
  code: string;
  type: string;
  reason: string;
  age_minutes?: number;
  ttl_minutes?: number;
}

export interface OpsOpenPr {
  number: number;
  code?: string;
  open_minutes: number;
  unproven_boxes: number;
}

export interface OpsSnapshot {
  schema_version: 2;
  timestamp: string;
  now_ms: number;
  cards_count: number;
  derived_states: Record<string, string>;
  counts_by_state: Record<string, number>;
  violations: OpsViolation[];
  stale_claims_expired: number;
  state_hash: string;
  digest_sha?: string | null;
  generated_by: string;
}

export interface OpsClockCostEstimate {
  beforeDailyReads: number;
  afterDailyReads: number;
  reductionPercent: number;
  freeTierLimit: number;
  withinFreeTier: boolean;
  breakdown: {
    opsClockBefore: number;
    opsClockAfter: number;
    localCronBefore: number;
    localCronAfter: number;
    todoBoardAfter: number;
  };
}

/**
 * Resolves a date/timestamp field to Unix millisecond timestamp.
 */
export function resolveTimestampMs(
  val: string | number | Timestamp | { _seconds: number; _nanoseconds: number } | undefined | null
): number {
  if (!val) return 0;
  if (typeof val === "number") return val;
  if (typeof val === "string") {
    const parsed = Date.parse(val);
    return isNaN(parsed) ? 0 : parsed;
  }
  if (val instanceof Timestamp) {
    return val.toMillis();
  }
  if (typeof val === "object" && "_seconds" in val) {
    return (val as { _seconds: number })._seconds * 1000;
  }
  return 0;
}

/**
 * Resolves the holder-aware TTL in seconds for a claim.
 */
export function resolveClaimTtlSeconds(claim: OpsClaimRecord): number {
  if (typeof claim.ttl_seconds === "number" && claim.ttl_seconds > 0) {
    return claim.ttl_seconds;
  }
  const holder = String(claim.holder || "").toLowerCase();
  if (holder.includes("worker") || holder.includes("antigravity") || holder.includes("agy")) {
    return HOLDER_TTLS.worker;
  }
  if (holder.includes("shift") || holder.includes("xin")) {
    return HOLDER_TTLS.shift;
  }
  return HOLDER_TTLS.default;
}

/**
 * Computes a deterministic state hash over the digest SHA, active claims, and open PRs
 * to short-circuit idle clock ticks without scanning item documents.
 */
export function computeOpsStateHash(input: {
  digestSha?: string | null;
  activeClaims: Map<string, OpsClaimRecord>;
  openPrs: OpsOpenPr[];
}): string {
  const claims = [...input.activeClaims.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([code, c]) => `${code}:${c.holder || ""}:${c.expired ? "1" : "0"}`);

  const prs = [...input.openPrs]
    .sort((a, b) => {
      const ca = a.code || "";
      const cb = b.code || "";
      return ca === cb ? a.number - b.number : ca < cb ? -1 : 1;
    })
    .map((p) => `${p.code || ""}:${p.number}:${p.unproven_boxes}:${p.open_minutes > 120 ? 1 : 0}`);

  return sha256Hex(
    JSON.stringify({
      digestSha: input.digestSha || null,
      claims,
      prs
    })
  ).slice(0, 32);
}

/**
 * 1. Expires stale claims across active unresolved claims only (`expired == false`, bounded).
 * Runs atomically without requiring any local machine awake.
 */
export async function expireStaleClaims(
  db: Firestore,
  nowMs: number = Date.now()
): Promise<{
  expiredCount: number;
  expiredCodes: string[];
  activeClaims: Map<string, OpsClaimRecord>;
  readsIssued: number;
}> {
  const claimsCol = db.collection(OPS_CLAIMS_COLLECTION);
  const snap = await claimsCol
    .where("expired", "==", false)
    .limit(ACTIVE_CLAIMS_LIMIT)
    .get();

  let readsIssued = Math.max(1, snap.docs.length);
  const expiredCodes: string[] = [];
  const activeClaims = new Map<string, OpsClaimRecord>();

  for (const doc of snap.docs) {
    if (doc.id === "_state") continue;
    const claim = doc.data() as OpsClaimRecord;
    if (claim.expired) continue;

    const claimTimeMs =
      resolveTimestampMs(claim.beat_at) ||
      resolveTimestampMs(claim.updated_at) ||
      resolveTimestampMs(claim.claimed_at);

    if (!claimTimeMs) {
      activeClaims.set(doc.id, claim);
      continue;
    }

    const ttlSeconds = resolveClaimTtlSeconds(claim);
    const ageSeconds = (nowMs - claimTimeMs) / 1000;

    if (ageSeconds > ttlSeconds) {
      const code = doc.id;
      const transitionId = `claim_exp_${sanitizeDocKey(code)}_${Math.floor(claimTimeMs / 1000)}`;

      const didExpire = await db.runTransaction(async (tx) => {
        const cardRef = db.doc(`${OPS_ITEMS_COLLECTION}/${code}`);
        const claimRef = db.doc(`${OPS_CLAIMS_COLLECTION}/${code}`);
        const logRef = db.doc(`${OPS_TRANSITIONS_COLLECTION}/${transitionId}`);

        const [freshClaimSnap, cardSnap] = await Promise.all([tx.get(claimRef), tx.get(cardRef)]);
        readsIssued += 2;

        const freshClaim = freshClaimSnap.exists ? (freshClaimSnap.data() as OpsClaimRecord) : null;
        if (!freshClaim || freshClaim.expired) {
          return false;
        }

        const cardData = cardSnap.exists ? (cardSnap.data() || {}) : {};

        tx.set(
          claimRef,
          {
            expired: true,
            expired_at: nowMs,
            expired_reason: `TTL ${ttlSeconds}s exceeded (age ${Math.round(ageSeconds)}s)`
          },
          { merge: true }
        );

        if (cardData.stage === "claimed") {
          const detail = String(cardData.detail || "");
          const appendLine = `\n- **Claim Expired**: ${new Date(nowMs).toISOString()} - held by ${claim.holder || "unknown"} expired after ${ttlSeconds}s (no machine awake)`;
          tx.set(
            cardRef,
            {
              stage: "queued",
              detail: detail + appendLine,
              updated_at: FieldValue.serverTimestamp()
            },
            { merge: true }
          );
        }

        tx.set(logRef, {
          code,
          from: cardData.stage || "claimed",
          to: "queued",
          actor: "scheduled:clock",
          at: FieldValue.serverTimestamp(),
          why: `CLAIM_EXPIRED: stale claim by ${claim.holder || "unknown"} (TTL ${ttlSeconds}s exceeded)`
        });

        return true;
      });

      if (didExpire) {
        expiredCodes.push(code);
      }
    } else {
      activeClaims.set(doc.id, claim);
    }
  }

  return { expiredCount: expiredCodes.length, expiredCodes, activeClaims, readsIssued };
}

function deriveSingleCardState(
  code: string,
  card: Record<string, unknown>,
  claim: OpsClaimRecord | undefined,
  pr: OpsOpenPr | undefined
): { state: string; violation?: OpsViolation } {
  const marker = String(card.marker || "TODO").toUpperCase();

  if (marker === "DONE" || card.stage === "closed") {
    return { state: "DONE" };
  }
  if (marker === "BLOCKED" || card.stage === "blocked") {
    return { state: "BLOCKED" };
  }
  if (claim && !claim.expired) {
    return { state: "RUNNING" };
  }
  if (pr) {
    if (pr.unproven_boxes > 0) {
      const violation: OpsViolation | undefined =
        pr.open_minutes > 120
          ? {
              code,
              type: "AWAITING_VERIFICATION_TIMEOUT",
              reason: `PR #${pr.number} open ${pr.open_minutes}m with ${pr.unproven_boxes} unproven boxes (TTL 120m)`,
              age_minutes: pr.open_minutes,
              ttl_minutes: 120
            }
          : undefined;
      return { state: "AWAITING_VERIFICATION", violation };
    }
    return { state: "AWAITING_MERGE" };
  }
  return { state: "QUEUED" };
}

async function readBoundedItems(
  db: Firestore
): Promise<{ docs: Array<{ id: string; data: Record<string, unknown> }>; readsIssued: number }> {
  const col = db.collection(OPS_ITEMS_COLLECTION);
  const docs: Array<{ id: string; data: Record<string, unknown> }> = [];
  let cursorId: string | null = null;
  let readsIssued = 0;

  while (true) {
    const q: Query = cursorId
      ? col.orderBy("__name__").startAfter(cursorId).limit(OPEN_ITEMS_LIMIT)
      : col.orderBy("__name__").limit(OPEN_ITEMS_LIMIT);
    const snap: QuerySnapshot = await q.get();
    readsIssued += Math.max(1, snap.docs.length);
    for (const docSnap of snap.docs) {
      docs.push({ id: docSnap.id, data: (docSnap.data() || {}) as Record<string, unknown> });
    }
    if (snap.docs.length < OPEN_ITEMS_LIMIT) {
      break;
    }
    cursorId = String(snap.docs[snap.docs.length - 1].id);
  }

  return { docs, readsIssued };
}

function emptyCountsByState(): Record<string, number> {
  return {
    QUEUED: 0,
    RUNNING: 0,
    AWAITING_VERIFICATION: 0,
    AWAITING_MERGE: 0,
    BLOCKED: 0,
    DONE: 0
  };
}

export interface DeriveSnapshotOptions {
  activeClaims?: Map<string, OpsClaimRecord>;
  previousSnapshot?: OpsSnapshot | null;
  digestSha?: string | null;
  useDeltaProjection?: boolean;
}

/**
 * 2. Derives state snapshot using bounded open-stage queries + in-memory closed projection
 * (never scanning OPS_LEDGER_COLLECTION or re-reading closed cards on steady-state ticks).
 */
export async function deriveOpsSnapshotWithStats(
  db: Firestore,
  nowMs: number = Date.now(),
  openPrs: OpsOpenPr[] = [],
  options: DeriveSnapshotOptions = {}
): Promise<{ snapshot: OpsSnapshot; readsIssued: number }> {
  let readsIssued = 0;
  const useDelta = options.useDeltaProjection ?? isFeatureEnabled("opsClockDeltaProjection");

  let activeClaims = options.activeClaims;
  if (!activeClaims) {
    const claimsSnap = await db
      .collection(OPS_CLAIMS_COLLECTION)
      .where("expired", "==", false)
      .limit(ACTIVE_CLAIMS_LIMIT)
      .get();
    readsIssued += Math.max(1, claimsSnap.docs.length);
    activeClaims = new Map<string, OpsClaimRecord>();
    for (const d of claimsSnap.docs) {
      if (d.id !== "_state") {
        const claim = d.data() as OpsClaimRecord;
        if (!claim.expired) {
          activeClaims.set(d.id, claim);
        }
      }
    }
  }

  const prsByCode = new Map<string, OpsOpenPr>();
  for (const pr of openPrs) {
    if (pr.code) {
      prsByCode.set(pr.code, pr);
    }
  }

  const derivedStates: Record<string, string> = {};
  const violations: OpsViolation[] = [];

  if (useDelta) {
    const openSnap = await db
      .collection(OPS_ITEMS_COLLECTION)
      .where("stage", "in", [...OPEN_OPS_STAGES])
      .limit(OPEN_ITEMS_LIMIT)
      .get();
    readsIssued += Math.max(1, openSnap.docs.length);

    if (openSnap.docs.length < OPEN_ITEMS_LIMIT) {
      const openByCode = new Map<string, Record<string, unknown>>();
      for (const d of openSnap.docs) {
        openByCode.set(d.id, (d.data() || {}) as Record<string, unknown>);
      }

      const prevStates = options.previousSnapshot?.derived_states;
      const deltaCodes: string[] = [];

      if (prevStates) {
        for (const [code, prevState] of Object.entries(prevStates)) {
          if (openByCode.has(code)) continue;
          if (prevState === "DONE") {
            derivedStates[code] = "DONE";
          } else {
            deltaCodes.push(code);
          }
        }
      }

      // Fetch only specific cards that left the open-stage query since the previous snapshot
      if (deltaCodes.length > 0) {
        const deltaSnaps = await Promise.all(
          deltaCodes.map((code) => db.doc(`${OPS_ITEMS_COLLECTION}/${code}`).get())
        );
        readsIssued += deltaSnaps.length;
        for (let i = 0; i < deltaCodes.length; i++) {
          const code = deltaCodes[i];
          const snap = deltaSnaps[i];
          if (!snap.exists) continue;
          const card = (snap.data() || {}) as Record<string, unknown>;
          const marker = String(card.marker || "TODO").toUpperCase();
          if (marker === "DONE" || card.stage === "closed") {
            derivedStates[code] = "DONE";
          } else {
            openByCode.set(code, card);
          }
        }
      }

      const [closedCountSnap, totalCountSnap] = await Promise.all([
        db.collection(OPS_ITEMS_COLLECTION).where("stage", "==", "closed").count().get(),
        db.collection(OPS_ITEMS_COLLECTION).count().get()
      ]);
      readsIssued += 2;
      const actualClosedCount = closedCountSnap.data().count;
      const totalItemsCount = totalCountSnap.data().count;

      let seedSaturated = false;
      if (!prevStates || Object.keys(derivedStates).length !== actualClosedCount) {
        const closedSnap = await db
          .collection(OPS_ITEMS_COLLECTION)
          .where("stage", "==", "closed")
          .limit(CLOSED_SEED_LIMIT)
          .get();
        readsIssued += Math.max(1, closedSnap.docs.length);

        if (closedSnap.docs.length >= CLOSED_SEED_LIMIT) {
          seedSaturated = true;
        } else {
          const closedIds = new Set(closedSnap.docs.map((d) => d.id));
          for (const code of Object.keys(derivedStates)) {
            if (!closedIds.has(code)) {
              delete derivedStates[code];
            }
          }
          for (const d of closedSnap.docs) {
            if (!openByCode.has(d.id)) {
              derivedStates[d.id] = "DONE";
            }
          }
        }
      }

      if (!seedSaturated) {
        for (const [code, card] of openByCode.entries()) {
          const derived = deriveSingleCardState(code, card, activeClaims.get(code), prsByCode.get(code));
          derivedStates[code] = derived.state;
          if (derived.violation) violations.push(derived.violation);
        }
      }

      // Safety fallback if any legacy card lacks a recognized `stage` or closed seed hit cap
      if (seedSaturated || Object.keys(derivedStates).length < totalItemsCount) {
        for (const key of Object.keys(derivedStates)) delete derivedStates[key];
        violations.length = 0;
        const bounded = await readBoundedItems(db);
        readsIssued += bounded.readsIssued;
        for (const { id, data } of bounded.docs) {
          const derived = deriveSingleCardState(id, data, activeClaims.get(id), prsByCode.get(id));
          derivedStates[id] = derived.state;
          if (derived.violation) violations.push(derived.violation);
        }
      }
    } else {
      const bounded = await readBoundedItems(db);
      readsIssued += bounded.readsIssued;
      for (const { id, data } of bounded.docs) {
        const derived = deriveSingleCardState(id, data, activeClaims.get(id), prsByCode.get(id));
        derivedStates[id] = derived.state;
        if (derived.violation) violations.push(derived.violation);
      }
    }
  } else {
    const bounded = await readBoundedItems(db);
    readsIssued += bounded.readsIssued;
    for (const { id, data } of bounded.docs) {
      const derived = deriveSingleCardState(id, data, activeClaims.get(id), prsByCode.get(id));
      derivedStates[id] = derived.state;
      if (derived.violation) violations.push(derived.violation);
    }
  }

  const countsByState = emptyCountsByState();
  for (const state of Object.values(derivedStates)) {
    countsByState[state] = (countsByState[state] || 0) + 1;
  }

  const stateHash = computeOpsStateHash({
    digestSha: options.digestSha ?? null,
    activeClaims,
    openPrs
  });

  const snapshot: OpsSnapshot = {
    schema_version: 2,
    timestamp: new Date(nowMs).toISOString(),
    now_ms: nowMs,
    cards_count: Object.keys(derivedStates).length,
    derived_states: derivedStates,
    counts_by_state: countsByState,
    violations,
    stale_claims_expired: 0,
    state_hash: stateHash,
    digest_sha: options.digestSha ?? null,
    generated_by: "scheduled:clock"
  };

  return { snapshot, readsIssued };
}

/**
 * Pure state derivation over Firestore artifacts.
 */
export async function deriveOpsSnapshot(
  db: Firestore,
  nowMs: number = Date.now(),
  openPrs: OpsOpenPr[] = [],
  options: DeriveSnapshotOptions = {}
): Promise<OpsSnapshot> {
  const { snapshot } = await deriveOpsSnapshotWithStats(db, nowMs, openPrs, options);
  return snapshot;
}

/**
 * 3. Writes the snapshot document to Firestore.
 */
export async function writeOpsSnapshot(
  db: Firestore,
  snapshot: OpsSnapshot
): Promise<void> {
  const snapshotRef = db.doc(OPS_SNAPSHOT_DOC_PATH);
  const violationsRef = db.doc(OPS_VIOLATIONS_DOC_PATH);

  await Promise.all([
    snapshotRef.set({
      ...snapshot,
      updated_at: FieldValue.serverTimestamp()
    }),
    violationsRef.set({
      timestamp: snapshot.timestamp,
      count: snapshot.violations.length,
      violations: snapshot.violations,
      updated_at: FieldValue.serverTimestamp()
    })
  ]);
}

/**
 * 4. Raises if any violations are detected (idempotent per violation fingerprint).
 */
export async function raiseOpsViolations(
  db: Firestore,
  violations: OpsViolation[]
): Promise<{ raised: boolean; count: number }> {
  if (violations.length === 0) {
    return { raised: false, count: 0 };
  }

  logger.warn(`Raised ${violations.length} state machine violations`, {
    violations
  });

  const canonicalViolations = [...violations]
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
    .map((v) => ({ code: v.code, type: v.type, reason: v.reason }));
  const alertDocId = `viol_${sha256Hex(JSON.stringify(canonicalViolations)).slice(0, 24)}`;

  const alertRef = db.doc(`${OPS_TRANSITIONS_COLLECTION}/${alertDocId}`);
  await alertRef.set({
    type: "STATE_MACHINE_VIOLATIONS_RAISED",
    count: violations.length,
    violations: canonicalViolations,
    actor: "scheduled:clock",
    at: FieldValue.serverTimestamp(),
    why: `RAISE: ${violations.length} state machine violation(s) detected with no machine awake`
  });

  return { raised: true, count: violations.length };
}

/**
 * High-level tick runner: expires stale claims, checks digest/state-hash fast-path,
 * derives state via bounded open-stage delta projection when changed, writes snapshot, and raises.
 * Notice: the scheduled function NEVER claims and NEVER initiates work!
 */
export async function runOpsClockTick(
  db: Firestore,
  nowMs: number = Date.now(),
  openPrs: OpsOpenPr[] = []
): Promise<{
  expiredCount: number;
  snapshot: OpsSnapshot;
  raisedCount: number;
  skippedByDigestHash: boolean;
  readsIssued: number;
}> {
  const useDelta = isFeatureEnabled("opsClockDeltaProjection");

  const [expireRes, digestSnap, prevSnapshotSnap] = await Promise.all([
    expireStaleClaims(db, nowMs),
    db.doc(OPS_DIGEST_DOC_PATH).get(),
    db.doc(OPS_SNAPSHOT_DOC_PATH).get()
  ]);

  let readsIssued = expireRes.readsIssued + 2;
  const digestData = digestSnap.exists ? (digestSnap.data() as { digest_sha?: string }) : null;
  const digestSha = digestData?.digest_sha ?? null;
  const previousSnapshot = prevSnapshotSnap.exists ? (prevSnapshotSnap.data() as OpsSnapshot) : null;

  const candidateHash = computeOpsStateHash({
    digestSha,
    activeClaims: expireRes.activeClaims,
    openPrs
  });

  const noPrTimeouts = openPrs.every((p) => p.unproven_boxes === 0 || p.open_minutes <= 120);
  if (
    useDelta &&
    previousSnapshot &&
    expireRes.expiredCount === 0 &&
    digestSnap.exists &&
    previousSnapshot.digest_sha === digestSha &&
    previousSnapshot.state_hash === candidateHash &&
    noPrTimeouts
  ) {
    return {
      expiredCount: 0,
      snapshot: previousSnapshot,
      raisedCount: 0,
      skippedByDigestHash: true,
      readsIssued
    };
  }

  const derived = await deriveOpsSnapshotWithStats(db, nowMs, openPrs, {
    activeClaims: expireRes.activeClaims,
    previousSnapshot,
    digestSha,
    useDeltaProjection: useDelta
  });
  readsIssued += derived.readsIssued;

  const snapshot = derived.snapshot;
  snapshot.stale_claims_expired = expireRes.expiredCount;

  await writeOpsSnapshot(db, snapshot);
  const { count: raisedCount } = await raiseOpsViolations(db, snapshot.violations);

  return {
    expiredCount: expireRes.expiredCount,
    snapshot,
    raisedCount,
    skippedByDigestHash: false,
    readsIssued
  };
}

/**
 * Atomic claim operation for CALLABLE function (performed ONLY upon actor request, Box 17).
 */
export async function claimCardOnActorRequest(
  db: Firestore,
  params: {
    code: string;
    actor: string;
    holder: string;
    note?: string;
    ttlSeconds?: number;
    force?: boolean;
    nowMs?: number;
  }
): Promise<{ success: boolean; version?: number; reason?: string }> {
  const nowMs = params.nowMs || Date.now();
  const cardRef = db.doc(`${OPS_ITEMS_COLLECTION}/${params.code}`);
  const claimRef = db.doc(`${OPS_CLAIMS_COLLECTION}/${params.code}`);
  const logRef = db.collection(OPS_TRANSITIONS_COLLECTION).doc();

  return db.runTransaction(async (tx) => {
    const cardSnap = await tx.get(cardRef);
    if (!cardSnap.exists) {
      return { success: false, reason: `Card ${params.code} does not exist.` };
    }
    const card = cardSnap.data() || {};
    if (card.marker === "DONE" || card.stage === "closed") {
      return { success: false, reason: `Card ${params.code} is closed and cannot be claimed.` };
    }

    const claimSnap = await tx.get(claimRef);
    if (claimSnap.exists && !params.force) {
      const existing = claimSnap.data() as OpsClaimRecord;
      if (!existing.expired) {
        const claimTimeMs =
          resolveTimestampMs(existing.beat_at) ||
          resolveTimestampMs(existing.updated_at) ||
          resolveTimestampMs(existing.claimed_at);
        const ttl = resolveClaimTtlSeconds(existing);
        const ageSec = (nowMs - claimTimeMs) / 1000;
        if (ageSec <= ttl) {
          return {
            success: false,
            reason: `Card ${params.code} is already claimed by ${existing.holder || "another run"}.`
          };
        }
      }
    }

    const ttl = params.ttlSeconds || HOLDER_TTLS[params.holder] || HOLDER_TTLS.default;
    const nowIso = new Date(nowMs).toISOString();
    const detail = String(card.detail || "");
    const appendClaim = `\n- **Claimed**: ${nowIso}`;

    tx.set(
      cardRef,
      {
        stage: "claimed",
        detail: detail + appendClaim,
        updated_at: FieldValue.serverTimestamp()
      },
      { merge: true }
    );

    tx.set(claimRef, {
      code: params.code,
      holder: params.holder,
      claimed_at: nowIso,
      updated_at: FieldValue.serverTimestamp(),
      ttl_seconds: ttl,
      note: params.note || null,
      expired: false
    });

    tx.set(logRef, {
      code: params.code,
      from: card.stage || "queued",
      to: "claimed",
      actor: params.actor,
      at: FieldValue.serverTimestamp(),
      why: `CLAIM: ${params.note || "claimed by " + params.holder}`
    });

    return { success: true };
  });
}

/**
 * Pure cost-model projection verifying daily Firestore reads stay within the 50,000/day free tier.
 */
export function estimateOpsClockDailyReads(params: {
  totalCards: number;
  openCards: number;
  activeClaims: number;
  activeTicksPerDay?: number;
  intervalMinutes?: number;
  localBoardDailyReads?: number;
  localCronDailyReads?: number;
}): OpsClockCostEstimate {
  const freeTierLimit = 50000;
  const intervalMin = Math.max(1, params.intervalMinutes ?? 5);
  const ticksPerDay = Math.floor(1440 / intervalMin);
  const activeTicks = Math.min(ticksPerDay, Math.max(0, params.activeTicksPerDay ?? 36));
  const idleTicks = Math.max(0, ticksPerDay - activeTicks);

  // Legacy baseline: 1m ticks scanning items + claims + ledger + separate claim expiration scan
  const opsClockBefore = 1440 * (params.totalCards + Math.max(1, params.activeClaims) + 5);
  const localCronBefore = params.localCronDailyReads ?? 402;
  const beforeDailyReads = opsClockBefore + localCronBefore;

  // Optimized: 5m ticks; idle ticks read only active claims + digest + snapshot; active ticks read open cards + 2 count()
  const idleTickCost = Math.max(1, params.activeClaims) + 2;
  const activeTickCost = Math.max(1, params.activeClaims) + 2 + Math.max(1, params.openCards) + 2;
  const opsClockAfter = idleTicks * idleTickCost + activeTicks * activeTickCost;

  const localCronAfter = 0; // radar & watchers read from todo-board listener memory via --open
  const todoBoardAfter = params.localBoardDailyReads ?? params.totalCards; // cold seed + listener deltas
  const afterDailyReads = opsClockAfter + localCronAfter + todoBoardAfter;

  const reductionPercent =
    beforeDailyReads > 0
      ? Math.round(((beforeDailyReads - afterDailyReads) / beforeDailyReads) * 10000) / 100
      : 0;

  return {
    beforeDailyReads,
    afterDailyReads,
    reductionPercent,
    freeTierLimit,
    withinFreeTier: afterDailyReads <= freeTierLimit,
    breakdown: {
      opsClockBefore,
      opsClockAfter,
      localCronBefore,
      localCronAfter,
      todoBoardAfter
    }
  };
}

/**
 * Scheduled Cloud Function (Cloud Functions v2):
 * Runs every 5 minutes by default in Asia/Taipei timezone.
 * Expires stale claims, derives once via delta projection when state changed, writes snapshot, and raises.
 */
export const scheduledOpsClock = onSchedule(
  {
    schedule: process.env.OPS_CLOCK_SCHEDULE || DEFAULT_OPS_CLOCK_SCHEDULE,
    timeZone: "Asia/Taipei",
    region: "asia-east1",
    maxInstances: 1
  },
  async () => {
    await runWithContext({ action: "scheduledOpsClock" }, async () => {
      logger.info("Starting scheduled ops clock tick");
      const db = getFirestore();
      const result = await runOpsClockTick(db);
      logger.info("Scheduled ops clock tick completed", {
        expiredCount: result.expiredCount,
        cardsCount: result.snapshot.cards_count,
        raisedCount: result.raisedCount,
        skippedByDigestHash: result.skippedByDigestHash,
        readsIssued: result.readsIssued
      });
    });
  }
);
