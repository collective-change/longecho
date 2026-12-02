/**
 * Sliding-Window Token Bucket Rate Limiter for Public API Endpoints (todo567).
 *
 * Combines a continuous-refill token bucket (bounding short bursts via
 * `burstCapacity`) with a sub-bucketed sliding window (bounding total
 * consumption over `windowMs` without the 2x fixed-window boundary burst).
 *
 * State-machine & reconciliation invariants:
 * - Pure transition function `evaluateSlidingWindowTokenBucket` never mutates
 *   inputs and guarantees:
 *     1. `0 <= state.tokens <= policy.burstCapacity`
 *     2. `0 <= windowUsed <= policy.maxTokens` (for allowed transitions)
 *     3. `state.slots.length <= policy.bucketCount` (bounded document size)
 *     4. Monotonic `lastRefillMs` under clock regression (`nowMs < lastRefillMs`)
 *     5. Guaranteed progress: advancing clock by `retryAfterMs` makes the
 *        same request succeed (provided `cost <= burstCapacity && cost <= maxTokens`)
 * - Multi-dimensional checks (e.g. IP + modelId or IP + hashed share token)
 *   commit atomically: if any dimension rejects, ZERO dimensions are debited
 *   and ZERO Firestore writes are issued (preventing write amplification).
 * - Client identifiers (IPs, share tokens, model IDs) are keyed via
 *   domain-separated SHA-256 digests (`hashRateLimitKey`) and never stored
 *   or logged in plaintext.
 */

import { createHash } from "node:crypto";
import { CallableRequest, HttpsError, Request, Response } from "firebase-functions/v2/https";
import { Firestore, getFirestore, Timestamp } from "firebase-admin/firestore";
import { CircuitBreaker } from "../utils/circuitBreaker";
import { isFeatureEnabled } from "../utils/featureFlags";
import { getTraceId, logger } from "../utils/logger";

export const RATE_LIMIT_COLLECTION = "apiRateLimits";
export const RATE_LIMIT_SCHEMA_VERSION = 1;
export const RATE_LIMIT_FEATURE_FLAG = "publicApiRateLimit";
export const DEFAULT_SUB_BUCKET_COUNT = 12;
export const MAX_SUB_BUCKET_COUNT = 60;
export const DEFAULT_LOCAL_FALLBACK_MAX_KEYS = 4096;
export const DEFAULT_STORE_TIMEOUT_MS = 2500;

const EPSILON = 1e-9;
const HASH_DOMAIN_PREFIX = "longecho:ratelimit:v1:";

export interface SubBucketEntry {
  slot: number;
  cost: number;
}

export interface RateLimitPolicy {
  name: string;
  /** Maximum total cost allowed across a full sliding window (`windowMs`). */
  maxTokens: number;
  /** Sliding window duration in milliseconds. */
  windowMs: number;
  /** Maximum instantaneous burst capacity (defaults to `maxTokens`, capped at `maxTokens`). */
  burstCapacity?: number;
  /** Number of sub-buckets dividing `windowMs` (1..60, defaults to 12). */
  bucketCount?: number;
}

export interface NormalizedRateLimitPolicy {
  name: string;
  maxTokens: number;
  windowMs: number;
  burstCapacity: number;
  bucketCount: number;
  refillRatePerMs: number;
}

export interface RateLimitBucketState {
  schemaVersion: 1;
  tokens: number;
  lastRefillMs: number;
  slots: SubBucketEntry[];
  totalAllowed: number;
}

export type RateLimitBucketPhase = "HEALTHY" | "THROTTLED";

export type RateLimitReason =
  | "allowed"
  | "token_bucket_exhausted"
  | "sliding_window_exhausted"
  | "cost_exceeds_capacity";

export interface RateLimitDecision {
  allowed: boolean;
  phase: RateLimitBucketPhase;
  reason: RateLimitReason;
  limit: number;
  remaining: number;
  burstRemaining: number;
  windowRemaining: number;
  windowUsed: number;
  retryAfterMs: number;
  resetAtMs: number;
  nextState: RateLimitBucketState;
}

export interface RateLimitDimensionCheck {
  bucketId: string;
  dimension: string;
  policy: NormalizedRateLimitPolicy;
  cost: number;
}

export interface MultiDimensionDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterMs: number;
  resetAtMs: number;
  limitingDimension: string | null;
  reason: RateLimitReason;
  dimensions: Record<string, RateLimitDecision>;
}

