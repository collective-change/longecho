/**
 * Dual-Track Credit Deduction Hooks & 60-Minute Usage Bucket Flush (todo637).
 *
 * Track 0 (Free):
 *   Canvas manipulations and local Web Worker math solving always short-circuit
 *   with 0 credits deducted and zero Firestore wallet/bucket writes.
 *
 * Track 1 (Direct Atomic Deduction):
 *   - AI generation actions (`draftModel`, `detectArchetypes`, `draftAction`,
 *     `refineTension`, `proposeTensionActions`) reserve credits atomically before
 *     calling the AI provider, settle on success, and atomically roll back to 0
 *     credits deducted on any failure (5xx, timeout, validation error, etc.).
 *   - Heavy batch database operations (`bulkDatasetIngestion`, `monteCarloBatch`)
 *     deduct credits and update `storageBytes` atomically in a single transaction.
 *
 * Track 2 (60-Minute Bucketed Aggregation Flush):
 *   Routine micro read/write/delete operations accumulate in 60-minute window
 *   buckets (`orgUsageBuckets/{orgId}__{windowStartMs}`) and are flushed to
 *   organization wallets every 60 minutes via `flushOrgUsageBuckets`, eliminating
 *   write-amplification and hot-spot contention on `orgs/{orgId}`.
 */

import { randomUUID } from "node:crypto";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { getFirestore } from "firebase-admin/firestore";
import {
  buildUsageBucketId,
  classifyOperationTrack,
  CreditOperationType,
  CreditTrack,
  DEFAULT_FLUSH_BATCH_LIMIT,
  DEFAULT_ROUTINE_DB_UNIT_RATES,
  DirectAiOperationType,
  DirectBatchOperationType,
  firestoreOrgCreditStore,
  getUsageBucketWindowStartMs,
  isFreeOperation,
  ORG_CREDIT_LEDGER_FLAG,
  OrgCreditStore,
  OrgUsageBucket,
  OrgWallet,
  resolveOperationCreditCost,
  roundCredits,
  RoutineDbOperationType,
  RoutineDbUnitRates,
  USAGE_BUCKET_FLUSH_SCHEDULE,
  USAGE_BUCKET_WINDOW_MS
} from "./creditLedger";
import { withRetry, RetryOptions } from "../retry";
import { isFeatureEnabled } from "../utils/featureFlags";
import { getTraceId, logger, runWithContext, withCorrelation } from "../utils/logger";
import { resolveOrgRole } from "../rbac";

export interface DeductionHookOutcome {
  track: CreditTrack;
  operationType: CreditOperationType;
  executionKey: string | null;
  reservedCredits: number;
  creditsDeducted: number;
  balanceAfter: number | null;
  storageBytesAfter: number | null;
  rolledBack: boolean;
  bypassed: boolean;
  bypassReason?: string;
  idempotentReplay: boolean;
}

export interface DirectDeductionOptions<T> {
  orgId: string;
  uid?: string | null;
  operationType: DirectAiOperationType | DirectBatchOperationType | CreditOperationType;
  /** Optional deterministic idempotency key; auto-generated when omitted. */
  executionKey?: string;
  /** Credits to reserve before running work. Defaults to `DEFAULT_OPERATION_CREDIT_COSTS[operationType]`. */
  reserveCredits?: number;
  /** Optional function returning final settled credits from work result (defaults to `reserveCredits`). */
  settleCredits?: (result: T) => number;
  /** Optional storage footprint delta in bytes applied atomically upon settlement. */
  storageBytesDelta?: number | ((result: T) => number);
  /** Optional metadata stored on the immutable credit ledger entry. */
  metadata?: Record<string, unknown>;
  /**
   * When false (default during expand-phase rollout), legacy org documents without
   * an initialized wallet pass through without blocking. When true, an uninitialized
   * wallet is treated as 0 credits and rejected if `reserveCredits > 0`.
   */
  requireInitializedWallet?: boolean;
  /** Injectable store (defaults to `firestoreOrgCreditStore()`). */
  store?: OrgCreditStore;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** Injectable retry options for settlement/rollback persistence resilience. */
  retryOptions?: RetryOptions;
  /** Optional callback invoked if compensating rollback fails after retries. */
  onRollbackError?: (error: unknown) => void;
}

