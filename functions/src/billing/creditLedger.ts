/**
 * Organization Credit Ledger, Wallet Schema, and Bucketed Usage Aggregation (todo637).
 *
 * Implements:
 *  - Versioned organization wallet schema (`balanceCredits`, `reservedCredits`, `storageBytes`)
 *    stored atomically on `orgs/{orgId}` with expand/contract parsing for legacy documents.
 *  - Immutable per-organization ledger entries (`orgs/{orgId}/creditLedger/{executionKey}`)
 *    with strict idempotency keyed by `executionKey`.
 *  - Dual-track usage accounting:
 *      * Track 0 (`free`): Normal canvas manipulations and local Web Worker math solving (0 credits).
 *      * Track 1 (`direct_ai` / `direct_batch`): Atomic pre-check, reservation, settlement, and
 *        full 0-deduction rollback on failure for AI generation and heavy batch DB operations.
 *      * Track 2 (`bucketed_db`): 60-minute windowed aggregation buckets (`orgUsageBuckets/{bucketId}`)
 *        flushed atomically once per hour to prevent Firestore write-amplification and hot-spotting.
 */

import { Firestore, getFirestore } from "firebase-admin/firestore";
import { getTraceId } from "../utils/logger";

export const CREDIT_LEDGER_SCHEMA_VERSION = 1;
export const ORG_CREDIT_LEDGER_FLAG = "orgCreditLedger";
export const ORG_WALLETS_COLLECTION = "orgs";
export const CREDIT_LEDGER_SUBCOLLECTION = "creditLedger";
export const USAGE_BUCKETS_COLLECTION = "orgUsageBuckets";

/** Fixed 60-minute aggregation window for routine database operations. */
export const USAGE_BUCKET_WINDOW_MS = 60 * 60 * 1000;
export const USAGE_BUCKET_FLUSH_SCHEDULE = "0 * * * *";
export const DEFAULT_FLUSH_BATCH_LIMIT = 100;
export const DEFAULT_LEDGER_LIST_LIMIT = 200;

export type CreditTrack =
  | "free"
  | "direct_ai"
  | "direct_batch"
  | "bucketed_db"
  | "grant"
  | "storage_adjustment";

export type FreeOperationType =
  | "canvasNodeMove"
  | "canvasPanZoom"
  | "canvasLayout"
  | "localMathSolve"
  | "localWorkerSimulation"
  | "parserRepair";

export type DirectAiOperationType =
  | "draftModel"
  | "detectArchetypes"
  | "draftAction"
  | "proposeTensionActions"
  | "refineTension"
  | "modelReview";

export type DirectBatchOperationType =
  | "bulkDatasetIngestion"
  | "monteCarloBatch";

export type RoutineDbOperationType =
  | "routineDbRead"
  | "routineDbWrite"
  | "routineDbDelete"
  | "metadataUpdate";

export type LedgerAdminOperationType =
  | "creditGrant"
  | "storageSync"
  | "routineDbFlush";

export type CreditOperationType =
  | FreeOperationType
  | DirectAiOperationType
  | DirectBatchOperationType
  | RoutineDbOperationType
  | LedgerAdminOperationType;

export type CreditLedgerState = "reserved" | "settled" | "rolled_back";
export type UsageBucketStatus = "open" | "flushed";

/** Authoritative routing table mapping each operation type to its deduction track. */
export const OPERATION_TRACK_MAP: Readonly<Record<CreditOperationType, CreditTrack>> = {
  // Track 0: Completely free operations (0 credits, never touch wallet or buckets)
  canvasNodeMove: "free",
  canvasPanZoom: "free",
  canvasLayout: "free",
  localMathSolve: "free",
  localWorkerSimulation: "free",
  parserRepair: "free",

  // Track 1a: Direct atomic deduction for AI generation Cloud Functions
  draftModel: "direct_ai",
  detectArchetypes: "direct_ai",
  draftAction: "direct_ai",
  proposeTensionActions: "direct_ai",
  refineTension: "direct_ai",
  modelReview: "direct_ai",

  // Track 1b: Direct atomic deduction for heavy batch database operations
  bulkDatasetIngestion: "direct_batch",
  monteCarloBatch: "direct_batch",

  // Track 2: 60-minute bucketed aggregation for routine micro DB operations
  routineDbRead: "bucketed_db",
  routineDbWrite: "bucketed_db",
  routineDbDelete: "bucketed_db",
  metadataUpdate: "bucketed_db",

  // Ledger administrative transitions
  creditGrant: "grant",
  storageSync: "storage_adjustment",
  routineDbFlush: "bucketed_db"
};

/** Default credit schedule per operation (expressed in Longecho Credit units). */
export const DEFAULT_OPERATION_CREDIT_COSTS: Readonly<Record<CreditOperationType, number>> = {
  canvasNodeMove: 0,
  canvasPanZoom: 0,
  canvasLayout: 0,
  localMathSolve: 0,
  localWorkerSimulation: 0,
  parserRepair: 0,

  draftModel: 2.5,
  detectArchetypes: 1.0,
  draftAction: 0.8,
  proposeTensionActions: 0.8,
  refineTension: 0.5,
  modelReview: 1.2,

  bulkDatasetIngestion: 5.0,
  monteCarloBatch: 3.0,

  routineDbRead: 0.0001,
  routineDbWrite: 0.0005,
  routineDbDelete: 0.0002,
  metadataUpdate: 0.0005,

  creditGrant: 0,
  storageSync: 0,
  routineDbFlush: 0
};

export interface RoutineDbUnitRates {
  creditsPerRead: number;
  creditsPerWrite: number;
  creditsPerDelete: number;
}

export const DEFAULT_ROUTINE_DB_UNIT_RATES: Readonly<RoutineDbUnitRates> = {
  creditsPerRead: DEFAULT_OPERATION_CREDIT_COSTS.routineDbRead,
  creditsPerWrite: DEFAULT_OPERATION_CREDIT_COSTS.routineDbWrite,
  creditsPerDelete: DEFAULT_OPERATION_CREDIT_COSTS.routineDbDelete
};

export interface OrgWallet {
  schemaVersion: number;
  orgId: string;
  /** Spendable organization credit balance (never negative). */
  balanceCredits: number;
  /** Credits currently held in-flight for active reservations. */
  reservedCredits: number;
  /** Tracked organization data storage footprint in bytes (never negative). */
  storageBytes: number;
  /** Cumulative credits granted or topped up into this wallet. */
  lifetimeCredited: number;
  /** Cumulative credits finalized/deducted from this wallet. */
  lifetimeDeducted: number;
  /** Timestamp (ms) when the last 60-minute usage bucket flush settled into this wallet. */
  lastBucketFlushAtMs: number | null;
  updatedAtMs: number;
}

