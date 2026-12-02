/**
 * Reader Links (todo358)
 *
 * Two kinds of reader link with permission kept in one place for each:
 *
 * 1. Decision link (`shares/{shareId}`):
 *    - Unguessable 192-bit CSPRNG token; Firestore stores only its SHA-256 hash
 *      as the document ID alongside modelId, createdBy, expiresAt, and revoked.
 *    - `getDecisionShare` runs without sign-in and returns ONLY the curated
 *      decision projection (model title, top leverage, and ranked actions with
 *      id/title/actionLeverage — the same action shape as `getPublicDossierActions`).
 *      No costs, notes, owners, formulas, or internal IDs appear anywhere in the
 *      payload, and no token path ever reads `models/{modelId}/nodes`.
 *
 * 2. Model link (signed invitation link + `viewers.emails`):
 *    - `sendModelViewerInvite` ensures the email is in `models/{modelId}.viewers.emails`
 *      and emails a signed link directly to that address (never returning the token
 *      to the inviter).
 *    - `redeemModelReaderLink` verifies the HMAC-SHA256 signature and expiry,
 *      checks that the address is still in `models/{modelId}.viewers.emails`, and
 *      mints a Firebase Auth custom token for that email address alone.
 *    - Removing the address from `viewers.emails` (in ConfigOrgModel.vue) revokes
 *      both the invitation link and any active session via existing Firestore rules.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { onCall, HttpsError, CallableRequest } from "firebase-functions/v2/https";
import { getAuth } from "firebase-admin/auth";
import { Firestore, getFirestore, FieldValue } from "firebase-admin/firestore";
import { aiKeyEncryptionKey } from "./ai/keyBox";
import { projectPublicActions, PublicDossierAction } from "./publicDossier";
import {
  DEFAULT_BASE_URL,
  escapeHtml,
  sendTransactionalEmail,
  SendEmailOptions
} from "./notifications/transactionalEmail";
import { withCorrelation } from "./utils/logger";
import { hasOrgCapability, resolveOrgRole } from "./rbac";
import { RATE_LIMIT_POLICIES, RateLimitStore, withRateLimit } from "./middleware/rateLimit";

/** 24 random bytes = 192 bits of entropy from Node's CSPRNG (>= 120 bits required). */
export const DECISION_TOKEN_BYTES = 24;
/** Minimum accepted token length in base64url chars (20 chars = 120 bits). */
export const MIN_DECISION_TOKEN_CHARS = 20;
export const MAX_DECISION_TOKEN_CHARS = 128;

export const DEFAULT_DECISION_LINK_EXPIRY_DAYS = 7;
export const MAX_DECISION_LINK_EXPIRY_DAYS = 365;
/** Model link lifetime: hours, not days. Long enough to click an invitation, short enough that a forwarded email is not a standing key. */
export const DEFAULT_MODEL_LINK_EXPIRY_HOURS = 4;
export const MAX_MODEL_LINK_EXPIRY_HOURS = 24;
/** Subcollection of models/{modelId} holding one marker per redeemed model-link token (keyed by its jti). */
export const MODEL_LINK_REDEMPTIONS_COLLECTION = "readerLinkRedemptions";
export const MAX_SHARES_PER_MODEL_QUERY = 50;

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;
const MODEL_LINK_KEY_CONTEXT = "longecho:model-reader-link:v1";
const EMULATOR_FALLBACK_SIGNING_SECRET = "longecho-emulator-model-reader-link-signing-secret-v1";

export interface DecisionShareRecord {
  modelId: string;
  orgId: string | null;
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  revoked: boolean;
  revokedAt: string | null;
  revokedBy: string | null;
  label: string | null;
}

export interface DecisionShareSummary {
  shareId: string;
  label: string | null;
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  revoked: boolean;
  revokedAt: string | null;
  isExpired: boolean;
}

export interface DecisionShareProjection {
  title: string;
  orgName: string;
  topLeverage: number | null;
  actions: PublicDossierAction[];
  accessLevel: "decision_projection";
  expiresAt: string | null;
  generatedAt: string;
  canRequestMoreAccess: true;
}

export interface ModelReaderTokenPayload {
  v: 1;
  kind: "model_viewer";
  modelId: string;
  orgId: string;
  email: string;
  iat: number;
  exp: number;
  jti: string;
}

export interface ReaderAuthUserRecord {
  uid: string;
  email?: string;
  emailVerified?: boolean;
}

export interface ReaderAuthAdapter {
  getUserByEmail: (email: string) => Promise<ReaderAuthUserRecord>;
  createUser: (properties: {
    email: string;
    emailVerified: boolean;
    displayName?: string;
  }) => Promise<ReaderAuthUserRecord>;
  updateUser: (
    uid: string,
    properties: { emailVerified?: boolean }
  ) => Promise<ReaderAuthUserRecord>;
  createCustomToken: (
    uid: string,
    developerClaims?: Record<string, unknown>
  ) => Promise<string>;
  getUser?: (uid: string) => Promise<ReaderAuthUserRecord>;
}

function normalizeEmail(email: unknown): string {
  return typeof email === "string" ? email.trim().toLowerCase() : "";
}

function isValidEmail(email: string): boolean {
  return EMAIL_REGEX.test(email);
}

function requireValidDocId(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || !value.trim() || value.includes("/")) {
    throw new HttpsError("invalid-argument", `${fieldName} is required.`);
  }
  return value.trim();
}

function isModelEditorOrOwner(modelData: Record<string, unknown>, uid: string): boolean {
  const editors = (modelData.editors as { users?: unknown } | undefined)?.users;
  const owners = (modelData.owners as { users?: unknown } | undefined)?.users;
  const editorList = Array.isArray(editors) ? editors : [];
  const ownerList = Array.isArray(owners) ? owners : [];
  return editorList.includes(uid) || ownerList.includes(uid);
}

async function canManageModelReaderLinks(
  db: Firestore,
  modelData: Record<string, unknown>,
  uid: string
): Promise<boolean> {
  if (!isModelEditorOrOwner(modelData, uid)) return false;
  if (typeof modelData.orgId === "string" && modelData.orgId.trim()) {
    const orgSnap = await db.collection("orgs").doc(modelData.orgId.trim()).get();
    if (orgSnap.exists) {
      const orgData = orgSnap.data() as Record<string, unknown> | undefined;
      const orgRole = resolveOrgRole(orgData, uid);
      if (orgRole !== null && !hasOrgCapability(orgData, uid, "editModels")) {
        return false;
      }
    }
  }
  return true;
}