export interface DirectDeductionContext {
  executionKey: string | null;
  reservedCredits: number;
  wallet: OrgWallet | null;
}

export interface DirectDeductionResult<T> {
  result: T;
  deduction: DeductionHookOutcome;
}

const DEFAULT_PERSISTENCE_RETRY: RetryOptions = {
  maxAttempts: 3,
  baseDelayMs: 100,
  maxDelayMs: 1000
};

/**
 * Shared atomic pre-check, reservation, settlement, and zero-deduction rollback wrapper.
 */
async function executeAtomicWalletDeduction<T>(
  options: DirectDeductionOptions<T>,
  work: (ctx: DirectDeductionContext) => Promise<T>
): Promise<DirectDeductionResult<T>> {
  const { orgId, operationType } = options;
  const uid = options.uid ?? null;
  const track = classifyOperationTrack(operationType);

  // Track 0 invariant: canvas manipulations, local math worker solves, and parser repairs are always free.
  if (isFreeOperation(operationType)) {
    const result = await work({ executionKey: null, reservedCredits: 0, wallet: null });
    return {
      result,
      deduction: {
        track: "free",
        operationType,
        executionKey: null,
        reservedCredits: 0,
        creditsDeducted: 0,
        balanceAfter: null,
        storageBytesAfter: null,
        rolledBack: false,
        bypassed: true,
        bypassReason: "free-operation",
        idempotentReplay: false
      }
    };
  }

  // Safe rollout invariant: feature flag gate.
  if (!isFeatureEnabled(ORG_CREDIT_LEDGER_FLAG, { orgId, userId: uid ?? undefined }, true)) {
    const result = await work({ executionKey: null, reservedCredits: 0, wallet: null });
    return {
      result,
      deduction: {
        track,
        operationType,
        executionKey: null,
        reservedCredits: 0,
        creditsDeducted: 0,
        balanceAfter: null,
        storageBytesAfter: null,
        rolledBack: false,
        bypassed: true,
        bypassReason: "feature-disabled",
        idempotentReplay: false
      }
    };
  }

  const store = options.store ?? firestoreOrgCreditStore();
  const now = options.now ?? Date.now;
  const retryCfg: RetryOptions = { ...DEFAULT_PERSISTENCE_RETRY, ...options.retryOptions };

  // Expand/contract safety: allow pre-wallet legacy org docs to pass through unless strict mode is requested.
  if (!options.requireInitializedWallet) {
    const walletStatus = await store.getWallet(orgId);
    if (!walletStatus.initialized) {
      const result = await work({ executionKey: null, reservedCredits: 0, wallet: walletStatus.wallet });
      return {
        result,
        deduction: {
          track,
          operationType,
          executionKey: null,
          reservedCredits: 0,
          creditsDeducted: 0,
          balanceAfter: walletStatus.wallet.balanceCredits,
          storageBytesAfter: walletStatus.wallet.storageBytes,
          rolledBack: false,
          bypassed: true,
          bypassReason: "wallet-not-initialized",
          idempotentReplay: false
        }
      };
    }
  }

  const reserveCredits = resolveOperationCreditCost(operationType, options.reserveCredits);
  if (reserveCredits <= 0) {
    const walletStatus = await store.getWallet(orgId);
    const result = await work({ executionKey: null, reservedCredits: 0, wallet: walletStatus.wallet });
    return {
      result,
      deduction: {
        track,
        operationType,
        executionKey: null,
        reservedCredits: 0,
        creditsDeducted: 0,
        balanceAfter: walletStatus.wallet.balanceCredits,
        storageBytesAfter: walletStatus.wallet.storageBytes,
        rolledBack: false,
        bypassed: true,
        bypassReason: "zero-credit-cost",
        idempotentReplay: false
      }
    };
  }

  const executionKey = options.executionKey?.trim() || `${track}:${operationType}:${randomUUID()}`;
  const traceId = getTraceId() ?? null;

  // 1. Atomic pre-check & reservation BEFORE executing AI/batch work.
  const reservation = await store.reserveCredits({
    orgId,
    executionKey,
    operationType,
    requestedCredits: reserveCredits,
    uid,
    metadata: options.metadata,
    traceId,
    nowMs: now()
  });

  if (!reservation.allowed) {
    logger.warn("Organization credit pre-check rejected operation", {
      action: "creditLedger.reserve",
      orgId,
      userId: uid ?? undefined,
      operationType,
      executionKey,
      reason: reservation.reason,
      balanceCredits: reservation.wallet.balanceCredits,
      requiredCredits: reserveCredits
    });
    throw new HttpsError(
      "resource-exhausted",
      "Insufficient organization credits to perform this operation.",
      {
        reason: reservation.reason || "insufficient-credits",
        orgId,
        operationType,
        balanceCredits: reservation.wallet.balanceCredits,
        requiredCredits: reserveCredits
      }
    );
  }

  // 2. Execute protected work; settle atomically on success or roll back to 0 on ANY error.
  try {
    const result = await work({
      executionKey,
      reservedCredits: reserveCredits,
      wallet: reservation.wallet
    });

    const rawActual = options.settleCredits ? options.settleCredits(result) : reserveCredits;
    const actualCredits = resolveOperationCreditCost(operationType, rawActual);
    const storageBytesDelta =
      typeof options.storageBytesDelta === "function"
        ? options.storageBytesDelta(result)
        : options.storageBytesDelta ?? 0;

    const settled = await withRetry(
      () =>
        store.settleCredits({
          orgId,
          executionKey,
          actualCredits,
          storageBytesDelta,
          nowMs: now()
        }),
      retryCfg
    );

    logger.info("Organization credit deduction settled", {
      action: "creditLedger.settle",
      orgId,
      userId: uid ?? undefined,
      operationType,
      track,
      executionKey,
      reservedCredits: reserveCredits,
      settledCredits: settled.settledCredits,
      balanceAfter: settled.wallet.balanceCredits,
      storageBytes: settled.wallet.storageBytes
    });

    return {
      result,
      deduction: {
        track,
        operationType,
        executionKey,
        reservedCredits: reserveCredits,
        creditsDeducted: settled.settledCredits,
        balanceAfter: settled.wallet.balanceCredits,
        storageBytesAfter: settled.wallet.storageBytes,
        rolledBack: false,
        bypassed: false,
        idempotentReplay: reservation.idempotentReplay || settled.idempotentReplay
      }
    };
  } catch (workError) {
    const failureReason = workError instanceof Error ? workError.message : String(workError);
    try {
      const rollback = await withRetry(
        () =>
          store.rollbackCredits({
            orgId,
            executionKey,
            reason: failureReason,
            nowMs: now()
          }),
        retryCfg
      );

      logger.warn("Organization credit reservation rolled back after operation failure", {
        action: "creditLedger.rollback",
        orgId,
        userId: uid ?? undefined,
        operationType,
        track,
        executionKey,
        restoredCredits: rollback.restoredCredits,
        balanceAfter: rollback.wallet.balanceCredits,
        failureReason: failureReason.slice(0, 200)
      });
    } catch (rollbackError) {
      logger.error(
        "Failed to roll back organization credit reservation after operation failure",
        {
          action: "creditLedger.rollback",
          orgId,
          userId: uid ?? undefined,
          operationType,
          executionKey
        },
        rollbackError
      );
      options.onRollbackError?.(rollbackError);
    }

    throw workError;
  }
}