export interface CreditLedgerEntry {
  schemaVersion: number;
  executionKey: string;
  orgId: string;
  uid: string | null;
  track: CreditTrack;
  operationType: CreditOperationType;
  state: CreditLedgerState;
  reservedCredits: number;
  settledCredits: number;
  balanceBefore: number;
  balanceAfter: number;
  storageBytesDelta: number;
  bucketId?: string;
  bucketWindowStartMs?: number;
  reason?: string;
  metadata?: Record<string, unknown>;
  traceId: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface OrgUsageBucket {
  schemaVersion: number;
  bucketId: string;
  orgId: string;
  windowStartMs: number;
  windowEndMs: number;
  readCount: number;
  writeCount: number;
  deleteCount: number;
  storageBytesDelta: number;
  status: UsageBucketStatus;
  flushedAtMs: number | null;
  flushedCredits: number;
  unbilledDeficitCredits: number;
  flushExecutionKey: string | null;
  updatedAtMs: number;
}

/** Rounds credit values to 4 decimal places for deterministic arithmetic without floating-point drift. */
export function roundCredits(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1e4) / 1e4;
}

function sanitizeNonNegativeInt(value: unknown, fallback = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.trunc(value));
}

function sanitizeNonNegativeCredits(value: unknown, fallback = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return roundCredits(value);
}

const SAFE_DOC_ID_PATTERN = /^[A-Za-z0-9_\-:.]{1,160}$/;

function assertValidKey(value: string, label: string): string {
  const trimmed = (value || "").trim();
  if (!trimmed || !SAFE_DOC_ID_PATTERN.test(trimmed)) {
    throw new Error(`Invalid ${label}: must be 1-160 path-safe characters.`);
  }
  return trimmed;
}

/** Returns the accounting track for an operation type. */
export function classifyOperationTrack(operationType: CreditOperationType): CreditTrack {
  return OPERATION_TRACK_MAP[operationType];
}

/** True when an operation is guaranteed free (0 credits, e.g., canvas movements & local math worker). */
export function isFreeOperation(operationType: CreditOperationType): boolean {
  return OPERATION_TRACK_MAP[operationType] === "free";
}

/** Resolves the credit cost for an operation; free operations always resolve to 0. */
export function resolveOperationCreditCost(
  operationType: CreditOperationType,
  overrideCredits?: number
): number {
  if (isFreeOperation(operationType)) return 0;
  if (overrideCredits !== undefined) {
    if (typeof overrideCredits !== "number" || !Number.isFinite(overrideCredits) || overrideCredits < 0) {
      throw new Error(`Invalid credit cost override: ${String(overrideCredits)}`);
    }
    return roundCredits(overrideCredits);
  }
  return DEFAULT_OPERATION_CREDIT_COSTS[operationType] ?? 0;
}

/** Floors a timestamp (ms) to the start of its 60-minute UTC aggregation window. */
export function getUsageBucketWindowStartMs(
  timestampMs: number = Date.now(),
  windowMs: number = USAGE_BUCKET_WINDOW_MS
): number {
  if (!Number.isFinite(timestampMs) || timestampMs < 0) {
    throw new Error(`Invalid timestampMs: ${String(timestampMs)}`);
  }
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new Error(`Invalid windowMs: ${String(windowMs)}`);
  }
  return Math.floor(timestampMs / windowMs) * windowMs;
}

/** Builds a deterministic path-safe Firestore document ID for a 60-minute org usage bucket. */
export function buildUsageBucketId(orgId: string, windowStartMs: number): string {
  const cleanOrg = assertValidKey(orgId, "orgId");
  const windowStart = Math.max(0, Math.trunc(windowStartMs));
  return `${cleanOrg}__${windowStart}`;
}

/** Computes total credit cost for aggregated routine database operations in a bucket. */
export function computeBucketCreditCost(
  counts: { readCount: number; writeCount: number; deleteCount: number },
  rates: RoutineDbUnitRates = DEFAULT_ROUTINE_DB_UNIT_RATES
): number {
  const reads = sanitizeNonNegativeInt(counts.readCount, 0);
  const writes = sanitizeNonNegativeInt(counts.writeCount, 0);
  const deletes = sanitizeNonNegativeInt(counts.deleteCount, 0);
  const total =
    reads * Math.max(0, rates.creditsPerRead) +
    writes * Math.max(0, rates.creditsPerWrite) +
    deletes * Math.max(0, rates.creditsPerDelete);
  return roundCredits(total);
}

/** Creates an empty, versioned organization wallet. */
export function createEmptyOrgWallet(orgId: string, nowMs: number = Date.now()): OrgWallet {
  return {
    schemaVersion: CREDIT_LEDGER_SCHEMA_VERSION,
    orgId,
    balanceCredits: 0,
    reservedCredits: 0,
    storageBytes: 0,
    lifetimeCredited: 0,
    lifetimeDeducted: 0,
    lastBucketFlushAtMs: null,
    updatedAtMs: nowMs
  };
}

/**
 * Checks whether an `orgs/{orgId}` document has an initialized wallet schema
 * (either structured `wallet` object or flat `balanceCredits` numeric field).
 */
export function hasInitializedOrgWallet(rawOrgDoc: Record<string, unknown> | null | undefined): boolean {
  if (!rawOrgDoc || typeof rawOrgDoc !== "object") return false;
  if (rawOrgDoc.wallet && typeof rawOrgDoc.wallet === "object") {
    const w = rawOrgDoc.wallet as Record<string, unknown>;
    if (typeof w.balanceCredits === "number" && Number.isFinite(w.balanceCredits)) {
      return true;
    }
  }
  return typeof rawOrgDoc.balanceCredits === "number" && Number.isFinite(rawOrgDoc.balanceCredits);
}

/**
 * Expand/contract parser for `orgs/{orgId}` wallet state.
 * Accepts v1 nested `wallet` objects, legacy flat `balanceCredits`/`storageBytes` fields,
 * and pre-wallet org documents without crashing.
 */
export function parseOrgWallet(
  rawOrgDoc: Record<string, unknown> | null | undefined,
  orgId: string,
  nowMs: number = Date.now()
): OrgWallet {
  if (!rawOrgDoc || typeof rawOrgDoc !== "object") {
    return createEmptyOrgWallet(orgId, nowMs);
  }
  const nested =
    rawOrgDoc.wallet && typeof rawOrgDoc.wallet === "object"
      ? (rawOrgDoc.wallet as Record<string, unknown>)
      : null;

  const balanceCredits = sanitizeNonNegativeCredits(
    nested?.balanceCredits ?? rawOrgDoc.balanceCredits,
    0
  );
  const reservedCredits = sanitizeNonNegativeCredits(nested?.reservedCredits, 0);
  const storageBytes = sanitizeNonNegativeInt(
    nested?.storageBytes ?? rawOrgDoc.storageBytes,
    0
  );
  const lifetimeCredited = sanitizeNonNegativeCredits(nested?.lifetimeCredited, 0);
  const lifetimeDeducted = sanitizeNonNegativeCredits(nested?.lifetimeDeducted, 0);
  const lastBucketFlushAtMs =
    typeof nested?.lastBucketFlushAtMs === "number" && Number.isFinite(nested.lastBucketFlushAtMs)
      ? nested.lastBucketFlushAtMs
      : null;
  const schemaVersion =
    typeof nested?.schemaVersion === "number" &&
    Number.isInteger(nested.schemaVersion) &&
    nested.schemaVersion > 0
      ? nested.schemaVersion
      : CREDIT_LEDGER_SCHEMA_VERSION;
  const updatedAtMs =
    typeof nested?.updatedAtMs === "number" && Number.isFinite(nested.updatedAtMs)
      ? nested.updatedAtMs
      : nowMs;

  return {
    schemaVersion,
    orgId,
    balanceCredits,
    reservedCredits,
    storageBytes,
    lifetimeCredited,
    lifetimeDeducted,
    lastBucketFlushAtMs,
    updatedAtMs
  };
}