function extractViewerEmails(modelData: Record<string, unknown>): string[] {
  const viewers = modelData.viewers as { emails?: unknown } | undefined;
  if (!viewers || !Array.isArray(viewers.emails)) return [];
  return viewers.emails
    .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
    .map((e) => e.trim().toLowerCase());
}

function isModelViewerIdentity(
  modelData: Record<string, unknown>,
  uid: string,
  email: string
): boolean {
  if (isModelEditorOrOwner(modelData, uid)) return true;
  const viewers = modelData.viewers as { users?: unknown; emails?: unknown } | undefined;
  if (!viewers) return false;
  if (Array.isArray(viewers.users) && viewers.users.includes(uid)) return true;
  if (email && extractViewerEmails(modelData).includes(email)) return true;
  return false;
}

/**
 * Parses a Firestore Timestamp, Date, ISO string, or epoch milliseconds into epoch ms.
 * Returns null if missing or invalid.
 */
export function parseTimestampMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "object") {
    const maybeTs = value as { toMillis?: () => number; seconds?: number };
    if (typeof maybeTs.toMillis === "function") {
      const ms = maybeTs.toMillis();
      return Number.isFinite(ms) ? ms : null;
    }
    if (typeof maybeTs.seconds === "number" && Number.isFinite(maybeTs.seconds)) {
      return maybeTs.seconds * 1000;
    }
  }
  return null;
}

function toIsoOrNull(value: unknown): string | null {
  const ms = parseTimestampMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

function slugifyOrgName(name: string): string {
  const cleaned = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "model";
}

/**
 * Generates an unguessable decision link token with 192 bits of entropy from Node's CSPRNG.
 */
export function generateDecisionToken(): string {
  return randomBytes(DECISION_TOKEN_BYTES).toString("base64url");
}

/**
 * Validates that a supplied decision token has valid base64url syntax and at least 120 bits of entropy.
 */
export function isValidDecisionTokenFormat(token: unknown): token is string {
  if (typeof token !== "string") return false;
  if (token.length < MIN_DECISION_TOKEN_CHARS || token.length > MAX_DECISION_TOKEN_CHARS) {
    return false;
  }
  return BASE64URL_REGEX.test(token);
}

/**
 * Computes the Firestore `shares` document ID from a raw decision token.
 * Storing only the SHA-256 hash keeps raw tokens out of database paths and server logs.
 */
export function hashDecisionToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Pure projection builder for a decision link.
 * Builds every field explicitly so costs, notes, owners, formulas, nodes,
 * and internal identifiers can NEVER leak into the response payload.
 */
export function buildDecisionShareProjection(input: {
  model: Record<string, unknown>;
  org?: Record<string, unknown> | null;
  rawActions: Record<string, unknown>[];
  expiresAt?: unknown;
  nowMs?: number;
}): DecisionShareProjection {
  const actions = projectPublicActions(input.rawActions || []);
  const rawTitle =
    typeof input.model?.name === "string" && input.model.name.trim()
      ? input.model.name.trim()
      : typeof input.model?.title === "string" && input.model.title.trim()
        ? input.model.title.trim()
        : "Untitled model";
  const orgName =
    typeof input.org?.name === "string" ? input.org.name.trim() : "";
  const topLeverage = actions.length > 0 ? actions[0].actionLeverage : null;

  return {
    title: rawTitle,
    orgName,
    topLeverage,
    actions,
    accessLevel: "decision_projection",
    expiresAt: toIsoOrNull(input.expiresAt),
    generatedAt: new Date(input.nowMs ?? Date.now()).toISOString(),
    canRequestMoreAccess: true
  };
}

/**
 * Derives a domain-separated HMAC signing key for model reader invitation links.
 */
export function deriveModelLinkSigningKey(explicitSecret?: string): Buffer {
  const rawSecret = (
    explicitSecret ??
    process.env.MODEL_READER_LINK_SECRET ??
    ""
  ).trim();

  if (rawSecret) {
    return createHmac("sha256", rawSecret).update(MODEL_LINK_KEY_CONTEXT).digest();
  }

  try {
    const vaultSecret = aiKeyEncryptionKey.value();
    if (vaultSecret && vaultSecret.trim()) {
      return createHmac("sha256", vaultSecret.trim()).update(MODEL_LINK_KEY_CONTEXT).digest();
    }
  } catch {
    // Secret param not bound in unit tests or local emulator without secret
  }

  const isEmulatorOrTest =
    process.env.FUNCTIONS_EMULATOR === "true" ||
    process.env.NODE_ENV === "test";
  if (isEmulatorOrTest) {
    return createHmac("sha256", EMULATOR_FALLBACK_SIGNING_SECRET)
      .update(MODEL_LINK_KEY_CONTEXT)
      .digest();
  }

  throw new HttpsError(
    "failed-precondition",
    "Model reader link signing key is not configured on this server."
  );
}

/**
 * Signs a model reader link payload using HMAC-SHA256.
 */
export function signModelReaderToken(
  input: {
    modelId: string;
    orgId: string;
    email: string;
    expiresInHours?: number;
    nowMs?: number;
  },
  explicitSecret?: string
): { token: string; payload: ModelReaderTokenPayload; expiresAt: string } {
  const cleanEmail = normalizeEmail(input.email);
  if (!isValidEmail(cleanEmail)) {
    throw new HttpsError("invalid-argument", "A valid email address is required.");
  }
  const modelId = requireValidDocId(input.modelId, "modelId");
  const orgId = typeof input.orgId === "string" ? input.orgId.trim() : "";

  const hours =
    typeof input.expiresInHours === "number" && Number.isFinite(input.expiresInHours)
      ? Math.min(Math.max(input.expiresInHours, 1), MAX_MODEL_LINK_EXPIRY_HOURS)
      : DEFAULT_MODEL_LINK_EXPIRY_HOURS;

  const nowMs = input.nowMs ?? Date.now();
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + Math.round(hours * 60 * 60);

  const payload: ModelReaderTokenPayload = {
    v: 1,
    kind: "model_viewer",
    modelId,
    orgId,
    email: cleanEmail,
    iat,
    exp,
    jti: randomBytes(16).toString("base64url")
  };

  const signingKey = deriveModelLinkSigningKey(explicitSecret);
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", signingKey).update(encodedPayload).digest("base64url");

  return {
    token: `${encodedPayload}.${sig}`,
    payload,
    expiresAt: new Date(exp * 1000).toISOString()
  };
}

/**
 * Verifies a signed model reader token (signature, structure, and expiry).
 */
export function verifyModelReaderToken(
  token: unknown,
  explicitSecret?: string,
  nowMs?: number
): ModelReaderTokenPayload {
  if (typeof token !== "string" || !token.includes(".")) {
    throw new HttpsError("invalid-argument", "This model invitation link is invalid.", {
      reason: "invalid_token"
    });
  }

  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new HttpsError("invalid-argument", "This model invitation link is invalid.", {
      reason: "invalid_token"
    });
  }

  const [encodedPayload, providedSig] = parts;
  if (!BASE64URL_REGEX.test(encodedPayload) || !BASE64URL_REGEX.test(providedSig)) {
    throw new HttpsError("invalid-argument", "This model invitation link is invalid.", {
      reason: "invalid_token"
    });
  }

  const signingKey = deriveModelLinkSigningKey(explicitSecret);
  const expectedSigBuf = createHmac("sha256", signingKey).update(encodedPayload).digest();
  const providedSigBuf = Buffer.from(providedSig, "base64url");

  if (
    expectedSigBuf.length !== providedSigBuf.length ||
    !timingSafeEqual(expectedSigBuf, providedSigBuf)
  ) {
    throw new HttpsError("permission-denied", "This model invitation link signature is invalid.", {
      reason: "invalid_signature"
    });
  }

  let parsed: Partial<ModelReaderTokenPayload>;
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as Partial<ModelReaderTokenPayload>;
  } catch {
    throw new HttpsError("invalid-argument", "This model invitation link is malformed.", {
      reason: "invalid_token"
    });
  }

  const cleanEmail = normalizeEmail(parsed.email);
  if (
    parsed.v !== 1 ||
    parsed.kind !== "model_viewer" ||
    typeof parsed.modelId !== "string" ||
    !parsed.modelId ||
    parsed.modelId.includes("/") ||
    !isValidEmail(cleanEmail) ||
    typeof parsed.iat !== "number" ||
    typeof parsed.exp !== "number" ||
    typeof parsed.jti !== "string" ||
    parsed.jti.length < 16
  ) {
    throw new HttpsError("invalid-argument", "This model invitation link is malformed.", {
      reason: "invalid_token"
    });
  }

  const nowSec = Math.floor((nowMs ?? Date.now()) / 1000);
  if (nowSec >= parsed.exp) {
    throw new HttpsError("failed-precondition", "This model invitation link has expired.", {
      reason: "expired"
    });
  }

  return {
    v: 1,
    kind: "model_viewer",
    modelId: parsed.modelId,
    orgId: typeof parsed.orgId === "string" ? parsed.orgId : "",
    email: cleanEmail,
    iat: parsed.iat,
    exp: parsed.exp,
    jti: parsed.jti
  };
}