/**
 * Track 1a hook: Direct atomic credit pre-check, deduction, and failure rollback
 * for AI generation Cloud Functions (`draftModel`, `detectArchetypes`, `draftAction`,
 * `refineTension`, `proposeTensionActions`).
 */
export async function withDirectAiCreditDeduction<T>(
  options: DirectDeductionOptions<T>,
  work: (ctx: DirectDeductionContext) => Promise<T>
): Promise<DirectDeductionResult<T>> {
  return executeAtomicWalletDeduction(options, work);
}

/**
 * Track 1b hook: Direct atomic credit deduction and `storageBytes` tracking for
 * heavy batch database operations (`bulkDatasetIngestion`, `monteCarloBatch`).
 */
export async function withBatchDbCreditDeduction<T>(
  options: DirectDeductionOptions<T> & { operationType: DirectBatchOperationType },
  work: (ctx: DirectDeductionContext) => Promise<T>
): Promise<DirectDeductionResult<T>> {
  return executeAtomicWalletDeduction(options, work);
}

// ---------------------------------------------------------------------------
// Track 2: 60-Minute Bucketed Aggregation Buffer & Flush Scheduler
// ---------------------------------------------------------------------------

export interface RecordRoutineDbOpParams {
  orgId: string;
  operationType: RoutineDbOperationType | CreditOperationType;
  count?: number;
  storageBytesDelta?: number;
  timestampMs?: number;
}