/**
 * Serializes wallet fields for atomic merge onto `orgs/{orgId}`.
 * Mirrors `balanceCredits` and `storageBytes` at top level alongside the versioned `wallet` map.
 */
export function serializeWalletOrgPatch(wallet: OrgWallet): Record<string, unknown> {
  return {
    wallet: {
      schemaVersion: wallet.schemaVersion,
      orgId: wallet.orgId,
      balanceCredits: wallet.balanceCredits,
      reservedCredits: wallet.reservedCredits,
      storageBytes: wallet.storageBytes,
      lifetimeCredited: wallet.lifetimeCredited,
      lifetimeDeducted: wallet.lifetimeDeducted,
      lastBucketFlushAtMs: wallet.lastBucketFlushAtMs,
      updatedAtMs: wallet.updatedAtMs
    },
    balanceCredits: wallet.balanceCredits,
    storageBytes: wallet.storageBytes
  };
}

// ---------------------------------------------------------------------------
// Pure State-Transition Planners
// ---------------------------------------------------------------------------

export interface PlanGrantParams {
  orgId: string;
  executionKey: string;
  credits: number;
  uid?: string | null;
  reason?: string;
  metadata?: Record<string, unknown>;
  traceId?: string | null;
  nowMs?: number;
}

export interface PlanGrantResult {
  granted: boolean;
  idempotentReplay: boolean;
  mutated: boolean;
  wallet: OrgWallet;
  entry: CreditLedgerEntry;
}

/** Pure planner for idempotently crediting an organization wallet. */
export function planWalletCreditGrant(
  wallet: OrgWallet,
  existingEntry: CreditLedgerEntry | null | undefined,
  params: PlanGrantParams
): PlanGrantResult {
  const nowMs = params.nowMs ?? Date.now();
  const executionKey = assertValidKey(params.executionKey, "executionKey");
  if (typeof params.credits !== "number" || !Number.isFinite(params.credits) || params.credits < 0) {
    throw new Error(`Invalid grant credits: ${String(params.credits)}`);
  }

  if (existingEntry) {
    return {
      granted: existingEntry.state === "settled",
      idempotentReplay: true,
      mutated: false,
      wallet,
      entry: existingEntry
    };
  }

  const amount = roundCredits(params.credits);
  const balanceBefore = wallet.balanceCredits;
  const balanceAfter = roundCredits(balanceBefore + amount);

  const nextWallet: OrgWallet = {
    ...wallet,
    schemaVersion: CREDIT_LEDGER_SCHEMA_VERSION,
    balanceCredits: balanceAfter,
    lifetimeCredited: roundCredits(wallet.lifetimeCredited + amount),
    updatedAtMs: nowMs
  };

  const entry: CreditLedgerEntry = {
    schemaVersion: CREDIT_LEDGER_SCHEMA_VERSION,
    executionKey,
    orgId: params.orgId,
    uid: params.uid ?? null,
    track: "grant",
    operationType: "creditGrant",
    state: "settled",
    reservedCredits: 0,
    settledCredits: amount,
    balanceBefore,
    balanceAfter,
    storageBytesDelta: 0,
    ...(params.reason ? { reason: params.reason.slice(0, 500) } : {}),
    ...(params.metadata ? { metadata: params.metadata } : {}),
    traceId: params.traceId ?? getTraceId() ?? null,
    createdAtMs: nowMs,
    updatedAtMs: nowMs
  };

  return {
    granted: true,
    idempotentReplay: false,
    mutated: true,
    wallet: nextWallet,
    entry
  };
}

/** Pure planner for updating tracked `storageBytes` (clamped at >= 0). */
export function planWalletStorageUpdate(
  wallet: OrgWallet,
  storageBytesDelta: number,
  nowMs: number = Date.now()
): OrgWallet {
  const delta = Number.isFinite(storageBytesDelta) ? Math.trunc(storageBytesDelta) : 0;
  return {
    ...wallet,
    schemaVersion: CREDIT_LEDGER_SCHEMA_VERSION,
    storageBytes: Math.max(0, wallet.storageBytes + delta),
    updatedAtMs: nowMs
  };
}

export interface PlanCreditReserveParams {
  orgId: string;
  executionKey: string;
  operationType: CreditOperationType;
  requestedCredits: number;
  uid?: string | null;
  metadata?: Record<string, unknown>;
  traceId?: string | null;
  nowMs?: number;
}

export interface PlanCreditReserveResult {
  allowed: boolean;
  idempotentReplay: boolean;
  mutated: boolean;
  reason?: string;
  wallet: OrgWallet;
  entry?: CreditLedgerEntry;
}

/**
 * Pure state-transition planner for atomic credit pre-check and reservation.
 * Enforces `balanceCredits >= requestedCredits`, replay safety per `executionKey`,
 * and zero mutation on free operations or insufficient balance.
 */