/**
 * Creates a per-model decision share row in `shares/{shareId}`.
 * Only editors or owners of the model may create decision links.
 */
export async function executeCreateDecisionShare(
  db: Firestore,
  input: {
    uid: string;
    modelId: string;
    expiresInDays?: number | null;
    expiresAt?: string | null;
    label?: string | null;
    baseUrl?: string;
    nowMs?: number;
  }
): Promise<{
  shareId: string;
  token: string;
  url: string;
  expiresAt: string | null;
  createdAt: string;
  label: string | null;
}> {
  const modelId = requireValidDocId(input.modelId, "modelId");
  const modelSnap = await db.collection("models").doc(modelId).get();
  if (!modelSnap.exists) {
    throw new HttpsError("not-found", "Model does not exist.");
  }
  const modelData = (modelSnap.data() || {}) as Record<string, unknown>;
  if (!(await canManageModelReaderLinks(db, modelData, input.uid))) {
    throw new HttpsError("permission-denied", "Only model editors can create decision links.");
  }

  const nowMs = input.nowMs ?? Date.now();
  let expiresAtIso: string | null;

  if (input.expiresAt !== undefined) {
    if (input.expiresAt === null) {
      expiresAtIso = null;
    } else {
      const parsed = parseTimestampMs(input.expiresAt);
      if (parsed === null || parsed <= nowMs) {
        throw new HttpsError("invalid-argument", "expiresAt must be a valid future timestamp.");
      }
      expiresAtIso = new Date(parsed).toISOString();
    }
  } else if (input.expiresInDays === null) {
    expiresAtIso = null;
  } else {
    const days =
      typeof input.expiresInDays === "number" && Number.isFinite(input.expiresInDays)
        ? input.expiresInDays
        : DEFAULT_DECISION_LINK_EXPIRY_DAYS;
    if (days <= 0 || days > MAX_DECISION_LINK_EXPIRY_DAYS) {
      throw new HttpsError(
        "invalid-argument",
        `expiresInDays must be between 1 and ${MAX_DECISION_LINK_EXPIRY_DAYS}.`
      );
    }
    expiresAtIso = new Date(nowMs + days * 24 * 60 * 60 * 1000).toISOString();
  }

  const cleanLabel =
    typeof input.label === "string" && input.label.trim()
      ? input.label.trim().slice(0, 120)
      : null;

  const token = generateDecisionToken();
  const shareId = hashDecisionToken(token);
  const createdAt = new Date(nowMs).toISOString();
  const orgId = typeof modelData.orgId === "string" && modelData.orgId ? modelData.orgId : null;

  const record: DecisionShareRecord = {
    modelId,
    orgId,
    createdBy: input.uid,
    createdAt,
    expiresAt: expiresAtIso,
    revoked: false,
    revokedAt: null,
    revokedBy: null,
    label: cleanLabel
  };

  await db.collection("shares").doc(shareId).set(record);

  const baseUrl = (input.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  return {
    shareId,
    token,
    url: `${baseUrl}/share/${token}`,
    expiresAt: expiresAtIso,
    createdAt,
    label: cleanLabel
  };
}

/**
 * Lists decision shares for a model so editors can audit or revoke them.
 * Raw tokens are never stored or returned.
 */
export async function executeListDecisionShares(
  db: Firestore,
  input: { uid: string; modelId: string; nowMs?: number }
): Promise<{ shares: DecisionShareSummary[] }> {
  const modelId = requireValidDocId(input.modelId, "modelId");
  const modelSnap = await db.collection("models").doc(modelId).get();
  if (!modelSnap.exists) {
    throw new HttpsError("not-found", "Model does not exist.");
  }
  const modelData = (modelSnap.data() || {}) as Record<string, unknown>;
  if (!(await canManageModelReaderLinks(db, modelData, input.uid))) {
    throw new HttpsError("permission-denied", "Only model editors can view decision links.");
  }

  const snap = await db
    .collection("shares")
    .where("modelId", "==", modelId)
    .limit(MAX_SHARES_PER_MODEL_QUERY)
    .get();

  const nowMs = input.nowMs ?? Date.now();
  const shares: DecisionShareSummary[] = snap.docs.map((d) => {
    const data = d.data() as Partial<DecisionShareRecord>;
    const expiresAt = toIsoOrNull(data.expiresAt);
    const expiresMs = parseTimestampMs(data.expiresAt);
    return {
      shareId: d.id,
      label: typeof data.label === "string" ? data.label : null,
      createdBy: String(data.createdBy || ""),
      createdAt: toIsoOrNull(data.createdAt) || "",
      expiresAt,
      revoked: data.revoked === true,
      revokedAt: toIsoOrNull(data.revokedAt),
      isExpired: expiresMs !== null && expiresMs <= nowMs
    };
  });

  shares.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
  return { shares };
}

/**
 * Revokes a decision share row so subsequent reads are refused.
 */
export async function executeRevokeDecisionShare(
  db: Firestore,
  input: { uid: string; shareId: string; nowMs?: number }
): Promise<{ shareId: string; revoked: true; revokedAt: string }> {
  const shareId = requireValidDocId(input.shareId, "shareId");
  const shareRef = db.collection("shares").doc(shareId);
  const shareSnap = await shareRef.get();
  if (!shareSnap.exists) {
    throw new HttpsError("not-found", "Decision link does not exist.");
  }
  const shareData = (shareSnap.data() || {}) as Partial<DecisionShareRecord>;
  const modelId = requireValidDocId(shareData.modelId, "modelId");

  const modelSnap = await db.collection("models").doc(modelId).get();
  if (!modelSnap.exists) {
    throw new HttpsError("not-found", "Model does not exist.");
  }
  const modelData = (modelSnap.data() || {}) as Record<string, unknown>;
  if (!(await canManageModelReaderLinks(db, modelData, input.uid))) {
    throw new HttpsError("permission-denied", "Only model editors can revoke decision links.");
  }

  const revokedAt = new Date(input.nowMs ?? Date.now()).toISOString();
  await shareRef.set(
    {
      revoked: true,
      revokedAt,
      revokedBy: input.uid
    },
    { merge: true }
  );

  return { shareId, revoked: true, revokedAt };
}

/**
 * Resolves a decision link token without sign-in and returns ONLY the curated
 * decision projection (title, leverage, and ranked actions).
 *
 * Refuses explicitly when revoked or expired, naming the reason.
 * Never logs the raw token and never reads `models/{modelId}/nodes`.
 */
export async function executeGetDecisionShare(
  db: Firestore,
  input: { token: unknown; nowMs?: number }
): Promise<DecisionShareProjection> {
  if (!isValidDecisionTokenFormat(input.token)) {
    throw new HttpsError("invalid-argument", "This decision link is invalid.", {
      reason: "invalid_token"
    });
  }

  const shareId = hashDecisionToken(input.token);
  const shareSnap = await db.collection("shares").doc(shareId).get();
  if (!shareSnap.exists) {
    throw new HttpsError("not-found", "This decision link is invalid or could not be found.", {
      reason: "not_found"
    });
  }

  const share = (shareSnap.data() || {}) as Partial<DecisionShareRecord>;

  if (share.revoked === true) {
    throw new HttpsError("permission-denied", "This decision link has been revoked.", {
      reason: "revoked"
    });
  }

  const nowMs = input.nowMs ?? Date.now();
  const expiresMs = parseTimestampMs(share.expiresAt);
  if (expiresMs !== null && expiresMs <= nowMs) {
    throw new HttpsError("failed-precondition", "This decision link has expired.", {
      reason: "expired"
    });
  }

  const modelId = typeof share.modelId === "string" ? share.modelId : "";
  if (!modelId || modelId.includes("/")) {
    throw new HttpsError("not-found", "The model for this decision link is no longer available.", {
      reason: "model_not_found"
    });
  }

  const modelSnap = await db.collection("models").doc(modelId).get();
  if (!modelSnap.exists) {
    throw new HttpsError("not-found", "The model for this decision link is no longer available.", {
      reason: "model_not_found"
    });
  }
  const model = (modelSnap.data() || {}) as Record<string, unknown>;

  let org: Record<string, unknown> | null = null;
  let rawActions: Record<string, unknown>[] = [];
  const orgId = typeof model.orgId === "string" && model.orgId ? model.orgId : null;

  if (orgId) {
    const [orgSnap, actionsSnap] = await Promise.all([
      db.collection("orgs").doc(orgId).get().catch(() => null),
      db.collection("actions").where("orgId", "==", orgId).limit(1000).get()
    ]);
    if (orgSnap && orgSnap.exists) {
      org = (orgSnap.data() || {}) as Record<string, unknown>;
    }
    rawActions = actionsSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  }

  return buildDecisionShareProjection({
    model,
    org,
    rawActions,
    expiresAt: share.expiresAt ?? null,
    nowMs
  });
}

/**
 * Formats the invitation email carrying a signed model reader link.
 */
export function formatModelViewerInviteEmail(input: {
  recipientEmail: string;
  modelName: string;
  orgName?: string;
  invitedByName?: string;
  signedUrl: string;
  expiresAt: string;
  locale?: string;
}): { subject: string; html: string; text: string } {
  const isZh = (input.locale || "").toLowerCase().startsWith("zh");
  const cleanEmail = normalizeEmail(input.recipientEmail);
  const modelDisplay = input.modelName || (isZh ? "策略模型" : "a Longecho model");
  const orgDisplay = input.orgName || (isZh ? "Longecho 組織" : "a Longecho organization");
  const inviter = input.invitedByName || (isZh ? "模型編輯者" : "A model editor");
  const expiryDate = `${input.expiresAt.slice(0, 16).replace("T", " ")} UTC`;

  if (isZh) {
    const subject = `邀請您檢視「${modelDisplay}」模型 — Longecho`;
    const html = `<!DOCTYPE html>
<html lang="zh-TW">
<head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang TC', 'Noto Sans TC', sans-serif; background: #f9fafb; margin: 0; padding: 24px; color: #1f2937;">
  <div style="max-width: 560px; margin: 0 auto; background: #ffffff; border: 1px solid #e5e7eb; border-radius: 10px; overflow: hidden;">
    <div style="background: #1976d2; padding: 20px 24px; color: #ffffff;">
      <div style="font-size: 12px; font-weight: 600; letter-spacing: 0.05em;">Longecho 策略協調平台</div>
      <h1 style="margin: 6px 0 0; font-size: 20px;">唯讀模型檢視邀請</h1>
    </div>
    <div style="padding: 24px;">
      <p style="margin: 0 0 12px; font-size: 15px;">您好，</p>
      <p style="margin: 0 0 16px; font-size: 15px; line-height: 1.6;">
        <strong>${escapeHtml(inviter)}</strong> 邀請您檢視 <strong>${escapeHtml(orgDisplay)}</strong> 的模型「<strong>${escapeHtml(modelDisplay)}</strong>」。
      </p>
      <p style="margin: 0 0 16px; font-size: 14px; color: #4b5563; line-height: 1.6;">
        此專屬簽章連結僅供 <strong>${escapeHtml(cleanEmail)}</strong> 使用，點擊後即可直接開啟唯讀工作階段，檢視所有要素與公式並執行模擬（無需另建帳號）。連結有效至 ${escapeHtml(expiryDate)}，若編輯者將您的信箱自檢視者清單移除，存取權將立即撤銷。
      </p>
      <div style="text-align: center; margin: 24px 0;">
        <a href="${escapeHtml(input.signedUrl)}" style="background: #1976d2; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: 600; display: inline-block;">
          開啟唯讀模型
        </a>
      </div>
      <p style="margin: 16px 0 0; font-size: 12px; color: #6b7280; word-break: break-all;">
        若按鈕無法點擊，請複製此連結至瀏覽器：<br>${escapeHtml(input.signedUrl)}
      </p>
    </div>
  </div>
</body>
</html>`;
    const text = `${inviter} 邀請您檢視 ${orgDisplay} 的模型「${modelDisplay}」。\n\n此專屬連結僅供 ${cleanEmail} 開啟唯讀模型工作階段（可檢視要素、公式並執行模擬），有效至 ${expiryDate}：\n${input.signedUrl}\n`;
    return { subject, html, text };
  }

  const subject = `You are invited to view "${modelDisplay}" on Longecho`;
  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background: #f9fafb; margin: 0; padding: 24px; color: #1f2937;">
  <div style="max-width: 560px; margin: 0 auto; background: #ffffff; border: 1px solid #e5e7eb; border-radius: 10px; overflow: hidden;">
    <div style="background: #1976d2; padding: 20px 24px; color: #ffffff;">
      <div style="font-size: 12px; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase;">Longecho Strategic Coordination</div>
      <h1 style="margin: 6px 0 0; font-size: 20px;">Model Reader Invitation</h1>
    </div>
    <div style="padding: 24px;">
      <p style="margin: 0 0 12px; font-size: 15px;">Hello,</p>
      <p style="margin: 0 0 16px; font-size: 15px; line-height: 1.6;">
        <strong>${escapeHtml(inviter)}</strong> invited you to view <strong>${escapeHtml(modelDisplay)}</strong> (${escapeHtml(orgDisplay)}) as a read-only stakeholder viewer.
      </p>
      <p style="margin: 0 0 16px; font-size: 14px; color: #4b5563; line-height: 1.6;">
        This signed link is personal to <strong>${escapeHtml(cleanEmail)}</strong> and opens a read-only session so you can inspect factors, review formulas, and run simulations without creating a password. It expires on ${escapeHtml(expiryDate)} and is revoked immediately if your address is removed from the model's viewers list.
      </p>
      <div style="text-align: center; margin: 24px 0;">
        <a href="${escapeHtml(input.signedUrl)}" style="background: #1976d2; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: 600; display: inline-block;">
          Open Model (Read-Only)
        </a>
      </div>
      <p style="margin: 16px 0 0; font-size: 12px; color: #6b7280; word-break: break-all;">
        If the button does not work, open this link in your browser:<br>${escapeHtml(input.signedUrl)}
      </p>
    </div>
  </div>
</body>
</html>`;
  const text = `${inviter} invited you to view "${modelDisplay}" (${orgDisplay}) as a read-only stakeholder viewer.\n\nThis signed link is personal to ${cleanEmail} and opens a read-only session (valid until ${expiryDate}):\n${input.signedUrl}\n`;
  return { subject, html, text };
}

/**
 * Adds an address to `models/{modelId}.viewers.emails` (if not already present)
 * and emails a signed model link directly to that recipient.
 *
 * The signed token is never returned to the caller so only the recipient's inbox receives it.
 */
export async function executeSendModelViewerInvite(
  db: Firestore,
  input: {
    uid: string;
    callerName?: string;
    callerEmail?: string;
    modelId: string;
    email: string;
    expiresInHours?: number;
    locale?: string;
    baseUrl?: string;
    nowMs?: number;
  },
  options: {
    signingSecret?: string;
    emailOptions?: SendEmailOptions;
  } = {}
): Promise<{
  success: boolean;
  email: string;
  emailSent: boolean;
  expiresAt: string;
  messageId?: string;
}> {
  const modelId = requireValidDocId(input.modelId, "modelId");
  const cleanEmail = normalizeEmail(input.email);
  if (!isValidEmail(cleanEmail)) {
    throw new HttpsError("invalid-argument", "Please enter a valid email address.");
  }

  const modelRef = db.collection("models").doc(modelId);
  const modelSnap = await modelRef.get();
  if (!modelSnap.exists) {
    throw new HttpsError("not-found", "Model does not exist.");
  }
  const modelData = (modelSnap.data() || {}) as Record<string, unknown>;
  if (!(await canManageModelReaderLinks(db, modelData, input.uid))) {
    throw new HttpsError("permission-denied", "Only model editors can invite stakeholder viewers.");
  }

  // Keep permission in one place: models/{modelId}.viewers.emails
  const existingEmails = extractViewerEmails(modelData);
  if (!existingEmails.includes(cleanEmail)) {
    await modelRef.update({
      "viewers.emails": FieldValue.arrayUnion(cleanEmail)
    });
  }

  const orgId = typeof modelData.orgId === "string" ? modelData.orgId : "";
  let orgName = "";
  if (orgId) {
    const orgSnap = await db.collection("orgs").doc(orgId).get().catch(() => null);
    if (orgSnap && orgSnap.exists) {
      orgName = String((orgSnap.data() as Record<string, unknown>)?.name || "");
    }
  }

  const { token, expiresAt } = signModelReaderToken(
    {
      modelId,
      orgId,
      email: cleanEmail,
      expiresInHours: input.expiresInHours,
      nowMs: input.nowMs
    },
    options.signingSecret
  );

  const baseUrl = (input.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const signedUrl = `${baseUrl}/reader/model?token=${encodeURIComponent(token)}`;
  const modelName = String(modelData.name || "Untitled model");
  const inviterName = input.callerName || input.callerEmail || "";

  const formatted = formatModelViewerInviteEmail({
    recipientEmail: cleanEmail,
    modelName,
    orgName,
    invitedByName: inviterName,
    signedUrl,
    expiresAt,
    locale: input.locale
  });

  const mailRes = await sendTransactionalEmail(
    db,
    {
      to: cleanEmail,
      subject: formatted.subject,
      html: formatted.html,
      text: formatted.text,
      category: "invitation",
      actorId: input.uid,
      orgId: orgId || undefined,
      metadata: {
        kind: "model_viewer_link",
        modelId
      }
    },
    options.emailOptions
  );

  if (mailRes.rateLimited) {
    throw new HttpsError(
      "resource-exhausted",
      mailRes.error || "Too many invitations sent. Please try again later."
    );
  }
  if (!mailRes.sent) {
    throw new HttpsError("internal", mailRes.error || "Failed to send model invitation email.");
  }

  return {
    success: true,
    email: cleanEmail,
    emailSent: true,
    expiresAt,
    ...(mailRes.messageId ? { messageId: mailRes.messageId } : {})
  };
}

function getDefaultAuthAdapter(): ReaderAuthAdapter {
  const auth = getAuth();
  return {
    getUserByEmail: (email) => auth.getUserByEmail(email),
    createUser: (props) => auth.createUser(props),
    updateUser: (uid, props) => auth.updateUser(uid, props),
    createCustomToken: (uid, claims) => auth.createCustomToken(uid, claims),
    getUser: (uid) => auth.getUser(uid)
  };
}

/**
 * Redeems a signed model reader invitation link without requiring prior sign-in.
 *
 * Verifies:
 * 1. Valid HMAC-SHA256 signature and unexpired timestamp.
 * 2. The target model still exists.
 * 3. The email address inside the signed link is STILL present in `models/{modelId}.viewers.emails`.
 * 4. The link has not been used before: the first successful redemption writes a marker
 *    under `models/{modelId}/readerLinkRedemptions/{jti}` and any replay is refused.
 *    Markers carry `expireAt` (the link expiry) for a Firestore TTL policy.
 *
 * Mints a Firebase Auth custom token for that address alone, so Firestore rules
 * (`isModelViewer`) grant read access to `models/{modelId}` and its `nodes` ONLY
 * while the address remains in `viewers.emails`.
 */
export async function executeRedeemModelReaderLink(
  db: Firestore,
  input: { token: unknown; nowMs?: number },
  options: {
    signingSecret?: string;
    auth?: ReaderAuthAdapter;
  } = {}
): Promise<{
  customToken: string;
  email: string;
  modelId: string;
  orgId: string;
  orgNameSlug: string;
  modelName: string;
}> {
  const payload = verifyModelReaderToken(input.token, options.signingSecret, input.nowMs);

  const modelSnap = await db.collection("models").doc(payload.modelId).get();
  if (!modelSnap.exists) {
    throw new HttpsError("not-found", "This model is no longer available.", {
      reason: "not_found"
    });
  }
  const modelData = (modelSnap.data() || {}) as Record<string, unknown>;

  // Single source of truth: permission stays in viewers.emails
  const viewerEmails = extractViewerEmails(modelData);
  if (!viewerEmails.includes(payload.email)) {
    throw new HttpsError(
      "permission-denied",
      "Access for this email address has been revoked from the model's viewer list.",
      { reason: "revoked" }
    );
  }

  // Single use: `create` fails atomically if the marker exists, so a replay (or a race)
  // cannot mint a second session.
  const expireAt = new Date(payload.exp * 1000);
  try {
    await db
      .collection("models")
      .doc(payload.modelId)
      .collection(MODEL_LINK_REDEMPTIONS_COLLECTION)
      .doc(payload.jti)
      .create({ email: payload.email, redeemedAt: new Date(input.nowMs ?? Date.now()), expireAt });
  } catch (err: unknown) {
    const code = (err as { code?: number | string })?.code;
    if (code === 6 || code === "already-exists") {
      throw new HttpsError(
        "failed-precondition",
        "This model invitation link has already been used. Ask for a new invitation.",
        { reason: "already_used" }
      );
    }
    throw new HttpsError("internal", "Unable to open a reader session right now.");
  }

  const authAdapter = options.auth || getDefaultAuthAdapter();
  let userRecord: ReaderAuthUserRecord;
  try {
    userRecord = await authAdapter.getUserByEmail(payload.email);
    if (!userRecord.emailVerified) {
      userRecord = await authAdapter.updateUser(userRecord.uid, { emailVerified: true });
    }
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code || "";
    if (code === "auth/user-not-found") {
      userRecord = await authAdapter.createUser({
        email: payload.email,
        emailVerified: true,
        displayName: payload.email.split("@")[0]
      });
    } else {
      throw new HttpsError("internal", "Unable to open a reader session right now.");
    }
  }

  const customToken = await authAdapter.createCustomToken(userRecord.uid, {
    readerLink: true,
    readerModelId: payload.modelId
  });

  const orgId = (typeof modelData.orgId === "string" && modelData.orgId) || payload.orgId || "";
  let orgName = "";
  if (orgId) {
    const orgSnap = await db.collection("orgs").doc(orgId).get().catch(() => null);
    if (orgSnap && orgSnap.exists) {
      orgName = String((orgSnap.data() as Record<string, unknown>)?.name || "");
    }
  }

  return {
    customToken,
    email: payload.email,
    modelId: payload.modelId,
    orgId: orgId || payload.modelId,
    orgNameSlug: slugifyOrgName(orgName),
    modelName: String(modelData.name || "")
  };
}

/**
 * Lets a reader (from either a decision link or a read-only model view)
 * ask the model's team for a higher level of access.
 */
export async function executeRequestMoreAccess(
  db: Firestore,
  input: {
    token?: unknown;
    modelId?: unknown;
    requesterEmail?: unknown;
    requesterName?: unknown;
    note?: unknown;
    authUid?: string | null;
    authEmail?: string | null;
    locale?: string;
    nowMs?: number;
  },
  options: {
    auth?: ReaderAuthAdapter;
    emailOptions?: SendEmailOptions;
  } = {}
): Promise<{ success: true; requestId: string; requestedLevel: "model_viewer" | "editor" }> {
  const note = typeof input.note === "string" ? input.note.trim().slice(0, 600) : "";
  const requesterName =
    typeof input.requesterName === "string" ? input.requesterName.trim().slice(0, 120) : "";

  let modelId: string;
  let orgId: string | null;
  let modelName: string;
  let requesterEmail: string;
  let requestedLevel: "model_viewer" | "editor";
  let source: "decision_share" | "model_viewer";
  let notifyUid: string | null;

  const nowMs = input.nowMs ?? Date.now();

  if (input.token !== undefined && input.token !== null && input.token !== "") {
    if (!isValidDecisionTokenFormat(input.token)) {
      throw new HttpsError("invalid-argument", "This decision link is invalid.", {
        reason: "invalid_token"
      });
    }
    const shareId = hashDecisionToken(input.token);
    const shareSnap = await db.collection("shares").doc(shareId).get();
    if (!shareSnap.exists) {
      throw new HttpsError("not-found", "This decision link is invalid or could not be found.", {
        reason: "not_found"
      });
    }
    const share = (shareSnap.data() || {}) as Partial<DecisionShareRecord>;
    if (share.revoked === true) {
      throw new HttpsError("permission-denied", "This decision link has been revoked.", {
        reason: "revoked"
      });
    }
    const expiresMs = parseTimestampMs(share.expiresAt);
    if (expiresMs !== null && expiresMs <= nowMs) {
      throw new HttpsError("failed-precondition", "This decision link has expired.", {
        reason: "expired"
      });
    }

    requesterEmail = normalizeEmail(input.requesterEmail);
    if (!isValidEmail(requesterEmail)) {
      throw new HttpsError("invalid-argument", "Please enter a valid email address.");
    }

    modelId = requireValidDocId(share.modelId, "modelId");
    const modelSnap = await db.collection("models").doc(modelId).get();
    if (!modelSnap.exists) {
      throw new HttpsError("not-found", "The model for this decision link is no longer available.");
    }
    const modelData = (modelSnap.data() || {}) as Record<string, unknown>;
    orgId = typeof modelData.orgId === "string" && modelData.orgId ? modelData.orgId : null;
    modelName = String(modelData.name || "Untitled model");
    notifyUid =
      (typeof share.createdBy === "string" && share.createdBy) ||
      ((modelData.owners as { users?: string[] } | undefined)?.users?.[0] ?? null);
    requestedLevel = "model_viewer";
    source = "decision_share";
  } else {
    if (!input.authUid) {
      throw new HttpsError("unauthenticated", "Please sign in or use a valid decision link.");
    }
    modelId = requireValidDocId(input.modelId, "modelId");
    const modelSnap = await db.collection("models").doc(modelId).get();
    if (!modelSnap.exists) {
      throw new HttpsError("not-found", "Model does not exist.");
    }
    const modelData = (modelSnap.data() || {}) as Record<string, unknown>;
    const callerEmail = normalizeEmail(input.authEmail || input.requesterEmail);
    if (!isModelViewerIdentity(modelData, input.authUid, callerEmail)) {
      throw new HttpsError("permission-denied", "You do not have reader access to this model.");
    }
    requesterEmail = callerEmail;
    if (!isValidEmail(requesterEmail)) {
      throw new HttpsError("invalid-argument", "A valid email address is required.");
    }
    orgId = typeof modelData.orgId === "string" && modelData.orgId ? modelData.orgId : null;
    modelName = String(modelData.name || "Untitled model");
    notifyUid =
      ((modelData.owners as { users?: string[] } | undefined)?.users?.[0] ??
        (modelData.editors as { users?: string[] } | undefined)?.users?.[0] ??
        null);
    requestedLevel = "editor";
    source = "model_viewer";
  }

  const requestId = `req_${randomBytes(12).toString("base64url")}`;
  const createdAt = new Date(nowMs).toISOString();

  await db.collection("accessRequests").doc(requestId).set({
    requestId,
    modelId,
    orgId,
    requesterEmail,
    requesterName: requesterName || null,
    note: note || null,
    requestedLevel,
    source,
    status: "pending",
    createdAt
  });

  // Notify the share creator or model owner if we can resolve their email address.
  if (notifyUid) {
    let ownerEmail = "";
    try {
      const userSnap = await db.collection("users").doc(notifyUid).get();
      if (userSnap.exists) {
        ownerEmail = normalizeEmail((userSnap.data() as Record<string, unknown>)?.email);
      }
    } catch {
      // Fallback to Auth lookup below
    }
    if (!ownerEmail) {
      try {
        const authAdapter = options.auth || getDefaultAuthAdapter();
        if (authAdapter.getUser) {
          const rec = await authAdapter.getUser(notifyUid);
          ownerEmail = normalizeEmail(rec.email);
        }
      } catch {
        // Non-fatal if owner email cannot be resolved
      }
    }

    if (isValidEmail(ownerEmail)) {
      const levelLabel =
        requestedLevel === "model_viewer"
          ? "read-only model access (factors, formulas, and simulations)"
          : "editor access";
      const subject = `Access request for "${modelName}" — Longecho`;
      const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background: #f9fafb; margin: 0; padding: 24px; color: #1f2937;">
  <div style="max-width: 560px; margin: 0 auto; background: #ffffff; border: 1px solid #e5e7eb; border-radius: 10px; overflow: hidden;">
    <div style="background: #1976d2; padding: 20px 24px; color: #ffffff;">
      <div style="font-size: 12px; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase;">Longecho Strategic Coordination</div>
      <h1 style="margin: 6px 0 0; font-size: 20px;">Model Access Request</h1>
    </div>
    <div style="padding: 24px;">
      <p style="margin: 0 0 12px; font-size: 15px;">
        <strong>${escapeHtml(requesterName || requesterEmail)}</strong> (${escapeHtml(requesterEmail)}) asked for <strong>${escapeHtml(levelLabel)}</strong> on <strong>${escapeHtml(modelName)}</strong>.
      </p>
      ${note ? `<p style="margin: 12px 0; padding: 12px; background: #f3f4f6; border-radius: 6px; font-size: 14px;">${escapeHtml(note)}</p>` : ""}
      <p style="margin: 16px 0 0; font-size: 13px; color: #4b5563;">
        Open Model Settings in Longecho to add them as a stakeholder viewer or invite them to your organization.
      </p>
    </div>
  </div>
</body>
</html>`;
      const text = `${requesterName || requesterEmail} (${requesterEmail}) asked for ${levelLabel} on "${modelName}".${note ? `\n\nNote: ${note}` : ""}\n\nOpen Model Settings in Longecho to grant access.\n`;

      await sendTransactionalEmail(
        db,
        {
          to: ownerEmail,
          subject,
          html,
          text,
          category: "transactional",
          actorId: `access_req_${requesterEmail}`,
          orgId: orgId || undefined,
          replyTo: requesterEmail,
          metadata: { requestId, modelId, requestedLevel }
        },
        options.emailOptions
      );
    }
  }

  return { success: true, requestId, requestedLevel };
}