interface BufferedBucketEntry {
  orgId: string;
  windowStartMs: number;
  readCount: number;
  writeCount: number;
  deleteCount: number;
  storageBytesDelta: number;
  lastTimestampMs: number;
}

/**
 * In-memory 60-minute window coalescer for frequent routine database operations.
 *
 * Accumulates high-frequency micro reads/writes per `(orgId, hourWindow)` and
 * writes aggregated deltas into `orgUsageBuckets/{orgId}__{windowStartMs}` so
 * `orgs/{orgId}` is never hot-spotted by routine CRUD operations.
 */
export class RoutineDbUsageBuffer {
  private readonly pending = new Map<string, BufferedBucketEntry>();
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(options: { windowMs?: number; now?: () => number } = {}) {
    this.windowMs = options.windowMs ?? USAGE_BUCKET_WINDOW_MS;
    this.now = options.now ?? Date.now;
  }

  /**
   * Records a routine micro database operation into the current 60-minute window buffer.
   * Free operations (e.g. canvas node movements, local math solves) are ignored with 0 cost.
   */
  record(params: RecordRoutineDbOpParams): { recorded: boolean; bucketId: string | null } {
    if (isFreeOperation(params.operationType)) {
      return { recorded: false, bucketId: null };
    }
    const track = classifyOperationTrack(params.operationType);
    if (track !== "bucketed_db") {
      throw new Error(
        `Operation ${params.operationType} belongs to track '${track}', not 'bucketed_db'.`
      );
    }

    const ts = params.timestampMs ?? this.now();
    const windowStartMs = getUsageBucketWindowStartMs(ts, this.windowMs);
    const bucketId = buildUsageBucketId(params.orgId, windowStartMs);
    const count =
      typeof params.count === "number" && Number.isFinite(params.count)
        ? Math.max(0, Math.trunc(params.count))
        : 1;
    const bytesDelta =
      typeof params.storageBytesDelta === "number" && Number.isFinite(params.storageBytesDelta)
        ? Math.trunc(params.storageBytesDelta)
        : 0;

    if (count === 0 && bytesDelta === 0) {
      return { recorded: false, bucketId };
    }

    let entry = this.pending.get(bucketId);
    if (!entry) {
      entry = {
        orgId: params.orgId,
        windowStartMs,
        readCount: 0,
        writeCount: 0,
        deleteCount: 0,
        storageBytesDelta: 0,
        lastTimestampMs: ts
      };
      this.pending.set(bucketId, entry);
    }

