/**
 * Multi-Factor Authentication (2FA/TOTP) Backup Recovery & Audit Backend (todo516)
 *
 * Manages one-time backup recovery codes (salted SHA-256 hashes only; plaintext
 * codes are returned exclusively once at generation time), sliding-window rate
 * limiting per IP and account, and structured security audit logs.
 *
 * All collections (`mfaBackupCodes`, `mfaRateLimits`, `mfaAuditLogs`) are closed
 * to direct browser reads/writes in `firestore.rules`.
 */

import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { onCall, HttpsError, CallableRequest } from "firebase-functions/v2/https";
import { getFirestore } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { logger, withCorrelation, getTraceId } from "../utils/logger";
import { guardCallable } from "../idempotency";
import { isFeatureEnabled } from "../utils/featureFlags";

export const MFA_BACKUP_CODES_COLLECTION = "mfaBackupCodes";
export const MFA_RATE_LIMITS_COLLECTION = "mfaRateLimits";
export const MFA_AUDIT_LOGS_COLLECTION = "mfaAuditLogs";

export const MFA_BACKUP_SCHEMA_VERSION = 1;
export const BACKUP_CODE_COUNT = 8;
export const BACKUP_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const BACKUP_CODE_LENGTH = 10;

export const MFA_RATE_LIMIT_MAX_ATTEMPTS = 5;
export const MFA_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface HashedBackupCodeEntry {
  id: string;
  salt: string;
  hash: string;
  used: boolean;
  usedAt: string | null;
  usedByTraceId: string | null;
}

export interface MfaBackupDoc {
  schemaVersion: number;
  uid: string;
  enabled: boolean;
  enrollmentId: string | null;
  codes: HashedBackupCodeEntry[];
  totalCount: number;
  remainingCount: number;
  generatedAt?: string | null;
  revokedAt?: string | null;
  updatedAt: string;
}

export interface MfaStatusResult {
  enabled: boolean;
  remainingBackupCodes: number;
  totalBackupCodes: number;
  enrollmentId: string | null;
  generatedAt: string | null;
}

export interface MfaDocSnapshot {
  exists: boolean;
  data(): Record<string, unknown> | undefined;
}

export interface MfaDocRef {
  get(): Promise<MfaDocSnapshot>;
  set(data: Record<string, unknown>, options?: { merge?: boolean }): Promise<unknown>;
}

export interface MfaTransaction {
  get(ref: MfaDocRef): Promise<MfaDocSnapshot>;
  set(ref: MfaDocRef, data: Record<string, unknown>, options?: { merge?: boolean }): unknown;
}

export interface MfaDb {
  doc(path: string): MfaDocRef;
  collection(name: string): {
    doc(id?: string): MfaDocRef;
    add(data: Record<string, unknown>): Promise<unknown>;
  };
  runTransaction<T>(fn: (tx: MfaTransaction) => Promise<T>): Promise<T>;
}

export interface MfaUserRecord {
  uid: string;
  email?: string;
  multiFactor?: {
    enrolledFactors?: Array<{ uid: string; factorId?: string }>;
  };
}

export interface MfaAuthService {
  getUserByEmail(email: string): Promise<MfaUserRecord>;
  createCustomToken(uid: string, developerClaims?: Record<string, unknown>): Promise<string>;
}

export interface MfaRuntimeDeps {
  db: MfaDb;
  auth: MfaAuthService;
  now?: () => number;
  traceId?: string | null;
  ip?: string;
}

/** Normalizes a backup recovery code by trimming, uppercasing, and removing hyphens/spaces. */
export function normalizeBackupCode(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().toUpperCase().replace(/[\s-]+/g, "");
}

/** Formats a 10-character normalized recovery code as XXXXX-XXXXX. */
export function formatBackupCode(normalized: string): string {
  const clean = normalizeBackupCode(normalized);
  if (clean.length === 10) {
    return `${clean.slice(0, 5)}-${clean.slice(5, 10)}`;
  }
  return clean;
}

/** Generates `count` unique high-entropy recovery codes using an unambiguous Base32 alphabet. */
export function generateBackupCodesList(count: number = BACKUP_CODE_COUNT): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  while (result.length < count) {
    let raw = "";
    for (let i = 0; i < BACKUP_CODE_LENGTH; i++) {
      raw += BACKUP_CODE_ALPHABET[randomInt(0, BACKUP_CODE_ALPHABET.length)];
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      result.push(formatBackupCode(raw));
    }
  }
  return result;
}