// ============================================================================
// Exported Firebase Callable Cloud Functions
// ============================================================================

export const createDecisionShare = onCall(withCorrelation("createDecisionShare", async (request: CallableRequest) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Please sign in.");
  }
  const db = getFirestore();
  return executeCreateDecisionShare(db, {
    uid: request.auth.uid,
    modelId: String(request.data?.modelId || ""),
    expiresInDays:
      request.data?.expiresInDays === null
        ? null
        : typeof request.data?.expiresInDays === "number"
          ? request.data.expiresInDays
          : undefined,
    expiresAt:
      request.data?.expiresAt === null
        ? null
        : typeof request.data?.expiresAt === "string"
          ? request.data.expiresAt
          : undefined,
    label: typeof request.data?.label === "string" ? request.data.label : null
  });
}));

export const listDecisionShares = onCall(withCorrelation("listDecisionShares", async (request: CallableRequest) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Please sign in.");
  }
  const db = getFirestore();
  return executeListDecisionShares(db, {
    uid: request.auth.uid,
    modelId: String(request.data?.modelId || "")
  });
}));

export const revokeDecisionShare = onCall(withCorrelation("revokeDecisionShare", async (request: CallableRequest) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Please sign in.");
  }
  const db = getFirestore();
  return executeRevokeDecisionShare(db, {
    uid: request.auth.uid,
    shareId: String(request.data?.shareId || "")
  });
}));