export interface RateLimitStore {
  evaluateAndConsume(
    checks: RateLimitDimensionCheck[],
    nowMs: number
  ): Promise<MultiDimensionDecision>;
}

export interface RateLimitDimensionConfig<Req> {
  name: string;
  policy: RateLimitPolicy | NormalizedRateLimitPolicy;
  key: (request: Req) => string | null | undefined;
  cost?: number | ((request: Req) => number);
}

export interface RateLimitOptions<Req> {
  endpoint: string;
  policy: RateLimitPolicy | NormalizedRateLimitPolicy;
  dimensions?: RateLimitDimensionConfig<Req>[];
  cost?: number | ((request: Req) => number);
  store?: RateLimitStore;
  fallbackStore?: InMemoryRateLimitStore;
  circuitBreaker?: CircuitBreaker;
  onStoreError?: "local-fallback" | "fail-closed" | "fail-open";
  now?: () => number;
  featureFlag?: string | null;
}

export interface EnforceRateLimitResult {
  bypassed: boolean;
  decision: MultiDimensionDecision | null;
}

export const RATE_LIMIT_POLICIES = {
  publicDossier: {
    ip: {
      name: "public_dossier_ip",
      maxTokens: 60,
      burstCapacity: 20,
      windowMs: 60_000
    } satisfies RateLimitPolicy,
    target: {
      name: "public_dossier_model",
      maxTokens: 300,
      burstCapacity: 100,
      windowMs: 60_000
    } satisfies RateLimitPolicy
  },
  decisionShare: {
    ip: {
      name: "decision_share_ip",
      maxTokens: 60,
      burstCapacity: 20,
      windowMs: 60_000
    } satisfies RateLimitPolicy,
    token: {
      name: "decision_share_token",
      maxTokens: 120,
      burstCapacity: 40,
      windowMs: 60_000
    } satisfies RateLimitPolicy
  },
  readerLinkRedeem: {
    ip: {
      name: "reader_link_redeem_ip",
      maxTokens: 20,
      burstCapacity: 5,
      windowMs: 15 * 60_000
    } satisfies RateLimitPolicy,
    token: {
      name: "reader_link_redeem_token",
      maxTokens: 10,
      burstCapacity: 5,
      windowMs: 15 * 60_000
    } satisfies RateLimitPolicy
  },
  requestMoreAccess: {
    ip: {
      name: "request_more_access_ip",
      maxTokens: 10,
      burstCapacity: 3,
      windowMs: 15 * 60_000
    } satisfies RateLimitPolicy
  },
  causalCalculation: {
    ip: {
      name: "causal_calc_ip",
      maxTokens: 30,
      burstCapacity: 10,
      windowMs: 60_000
    } satisfies RateLimitPolicy,
    target: {
      name: "causal_calc_target",
      maxTokens: 60,
      burstCapacity: 20,
      windowMs: 60_000
    } satisfies RateLimitPolicy
  },
  publicComplaints: {
    ip: {
      name: "public_complaints_ip",
      maxTokens: 60,
      burstCapacity: 20,
      windowMs: 60_000
    } satisfies RateLimitPolicy
  },
  complaintReceipt: {
    ip: {
      name: "complaint_receipt_ip",
      maxTokens: 20,
      burstCapacity: 5,
      windowMs: 15 * 60_000
    } satisfies RateLimitPolicy,
    target: {
      name: "complaint_receipt_ref",
      maxTokens: 10,
      burstCapacity: 5,
      windowMs: 15 * 60_000
    } satisfies RateLimitPolicy
  }
} as const;

/** Maps timestamp `ms` to its discrete sub-bucket slot index. */
export function slotIndexFor(ms: number, windowMs: number, bucketCount: number): number {
  return Math.floor((ms * bucketCount) / windowMs);
}

/**
 * Earliest timestamp (ms) at which `slot` has completely slid out of the active
 * `bucketCount`-slot window (i.e. `slot <= slotIndexFor(t, windowMs, bucketCount) - bucketCount`).
 */
export function slotExpiryMs(slot: number, windowMs: number, bucketCount: number): number {
  return Math.ceil(((slot + bucketCount) * windowMs) / bucketCount);
}

function isNormalizedPolicy(
  policy: RateLimitPolicy | NormalizedRateLimitPolicy
): policy is NormalizedRateLimitPolicy {
  return (
    typeof (policy as NormalizedRateLimitPolicy).refillRatePerMs === "number" &&
    typeof (policy as NormalizedRateLimitPolicy).burstCapacity === "number" &&
    typeof (policy as NormalizedRateLimitPolicy).bucketCount === "number"
  );
}