    if (params.operationType === "routineDbRead") {
      entry.readCount += count;
    } else if (params.operationType === "routineDbDelete") {
      entry.deleteCount += count;
    } else {
      // routineDbWrite, metadataUpdate
      entry.writeCount += count;
    }
    entry.storageBytesDelta += bytesDelta;
    entry.lastTimestampMs = Math.max(entry.lastTimestampMs, ts);

    return { recorded: true, bucketId };
  }

  /** Number of distinct `(orgId, 60-minute window)` buckets currently buffered in memory. */
  get pendingBucketCount(): number {
    return this.pending.size;
  }

  /** Returns a read-only snapshot of buffered entries for inspection/testing. */
  peekPending(): BufferedBucketEntry[] {
    return Array.from(this.pending.values()).map((e) => ({ ...e }));
  }

  /**
   * Flushes buffered counts into persistent `orgUsageBuckets` documents (NOT org wallets).
   * Org wallets are only touched once per 60 minutes by `flushCompletedUsageBuckets`.
   */
  async flushToBuckets(store: OrgCreditStore): Promise<OrgUsageBucket[]> {
    if (this.pending.size === 0) return [];
    const entries = Array.from(this.pending.entries());
    this.pending.clear();

    const persisted: OrgUsageBucket[] = [];
    for (const [bucketId, entry] of entries) {
      try {
        const bucket = await store.recordUsageBucketDelta({
          orgId: entry.orgId,
          readCount: entry.readCount,
          writeCount: entry.writeCount,
          deleteCount: entry.deleteCount,
          storageBytesDelta: entry.storageBytesDelta,
          timestampMs: entry.windowStartMs,
          windowMs: this.windowMs
        });
        persisted.push(bucket);
      } catch (err) {
        // Re-enqueue failed delta so no usage counts are silently lost on transient error.
        const existing = this.pending.get(bucketId);
        if (existing) {
          existing.readCount += entry.readCount;
          existing.writeCount += entry.writeCount;
          existing.deleteCount += entry.deleteCount;
          existing.storageBytesDelta += entry.storageBytesDelta;
        } else {
          this.pending.set(bucketId, entry);
        }
        logger.warn(
          "Failed to persist routine usage bucket delta; re-queued in memory",
          { action: "creditLedger.bufferFlush", orgId: entry.orgId, bucketId },
          err
        );
      }
    }
    return persisted;
  }
}

export interface FlushUsageBucketsOptions {
  nowMs?: number;
  batchLimit?: number;
  rates?: RoutineDbUnitRates;
  forceFlushBucketIds?: string[];
}

export interface FlushUsageBucketsSummary {
  scanned: number;
  flushed: number;
  idempotentReplays: number;
  skipped: number;
  failed: number;
  totalCreditsDeducted: number;
  totalUnbilledDeficitCredits: number;
  flushedBucketIds: string[];
}

/**
 * Flushes all completed 60-minute usage buckets (`windowEndMs <= nowMs`) atomically
 * into their respective organization wallets and immutable credit ledgers.
 */