/** Computes a salted SHA-256 hex digest for a backup code. */
export function hashBackupCode(code: string, salt: string): string {
  const normalized = normalizeBackupCode(code);
  return createHash("sha256").update(`mipa-mfa-v1:${salt}:${normalized}`).digest("hex");
}

/** Constant-time verification of a candidate backup code against a stored salt and hex digest. */
export function verifyBackupCodeHash(code: string, salt: string, expectedHash: string): boolean {
  if (!salt || typeof expectedHash !== "string" || !/^[0-9a-f]{64}$/i.test(expectedHash)) {
    return false;
  }
  const actualHex = hashBackupCode(code, salt);
  const actualBuf = Buffer.from(actualHex, "hex");
  const expectedBuf = Buffer.from(expectedHash, "hex");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

/** Computes a non-reversible truncated SHA-256 identifier for rate-limit and audit keys. */
export function hashIdentifier(prefix: string, value: string): string {
  return createHash("sha256").update(`${prefix}:${value}`).digest("hex").slice(0, 32);
}

/** Extracts the caller IP from CallableRequest headers without trusting raw client body data. */
export function extractClientIp(request: CallableRequest): string {
  const raw = request.rawRequest as
    | { headers?: Record<string, string | string[] | undefined>; ip?: string }
    | undefined;
  const fwd = raw?.headers?.["x-forwarded-for"];
  const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim();
  return first || raw?.ip || "unknown";
}

function normalizeEmail(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

async function appendAuditLog(
  db: MfaDb,
  entry: {
    uid: string | null;
    emailHash: string | null;
    event:
      | "backup_codes_generated"
      | "backup_codes_regenerated"
      | "backup_codes_revoked"
      | "backup_code_consumed"
      | "backup_code_failed"
      | "backup_code_rate_limited";
    success: boolean;
    remainingCodes: number | null;
    ipHash: string;
    traceId: string | null;
    createdAt: string;
  }
): Promise<void> {
  try {
    await db.collection(MFA_AUDIT_LOGS_COLLECTION).add({
      schemaVersion: MFA_BACKUP_SCHEMA_VERSION,
      ...entry
    });
  } catch (err) {
    logger.warn("Failed to write MFA audit log entry", { action: "mfa.audit" }, err);
  }
}

async function readActiveRateTimestamps(
  db: MfaDb,
  bucketId: string,
  cutoffMs: number
): Promise<number[]> {
  try {
    const snap = await db.doc(`${MFA_RATE_LIMITS_COLLECTION}/${bucketId}`).get();
    if (!snap.exists) return [];
    const raw = snap.data()?.timestamps;
    if (!Array.isArray(raw)) return [];
    return raw.filter((ts): ts is number => typeof ts === "number" && Number.isFinite(ts) && ts > cutoffMs);
  } catch {
    return [];
  }
}

async function recordRateFailure(
  db: MfaDb,
  bucketId: string,
  activeTimestamps: number[],
  nowMs: number
): Promise<void> {
  const next = [...activeTimestamps, nowMs].slice(-MFA_RATE_LIMIT_MAX_ATTEMPTS * 2);
  await db.doc(`${MFA_RATE_LIMITS_COLLECTION}/${bucketId}`).set(
    {
      schemaVersion: MFA_BACKUP_SCHEMA_VERSION,
      timestamps: next,
      updatedAt: new Date(nowMs).toISOString()
    },
    { merge: true }
  );
}

/**
 * Generates (or regenerates) 8 one-time backup recovery codes for an authenticated user.
 * Only salted SHA-256 hashes are persisted; plaintext codes are returned once.
 */
export async function generateMfaBackupCodesCore(
  params: { uid: string; enrollmentId?: string | null; regenerate?: boolean },
  deps: MfaRuntimeDeps
): Promise<{
  codes: string[];
  totalCount: number;
  remainingCount: number;
  generatedAt: string;
}> {
  if (!isFeatureEnabled("mfaTotp", { userId: params.uid })) {
    throw new HttpsError("failed-precondition", "Two-factor authentication is currently disabled.");
  }

  const nowMs = deps.now ? deps.now() : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const traceId = deps.traceId ?? getTraceId() ?? null;
  const ipHash = hashIdentifier("mfa-ip", deps.ip || "unknown");

  const codes = generateBackupCodesList(BACKUP_CODE_COUNT);
  const hashedEntries: HashedBackupCodeEntry[] = codes.map((code, idx) => {
    const salt = randomBytes(16).toString("hex");
    return {
      id: `c${idx}`,
      salt,
      hash: hashBackupCode(code, salt),
      used: false,
      usedAt: null,
      usedByTraceId: null
    };
  });

  const docData: MfaBackupDoc = {
    schemaVersion: MFA_BACKUP_SCHEMA_VERSION,
    uid: params.uid,
    enabled: true,
    enrollmentId: params.enrollmentId || null,
    codes: hashedEntries,
    totalCount: BACKUP_CODE_COUNT,
    remainingCount: BACKUP_CODE_COUNT,
    generatedAt: nowIso,
    updatedAt: nowIso
  };

  await deps.db.doc(`${MFA_BACKUP_CODES_COLLECTION}/${params.uid}`).set(
    docData as unknown as Record<string, unknown>
  );

  await appendAuditLog(deps.db, {
    uid: params.uid,
    emailHash: null,
    event: params.regenerate ? "backup_codes_regenerated" : "backup_codes_generated",
    success: true,
    remainingCodes: BACKUP_CODE_COUNT,
    ipHash,
    traceId,
    createdAt: nowIso
  });

  logger.info("MFA backup codes generated", {
    action: "mfa.generateBackupCodes",
    userId: params.uid,
    regenerate: Boolean(params.regenerate),
    totalCount: BACKUP_CODE_COUNT
  });

  return {
    codes,
    totalCount: BACKUP_CODE_COUNT,
    remainingCount: BACKUP_CODE_COUNT,
    generatedAt: nowIso
  };
}

/**
 * Returns non-sensitive MFA backup code status for the authenticated user.
 * Never exposes code hashes or salts.
 */
export async function getMfaStatusCore(
  uid: string,
  deps: Pick<MfaRuntimeDeps, "db">
): Promise<MfaStatusResult> {
  const snap = await deps.db.doc(`${MFA_BACKUP_CODES_COLLECTION}/${uid}`).get();
  if (!snap.exists) {
    return {
      enabled: false,
      remainingBackupCodes: 0,
      totalBackupCodes: 0,
      enrollmentId: null,
      generatedAt: null
    };
  }
  const data = snap.data() || {};
  return {
    enabled: Boolean(data.enabled),
    remainingBackupCodes: Number(data.remainingCount ?? 0),
    totalBackupCodes: Number(data.totalCount ?? 0),
    enrollmentId: typeof data.enrollmentId === "string" ? data.enrollmentId : null,
    generatedAt: typeof data.generatedAt === "string" ? data.generatedAt : null
  };
}

/**
 * Revokes and clears all MFA backup recovery codes for the user (called when unenrolling 2FA).
 */
export async function revokeMfaBackupCodesCore(
  uid: string,
  deps: MfaRuntimeDeps
): Promise<{ revoked: boolean }> {
  const nowMs = deps.now ? deps.now() : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const traceId = deps.traceId ?? getTraceId() ?? null;
  const ipHash = hashIdentifier("mfa-ip", deps.ip || "unknown");

  await deps.db.doc(`${MFA_BACKUP_CODES_COLLECTION}/${uid}`).set({
    schemaVersion: MFA_BACKUP_SCHEMA_VERSION,
    uid,
    enabled: false,
    enrollmentId: null,
    codes: [],
    totalCount: 0,
    remainingCount: 0,
    revokedAt: nowIso,
    updatedAt: nowIso
  });

  await appendAuditLog(deps.db, {
    uid,
    emailHash: null,
    event: "backup_codes_revoked",
    success: true,
    remainingCodes: 0,
    ipHash,
    traceId,
    createdAt: nowIso
  });

  logger.info("MFA backup codes revoked", {
    action: "mfa.revokeBackupCodes",
    userId: uid
  });

  return { revoked: true };
}

/**
 * Atomically verifies and consumes a single-use backup recovery code during an MFA login
 * challenge, enforces sliding-window rate limiting, writes an audit log entry, and issues
 * a Firebase custom token so the user can complete sign-in.
 */
export async function consumeMfaBackupCodeCore(
  params: { email: unknown; backupCode: unknown; enrollmentId: unknown },
  deps: MfaRuntimeDeps
): Promise<{ customToken: string; remainingCodes: number }> {
  if (!isFeatureEnabled("mfaTotp")) {
    throw new HttpsError("failed-precondition", "Two-factor authentication is currently disabled.");
  }

  const email = normalizeEmail(params.email);
  const normalizedCode = normalizeBackupCode(params.backupCode);
  const enrollmentId = typeof params.enrollmentId === "string" ? params.enrollmentId.trim() : "";

  if (!EMAIL_REGEX.test(email)) {
    throw new HttpsError("invalid-argument", "A valid email address is required.");
  }
  if (!/^[A-Z0-9]{8,12}$/.test(normalizedCode)) {
    throw new HttpsError("invalid-argument", "Invalid recovery code format.");
  }
  if (!enrollmentId || enrollmentId.length > 128) {
    throw new HttpsError("invalid-argument", "MFA enrollment identifier is required.");
  }

  const nowMs = deps.now ? deps.now() : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const cutoffMs = nowMs - MFA_RATE_LIMIT_WINDOW_MS;
  const traceId = deps.traceId ?? getTraceId() ?? null;
  const ipHash = hashIdentifier("mfa-ip", deps.ip || "unknown");
  const emailHash = hashIdentifier("mfa-acct", email);
  const ipBucketId = `ip_${ipHash}`;
  const acctBucketId = `acct_${emailHash}`;

  const [ipAttempts, acctAttempts] = await Promise.all([
    readActiveRateTimestamps(deps.db, ipBucketId, cutoffMs),
    readActiveRateTimestamps(deps.db, acctBucketId, cutoffMs)
  ]);

  if (
    ipAttempts.length >= MFA_RATE_LIMIT_MAX_ATTEMPTS ||
    acctAttempts.length >= MFA_RATE_LIMIT_MAX_ATTEMPTS
  ) {
    await appendAuditLog(deps.db, {
      uid: null,
      emailHash,
      event: "backup_code_rate_limited",
      success: false,
      remainingCodes: null,
      ipHash,
      traceId,
      createdAt: nowIso
    });
    logger.warn("MFA backup code verification rate limited", {
      action: "mfa.consumeBackupCode",
      emailHash
    });
    throw new HttpsError("resource-exhausted", "Too many verification attempts. Please try again later.");
  }

  let userRecord: MfaUserRecord;
  try {
    userRecord = await deps.auth.getUserByEmail(email);
  } catch {
    await Promise.all([
      recordRateFailure(deps.db, ipBucketId, ipAttempts, nowMs),
      recordRateFailure(deps.db, acctBucketId, acctAttempts, nowMs)
    ]);
    await appendAuditLog(deps.db, {
      uid: null,
      emailHash,
      event: "backup_code_failed",
      success: false,
      remainingCodes: null,
      ipHash,
      traceId,
      createdAt: nowIso
    });
    throw new HttpsError("permission-denied", "Invalid recovery code.");
  }

  const backupDocRef = deps.db.doc(`${MFA_BACKUP_CODES_COLLECTION}/${userRecord.uid}`);
  const txResult = await deps.db.runTransaction(async (tx) => {
    const snap = await tx.get(backupDocRef);
    if (!snap.exists) {
      return { ok: false as const };
    }
    const data = snap.data() || {};
    if (data.enabled !== true || !Array.isArray(data.codes)) {
      return { ok: false as const };
    }

    const enrolledFactors = userRecord.multiFactor?.enrolledFactors || [];
    const factorMatchesAuth = enrolledFactors.some((f) => f && f.uid === enrollmentId);
    const factorMatchesDoc =
      typeof data.enrollmentId === "string" && data.enrollmentId === enrollmentId;
    if (!factorMatchesAuth && !factorMatchesDoc) {
      return { ok: false as const };
    }

    const entries = data.codes as HashedBackupCodeEntry[];
    let matchedIndex = -1;
    // Scan every entry without short-circuiting to minimize timing variance.
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const matches =
        entry &&
        typeof entry.salt === "string" &&
        typeof entry.hash === "string" &&
        verifyBackupCodeHash(normalizedCode, entry.salt, entry.hash);
      if (matches && !entry.used && matchedIndex === -1) {
        matchedIndex = i;
      }
    }

    if (matchedIndex === -1) {
      return { ok: false as const };
    }

    const updatedCodes = entries.map((entry, idx) =>
      idx === matchedIndex
        ? {
            ...entry,
            used: true,
            usedAt: nowIso,
            usedByTraceId: traceId
          }
        : entry
    );
    const remainingCodes = updatedCodes.filter((c) => !c.used).length;

    tx.set(
      backupDocRef,
      {
        codes: updatedCodes,
        remainingCount: remainingCodes,
        updatedAt: nowIso
      },
      { merge: true }
    );

    return { ok: true as const, remainingCodes };
  });

  if (!txResult.ok) {
    await Promise.all([
      recordRateFailure(deps.db, ipBucketId, ipAttempts, nowMs),
      recordRateFailure(deps.db, acctBucketId, acctAttempts, nowMs)
    ]);
    await appendAuditLog(deps.db, {
      uid: userRecord.uid,
      emailHash,
      event: "backup_code_failed",
      success: false,
      remainingCodes: null,
      ipHash,
      traceId,
      createdAt: nowIso
    });
    logger.warn("MFA backup code verification failed", {
      action: "mfa.consumeBackupCode",
      userId: userRecord.uid
    });
    throw new HttpsError("permission-denied", "Invalid recovery code.");
  }

  const customToken = await deps.auth.createCustomToken(userRecord.uid, { mfaRecovery: true });

  await appendAuditLog(deps.db, {
    uid: userRecord.uid,
    emailHash,
    event: "backup_code_consumed",
    success: true,
    remainingCodes: txResult.remainingCodes,
    ipHash,
    traceId,
    createdAt: nowIso
  });

  logger.info("MFA backup recovery code consumed", {
    action: "mfa.consumeBackupCode",
    userId: userRecord.uid,
    remainingCodes: txResult.remainingCodes
  });

  return {
    customToken,
    remainingCodes: txResult.remainingCodes
  };
}

function buildRuntimeDeps(request: CallableRequest): MfaRuntimeDeps {
  const db = getFirestore() as unknown as MfaDb;
  const auth = getAuth() as unknown as MfaAuthService;
  return {
    db,
    auth,
    traceId: getTraceId() ?? null,
    ip: extractClientIp(request)
  };
}

function requireCallerUid(request: CallableRequest): string {
  if (!request.auth?.uid) {
    throw new HttpsError("unauthenticated", "Please sign in.");
  }
  return request.auth.uid;
}

export const generateMfaBackupCodes = onCall(
  withCorrelation(
    "generateMfaBackupCodes",
    guardCallable("generateMfaBackupCodes", async (request: CallableRequest) => {
      const uid = requireCallerUid(request);
      const data = (request.data ?? {}) as Record<string, unknown>;
      const enrollmentId =
        typeof data.enrollmentId === "string" && data.enrollmentId.trim()
          ? data.enrollmentId.trim()
          : null;
      const regenerate = data.regenerate === true;
      return generateMfaBackupCodesCore({ uid, enrollmentId, regenerate }, buildRuntimeDeps(request));
    })
  )
);

export const getMfaStatus = onCall(
  withCorrelation("getMfaStatus", async (request: CallableRequest) => {
    const uid = requireCallerUid(request);
    return getMfaStatusCore(uid, buildRuntimeDeps(request));
  })
);

export const revokeMfaBackupCodes = onCall(
  withCorrelation(
    "revokeMfaBackupCodes",
    guardCallable("revokeMfaBackupCodes", async (request: CallableRequest) => {
      const uid = requireCallerUid(request);
      return revokeMfaBackupCodesCore(uid, buildRuntimeDeps(request));
    })
  )
);

export const consumeMfaBackupCode = onCall(
  withCorrelation(
    "consumeMfaBackupCode",
    guardCallable("consumeMfaBackupCode", async (request: CallableRequest) => {
      const data = (request.data ?? {}) as Record<string, unknown>;
      return consumeMfaBackupCodeCore(
        {
          email: data.email,
          backupCode: data.backupCode,
          enrollmentId: data.enrollmentId
        },
        buildRuntimeDeps(request)
      );
    })
  )
);