/** Validates and normalizes a rate limit policy into deterministic runtime parameters. */
export function normalizePolicy(
  policy: RateLimitPolicy | NormalizedRateLimitPolicy
): NormalizedRateLimitPolicy {
  if (!policy || typeof policy !== "object") {
    throw new Error("RateLimitPolicy must be an object.");
  }
  const name = typeof policy.name === "string" && policy.name.trim() ? policy.name.trim() : "default";
  if (typeof policy.maxTokens !== "number" || !Number.isFinite(policy.maxTokens) || policy.maxTokens <= 0) {
    throw new Error(`Invalid rate limit policy "${name}": maxTokens must be a positive finite number.`);
  }
  if (typeof policy.windowMs !== "number" || !Number.isFinite(policy.windowMs) || policy.windowMs <= 0) {
    throw new Error(`Invalid rate limit policy "${name}": windowMs must be a positive finite number.`);
  }
  const rawBurst = policy.burstCapacity ?? policy.maxTokens;
  if (typeof rawBurst !== "number" || !Number.isFinite(rawBurst) || rawBurst <= 0) {
    throw new Error(`Invalid rate limit policy "${name}": burstCapacity must be a positive finite number.`);
  }
  const burstCapacity = Math.min(rawBurst, policy.maxTokens);
  const rawBuckets = policy.bucketCount ?? DEFAULT_SUB_BUCKET_COUNT;
  if (typeof rawBuckets !== "number" || !Number.isFinite(rawBuckets)) {
    throw new Error(`Invalid rate limit policy "${name}": bucketCount must be finite.`);
  }
  const bucketCount = Math.max(1, Math.min(MAX_SUB_BUCKET_COUNT, Math.floor(rawBuckets)));

  return {
    name,
    maxTokens: policy.maxTokens,
    windowMs: policy.windowMs,
    burstCapacity,
    bucketCount,
    refillRatePerMs: policy.maxTokens / policy.windowMs
  };
}

/**
 * Deterministically reconciles missing, legacy, or corrupted bucket documents
 * into a bounded `schemaVersion: 1` state obeying every invariant.
 */
export function reconcileBucketState(
  raw: unknown,
  policy: NormalizedRateLimitPolicy,
  nowMs: number
): RateLimitBucketState {
  const safeNow = Number.isFinite(nowMs) && nowMs >= 0 ? nowMs : Date.now();
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};

  const rawTokens = obj.tokens;
  const tokens =
    typeof rawTokens === "number" && Number.isFinite(rawTokens)
      ? Math.max(0, Math.min(policy.burstCapacity, rawTokens))
      : policy.burstCapacity;

  const rawLastRefill = obj.lastRefillMs;
  const lastRefillMs =
    typeof rawLastRefill === "number" && Number.isFinite(rawLastRefill) && rawLastRefill >= 0
      ? rawLastRefill
      : safeNow;

  const effectiveNow = Math.max(safeNow, lastRefillMs);
  const currentSlot = slotIndexFor(effectiveNow, policy.windowMs, policy.bucketCount);
  const minActiveSlot = currentSlot - policy.bucketCount + 1;

  const slotMap = new Map<number, number>();
  if (Array.isArray(obj.slots)) {
    for (const item of obj.slots) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      const slot = entry.slot;
      const cost = entry.cost;
      if (
        typeof slot === "number" &&
        Number.isInteger(slot) &&
        slot >= minActiveSlot &&
        slot <= currentSlot &&
        typeof cost === "number" &&
        Number.isFinite(cost) &&
        cost > 0
      ) {
        slotMap.set(slot, (slotMap.get(slot) ?? 0) + cost);
      }
    }
  }

  const slots: SubBucketEntry[] = Array.from(slotMap.entries())
    .sort((a, b) => a[0] - b[0])
    .slice(-policy.bucketCount)
    .map(([slot, cost]) => ({ slot, cost }));

  const rawTotal = obj.totalAllowed;
  const totalAllowed =
    typeof rawTotal === "number" && Number.isFinite(rawTotal) && rawTotal >= 0
      ? Math.floor(rawTotal)
      : 0;

  return {
    schemaVersion: RATE_LIMIT_SCHEMA_VERSION,
    tokens,
    lastRefillMs,
    slots,
    totalAllowed
  };
}

/**
 * Pure sliding-window token bucket transition.
 * Never mutates `rawState` or `policy`.
 */