export async function flushCompletedUsageBuckets(
  store: OrgCreditStore,
  options: FlushUsageBucketsOptions = {}
): Promise<FlushUsageBucketsSummary> {
  const nowMs = options.nowMs ?? Date.now();
  const batchLimit = options.batchLimit ?? DEFAULT_FLUSH_BATCH_LIMIT;
  const rates = options.rates ?? DEFAULT_ROUTINE_DB_UNIT_RATES;
  const traceId = getTraceId() ?? null;

  const bucketIdsToFlush: Array<{ bucketId: string; forceFlush: boolean }> = [];
  if (options.forceFlushBucketIds && options.forceFlushBucketIds.length > 0) {
    for (const id of options.forceFlushBucketIds) {
      bucketIdsToFlush.push({ bucketId: id, forceFlush: true });
    }
  } else {
    const eligible = await store.listFlushableBuckets(nowMs, batchLimit);
    for (const b of eligible) {
      bucketIdsToFlush.push({ bucketId: b.bucketId, forceFlush: false });
    }
  }

  const summary: FlushUsageBucketsSummary = {
    scanned: bucketIdsToFlush.length,
    flushed: 0,
    idempotentReplays: 0,
    skipped: 0,
    failed: 0,
    totalCreditsDeducted: 0,
    totalUnbilledDeficitCredits: 0,
    flushedBucketIds: []
  };

  for (const item of bucketIdsToFlush) {
    try {
      const res = await store.flushUsageBucket({
        bucketId: item.bucketId,
        rates,
        traceId,
        nowMs,
        forceFlush: item.forceFlush
      });
      if (!res) {
        summary.skipped += 1;
        continue;
      }
      if (!res.flushed) {
        summary.skipped += 1;
        continue;
      }
      if (res.idempotentReplay) {
        summary.idempotentReplays += 1;
        continue;
      }
      summary.flushed += 1;
      summary.totalCreditsDeducted = roundCredits(
        summary.totalCreditsDeducted + res.deductedCredits
      );
      summary.totalUnbilledDeficitCredits = roundCredits(
        summary.totalUnbilledDeficitCredits + res.unbilledDeficitCredits
      );
      summary.flushedBucketIds.push(item.bucketId);
    } catch (err) {
      summary.failed += 1;
      logger.error(
        "Failed to flush 60-minute usage bucket",
        { action: "flushOrgUsageBuckets", bucketId: item.bucketId },
        err
      );
    }
  }

  logger.info("Completed 60-minute usage bucket flush cycle", {
    action: "flushOrgUsageBuckets",
    scanned: summary.scanned,
    flushed: summary.flushed,
    idempotentReplays: summary.idempotentReplays,
    skipped: summary.skipped,
    failed: summary.failed,
    totalCreditsDeducted: summary.totalCreditsDeducted
  });

  return summary;
}

/**
 * Scheduled Cloud Function: runs every 60 minutes (top of each UTC hour) to
 * flush completed routine database usage buckets into organization wallets.
 */
export const flushOrgUsageBuckets = onSchedule(
  {
    schedule: USAGE_BUCKET_FLUSH_SCHEDULE,
    timeZone: "UTC",
    timeoutSeconds: 300,
    memory: "256MiB"
  },
  async () => {
    await runWithContext({ action: "flushOrgUsageBuckets" }, async () => {
      if (!isFeatureEnabled(ORG_CREDIT_LEDGER_FLAG, {}, true)) {
        logger.info("Skipped usage bucket flush because orgCreditLedger flag is disabled");
        return;
      }
      await flushCompletedUsageBuckets(firestoreOrgCreditStore());
    });
  }
);

/**
 * Authenticated callable returning an organization's current credit wallet state
 * (`balanceCredits`, `reservedCredits`, `storageBytes`, `schemaVersion`).
 */
export const getOrgWalletStatus = onCall(
  withCorrelation("getOrgWalletStatus", async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Please sign in.");
    }
    const uid = request.auth.uid;
    const { orgId } = (request.data || {}) as { orgId?: unknown };
    if (typeof orgId !== "string" || !orgId.trim()) {
      throw new HttpsError("invalid-argument", "orgId is required.");
    }

    const db = getFirestore();
    const orgSnap = await db.doc(`orgs/${orgId}`).get();
    if (!orgSnap.exists) {
      throw new HttpsError("not-found", "Organization not found.");
    }

    const role = resolveOrgRole(orgSnap.data() ?? null, uid);
    if (!role) {
      throw new HttpsError("permission-denied", "Only organization members can view wallet status.");
    }

    const store = firestoreOrgCreditStore(() => db);
    const { initialized, wallet } = await store.getWallet(orgId);
    return {
      initialized,
      wallet
    };
  })
);