export function planCreditReservation(
  wallet: OrgWallet,
  existingEntry: CreditLedgerEntry | null | undefined,
  params: PlanCreditReserveParams
): PlanCreditReserveResult {
  const nowMs = params.nowMs ?? Date.now();
  const executionKey = assertValidKey(params.executionKey, "executionKey");
  if (
    typeof params.requestedCredits !== "number" ||
    !Number.isFinite(params.requestedCredits) ||
    params.requestedCredits < 0
  ) {
    throw new Error(`Invalid requestedCredits: ${String(params.requestedCredits)}`);
  }

  if (existingEntry) {
    if (existingEntry.state === "reserved" || existingEntry.state === "settled") {
      return {
        allowed: true,
        idempotentReplay: true,
        mutated: false,
        wallet,
        entry: existingEntry
      };
    }
    return {
      allowed: false,
      idempotentReplay: true,
      mutated: false,
      reason: "execution-key-already-rolled-back",
      wallet,
      entry: existingEntry
    };
  }

  const track = classifyOperationTrack(params.operationType);
  const requestedCredits = track === "free" ? 0 : roundCredits(params.requestedCredits);

  if (requestedCredits > 0 && wallet.balanceCredits < requestedCredits) {
    return {
      allowed: false,
      idempotentReplay: false,
      mutated: false,
      reason: "insufficient-credits",
      wallet
    };
  }

  const balanceBefore = wallet.balanceCredits;
  const balanceAfter = roundCredits(Math.max(0, balanceBefore - requestedCredits));
  const nextReserved = roundCredits(wallet.reservedCredits + requestedCredits);

  const nextWallet: OrgWallet = {
    ...wallet,
    schemaVersion: CREDIT_LEDGER_SCHEMA_VERSION,
    balanceCredits: balanceAfter,
    reservedCredits: nextReserved,
    updatedAtMs: nowMs
  };

  const entry: CreditLedgerEntry = {
    schemaVersion: CREDIT_LEDGER_SCHEMA_VERSION,
    executionKey,
    orgId: params.orgId,
    uid: params.uid ?? null,
    track,
    operationType: params.operationType,
    state: "reserved",
    reservedCredits: requestedCredits,
    settledCredits: 0,
    balanceBefore,
    balanceAfter,
    storageBytesDelta: 0,
    ...(params.metadata ? { metadata: params.metadata } : {}),
    traceId: params.traceId ?? getTraceId() ?? null,
    createdAtMs: nowMs,
    updatedAtMs: nowMs
  };

  return {
    allowed: true,
    idempotentReplay: false,
    mutated: true,
    wallet: nextWallet,
    entry
  };
}

export interface PlanCreditSettleParams {
  actualCredits: number;
  storageBytesDelta?: number;
  metadata?: Record<string, unknown>;
  nowMs?: number;
}

export interface PlanCreditSettleResult {
  settled: boolean;
  idempotentReplay: boolean;
  mutated: boolean;
  settledCredits: number;
  refundedExcessCredits: number;
  reason?: string;
  wallet: OrgWallet;
  entry?: CreditLedgerEntry;
}

/**
 * Pure state-transition planner settling a `reserved` ledger entry to its exact
 * measured credit cost. Any unused portion of the reservation is returned to
 * `balanceCredits`.
 */
export function planCreditSettlement(
  wallet: OrgWallet,
  existingEntry: CreditLedgerEntry | null | undefined,
  params: PlanCreditSettleParams
): PlanCreditSettleResult {
  const nowMs = params.nowMs ?? Date.now();
  if (!existingEntry) {
    return {
      settled: false,
      idempotentReplay: false,
      mutated: false,
      settledCredits: 0,
      refundedExcessCredits: 0,
      reason: "reservation-not-found",
      wallet
    };
  }
  if (existingEntry.state === "settled") {
    return {
      settled: true,
      idempotentReplay: true,
      mutated: false,
      settledCredits: existingEntry.settledCredits,
      refundedExcessCredits: 0,
      reason: "already-settled",
      wallet,
      entry: existingEntry
    };
  }
  if (existingEntry.state !== "reserved") {
    return {
      settled: false,
      idempotentReplay: false,
      mutated: false,
      settledCredits: 0,
      refundedExcessCredits: 0,
      reason: "invalid-transition",
      wallet,
      entry: existingEntry
    };
  }

  const desiredActual = sanitizeNonNegativeCredits(params.actualCredits, 0);
  const reserved = existingEntry.reservedCredits;
  const releasedReserve = Math.min(wallet.reservedCredits, reserved);
  const nextReserved = roundCredits(Math.max(0, wallet.reservedCredits - releasedReserve));

  let nextBalance: number;
  let actualCharged = desiredActual;
  let refundedExcessCredits = 0;

  if (desiredActual <= reserved) {
    refundedExcessCredits = roundCredits(reserved - desiredActual);
    nextBalance = roundCredits(wallet.balanceCredits + refundedExcessCredits);
  } else {
    const extraNeeded = roundCredits(desiredActual - reserved);
    const extraAvailable = Math.min(wallet.balanceCredits, extraNeeded);
    nextBalance = roundCredits(Math.max(0, wallet.balanceCredits - extraAvailable));
    actualCharged = roundCredits(reserved + extraAvailable);
  }

  const storageBytesDelta = Number.isFinite(params.storageBytesDelta)
    ? Math.trunc(params.storageBytesDelta as number)
    : 0;
  const nextStorageBytes = Math.max(0, wallet.storageBytes + storageBytesDelta);

  const nextWallet: OrgWallet = {
    ...wallet,
    schemaVersion: CREDIT_LEDGER_SCHEMA_VERSION,
    balanceCredits: nextBalance,
    reservedCredits: nextReserved,
    storageBytes: nextStorageBytes,
    lifetimeDeducted: roundCredits(wallet.lifetimeDeducted + actualCharged),
    updatedAtMs: nowMs
  };

  const nextEntry: CreditLedgerEntry = {
    ...existingEntry,
    state: "settled",
    settledCredits: actualCharged,
    balanceAfter: nextBalance,
    storageBytesDelta,
    ...(params.metadata
      ? { metadata: { ...(existingEntry.metadata ?? {}), ...params.metadata } }
      : {}),
    updatedAtMs: nowMs
  };

  return {
    settled: true,
    idempotentReplay: false,
    mutated: true,
    settledCredits: actualCharged,
    refundedExcessCredits,
    wallet: nextWallet,
    entry: nextEntry
  };
}

export interface PlanCreditRollbackParams {
  reason?: string;
  nowMs?: number;
}

export interface PlanCreditRollbackResult {
  rolledBack: boolean;
  idempotentReplay: boolean;
  mutated: boolean;
  restoredCredits: number;
  reason?: string;
  wallet: OrgWallet;
  entry?: CreditLedgerEntry;
}

/**
 * Pure state-transition planner rolling back a `reserved` ledger entry on failure.
 * Guarantees 100% credit restoration (`settledCredits === 0`, `lifetimeDeducted` unchanged).
 */