export function evaluateSlidingWindowTokenBucket(
  rawState: unknown,
  policy: RateLimitPolicy | NormalizedRateLimitPolicy,
  nowMs: number,
  cost = 1
): RateLimitDecision {
  const norm = isNormalizedPolicy(policy) ? policy : normalizePolicy(policy);
  const safeNow = Number.isFinite(nowMs) && nowMs >= 0 ? nowMs : Date.now();
  const state = reconcileBucketState(rawState, norm, safeNow);

  if (typeof cost !== "number" || !Number.isFinite(cost) || cost <= 0) {
    throw new Error(`Invalid rate limit cost: ${String(cost)}`);
  }

  // Monotonic clock invariant: clock regression clamps elapsedMs to 0.
  const effectiveNowMs = Math.max(safeNow, state.lastRefillMs);
  const elapsedMs = effectiveNowMs - state.lastRefillMs;
  const refilledTokens = Math.min(
    norm.burstCapacity,
    state.tokens + elapsedMs * norm.refillRatePerMs
  );

  const currentSlot = slotIndexFor(effectiveNowMs, norm.windowMs, norm.bucketCount);
  const minActiveSlot = currentSlot - norm.bucketCount + 1;
  const activeSlots = state.slots
    .filter((s) => s.slot >= minActiveSlot && s.slot <= currentSlot)
    .map((s) => ({ slot: s.slot, cost: s.cost }));

  const windowUsed = activeSlots.reduce((sum, s) => sum + s.cost, 0);
  const windowRemaining = Math.max(0, norm.maxTokens - windowUsed);

  if (cost > norm.burstCapacity + EPSILON || cost > norm.maxTokens + EPSILON) {
    const remaining = Math.max(0, Math.floor(Math.min(refilledTokens + EPSILON, windowRemaining + EPSILON)));
    return {
      allowed: false,
      phase: "THROTTLED",
      reason: "cost_exceeds_capacity",
      limit: norm.maxTokens,
      remaining,
      burstRemaining: Math.max(0, Math.floor(refilledTokens + EPSILON)),
      windowRemaining: Math.max(0, Math.floor(windowRemaining + EPSILON)),
      windowUsed,
      retryAfterMs: norm.windowMs,
      resetAtMs: effectiveNowMs + norm.windowMs,
      nextState: state
    };
  }

  const hasBucketTokens = refilledTokens + EPSILON >= cost;
  const hasWindowBudget = windowRemaining + EPSILON >= cost;

  if (hasBucketTokens && hasWindowBudget) {
    const nextTokens = Math.max(0, Math.min(norm.burstCapacity, refilledTokens - cost));
    const nextSlots = activeSlots.map((s) => ({ ...s }));
    const lastIdx = nextSlots.length - 1;
    if (lastIdx >= 0 && nextSlots[lastIdx].slot === currentSlot) {
      nextSlots[lastIdx].cost += cost;
    } else {
      nextSlots.push({ slot: currentSlot, cost });
    }
    const boundedSlots = nextSlots.slice(-norm.bucketCount);
    const nextWindowUsed = windowUsed + cost;
    const nextWindowRemaining = Math.max(0, norm.maxTokens - nextWindowUsed);
    const remaining = Math.max(
      0,
      Math.floor(Math.min(nextTokens + EPSILON, nextWindowRemaining + EPSILON))
    );
    const oldestSlot = boundedSlots[0];
    const resetAtMs = oldestSlot
      ? slotExpiryMs(oldestSlot.slot, norm.windowMs, norm.bucketCount)
      : effectiveNowMs + norm.windowMs;

    return {
      allowed: true,
      phase: remaining > 0 ? "HEALTHY" : "THROTTLED",
      reason: "allowed",
      limit: norm.maxTokens,
      remaining,
      burstRemaining: Math.max(0, Math.floor(nextTokens + EPSILON)),
      windowRemaining: Math.max(0, Math.floor(nextWindowRemaining + EPSILON)),
      windowUsed: nextWindowUsed,
      retryAfterMs: 0,
      resetAtMs,
      nextState: {
        schemaVersion: RATE_LIMIT_SCHEMA_VERSION,
        tokens: nextTokens,
        lastRefillMs: effectiveNowMs,
        slots: boundedSlots,
        totalAllowed: state.totalAllowed + 1
      }
    };
  }

  const bucketRetryAfterMs = hasBucketTokens
    ? 0
    : Math.max(1, Math.ceil(Math.max(0, cost - refilledTokens) / norm.refillRatePerMs));

  let windowRetryAfterMs = 0;
  if (!hasWindowBudget) {
    let freed = 0;
    let resolved = false;
    for (const entry of activeSlots) {
      freed += entry.cost;
      if (windowUsed - freed + cost <= norm.maxTokens + EPSILON) {
        windowRetryAfterMs = Math.max(
          1,
          slotExpiryMs(entry.slot, norm.windowMs, norm.bucketCount) - effectiveNowMs
        );
        resolved = true;
        break;
      }
    }
    if (!resolved) {
      windowRetryAfterMs = norm.windowMs;
    }
  }

  const retryAfterMs = Math.max(1, bucketRetryAfterMs, windowRetryAfterMs);
  const reason: RateLimitReason = !hasWindowBudget
    ? "sliding_window_exhausted"
    : "token_bucket_exhausted";
  const remaining = Math.max(
    0,
    Math.floor(Math.min(refilledTokens + EPSILON, windowRemaining + EPSILON))
  );
  const oldestSlot = activeSlots[0];
  const resetAtMs = oldestSlot
    ? slotExpiryMs(oldestSlot.slot, norm.windowMs, norm.bucketCount)
    : effectiveNowMs + retryAfterMs;

  return {
    allowed: false,
    phase: "THROTTLED",
    reason,
    limit: norm.maxTokens,
    remaining,
    burstRemaining: Math.max(0, Math.floor(refilledTokens + EPSILON)),
    windowRemaining: Math.max(0, Math.floor(windowRemaining + EPSILON)),
    windowUsed,
    retryAfterMs,
    resetAtMs,
    nextState: {
      schemaVersion: RATE_LIMIT_SCHEMA_VERSION,
      tokens: refilledTokens,
      lastRefillMs: effectiveNowMs,
      slots: activeSlots,
      totalAllowed: state.totalAllowed
    }
  };
}