export function createGetDecisionShareHandler(deps?: {
  db?: () => Firestore;
  rateLimitStore?: RateLimitStore;
  now?: () => number;
}): (request: CallableRequest) => Promise<DecisionShareProjection> {
  return withCorrelation(
    "getDecisionShare",
    withRateLimit(
      {
        endpoint: "getDecisionShare",
        policy: RATE_LIMIT_POLICIES.decisionShare.ip,
        dimensions: [
          {
            name: "token",
            policy: RATE_LIMIT_POLICIES.decisionShare.token,
            key: (req: CallableRequest) =>
              typeof req.data?.token === "string" && req.data.token.trim()
                ? req.data.token.trim()
                : null
          }
        ],
        store: deps?.rateLimitStore,
        now: deps?.now
      },
      async (request: CallableRequest) => {
        const db = (deps?.db ?? getFirestore)();
        return executeGetDecisionShare(db, {
          token: request.data?.token,
          nowMs: deps?.now ? deps.now() : undefined
        });
      }
    )
  );
}

export const getDecisionShare = onCall(createGetDecisionShareHandler());

export const sendModelViewerInvite = onCall(
  { secrets: [aiKeyEncryptionKey] },
  async (request: CallableRequest) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Please sign in.");
    }
    const db = getFirestore();
    return executeSendModelViewerInvite(db, {
      uid: request.auth.uid,
      callerName: request.auth.token.name,
      callerEmail: request.auth.token.email,
      modelId: String(request.data?.modelId || ""),
      email: String(request.data?.email || ""),
      expiresInHours:
        typeof request.data?.expiresInHours === "number"
          ? request.data.expiresInHours
          : undefined,
      locale: typeof request.data?.locale === "string" ? request.data.locale : undefined
    });
  }
);