export function planCreditRollback(
  wallet: OrgWallet,
  existingEntry: CreditLedgerEntry | null | undefined,
  params: PlanCreditRollbackParams = {}
): PlanCreditRollbackResult {
  const nowMs = params.nowMs ?? Date.now();
  if (!existingEntry) {
    return {
      rolledBack: false,
      idempotentReplay: false,
      mutated: false,
      restoredCredits: 0,
      reason: "reservation-not-found",
      wallet
    };
  }
  if (existingEntry.state === "rolled_back") {
    return {
      rolledBack: true,
      idempotentReplay: true,
      mutated: false,
      restoredCredits: 0,
      reason: "already-rolled-back",
      wallet,
      entry: existingEntry
    };
  }
  if (existingEntry.state !== "reserved") {
    return {
      rolledBack: false,
      idempotentReplay: false,
      mutated: false,
      restoredCredits: 0,
      reason: "invalid-transition",
      wallet,
      entry: existingEntry
    };
  }

  const restoreAmount = existingEntry.reservedCredits;
  const releasedReserve = Math.min(wallet.reservedCredits, restoreAmount);
  const nextReserved = roundCredits(Math.max(0, wallet.reservedCredits - releasedReserve));
  const nextBalance = roundCredits(wallet.balanceCredits + restoreAmount);

  const nextWallet: OrgWallet = {
    ...wallet,
    schemaVersion: CREDIT_LEDGER_SCHEMA_VERSION,
    balanceCredits: nextBalance,
    reservedCredits: nextReserved,
    updatedAtMs: nowMs
  };

  const nextEntry: CreditLedgerEntry = {
    ...existingEntry,
    state: "rolled_back",
    settledCredits: 0,
    balanceAfter: nextBalance,
    reason: params.reason ? params.reason.slice(0, 500) : existingEntry.reason,
    updatedAtMs: nowMs
  };

  return {
    rolledBack: true,
    idempotentReplay: false,
    mutated: true,
    restoredCredits: restoreAmount,
    wallet: nextWallet,
    entry: nextEntry
  };
}

// ---------------------------------------------------------------------------
// 60-Minute Bucketed Usage Aggregation Planners (Track 2)
// ---------------------------------------------------------------------------

export interface UsageBucketDelta {
  orgId: string;
  readCount?: number;
  writeCount?: number;
  deleteCount?: number;
  storageBytesDelta?: number;
  timestampMs?: number;
  windowMs?: number;
}

/** Pure planner that accumulates micro DB read/write/delete counts into a 60-minute window bucket. */
export function planBucketAccumulation(
  existingBucket: OrgUsageBucket | null | undefined,
  delta: UsageBucketDelta
): OrgUsageBucket {
  const nowMs = delta.timestampMs ?? Date.now();
  const windowMs = delta.windowMs ?? USAGE_BUCKET_WINDOW_MS;
  const windowStartMs = getUsageBucketWindowStartMs(nowMs, windowMs);
  const windowEndMs = windowStartMs + windowMs;
  const bucketId = buildUsageBucketId(delta.orgId, windowStartMs);

  const base: OrgUsageBucket = existingBucket ?? {
    schemaVersion: CREDIT_LEDGER_SCHEMA_VERSION,
    bucketId,
    orgId: delta.orgId,
    windowStartMs,
    windowEndMs,
    readCount: 0,
    writeCount: 0,
    deleteCount: 0,
    storageBytesDelta: 0,
    status: "open",
    flushedAtMs: null,
    flushedCredits: 0,
    unbilledDeficitCredits: 0,
    flushExecutionKey: null,
    updatedAtMs: nowMs
  };

  const addReads = sanitizeNonNegativeInt(delta.readCount, 0);
  const addWrites = sanitizeNonNegativeInt(delta.writeCount, 0);
  const addDeletes = sanitizeNonNegativeInt(delta.deleteCount, 0);
  const addBytes = Number.isFinite(delta.storageBytesDelta)
    ? Math.trunc(delta.storageBytesDelta as number)
    : 0;

  return {
    ...base,
    schemaVersion: CREDIT_LEDGER_SCHEMA_VERSION,
    readCount: base.readCount + addReads,
    writeCount: base.writeCount + addWrites,
    deleteCount: base.deleteCount + addDeletes,
    storageBytesDelta: base.storageBytesDelta + addBytes,
    updatedAtMs: nowMs
  };
}

export interface PlanBucketFlushParams {
  rates?: RoutineDbUnitRates;
  traceId?: string | null;
  nowMs?: number;
  forceFlush?: boolean;
}

export interface PlanBucketFlushResult {
  flushed: boolean;
  idempotentReplay: boolean;
  mutated: boolean;
  deductedCredits: number;
  unbilledDeficitCredits: number;
  reason?: string;
  wallet: OrgWallet;
  bucket: OrgUsageBucket;
  entry?: CreditLedgerEntry;
}

/**
 * Pure state-transition planner flushing one completed 60-minute usage bucket
 * atomically into an organization's wallet and immutable credit ledger.
 */
export function planBucketFlush(
  wallet: OrgWallet,
  bucket: OrgUsageBucket,
  existingEntry: CreditLedgerEntry | null | undefined,
  params: PlanBucketFlushParams = {}
): PlanBucketFlushResult {
  const nowMs = params.nowMs ?? Date.now();
  const executionKey = `bucket-flush:${bucket.bucketId}`;

  if (bucket.status === "flushed" || existingEntry?.state === "settled") {
    return {
      flushed: true,
      idempotentReplay: true,
      mutated: false,
      deductedCredits: bucket.flushedCredits,
      unbilledDeficitCredits: bucket.unbilledDeficitCredits,
      reason: "already-flushed",
      wallet,
      bucket,
      ...(existingEntry ? { entry: existingEntry } : {})
    };
  }

  if (!params.forceFlush && nowMs < bucket.windowEndMs) {
    return {
      flushed: false,
      idempotentReplay: false,
      mutated: false,
      deductedCredits: 0,
      unbilledDeficitCredits: 0,
      reason: "window-still-open",
      wallet,
      bucket
    };
  }

  const computedCost = computeBucketCreditCost(bucket, params.rates ?? DEFAULT_ROUTINE_DB_UNIT_RATES);
  const balanceBefore = wallet.balanceCredits;
  const actualDeducted = roundCredits(Math.min(balanceBefore, computedCost));
  const unbilledDeficitCredits = roundCredits(Math.max(0, computedCost - actualDeducted));
  const balanceAfter = roundCredits(Math.max(0, balanceBefore - actualDeducted));
  const nextStorageBytes = Math.max(0, wallet.storageBytes + Math.trunc(bucket.storageBytesDelta || 0));

  const nextWallet: OrgWallet = {
    ...wallet,
    schemaVersion: CREDIT_LEDGER_SCHEMA_VERSION,
    balanceCredits: balanceAfter,
    storageBytes: nextStorageBytes,
    lifetimeDeducted: roundCredits(wallet.lifetimeDeducted + actualDeducted),
    lastBucketFlushAtMs: nowMs,
    updatedAtMs: nowMs
  };

  const nextBucket: OrgUsageBucket = {
    ...bucket,
    status: "flushed",
    flushedAtMs: nowMs,
    flushedCredits: actualDeducted,
    unbilledDeficitCredits,
    flushExecutionKey: executionKey,
    updatedAtMs: nowMs
  };

  const entry: CreditLedgerEntry = {
    schemaVersion: CREDIT_LEDGER_SCHEMA_VERSION,
    executionKey,
    orgId: bucket.orgId,
    uid: null,
    track: "bucketed_db",
    operationType: "routineDbFlush",
    state: "settled",
    reservedCredits: 0,
    settledCredits: actualDeducted,
    balanceBefore,
    balanceAfter,
    storageBytesDelta: Math.trunc(bucket.storageBytesDelta || 0),
    bucketId: bucket.bucketId,
    bucketWindowStartMs: bucket.windowStartMs,
    metadata: {
      readCount: bucket.readCount,
      writeCount: bucket.writeCount,
      deleteCount: bucket.deleteCount,
      computedCredits: computedCost,
      unbilledDeficitCredits
    },
    traceId: params.traceId ?? getTraceId() ?? null,
    createdAtMs: nowMs,
    updatedAtMs: nowMs
  };

  return {
    flushed: true,
    idempotentReplay: false,
    mutated: true,
    deductedCredits: actualDeducted,
    unbilledDeficitCredits,
    wallet: nextWallet,
    bucket: nextBucket,
    entry
  };
}