/**
 * Extracts and normalizes the client IP address from a Firebase v2 Callable or HTTP request.
 * Strips IPv4-mapped IPv6 prefixes (`::ffff:`). Never trusts raw arrays or empty strings.
 */
export function extractClientIp(rawRequest: unknown): string {
  const req = rawRequest as
    | {
        ip?: unknown;
        headers?: Record<string, string | string[] | undefined>;
        socket?: { remoteAddress?: unknown };
      }
    | undefined;

  if (!req || typeof req !== "object") {
    return "unknown";
  }

  const headers = req.headers && typeof req.headers === "object" ? req.headers : {};
  const pickHeader = (name: string): string => {
    const val = headers[name];
    if (typeof val === "string") return val;
    if (Array.isArray(val) && typeof val[0] === "string") return val[0];
    return "";
  };

  const fwd = pickHeader("x-forwarded-for").split(",")[0]?.trim() || "";
  const cfIp = pickHeader("cf-connecting-ip").trim();
  const fastlyIp = pickHeader("fastly-client-ip").trim();
  const reqIp = typeof req.ip === "string" ? req.ip.trim() : "";
  const socketIp =
    req.socket && typeof req.socket.remoteAddress === "string"
      ? req.socket.remoteAddress.trim()
      : "";

  const candidate = fwd || cfIp || fastlyIp || reqIp || socketIp;
  if (!candidate) {
    return "unknown";
  }

  return candidate.replace(/^::ffff:/i, "").trim().toLowerCase() || "unknown";
}

function sanitizeKeySegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned || "default";
}

/**
 * Produces a non-reversible, domain-separated Firestore document key for a rate-limit bucket.
 * Never embeds raw IP addresses, emails, or share tokens.
 */
export function hashRateLimitKey(scope: string, dimension: string, rawKey: string): string {
  const safeScope = sanitizeKeySegment(scope);
  const safeDimension = sanitizeKeySegment(dimension);
  const digest = createHash("sha256")
    .update(`${HASH_DOMAIN_PREFIX}${safeScope}\u0000${safeDimension}\u0000${rawKey}`, "utf8")
    .digest("hex")
    .slice(0, 40);
  return `${safeScope}_${safeDimension}_${digest}`;
}