export const redeemModelReaderLink = onCall(
  { secrets: [aiKeyEncryptionKey] },
  withCorrelation(
    "redeemModelReaderLink",
    withRateLimit(
      {
        endpoint: "redeemModelReaderLink",
        policy: RATE_LIMIT_POLICIES.readerLinkRedeem.ip,
        dimensions: [
          {
            name: "token",
            policy: RATE_LIMIT_POLICIES.readerLinkRedeem.token,
            key: (req: CallableRequest) =>
              typeof req.data?.token === "string" && req.data.token.trim()
                ? req.data.token.trim()
                : null
          }
        ]
      },
      async (request: CallableRequest) => {
        const db = getFirestore();
        return executeRedeemModelReaderLink(db, {
          token: request.data?.token
        });
      }
    )
  )
);

export const requestMoreAccess = onCall(
  { secrets: [aiKeyEncryptionKey] },
  withCorrelation(
    "requestMoreAccess",
    withRateLimit(
      {
        endpoint: "requestMoreAccess",
        policy: RATE_LIMIT_POLICIES.requestMoreAccess.ip
      },
      async (request: CallableRequest) => {
        const db = getFirestore();
        return executeRequestMoreAccess(db, {
          token: request.data?.token,
          modelId: request.data?.modelId,
          requesterEmail: request.data?.requesterEmail,
          requesterName: request.data?.requesterName,
          note: request.data?.note,
          authUid: request.auth?.uid ?? null,
          authEmail: request.auth?.token?.email ?? null,
          locale: typeof request.data?.locale === "string" ? request.data.locale : undefined
        });
      }
    )
  )
);