/**
 * Deterministically recomputes expected wallet balances from immutable ledger entries
 * to detect and repair any aggregate drift.
 */
export function reconcileOrgWallet(
  wallet: OrgWallet,
  entries: CreditLedgerEntry[],
  nowMs: number = Date.now()
): { reconciled: OrgWallet; balanceDrift: number; hadDrift: boolean } {
  let lifetimeCredited = 0;
  let lifetimeDeducted = 0;
  let reservedCredits = 0;

  for (const entry of entries) {
    if (entry.track === "grant" && entry.state === "settled") {
      lifetimeCredited += Math.max(0, entry.settledCredits || 0);
    } else if (entry.state === "reserved") {
      reservedCredits += Math.max(0, entry.reservedCredits || 0);
    } else if (entry.state === "settled" && entry.track !== "storage_adjustment") {
      lifetimeDeducted += Math.max(0, entry.settledCredits || 0);
    }
  }

  lifetimeCredited = roundCredits(lifetimeCredited);
  lifetimeDeducted = roundCredits(lifetimeDeducted);
  reservedCredits = roundCredits(reservedCredits);
  const expectedBalance = roundCredits(Math.max(0, lifetimeCredited - lifetimeDeducted - reservedCredits));
  const balanceDrift = roundCredits(wallet.balanceCredits - expectedBalance);
  const hadDrift =
    Math.abs(balanceDrift) > 1e-6 ||
    Math.abs(wallet.reservedCredits - reservedCredits) > 1e-6 ||
    Math.abs(wallet.lifetimeCredited - lifetimeCredited) > 1e-6 ||
    Math.abs(wallet.lifetimeDeducted - lifetimeDeducted) > 1e-6;

  return {
    reconciled: {
      ...wallet,
      balanceCredits: expectedBalance,
      reservedCredits,
      lifetimeCredited,
      lifetimeDeducted,
      updatedAtMs: nowMs
    },
    balanceDrift,
    hadDrift
  };
}

// ---------------------------------------------------------------------------
// Transactional Persistence Port (Firestore + In-Memory)
// ---------------------------------------------------------------------------

export interface OrgCreditStore {
  getWallet(orgId: string): Promise<{ initialized: boolean; wallet: OrgWallet }>;
  grantCredits(params: PlanGrantParams): Promise<PlanGrantResult>;
  updateStorageBytes(orgId: string, storageBytesDelta: number, nowMs?: number): Promise<OrgWallet>;
  reserveCredits(params: PlanCreditReserveParams): Promise<PlanCreditReserveResult>;
  settleCredits(params: {
    orgId: string;
    executionKey: string;
    actualCredits: number;
    storageBytesDelta?: number;
    metadata?: Record<string, unknown>;
    nowMs?: number;
  }): Promise<PlanCreditSettleResult>;
  rollbackCredits(params: {
    orgId: string;
    executionKey: string;
    reason?: string;
    nowMs?: number;
  }): Promise<PlanCreditRollbackResult>;
  recordUsageBucketDelta(delta: UsageBucketDelta): Promise<OrgUsageBucket>;
  getUsageBucket(bucketId: string): Promise<OrgUsageBucket | null>;
  listFlushableBuckets(nowMs: number, limit?: number): Promise<OrgUsageBucket[]>;
  flushUsageBucket(params: {
    bucketId: string;
    rates?: RoutineDbUnitRates;
    traceId?: string | null;
    nowMs?: number;
    forceFlush?: boolean;
  }): Promise<PlanBucketFlushResult | null>;
  listLedgerEntries(orgId: string, limit?: number): Promise<CreditLedgerEntry[]>;
}

function readSnapData(snap: unknown): Record<string, unknown> | null {
  if (!snap || typeof snap !== "object") return null;
  const s = snap as { exists?: boolean; data?: () => unknown };
  if (s.exists === false) return null;
  if (typeof s.data === "function") {
    const d = s.data();
    return d && typeof d === "object" ? (d as Record<string, unknown>) : null;
  }
  return null;
}