/** Aggregates per-dimension decisions into a single deterministic verdict. */
export function aggregateMultiDimensionDecisions(
  checks: RateLimitDimensionCheck[],
  decisions: Record<string, RateLimitDecision>
): MultiDimensionDecision {
  const deniedEntries = checks
    .map((c) => ({ check: c, decision: decisions[c.dimension] }))
    .filter((item) => !item.decision.allowed);

  if (deniedEntries.length > 0) {
    let bottleneck = deniedEntries[0];
    for (const item of deniedEntries.slice(1)) {
      if (item.decision.retryAfterMs > bottleneck.decision.retryAfterMs) {
        bottleneck = item;
      }
    }
    return {
      allowed: false,
      limit: bottleneck.decision.limit,
      remaining: bottleneck.decision.remaining,
      retryAfterMs: bottleneck.decision.retryAfterMs,
      resetAtMs: bottleneck.decision.resetAtMs,
      limitingDimension: bottleneck.check.dimension,
      reason: bottleneck.decision.reason,
      dimensions: decisions
    };
  }

  let tightest = decisions[checks[0].dimension];
  let maxResetAtMs = tightest.resetAtMs;

  for (const check of checks.slice(1)) {
    const d = decisions[check.dimension];
    if (d.resetAtMs > maxResetAtMs) {
      maxResetAtMs = d.resetAtMs;
    }
    if (d.remaining < tightest.remaining || (d.remaining === tightest.remaining && d.limit < tightest.limit)) {
      tightest = d;
    }
  }

  return {
    allowed: true,
    limit: tightest.limit,
    remaining: tightest.remaining,
    retryAfterMs: 0,
    resetAtMs: maxResetAtMs,
    limitingDimension: null,
    reason: "allowed",
    dimensions: decisions
  };
}

interface MemoryBucketEntry {
  state: RateLimitBucketState;
  expireAtMs: number;
}

/**
 * Bounded LRU in-memory store used for unit tests and circuit-breaker fallback.
 * Commits multi-dimensional updates atomically: if any dimension denies,
 * zero buckets are mutated.
 */
export class InMemoryRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, MemoryBucketEntry>();
  private readonly maxKeys: number;

  constructor(maxKeys = DEFAULT_LOCAL_FALLBACK_MAX_KEYS) {
    this.maxKeys = Math.max(1, Math.floor(maxKeys));
  }

  size(): number {
    return this.buckets.size;
  }

  clear(): void {
    this.buckets.clear();
  }

  getState(bucketId: string): RateLimitBucketState | undefined {
    return this.buckets.get(bucketId)?.state;
  }

  async evaluateAndConsume(
    checks: RateLimitDimensionCheck[],
    nowMs: number
  ): Promise<MultiDimensionDecision> {
    if (checks.length === 0) {
      throw new Error("At least one rate limit dimension check is required.");
    }

    const decisions: Record<string, RateLimitDecision> = {};
    for (const check of checks) {
      const existing = this.buckets.get(check.bucketId);
      const rawState = existing && existing.expireAtMs > nowMs ? existing.state : undefined;
      decisions[check.dimension] = evaluateSlidingWindowTokenBucket(
        rawState,
        check.policy,
        nowMs,
        check.cost
      );
    }

    const result = aggregateMultiDimensionDecisions(checks, decisions);
    if (!result.allowed) {
      return result;
    }

    for (const check of checks) {
      const decision = decisions[check.dimension];
      const ttlMs = Math.max(check.policy.windowMs * 2, 10 * 60_000);
      // Refresh LRU insertion order by deleting before re-inserting.
      this.buckets.delete(check.bucketId);
      this.buckets.set(check.bucketId, {
        state: decision.nextState,
        expireAtMs: nowMs + ttlMs
      });
    }

    while (this.buckets.size > this.maxKeys) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }

    return result;
  }
}

/**
 * Firestore-backed transactional sliding-window token bucket store.
 * Reads and updates all checked dimensions inside a single Firestore transaction;
 * writes ZERO documents when any dimension denies (eliminating partial-debit leaks
 * and Firestore write amplification under DoS).
 */
export class FirestoreRateLimitStore implements RateLimitStore {
  constructor(
    private readonly dbProvider: () => Firestore = getFirestore,
    private readonly collectionName: string = RATE_LIMIT_COLLECTION
  ) {}

  async evaluateAndConsume(
    checks: RateLimitDimensionCheck[],
    nowMs: number
  ): Promise<MultiDimensionDecision> {
    if (checks.length === 0) {
      throw new Error("At least one rate limit dimension check is required.");
    }

    const db = this.dbProvider();
    // Deterministic ordering by bucketId prevents lock-order variance across callers.
    const sortedChecks = [...checks].sort((a, b) => a.bucketId.localeCompare(b.bucketId));

    return db.runTransaction(async (tx) => {
      const uniqueBucketIds = Array.from(new Set(sortedChecks.map((c) => c.bucketId)));
      const refs = new Map<string, ReturnType<Firestore["doc"]>>();
      const rawDocs = new Map<string, unknown>();

      for (const bucketId of uniqueBucketIds) {
        const ref = db.collection(this.collectionName).doc(bucketId);
        refs.set(bucketId, ref);
        const snap = await tx.get(ref);
        rawDocs.set(bucketId, snap.exists ? snap.data() : undefined);
      }

      const decisions: Record<string, RateLimitDecision> = {};
      for (const check of sortedChecks) {
        decisions[check.dimension] = evaluateSlidingWindowTokenBucket(
          rawDocs.get(check.bucketId),
          check.policy,
          nowMs,
          check.cost
        );
      }

      const aggregate = aggregateMultiDimensionDecisions(sortedChecks, decisions);
      if (!aggregate.allowed) {
        return aggregate;
      }

      for (const check of sortedChecks) {
        const ref = refs.get(check.bucketId);
        if (!ref) continue;
        const decision = decisions[check.dimension];
        const ttlMs = Math.max(check.policy.windowMs * 2, 10 * 60_000);
        tx.set(ref, {
          ...decision.nextState,
          updatedAt: nowMs,
          expireAt: Timestamp.fromMillis(nowMs + ttlMs)
        });
      }

      return aggregate;
    });
  }
}

let defaultStore = new FirestoreRateLimitStore();
let defaultFallbackStore = new InMemoryRateLimitStore();
let defaultCircuitBreaker = createDefaultRateLimitBreaker();

function createDefaultRateLimitBreaker(): CircuitBreaker {
  return new CircuitBreaker({
    name: "rateLimitStore",
    failureThreshold: 5,
    cooldownMs: 30_000,
    timeoutMs: DEFAULT_STORE_TIMEOUT_MS
  });
}

/** Resets module-level default store, fallback cache, and circuit breaker (for tests). */
export function resetDefaultRateLimitState(): void {
  defaultStore = new FirestoreRateLimitStore();
  defaultFallbackStore = new InMemoryRateLimitStore();
  defaultCircuitBreaker = createDefaultRateLimitBreaker();
}

export interface HeaderResponseLike {
  setHeader?: (name: string, value: string) => void;
}

/** Writes standard rate-limit headers (`X-RateLimit-*` and `Retry-After` on denial). */
export function setRateLimitHeaders(
  res: HeaderResponseLike | undefined,
  decision: Pick<MultiDimensionDecision, "allowed" | "limit" | "remaining" | "retryAfterMs" | "resetAtMs">
): void {
  if (!res || typeof res.setHeader !== "function") return;
  try {
    res.setHeader("X-RateLimit-Limit", String(decision.limit));
    res.setHeader("X-RateLimit-Remaining", String(decision.remaining));
    res.setHeader("X-RateLimit-Reset", String(Math.ceil(decision.resetAtMs / 1000)));
    if (!decision.allowed) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))));
    }
  } catch {
    /* ignore if headers already sent or response double does not support setHeader */
  }
}

function resolveCost<Req>(costOption: number | ((req: Req) => number) | undefined, req: Req): number {
  if (typeof costOption === "function") {
    return costOption(req);
  }
  return costOption ?? 1;
}

function buildChecksForRequest<Req>(
  options: RateLimitOptions<Req>,
  req: Req,
  rawRequest: unknown
): RateLimitDimensionCheck[] {
  const checks: RateLimitDimensionCheck[] = [];
  const ip = extractClientIp(rawRequest);
  checks.push({
    bucketId: hashRateLimitKey(options.endpoint, "ip", ip),
    dimension: "ip",
    policy: normalizePolicy(options.policy),
    cost: resolveCost(options.cost, req)
  });

  for (const dim of options.dimensions ?? []) {
    const rawKey = dim.key(req);
    if (typeof rawKey !== "string" || !rawKey.trim()) continue;
    checks.push({
      bucketId: hashRateLimitKey(options.endpoint, dim.name, rawKey.trim()),
      dimension: dim.name,
      policy: normalizePolicy(dim.policy),
      cost: resolveCost(dim.cost, req)
    });
  }

  return checks;
}

/**
 * Evaluates and consumes rate-limit tokens for a request across all configured dimensions.
 * Handles feature-flag gating, circuit-breaker fallback, and privacy-safe logging.
 */