/** Firestore transactional implementation of `OrgCreditStore`. */
export function firestoreOrgCreditStore(dbFactory: () => Firestore = getFirestore): OrgCreditStore {
  const orgDocRef = (db: Firestore, orgId: string) =>
    typeof db.doc === "function"
      ? db.doc(`${ORG_WALLETS_COLLECTION}/${orgId}`)
      : db.collection(ORG_WALLETS_COLLECTION).doc(orgId);

  const ledgerEntryRef = (db: Firestore, orgId: string, executionKey: string) =>
    typeof db.doc === "function"
      ? db.doc(`${ORG_WALLETS_COLLECTION}/${orgId}/${CREDIT_LEDGER_SUBCOLLECTION}/${executionKey}`)
      : db
          .collection(ORG_WALLETS_COLLECTION)
          .doc(orgId)
          .collection(CREDIT_LEDGER_SUBCOLLECTION)
          .doc(executionKey);

  const usageBucketRef = (db: Firestore, bucketId: string) =>
    typeof db.doc === "function"
      ? db.doc(`${USAGE_BUCKETS_COLLECTION}/${bucketId}`)
      : db.collection(USAGE_BUCKETS_COLLECTION).doc(bucketId);

  return {
    async getWallet(orgId) {
      const db = dbFactory();
      const snap = await orgDocRef(db, orgId).get();
      const raw = readSnapData(snap);
      return {
        initialized: hasInitializedOrgWallet(raw),
        wallet: parseOrgWallet(raw, orgId)
      };
    },

    async grantCredits(params) {
      const db = dbFactory();
      const orgRef = orgDocRef(db, params.orgId);
      const entryRef = ledgerEntryRef(db, params.orgId, params.executionKey);

      return db.runTransaction(async (tx) => {
        const [orgSnap, entrySnap] = await Promise.all([tx.get(orgRef), tx.get(entryRef)]);
        const wallet = parseOrgWallet(readSnapData(orgSnap), params.orgId, params.nowMs);
        const existingEntry = readSnapData(entrySnap) as CreditLedgerEntry | null;
        const plan = planWalletCreditGrant(wallet, existingEntry, params);
        if (plan.mutated) {
          tx.set(orgRef, serializeWalletOrgPatch(plan.wallet), { merge: true });
          tx.set(entryRef, plan.entry);
        }
        return plan;
      });
    },

    async updateStorageBytes(orgId, storageBytesDelta, nowMs = Date.now()) {
      const db = dbFactory();
      const orgRef = orgDocRef(db, orgId);
      return db.runTransaction(async (tx) => {
        const orgSnap = await tx.get(orgRef);
        const wallet = parseOrgWallet(readSnapData(orgSnap), orgId, nowMs);
        const updated = planWalletStorageUpdate(wallet, storageBytesDelta, nowMs);
        tx.set(orgRef, serializeWalletOrgPatch(updated), { merge: true });
        return updated;
      });
    },

    async reserveCredits(params) {
      const db = dbFactory();
      const orgRef = orgDocRef(db, params.orgId);
      const entryRef = ledgerEntryRef(db, params.orgId, params.executionKey);

      return db.runTransaction(async (tx) => {
        const [orgSnap, entrySnap] = await Promise.all([tx.get(orgRef), tx.get(entryRef)]);
        const wallet = parseOrgWallet(readSnapData(orgSnap), params.orgId, params.nowMs);
        const existingEntry = readSnapData(entrySnap) as CreditLedgerEntry | null;
        const plan = planCreditReservation(wallet, existingEntry, params);
        if (plan.mutated) {
          tx.set(orgRef, serializeWalletOrgPatch(plan.wallet), { merge: true });
          if (plan.entry && plan.allowed) {
            tx.set(entryRef, plan.entry);
          }
        }
        return plan;
      });
    },

    async settleCredits(params) {
      const db = dbFactory();
      const orgRef = orgDocRef(db, params.orgId);
      const entryRef = ledgerEntryRef(db, params.orgId, params.executionKey);

      return db.runTransaction(async (tx) => {
        const [orgSnap, entrySnap] = await Promise.all([tx.get(orgRef), tx.get(entryRef)]);
        const wallet = parseOrgWallet(readSnapData(orgSnap), params.orgId, params.nowMs);
        const existingEntry = readSnapData(entrySnap) as CreditLedgerEntry | null;
        const plan = planCreditSettlement(wallet, existingEntry, params);
        if (plan.mutated) {
          tx.set(orgRef, serializeWalletOrgPatch(plan.wallet), { merge: true });
          if (plan.entry) {
            tx.set(entryRef, plan.entry);
          }
        }
        return plan;
      });
    },

    async rollbackCredits(params) {
      const db = dbFactory();
      const orgRef = orgDocRef(db, params.orgId);
      const entryRef = ledgerEntryRef(db, params.orgId, params.executionKey);

      return db.runTransaction(async (tx) => {
        const [orgSnap, entrySnap] = await Promise.all([tx.get(orgRef), tx.get(entryRef)]);
        const wallet = parseOrgWallet(readSnapData(orgSnap), params.orgId, params.nowMs);
        const existingEntry = readSnapData(entrySnap) as CreditLedgerEntry | null;
        const plan = planCreditRollback(wallet, existingEntry, params);
        if (plan.mutated) {
          tx.set(orgRef, serializeWalletOrgPatch(plan.wallet), { merge: true });
          if (plan.entry) {
            tx.set(entryRef, plan.entry);
          }
        }
        return plan;
      });
    },

    async recordUsageBucketDelta(delta) {
      const db = dbFactory();
      const windowStartMs = getUsageBucketWindowStartMs(
        delta.timestampMs ?? Date.now(),
        delta.windowMs ?? USAGE_BUCKET_WINDOW_MS
      );
      const bucketId = buildUsageBucketId(delta.orgId, windowStartMs);
      const bucketRef = usageBucketRef(db, bucketId);

      return db.runTransaction(async (tx) => {
        const snap = await tx.get(bucketRef);
        const existing = readSnapData(snap) as OrgUsageBucket | null;
        const next = planBucketAccumulation(existing, delta);
        tx.set(bucketRef, next, { merge: true });
        return next;
      });
    },

    async getUsageBucket(bucketId) {
      const db = dbFactory();
      const snap = await usageBucketRef(db, bucketId).get();
      return readSnapData(snap) as OrgUsageBucket | null;
    },

    async listFlushableBuckets(nowMs, limit = DEFAULT_FLUSH_BATCH_LIMIT) {
      const db = dbFactory();
      const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
      const snap = await db
        .collection(USAGE_BUCKETS_COLLECTION)
        .where("status", "==", "open")
        .where("windowEndMs", "<=", nowMs)
        .limit(safeLimit)
        .get();
      return snap.docs.map((d) => d.data() as OrgUsageBucket);
    },

    async flushUsageBucket(params) {
      const db = dbFactory();
      const bucketRef = usageBucketRef(db, params.bucketId);

      return db.runTransaction(async (tx) => {
        const bucketSnap = await tx.get(bucketRef);
        const bucket = readSnapData(bucketSnap) as OrgUsageBucket | null;
        if (!bucket) return null;
        const orgRef = orgDocRef(db, bucket.orgId);
        const entryId = `bucket-flush:${bucket.bucketId}`;
        const entryRef = ledgerEntryRef(db, bucket.orgId, entryId);

        const [orgSnap, entrySnap] = await Promise.all([tx.get(orgRef), tx.get(entryRef)]);
        const wallet = parseOrgWallet(readSnapData(orgSnap), bucket.orgId, params.nowMs);
        const existingEntry = readSnapData(entrySnap) as CreditLedgerEntry | null;
        const plan = planBucketFlush(wallet, bucket, existingEntry, params);
        if (plan.mutated) {
          tx.set(orgRef, serializeWalletOrgPatch(plan.wallet), { merge: true });
          tx.set(bucketRef, plan.bucket, { merge: true });
          if (plan.entry) {
            tx.set(entryRef, plan.entry);
          }
        }
        return plan;
      });
    },

    async listLedgerEntries(orgId, limit = DEFAULT_LEDGER_LIST_LIMIT) {
      const db = dbFactory();
      const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
      const snap = await db
        .collection(ORG_WALLETS_COLLECTION)
        .doc(orgId)
        .collection(CREDIT_LEDGER_SUBCOLLECTION)
        .limit(safeLimit)
        .get();
      return snap.docs.map((d) => d.data() as CreditLedgerEntry);
    }
  };
}