export async function enforceRateLimit<Req>(
  options: RateLimitOptions<Req>,
  req: Req,
  rawRequest: unknown
): Promise<EnforceRateLimitResult> {
  const flagName = options.featureFlag === undefined ? RATE_LIMIT_FEATURE_FLAG : options.featureFlag;
  if (flagName && !isFeatureEnabled(flagName, undefined, true)) {
    return { bypassed: true, decision: null };
  }

  const nowMs = (options.now ?? Date.now)();
  const checks = buildChecksForRequest(options, req, rawRequest);
  const store = options.store ?? defaultStore;
  const fallbackStore = options.fallbackStore ?? defaultFallbackStore;
  const breaker = options.circuitBreaker ?? defaultCircuitBreaker;
  const onStoreError = options.onStoreError ?? "local-fallback";

  let bypassed = false;

  const decision = await breaker.exec<MultiDimensionDecision, MultiDimensionDecision | null>(
    async () => store.evaluateAndConsume(checks, nowMs),
    async (err) => {
      logger.warn(
        "rate limit store error; applying fallback",
        {
          endpoint: options.endpoint,
          mode: onStoreError,
          traceId: getTraceId()
        },
        err
      );
      if (onStoreError === "fail-closed") {
        throw new HttpsError(
          "unavailable",
          "Rate limiting service temporarily unavailable. Please retry shortly.",
          { reason: "rate_limit_unavailable" }
        );
      }
      if (onStoreError === "fail-open") {
        bypassed = true;
        return null;
      }
      return fallbackStore.evaluateAndConsume(checks, nowMs);
    }
  );

  if (bypassed || !decision) {
    return { bypassed: true, decision: null };
  }

  if (!decision.allowed) {
    logger.warn("rate limit exceeded", {
      endpoint: options.endpoint,
      limitingDimension: decision.limitingDimension,
      reason: decision.reason,
      limit: decision.limit,
      remaining: decision.remaining,
      retryAfterMs: decision.retryAfterMs,
      traceId: getTraceId()
    });
  }

  return { bypassed: false, decision };
}

/**
 * Wraps a Firebase v2 `onCall` handler with sliding-window token bucket rate limiting.
 * Sets `X-RateLimit-*` headers when supported and throws `HttpsError("resource-exhausted")`
 * on exhaustion.
 */
export function withRateLimit<Req extends CallableRequest, Res>(
  options: RateLimitOptions<Req>,
  handler: (request: Req) => Promise<Res> | Res
): (request: Req) => Promise<Res> {
  return async (request: Req) => {
    const rawReq = request.rawRequest as { res?: HeaderResponseLike } | undefined;
    const { bypassed, decision } = await enforceRateLimit(options, request, request.rawRequest);
    if (!bypassed && decision) {
      setRateLimitHeaders(rawReq?.res, decision);
      if (!decision.allowed) {
        const retryAfterSeconds = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
        throw new HttpsError(
          "resource-exhausted",
          "Too many requests. Please wait a moment and try again.",
          {
            reason: "rate_limited",
            retryAfterMs: decision.retryAfterMs,
            retryAfterSeconds,
            limit: decision.limit,
            remaining: decision.remaining,
            resetAtMs: decision.resetAtMs
          }
        );
      }
    }
    return handler(request);
  };
}

/**
 * Wraps a Firebase v2 `onRequest` HTTP handler with sliding-window token bucket rate limiting.
 * Passes CORS preflight `OPTIONS` requests through without consuming tokens, and responds
 * with HTTP 429 + `Retry-After` on exhaustion.
 */
export function withHttpRateLimit(
  options: RateLimitOptions<Request>,
  handler: (req: Request, res: Response) => Promise<void> | void
): (req: Request, res: Response) => Promise<void> {
  return async (req: Request, res: Response) => {
    if (req.method === "OPTIONS") {
      await handler(req, res);
      return;
    }

    const { bypassed, decision } = await enforceRateLimit(options, req, req);
    if (!bypassed && decision) {
      setRateLimitHeaders(res, decision);
      if (!decision.allowed) {
        const retryAfterSeconds = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
        res.status(429).json({
          error: "rate_limited",
          message: "Too many requests. Please wait a moment and try again.",
          retryAfterMs: decision.retryAfterMs,
          retryAfterSeconds,
          limit: decision.limit,
          remaining: decision.remaining,
          resetAtMs: decision.resetAtMs
        });
        return;
      }
    }

    await handler(req, res);
  };
}