/** Linearizable in-memory implementation of `OrgCreditStore` for deterministic unit & concurrency tests. */
export function inMemoryOrgCreditStore(
  initialWallets: Record<string, Partial<OrgWallet>> = {}
): OrgCreditStore {
  const wallets = new Map<string, OrgWallet>();
  const initializedOrgs = new Set<string>();
  const ledgers = new Map<string, Map<string, CreditLedgerEntry>>();
  const buckets = new Map<string, OrgUsageBucket>();
  const orgLocks = new Map<string, Promise<unknown>>();

  for (const [orgId, partial] of Object.entries(initialWallets)) {
    const base = createEmptyOrgWallet(orgId, partial.updatedAtMs ?? Date.now());
    const merged: OrgWallet = {
      ...base,
      ...partial,
      orgId,
      balanceCredits: sanitizeNonNegativeCredits(partial.balanceCredits, base.balanceCredits),
      reservedCredits: sanitizeNonNegativeCredits(partial.reservedCredits, base.reservedCredits),
      storageBytes: sanitizeNonNegativeInt(partial.storageBytes, base.storageBytes),
      lifetimeCredited: sanitizeNonNegativeCredits(
        partial.lifetimeCredited ?? partial.balanceCredits,
        base.lifetimeCredited
      ),
      lifetimeDeducted: sanitizeNonNegativeCredits(partial.lifetimeDeducted, base.lifetimeDeducted)
    };
    wallets.set(orgId, merged);
    initializedOrgs.add(orgId);
  }

  const runExclusive = <T>(lockKey: string, fn: () => Promise<T> | T): Promise<T> => {
    const prev = orgLocks.get(lockKey) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    orgLocks.set(
      lockKey,
      next.catch(() => undefined)
    );
    return next;
  };

  const getLedgerMap = (orgId: string): Map<string, CreditLedgerEntry> => {
    let map = ledgers.get(orgId);
    if (!map) {
      map = new Map();
      ledgers.set(orgId, map);
    }
    return map;
  };

  const getOrCreateWallet = (orgId: string, nowMs?: number): OrgWallet => {
    return wallets.get(orgId) ?? createEmptyOrgWallet(orgId, nowMs);
  };

  return {
    async getWallet(orgId) {
      const initialized = initializedOrgs.has(orgId);
      const wallet = getOrCreateWallet(orgId);
      return { initialized, wallet: { ...wallet } };
    },

    grantCredits(params) {
      return runExclusive(params.orgId, () => {
        const map = getLedgerMap(params.orgId);
        const wallet = getOrCreateWallet(params.orgId, params.nowMs);
        const existing = map.get(params.executionKey) ?? null;
        const plan = planWalletCreditGrant(wallet, existing, params);
        if (plan.mutated) {
          wallets.set(params.orgId, plan.wallet);
          initializedOrgs.add(params.orgId);
          map.set(params.executionKey, plan.entry);
        }
        return plan;
      });
    },

    updateStorageBytes(orgId, storageBytesDelta, nowMs = Date.now()) {
      return runExclusive(orgId, () => {
        const wallet = getOrCreateWallet(orgId, nowMs);
        const updated = planWalletStorageUpdate(wallet, storageBytesDelta, nowMs);
        wallets.set(orgId, updated);
        initializedOrgs.add(orgId);
        return { ...updated };
      });
    },

    reserveCredits(params) {
      return runExclusive(params.orgId, () => {
        const map = getLedgerMap(params.orgId);
        const wallet = getOrCreateWallet(params.orgId, params.nowMs);
        const existing = map.get(params.executionKey) ?? null;
        const plan = planCreditReservation(wallet, existing, params);
        if (plan.mutated) {
          wallets.set(params.orgId, plan.wallet);
          initializedOrgs.add(params.orgId);
          if (plan.entry && plan.allowed) {
            map.set(params.executionKey, plan.entry);
          }
        }
        return plan;
      });
    },

    settleCredits(params) {
      return runExclusive(params.orgId, () => {
        const map = getLedgerMap(params.orgId);
        const wallet = getOrCreateWallet(params.orgId, params.nowMs);
        const existing = map.get(params.executionKey) ?? null;
        const plan = planCreditSettlement(wallet, existing, params);
        if (plan.mutated) {
          wallets.set(params.orgId, plan.wallet);
          initializedOrgs.add(params.orgId);
          if (plan.entry) {
            map.set(params.executionKey, plan.entry);
          }
        }
        return plan;
      });
    },

    rollbackCredits(params) {
      return runExclusive(params.orgId, () => {
        const map = getLedgerMap(params.orgId);
        const wallet = getOrCreateWallet(params.orgId, params.nowMs);
        const existing = map.get(params.executionKey) ?? null;
        const plan = planCreditRollback(wallet, existing, params);
        if (plan.mutated) {
          wallets.set(params.orgId, plan.wallet);
          initializedOrgs.add(params.orgId);
          if (plan.entry) {
            map.set(params.executionKey, plan.entry);
          }
        }
        return plan;
      });
    },

    recordUsageBucketDelta(delta) {
      const windowStartMs = getUsageBucketWindowStartMs(
        delta.timestampMs ?? Date.now(),
        delta.windowMs ?? USAGE_BUCKET_WINDOW_MS
      );
      const bucketId = buildUsageBucketId(delta.orgId, windowStartMs);
      return runExclusive(`bucket:${bucketId}`, () => {
        const existing = buckets.get(bucketId) ?? null;
        const next = planBucketAccumulation(existing, delta);
        buckets.set(bucketId, next);
        return { ...next };
      });
    },

    async getUsageBucket(bucketId) {
      const b = buckets.get(bucketId);
      return b ? { ...b } : null;
    },

    async listFlushableBuckets(nowMs, limit = DEFAULT_FLUSH_BATCH_LIMIT) {
      const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
      const result: OrgUsageBucket[] = [];
      for (const b of buckets.values()) {
        if (b.status === "open" && b.windowEndMs <= nowMs) {
          result.push({ ...b });
          if (result.length >= safeLimit) break;
        }
      }
      return result;
    },

    flushUsageBucket(params) {
      const bucket = buckets.get(params.bucketId);
      if (!bucket) return Promise.resolve(null);
      return runExclusive(bucket.orgId, () => {
        const latestBucket = buckets.get(params.bucketId);
        if (!latestBucket) return null;
        const map = getLedgerMap(latestBucket.orgId);
        const wallet = getOrCreateWallet(latestBucket.orgId, params.nowMs);
        const entryId = `bucket-flush:${latestBucket.bucketId}`;
        const existingEntry = map.get(entryId) ?? null;
        const plan = planBucketFlush(wallet, latestBucket, existingEntry, params);
        if (plan.mutated) {
          wallets.set(latestBucket.orgId, plan.wallet);
          initializedOrgs.add(latestBucket.orgId);
          buckets.set(params.bucketId, plan.bucket);
          if (plan.entry) {
            map.set(entryId, plan.entry);
          }
        }
        return plan;
      });
    },

    async listLedgerEntries(orgId, limit = DEFAULT_LEDGER_LIST_LIMIT) {
      const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
      const map = ledgers.get(orgId);
      if (!map) return [];
      return Array.from(map.values())
        .slice(0, safeLimit)
        .map((e) => ({ ...e }));
    }
  };
}
