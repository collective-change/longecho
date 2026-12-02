/**
 * Production-grade Paddle Billing v2 webhook receiver (todo529, todo557).
 *
 * Responsibilities:
 *  1. Cryptographic signature verification (`Paddle-Signature`: ts=<unix>;h1=<hex>)
 *     with HMAC-SHA256 over exact raw bytes (`${ts}:${rawBody}`), constant-time
 *     comparison, secret-rotation support, duplicate-timestamp rejection, and
 *     5-minute replay-window enforcement.
 *  2. Path-safe `event_id` validation + single-transaction atomic idempotency and
 *     state reconciliation in Firestore (`paddleEvents/{eventId}`, `orgs/{orgId}`,
 *     `subscriptions/{subscriptionId}`, `orgs/{orgId}/billingHistory/{transactionId}`,
 *     `subscriptions/{subscriptionId}/transactions/{transactionId}`, and
 *     `orgs/{orgId}/billingAuditLogs/{eventId}`).
 *  3. Monotonic out-of-order event protection (`occurred_at` + lifecycle rank
 *     watermarks) and transaction-level double-credit deduplication.
 *  4. Observability (structured JSON logging + X-Correlation-ID propagation) and
 *     safe rollout gating via feature flags.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { onRequest } from "firebase-functions/v2/https";
import { getFirestore, FieldValue, Firestore } from "firebase-admin/firestore";
import {
  CORRELATION_HEADER,
  getTraceId,
  logger,
  normalizeCorrelationId,
  runWithContext,
  setContext
} from "../utils/logger";
import { isFeatureEnabled } from "../utils/featureFlags";
import { LEASE_MS, stableStringify } from "../idempotency";
import { resolveTierInfo } from "./tiers";
import {
  BILLING_PADDLE_FLAG,
  BILLING_SCHEMA_VERSION,
  BillingCycle,
  SubscriptionTier,
  TierInfo
} from "./types";

export const PADDLE_EVENTS_COLLECTION = "paddleEvents";
export const PADDLE_SUBSCRIPTIONS_COLLECTION = "subscriptions";
export const PADDLE_EVENT_SCHEMA_VERSION = 2;
export const PADDLE_SIGNATURE_TOLERANCE_SECONDS = 300;
export const PADDLE_WEBHOOK_FLAG = BILLING_PADDLE_FLAG;
export const PADDLE_EVENT_ID_PATTERN = /^[A-Za-z0-9_\-:.]{3,128}$/;

/**
 * Deterministic lifecycle rank used to break equal-`occurred_at` ties so
 * higher-precedence terminal/later transitions never get overwritten by
 * concurrent earlier transitions with the same timestamp.
 */
export const PADDLE_EVENT_RANK: Readonly<Record<string, number>> = {
  "subscription.created": 10,
  "subscription.trialing": 20,
  "subscription.activated": 30,
  "subscription.updated": 40,
  "subscription.resumed": 40,
  "subscription.paused": 40,
  "subscription.past_due": 45,
  "transaction.payment_failed": 45,
  "subscription.canceled": 60
};

export class PaddleEventInProgressError extends Error {
  constructor(eventId: string) {
    super(`Paddle event ${eventId} is currently being processed`);
    this.name = "PaddleEventInProgressError";
  }
}

export class PaddleInvalidEventIdError extends Error {
  constructor(rawEventId: unknown) {
    super(`Invalid Paddle event_id: ${String(rawEventId)}`);
    this.name = "PaddleInvalidEventIdError";
  }
}

export type PaddleSignatureFailureReason =
  | "missing_header"
  | "missing_secret"
  | "invalid_tolerance"
  | "malformed_header"
  | "duplicate_timestamp"
  | "timestamp_out_of_window"
  | "signature_mismatch";

export type PaddleSignatureVerificationResult =
  | { valid: true; timestamp: number; skewSeconds: number }
  | {
      valid: false;
      reason: PaddleSignatureFailureReason;
      timestamp?: number;
      skewSeconds?: number;
    };

export interface VerifyPaddleSignatureOptions {
  secret?: string;
  toleranceSeconds?: number;
  nowSeconds?: number;
}

/**
 * Verifies a `Paddle-Signature` header (`ts=<unix>;h1=<hex>`) against exact
 * raw body bytes and returns structured diagnostics for observability/auditing.
 */
export function verifyPaddleWebhookSignature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  options: VerifyPaddleSignatureOptions = {}
): PaddleSignatureVerificationResult {
  const secret = options.secret ?? process.env.PADDLE_WEBHOOK_SECRET ?? "";
  const toleranceSeconds = options.toleranceSeconds ?? PADDLE_SIGNATURE_TOLERANCE_SECONDS;
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);

  if (!signatureHeader || !signatureHeader.trim()) {
    return { valid: false, reason: "missing_header" };
  }
  if (!secret || !secret.trim()) {
    return { valid: false, reason: "missing_secret" };
  }
  if (typeof toleranceSeconds !== "number" || !Number.isFinite(toleranceSeconds) || toleranceSeconds < 0) {
    return { valid: false, reason: "invalid_tolerance" };
  }

  const parts: Record<string, string[]> = {};
  for (const rawPiece of signatureHeader.split(";")) {
    const piece = rawPiece.trim();
    if (!piece) continue;
    const idx = piece.indexOf("=");
    if (idx <= 0) {
      return { valid: false, reason: "malformed_header" };
    }
    const key = piece.slice(0, idx).trim();
    const val = piece.slice(idx + 1).trim();
    if (!key || !val) {
      return { valid: false, reason: "malformed_header" };
    }
    (parts[key] ||= []).push(val);
  }

  const tsList = parts.ts || [];
  if (tsList.length > 1) {
    return { valid: false, reason: "duplicate_timestamp" };
  }
  const ts = tsList[0];
  const candidates = parts.h1 || [];
  if (!ts || candidates.length === 0 || !/^\d+$/.test(ts)) {
    return { valid: false, reason: "malformed_header" };
  }

  const tsNum = Number(ts);
  if (!Number.isSafeInteger(tsNum)) {
    return { valid: false, reason: "malformed_header" };
  }

  const skewSeconds = Math.abs(nowSeconds - tsNum);
  if (toleranceSeconds > 0 && skewSeconds > toleranceSeconds) {
    return { valid: false, reason: "timestamp_out_of_window", timestamp: tsNum, skewSeconds };
  }

  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, "utf8");
  const expected = createHmac("sha256", secret).update(`${ts}:`).update(bodyBuf).digest();

  const matched = candidates.some((h1) => {
    if (!/^[0-9a-fA-F]+$/.test(h1) || h1.length % 2 !== 0) return false;
    const given = Buffer.from(h1, "hex");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });

  if (!matched) {
    return { valid: false, reason: "signature_mismatch", timestamp: tsNum, skewSeconds };
  }

  return { valid: true, timestamp: tsNum, skewSeconds };
}

/**
 * Boolean convenience wrapper for `verifyPaddleWebhookSignature` used by
 * `PaddleBillingAdapter` and existing callers.
 */
export function verifyPaddleSignature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  secret: string = process.env.PADDLE_WEBHOOK_SECRET || "",
  toleranceSeconds = PADDLE_SIGNATURE_TOLERANCE_SECONDS,
  nowSeconds = Math.floor(Date.now() / 1000)
): boolean {
  return verifyPaddleWebhookSignature(rawBody, signatureHeader, {
    secret,
    toleranceSeconds,
    nowSeconds
  }).valid;
}

/** Validates a Paddle `event_id` for Firestore document-ID safety and length bounds. */
export function validatePaddleEventId(eventId: unknown): string | null {
  if (typeof eventId !== "string") return null;
  const trimmed = eventId.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return null;
  if (trimmed.includes("/") || trimmed.includes("\\")) return null;
  if (!PADDLE_EVENT_ID_PATTERN.test(trimmed)) return null;
  return trimmed;
}

/** Computes a key-order-independent SHA-256 fingerprint of a webhook payload. */
export function computePayloadHash(payload: unknown): string {
  return createHash("sha256").update(stableStringify(payload)).digest("hex");
}

/** Parses an ISO-8601 timestamp string to epoch milliseconds, or `null` if invalid/absent. */
export function parseOccurredAtMs(iso?: string | null): number | null {
  if (typeof iso !== "string" || !iso.trim()) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** Returns the deterministic lifecycle tie-breaker rank for a Paddle event type. */
export function getPaddleEventRank(eventType: string): number {
  return PADDLE_EVENT_RANK[eventType] ?? 0;
}

/**
 * Monotonic ordering check comparing an incoming event against a stored watermark.
 * Returns `"apply"` when either timestamp is unavailable so legacy undated records
 * remain expand/contract compatible.
 */
export function compareEventOrdering(
  incoming: { occurredAtMs: number | null; rank: number },
  watermark: { lastOccurredAtMs: number | null; lastEventRank: number }
): "apply" | "stale" {
  if (incoming.occurredAtMs === null || watermark.lastOccurredAtMs === null) {
    return "apply";
  }
  if (incoming.occurredAtMs < watermark.lastOccurredAtMs) {
    return "stale";
  }
  if (incoming.occurredAtMs === watermark.lastOccurredAtMs && incoming.rank < watermark.lastEventRank) {
    return "stale";
  }
  return "apply";
}

/** Paddle Billing v2 custom_data container (supports both camelCase and snake_case orgId). */
export interface PaddleCustomData {
  orgId?: string;
  org_id?: string;
  userId?: string;
  user_id?: string;
  tier?: string;
  [key: string]: unknown;
}

export interface PaddleBillingPeriod {
  starts_at?: string | null;
  ends_at?: string | null;
}

export interface PaddlePriceItem {
  id?: string | null;
  name?: string | null;
  description?: string | null;
  billing_cycle?: {
    interval?: string | null;
    frequency?: number | null;
  } | null;
  unit_price?: {
    amount?: string | null;
    currency_code?: string | null;
  } | null;
}

export interface PaddleSubscriptionItem {
  quantity?: number | null;
  status?: string | null;
  price?: PaddlePriceItem | null;
  product?: {
    id?: string | null;
    name?: string | null;
  } | null;
}

export interface PaddleTotals {
  subtotal?: string | null;
  tax?: string | null;
  total?: string | null;
  currency_code?: string | null;
}

export interface PaddleWebhookEventData {
  id: string;
  subscription_id?: string | null;
  status?: string | null;
  customer_id?: string | null;
  currency_code?: string | null;
  origin?: string | null;
  invoice_id?: string | null;
  invoice_number?: string | null;
  receipt_url?: string | null;
  billed_at?: string | null;
  next_billed_at?: string | null;
  canceled_at?: string | null;
  paused_at?: string | null;
  current_billing_period?: PaddleBillingPeriod | null;
  billing_period?: PaddleBillingPeriod | null;
  scheduled_change?: {
    action?: string | null;
    effective_at?: string | null;
  } | null;
  management_urls?: {
    update_payment_method?: string | null;
    cancel?: string | null;
  } | null;
  checkout?: {
    url?: string | null;
  } | null;
  custom_data?: PaddleCustomData | null;
  items?: PaddleSubscriptionItem[] | null;
  details?: {
    totals?: PaddleTotals | null;
  } | null;
}

/** Full Paddle Billing v2 webhook notification envelope. */
export interface PaddleNotificationPayload {
  event_id?: string;
  event_type: string;
  occurred_at?: string;
  notification_id?: string;
  custom_data?: PaddleCustomData | null;
  data: PaddleWebhookEventData;
}

export type PaddleEventDisposition =
  | "applied"
  | "duplicate"
  | "stale_out_of_order"
  | "duplicate_transaction_ignored"
  | "missing_org_id"
  | "unhandled_event_ignored";

export type PaddleWebhookAction =
  | "subscription_activated"
  | "subscription_updated"
  | "subscription_canceled_grace_period"
  | "subscription_canceled_downgraded"
  | "subscription_past_due_recorded"
  | "transaction_recorded"
  | "duplicate_ignored"
  | "stale_event_ignored"
  | "duplicate_transaction_ignored"
  | "feature_flag_disabled"
  | "missing_org_id"
  | "unhandled_event_ignored";

export interface PaddleWebhookProcessResult {
  received: boolean;
  action: PaddleWebhookAction;
  duplicate?: boolean;
  stale?: boolean;
  disposition?: PaddleEventDisposition;
  staleReason?: string;
  eventId?: string | null;
  eventType?: string;
  orgId?: string | null;
  subscriptionId?: string | null;
  transactionId?: string | null;
  tier?: SubscriptionTier;
  seatLimit?: number;
  subscriptionStatus?: string;
}

export interface PaddleEventClaimMeta {
  eventId: string;
  eventType: string;
  orgId: string | null;
  traceId: string | null;
}

export type PaddleEventClaimResult =
  | { status: "claimed" }
  | { status: "duplicate"; previousResult?: PaddleWebhookProcessResult }
  | { status: "in_progress" };

export interface PaddleWriteOptions {
  incrementDunning?: boolean;
}

export interface StoredPaddleEventDoc {
  eventId: string;
  eventType: string;
  orgId: string | null;
  subscriptionId?: string | null;
  transactionId?: string | null;
  status: "processing" | "completed";
  schemaVersion: number;
  claimedAt: number;
  completedAt?: number;
  traceId: string | null;
  payloadHash?: string;
  occurredAt?: string | null;
  occurredAtMs?: number | null;
  eventRank?: number;
  disposition?: PaddleEventDisposition;
  applied?: boolean;
  action?: PaddleWebhookAction;
  staleReason?: string | null;
  result?: string;
}

/**
 * Transactional read/write context used by `processPaddleEvent` when running
 * inside a single atomic Firestore transaction.
 * All reads MUST precede all writes.
 */
export interface PaddleTransactionContext {
  getEvent(eventId: string): Promise<StoredPaddleEventDoc | null>;
  getOrg(orgId: string): Promise<Record<string, unknown> | null>;
  getSubscription(subscriptionId: string): Promise<Record<string, unknown> | null>;
  getBillingHistory(orgId: string, transactionId: string): Promise<Record<string, unknown> | null>;
  getSubscriptionTransaction(
    subscriptionId: string,
    transactionId: string
  ): Promise<Record<string, unknown> | null>;
  setEvent(eventId: string, doc: Record<string, unknown>, merge?: boolean): void;
  mergeOrgBilling(orgId: string, fields: Record<string, unknown>): void;
  upsertSubscription(subscriptionId: string, fields: Record<string, unknown>): void;
  recordBillingHistory(orgId: string, transactionId: string, record: Record<string, unknown>): void;
  recordSubscriptionTransaction(
    subscriptionId: string,
    transactionId: string,
    record: Record<string, unknown>
  ): void;
  recordAuditLog(orgId: string, eventId: string, entry: Record<string, unknown>): void;
}

/**
 * Persistence port for Paddle webhook processing.
 * Production uses `firestorePaddleWebhookStore()`; tests may inject either a
 * transactional Firestore mock or a legacy in-memory store.
 */
export interface PaddleWebhookStore {
  runAtomicTransaction?<T>(fn: (tx: PaddleTransactionContext) => Promise<T>): Promise<T>;
  claimEvent(
    eventId: string,
    meta: PaddleEventClaimMeta,
    nowMs: number
  ): Promise<PaddleEventClaimResult>;
  completeEvent(eventId: string, result: PaddleWebhookProcessResult): Promise<void>;
  releaseEvent(eventId: string): Promise<void>;
  mergeOrgBilling(
    orgId: string,
    fields: Record<string, unknown>,
    options?: PaddleWriteOptions
  ): Promise<void>;
  upsertSubscription(
    subscriptionId: string,
    fields: Record<string, unknown>,
    options?: PaddleWriteOptions
  ): Promise<void>;
  getSubscription(subscriptionId: string): Promise<Record<string, unknown> | null>;
  recordBillingHistory(
    orgId: string,
    transactionId: string,
    record: Record<string, unknown>
  ): Promise<void>;
  recordSubscriptionTransaction(
    subscriptionId: string,
    transactionId: string,
    record: Record<string, unknown>
  ): Promise<void>;
  recordAuditLog(
    orgId: string,
    eventId: string,
    entry: Record<string, unknown>
  ): Promise<void>;
}

/** Default Firestore implementation backed by Admin SDK transactions and merge writes. */
export function firestorePaddleWebhookStore(
  dbFactory: () => Firestore = getFirestore
): PaddleWebhookStore {
  return {
    async runAtomicTransaction<T>(fn: (tx: PaddleTransactionContext) => Promise<T>): Promise<T> {
      const db = dbFactory();
      return db.runTransaction(async (fsTx) => {
        const eventRef = (eventId: string) => db.collection(PADDLE_EVENTS_COLLECTION).doc(eventId);
        const orgRef = (orgId: string) => db.doc(`orgs/${orgId}`);
        const subRef = (subscriptionId: string) =>
          db.collection(PADDLE_SUBSCRIPTIONS_COLLECTION).doc(subscriptionId);
        const historyRef = (orgId: string, transactionId: string) =>
          db.doc(`orgs/${orgId}/billingHistory/${transactionId}`);
        const subTxRef = (subscriptionId: string, transactionId: string) =>
          db.doc(`${PADDLE_SUBSCRIPTIONS_COLLECTION}/${subscriptionId}/transactions/${transactionId}`);
        const auditRef = (orgId: string, eventId: string) =>
          db.doc(`orgs/${orgId}/billingAuditLogs/${eventId}`);

        const ctx: PaddleTransactionContext = {
          async getEvent(eventId) {
            const snap = await fsTx.get(eventRef(eventId));
            return snap.exists ? ((snap.data() as StoredPaddleEventDoc) ?? null) : null;
          },
          async getOrg(orgId) {
            const snap = await fsTx.get(orgRef(orgId));
            return snap.exists ? ((snap.data() as Record<string, unknown>) ?? null) : null;
          },
          async getSubscription(subscriptionId) {
            const snap = await fsTx.get(subRef(subscriptionId));
            return snap.exists ? ((snap.data() as Record<string, unknown>) ?? null) : null;
          },
          async getBillingHistory(orgId, transactionId) {
            const snap = await fsTx.get(historyRef(orgId, transactionId));
            return snap.exists ? ((snap.data() as Record<string, unknown>) ?? null) : null;
          },
          async getSubscriptionTransaction(subscriptionId, transactionId) {
            const snap = await fsTx.get(subTxRef(subscriptionId, transactionId));
            return snap.exists ? ((snap.data() as Record<string, unknown>) ?? null) : null;
          },
          setEvent(eventId, doc, merge = false) {
            const payload = {
              ...doc,
              processedAt: FieldValue.serverTimestamp()
            };
            if (merge) {
              fsTx.set(eventRef(eventId), payload, { merge: true });
            } else {
              fsTx.set(eventRef(eventId), payload);
            }
          },
          mergeOrgBilling(orgId, fields) {
            fsTx.set(
              orgRef(orgId),
              {
                ...fields,
                updatedAt: FieldValue.serverTimestamp()
              },
              { merge: true }
            );
          },
          upsertSubscription(subscriptionId, fields) {
            fsTx.set(
              subRef(subscriptionId),
              {
                ...fields,
                updatedAt: FieldValue.serverTimestamp()
              },
              { merge: true }
            );
          },
          recordBillingHistory(orgId, transactionId, record) {
            fsTx.set(
              historyRef(orgId, transactionId),
              {
                ...record,
                recordedAt: FieldValue.serverTimestamp()
              },
              { merge: true }
            );
          },
          recordSubscriptionTransaction(subscriptionId, transactionId, record) {
            fsTx.set(
              subTxRef(subscriptionId, transactionId),
              {
                ...record,
                recordedAt: FieldValue.serverTimestamp()
              },
              { merge: true }
            );
          },
          recordAuditLog(orgId, eventId, entry) {
            fsTx.set(
              auditRef(orgId, eventId),
              {
                ...entry,
                recordedAt: FieldValue.serverTimestamp()
              },
              { merge: true }
            );
          }
        };

        return fn(ctx);
      });
    },

    async claimEvent(eventId, meta, nowMs) {
      const db = dbFactory();
      const ref = db.collection(PADDLE_EVENTS_COLLECTION).doc(eventId);
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (snap.exists) {
          const existing = snap.data() as StoredPaddleEventDoc | undefined;
          if (existing?.status === "completed") {
            return { status: "duplicate" as const, previousResult: parseStoredResult(existing.result) };
          }
          if (
            existing?.status === "processing" &&
            typeof existing.claimedAt === "number" &&
            nowMs - existing.claimedAt < LEASE_MS
          ) {
            return { status: "in_progress" as const };
          }
        }

        const doc: StoredPaddleEventDoc = {
          eventId: meta.eventId,
          eventType: meta.eventType,
          orgId: meta.orgId,
          status: "processing",
          schemaVersion: PADDLE_EVENT_SCHEMA_VERSION,
          claimedAt: nowMs,
          traceId: meta.traceId
        };
        tx.set(ref, doc);
        return { status: "claimed" as const };
      });
    },

    async completeEvent(eventId, result) {
      const db = dbFactory();
      await db.collection(PADDLE_EVENTS_COLLECTION).doc(eventId).set(
        {
          status: "completed",
          completedAt: Date.now(),
          action: result.action,
          orgId: result.orgId ?? null,
          subscriptionId: result.subscriptionId ?? null,
          result: JSON.stringify(result),
          processedAt: FieldValue.serverTimestamp()
        },
        { merge: true }
      );
    },

    async releaseEvent(eventId) {
      const db = dbFactory();
      await db.collection(PADDLE_EVENTS_COLLECTION).doc(eventId).delete();
    },

    async mergeOrgBilling(orgId, fields, options) {
      const db = dbFactory();
      const payload: Record<string, unknown> = {
        ...fields,
        updatedAt: FieldValue.serverTimestamp()
      };
      if (options?.incrementDunning) {
        payload.dunningAttempts = FieldValue.increment(1);
      }
      await db.doc(`orgs/${orgId}`).set(payload, { merge: true });
    },

    async upsertSubscription(subscriptionId, fields, options) {
      const db = dbFactory();
      const payload: Record<string, unknown> = {
        ...fields,
        updatedAt: FieldValue.serverTimestamp()
      };
      if (options?.incrementDunning) {
        payload.dunningAttempts = FieldValue.increment(1);
      }
      await db.collection(PADDLE_SUBSCRIPTIONS_COLLECTION).doc(subscriptionId).set(payload, {
        merge: true
      });
    },

    async getSubscription(subscriptionId) {
      const db = dbFactory();
      const snap = await db.collection(PADDLE_SUBSCRIPTIONS_COLLECTION).doc(subscriptionId).get();
      return snap.exists ? ((snap.data() as Record<string, unknown>) ?? null) : null;
    },

    async recordBillingHistory(orgId, transactionId, record) {
      const db = dbFactory();
      await db
        .doc(`orgs/${orgId}/billingHistory/${transactionId}`)
        .set({ ...record, recordedAt: FieldValue.serverTimestamp() }, { merge: true });
    },

    async recordSubscriptionTransaction(subscriptionId, transactionId, record) {
      const db = dbFactory();
      await db
        .doc(`${PADDLE_SUBSCRIPTIONS_COLLECTION}/${subscriptionId}/transactions/${transactionId}`)
        .set({ ...record, recordedAt: FieldValue.serverTimestamp() }, { merge: true });
    },

    async recordAuditLog(orgId, eventId, entry) {
      const db = dbFactory();
      await db
        .doc(`orgs/${orgId}/billingAuditLogs/${eventId}`)
        .set({ ...entry, recordedAt: FieldValue.serverTimestamp() }, { merge: true });
    }
  };
}

const KNOWN_TIERS: Array<{ tier: SubscriptionTier; seatLimit: number }> = [
  { tier: "individual", seatLimit: 1 },
  { tier: "starter", seatLimit: 5 },
  { tier: "growth", seatLimit: 20 },
  { tier: "pro", seatLimit: 50 },
  { tier: "enterprise", seatLimit: 150 }
];

const KNOWN_CYCLES: BillingCycle[] = ["monthly", "annual"];

/**
 * Resolves a Paddle subscription's tier, base seat limit, and billing cycle from
 * configured env price IDs, item price description/name, product name, billing_cycle,
 * or custom_data.tier.
 */
export function resolvePaddleTierInfo(
  data: PaddleWebhookEventData,
  customData?: PaddleCustomData | null,
  env: NodeJS.ProcessEnv = process.env
): TierInfo | null {
  const item = data.items?.[0];
  const priceId = item?.price?.id?.trim() || "";

  // 1. Exact match against configured PADDLE_PRICE_<TIER>_<CYCLE> environment variables.
  if (priceId) {
    for (const { tier, seatLimit } of KNOWN_TIERS) {
      for (const billingCycle of KNOWN_CYCLES) {
        const envKey = `PADDLE_PRICE_${tier.toUpperCase()}_${billingCycle.toUpperCase()}`;
        if (env[envKey] && env[envKey] === priceId) {
          return { tier, seatLimit, billingCycle };
        }
      }
    }
  }

  const priceName = item?.price?.name || "";
  const priceDescription = item?.price?.description || "";
  const productName = item?.product?.name || "";
  const customTier = typeof customData?.tier === "string" ? customData.tier : "";
  const interval = item?.price?.billing_cycle?.interval?.toLowerCase() || "";
  const cycleHint = interval === "year" || interval === "annual" ? "annual" : "";

  const planDescriptor = [priceName, priceDescription, customTier, priceId, cycleHint]
    .filter(Boolean)
    .join(" ")
    .trim();

  if (!planDescriptor && !productName) {
    return null;
  }

  return resolveTierInfo(planDescriptor, productName);
}

function parseMinorAmount(raw: string | number | undefined | null): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

function extractQuantity(data: PaddleWebhookEventData): number {
  const raw = data.items?.[0]?.quantity;
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) {
    return raw;
  }
  return 1;
}

function extractCustomData(payload: PaddleNotificationPayload): PaddleCustomData | null {
  return payload.data?.custom_data ?? payload.custom_data ?? null;
}

/** Extracts orgId from `data.custom_data` or top-level `custom_data`. */
export function extractPaddleOrgId(payload: PaddleNotificationPayload): string | null {
  const sources = [payload.data?.custom_data, payload.custom_data];
  for (const src of sources) {
    if (!src || typeof src !== "object") continue;
    const candidate = src.orgId ?? src.org_id;
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

function extractPaddleUserId(payload: PaddleNotificationPayload): string | null {
  const sources = [payload.data?.custom_data, payload.custom_data];
  for (const src of sources) {
    if (!src || typeof src !== "object") continue;
    const candidate = src.userId ?? src.user_id;
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

function normalizePaddleStatus(rawStatus: string | undefined | null, fallback: string): string {
  const s = (rawStatus || "").trim().toLowerCase();
  if (s === "active" || s === "trialing" || s === "past_due" || s === "paused" || s === "canceled") {
    return s;
  }
  if (s === "cancelled") return "canceled";
  return fallback;
}

function readNonEmptyString(val: unknown): string | null {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

function readFiniteNumber(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function parseStoredResult(raw: string | undefined): PaddleWebhookProcessResult | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as PaddleWebhookProcessResult;
  } catch {
    return undefined;
  }
}

function buildAuditEntry(
  eventId: string,
  eventType: string,
  action: PaddleWebhookAction,
  orgId: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    schemaVersion: PADDLE_EVENT_SCHEMA_VERSION,
    provider: "paddle",
    eventId,
    eventType,
    action,
    orgId,
    traceId: getTraceId() ?? null,
    ...extra
  };
}

function isSubscriptionLifecycleEvent(eventType: string): boolean {
  return (
    eventType === "subscription.created" ||
    eventType === "subscription.activated" ||
    eventType === "subscription.updated" ||
    eventType === "subscription.resumed" ||
    eventType === "subscription.paused" ||
    eventType === "subscription.trialing" ||
    eventType === "subscription.canceled" ||
    eventType === "subscription.past_due" ||
    eventType === "transaction.payment_failed"
  );
}

interface PlannedMutation {
  orgWrite?: { orgId: string; fields: Record<string, unknown>; incrementDunning?: boolean };
  subWrite?: { subscriptionId: string; fields: Record<string, unknown>; incrementDunning?: boolean };
  billingHistoryWrite?: { orgId: string; transactionId: string; record: Record<string, unknown> };
  subTxWrite?: { subscriptionId: string; transactionId: string; record: Record<string, unknown> };
  auditWrite?: { orgId: string; eventId: string; entry: Record<string, unknown> };
  result: PaddleWebhookProcessResult;
  disposition: PaddleEventDisposition;
  applied: boolean;
  staleReason?: string | null;
  logLevel?: "info" | "warn";
  logMessage?: string;
  logFields?: Record<string, unknown>;
}

/**
 * Pure deterministic state-machine transition planner.
 * Computes exact document mutations and outcome from pre-read state without
 * performing any I/O, guaranteeing strict read-before-write transaction safety.
 */
function planPaddleStateTransition(params: {
  payload: PaddleNotificationPayload;
  orgId: string | null;
  userId: string | null;
  existingOrg: Record<string, unknown> | null;
  existingSub: Record<string, unknown> | null;
  existingBillingHistory: Record<string, unknown> | null;
  existingSubTx: Record<string, unknown> | null;
  env: NodeJS.ProcessEnv;
  nowMs: number;
  traceId: string | null;
}): PlannedMutation {
  const {
    payload,
    orgId,
    userId,
    existingOrg,
    existingSub,
    existingBillingHistory,
    existingSubTx,
    env,
    nowMs,
    traceId
  } = params;

  const { event_type: eventType, data } = payload;
  const eventId = payload.event_id || `evt_${data.id}_${nowMs}`;
  const customData = extractCustomData(payload);
  const item = data.items?.[0];
  const totals = data.details?.totals;
  const unit = item?.price?.unit_price;
  const subtotal = parseMinorAmount(totals?.subtotal);
  const tax = parseMinorAmount(totals?.tax);
  const total = parseMinorAmount(totals?.total) ?? parseMinorAmount(unit?.amount);
  const currency = totals?.currency_code || data.currency_code || unit?.currency_code || "USD";
  const subscriptionId = data.subscription_id || data.id;
  const auditId = payload.event_id || eventId;

  const incomingOccurredAt = readNonEmptyString(payload.occurred_at);
  const incomingOccurredAtMs = parseOccurredAtMs(incomingOccurredAt);
  const incomingRank = getPaddleEventRank(eventType);

  // Monotonic out-of-order check for subscription lifecycle events
  if (isSubscriptionLifecycleEvent(eventType)) {
    const subLastMs =
      readFiniteNumber(existingSub?.lastEventOccurredAtMs) ??
      parseOccurredAtMs(readNonEmptyString(existingSub?.lastEventOccurredAt));
    const subLastRank = readFiniteNumber(existingSub?.lastEventRank) ?? 0;

    let staleReason: string | null = null;
    if (
      compareEventOrdering(
        { occurredAtMs: incomingOccurredAtMs, rank: incomingRank },
        { lastOccurredAtMs: subLastMs, lastEventRank: subLastRank }
      ) === "stale"
    ) {
      staleReason = "stale_subscription_event";
    } else if (existingOrg) {
      const orgSubId =
        readNonEmptyString(existingOrg.paddleSubscriptionId) ??
        readNonEmptyString(existingOrg.billingSubscriptionId);
      const orgLastMs =
        readFiniteNumber(existingOrg.lastBillingEventOccurredAtMs) ??
        parseOccurredAtMs(readNonEmptyString(existingOrg.lastBillingEventOccurredAt));
      const orgLastRank = readFiniteNumber(existingOrg.lastBillingEventRank) ?? 0;

      if (orgSubId && orgSubId === subscriptionId) {
        if (
          compareEventOrdering(
            { occurredAtMs: incomingOccurredAtMs, rank: incomingRank },
            { lastOccurredAtMs: orgLastMs, lastEventRank: orgLastRank }
          ) === "stale"
        ) {
          staleReason = "stale_org_billing_event";
        }
      } else if (orgSubId && orgSubId !== subscriptionId) {
        if (incomingOccurredAtMs !== null && orgLastMs !== null && incomingOccurredAtMs < orgLastMs) {
          staleReason = "superseded_by_newer_subscription";
        }
      }
    }

    if (staleReason) {
      const staleResult: PaddleWebhookProcessResult = {
        received: true,
        stale: true,
        disposition: "stale_out_of_order",
        staleReason,
        action: "stale_event_ignored",
        eventId: payload.event_id ?? null,
        eventType,
        orgId,
        subscriptionId
      };
      return {
        ...(orgId
          ? {
              auditWrite: {
                orgId,
                eventId: auditId,
                entry: buildAuditEntry(auditId, eventType, "stale_event_ignored", orgId, {
                  subscriptionId,
                  staleReason,
                  occurredAt: incomingOccurredAt,
                  occurredAtMs: incomingOccurredAtMs,
                  eventRank: incomingRank
                })
              }
            }
          : {}),
        result: staleResult,
        disposition: "stale_out_of_order",
        applied: false,
        staleReason,
        logLevel: "info",
        logMessage: "Stale out-of-order Paddle webhook event suppressed",
        logFields: {
          eventId: payload.event_id,
          eventType,
          orgId,
          subscriptionId,
          staleReason
        }
      };
    }
  }

  const orgWatermarkFields =
    incomingOccurredAtMs !== null
      ? {
          lastBillingEventOccurredAt: incomingOccurredAt,
          lastBillingEventOccurredAtMs: incomingOccurredAtMs,
          lastBillingEventRank: incomingRank
        }
      : {};

  const subWatermarkFields =
    incomingOccurredAtMs !== null
      ? {
          lastEventOccurredAt: incomingOccurredAt,
          lastEventOccurredAtMs: incomingOccurredAtMs,
          lastEventRank: incomingRank
        }
      : {};

  // 1. subscription.created / subscription.activated
  if (eventType === "subscription.created" || eventType === "subscription.activated") {
    if (!orgId) {
      return {
        result: {
          received: true,
          action: "missing_org_id",
          disposition: "missing_org_id",
          eventId: payload.event_id ?? null,
          eventType
        },
        disposition: "missing_org_id",
        applied: false,
        logLevel: "warn",
        logMessage: "Paddle subscription activation event missing orgId",
        logFields: { eventId: payload.event_id, eventType, subscriptionId }
      };
    }

    const tierInfo = resolvePaddleTierInfo(data, customData, env) ?? {
      tier: "starter" as SubscriptionTier,
      seatLimit: 5,
      billingCycle: "monthly" as BillingCycle
    };
    const quantity = extractQuantity(data);
    const seatLimit = tierInfo.seatLimit * quantity;
    const status =
      eventType === "subscription.activated"
        ? "active"
        : normalizePaddleStatus(data.status, "active");
    const periodStartsAt = data.current_billing_period?.starts_at || null;
    const periodEndsAt = data.current_billing_period?.ends_at || null;
    const renewsAt = data.next_billed_at || periodEndsAt || null;
    const paidAmount = total ?? subtotal;

    return {
      orgWrite: {
        orgId,
        fields: {
          billingSchemaVersion: BILLING_SCHEMA_VERSION,
          billingProvider: "paddle",
          tier: tierInfo.tier,
          subscriptionTier: tierInfo.tier,
          seatLimit,
          subscriptionQuantity: quantity,
          billingCycle: tierInfo.billingCycle,
          subscriptionStatus: status,
          paddleSubscriptionId: subscriptionId,
          paddleCustomerId: data.customer_id || null,
          paddlePriceId: item?.price?.id || null,
          billingSubscriptionId: subscriptionId,
          billingCustomerId: data.customer_id || "",
          paidAmount,
          subtotal,
          total,
          currency,
          subscriptionPaidAmount: paidAmount,
          subscriptionCurrency: currency,
          updatePaymentMethodUrl: data.management_urls?.update_payment_method || null,
          cancelSubscriptionUrl: data.management_urls?.cancel || null,
          subscriptionRenewsAt: renewsAt,
          currentBillingPeriodStartsAt: periodStartsAt,
          currentBillingPeriodEndsAt: periodEndsAt,
          subscriptionEndsAt: null,
          canceledAt: null,
          accessPreservedUntil: null,
          downgradeScheduled: false,
          dunningAttempts: 0,
          lastDunningAt: null,
          lastBillingEventId: payload.event_id || null,
          lastBillingEventType: eventType,
          ...orgWatermarkFields
        }
      },
      subWrite: {
        subscriptionId,
        fields: {
          schemaVersion: BILLING_SCHEMA_VERSION,
          provider: "paddle",
          subscriptionId,
          orgId,
          userId,
          customerId: data.customer_id || null,
          priceId: item?.price?.id || null,
          tier: tierInfo.tier,
          billingCycle: tierInfo.billingCycle,
          seatLimit,
          quantity,
          status,
          currency,
          total,
          subtotal,
          currentBillingPeriodStartsAt: periodStartsAt,
          currentBillingPeriodEndsAt: periodEndsAt,
          nextBilledAt: renewsAt,
          canceledAt: null,
          accessPreservedUntil: null,
          downgradeScheduled: false,
          dunningAttempts: 0,
          lastEventId: payload.event_id || null,
          lastEventType: eventType,
          ...subWatermarkFields
        }
      },
      auditWrite: {
        orgId,
        eventId: auditId,
        entry: buildAuditEntry(auditId, eventType, "subscription_activated", orgId, {
          subscriptionId,
          customerId: data.customer_id || null,
          priceId: item?.price?.id || null,
          tier: tierInfo.tier,
          billingCycle: tierInfo.billingCycle,
          quantity,
          seatLimit,
          subscriptionStatus: status
        })
      },
      result: {
        received: true,
        action: "subscription_activated",
        disposition: "applied",
        eventId: payload.event_id ?? null,
        eventType,
        orgId,
        subscriptionId,
        tier: tierInfo.tier,
        seatLimit,
        subscriptionStatus: status
      },
      disposition: "applied",
      applied: true,
      logLevel: "info",
      logMessage: "Paddle subscription activated",
      logFields: {
        eventId: payload.event_id,
        eventType,
        orgId,
        subscriptionId,
        tier: tierInfo.tier,
        seatLimit,
        status
      }
    };
  }

  // 2. subscription.updated (and status-lifecycle companions: resumed, paused, trialing)
  if (
    eventType === "subscription.updated" ||
    eventType === "subscription.resumed" ||
    eventType === "subscription.paused" ||
    eventType === "subscription.trialing"
  ) {
    if (!orgId) {
      return {
        result: {
          received: true,
          action: "missing_org_id",
          disposition: "missing_org_id",
          eventId: payload.event_id ?? null,
          eventType
        },
        disposition: "missing_org_id",
        applied: false,
        logLevel: "warn",
        logMessage: "Paddle subscription update event missing orgId",
        logFields: { eventId: payload.event_id, eventType, subscriptionId }
      };
    }

    const defaultStatus =
      eventType === "subscription.paused"
        ? "paused"
        : eventType === "subscription.trialing"
          ? "trialing"
          : "active";
    const status = normalizePaddleStatus(data.status, defaultStatus);
    const tierInfo = resolvePaddleTierInfo(data, customData, env);
    const hasItems = Array.isArray(data.items) && data.items.length > 0;
    const quantity = extractQuantity(data);
    const periodStartsAt = data.current_billing_period?.starts_at || null;
    const periodEndsAt = data.current_billing_period?.ends_at || null;
    const scheduledCancelAt =
      data.scheduled_change?.action === "cancel"
        ? data.scheduled_change.effective_at || periodEndsAt || null
        : null;
    const renewsAt = data.next_billed_at || periodEndsAt || null;

    const orgUpdate: Record<string, unknown> = {
      billingSchemaVersion: BILLING_SCHEMA_VERSION,
      billingProvider: "paddle",
      subscriptionStatus: status,
      paddleSubscriptionId: subscriptionId,
      billingSubscriptionId: subscriptionId,
      ...(data.customer_id ? { paddleCustomerId: data.customer_id, billingCustomerId: data.customer_id } : {}),
      ...(data.management_urls?.update_payment_method
        ? { updatePaymentMethodUrl: data.management_urls.update_payment_method }
        : {}),
      ...(data.management_urls?.cancel ? { cancelSubscriptionUrl: data.management_urls.cancel } : {}),
      ...(periodStartsAt ? { currentBillingPeriodStartsAt: periodStartsAt } : {}),
      ...(periodEndsAt ? { currentBillingPeriodEndsAt: periodEndsAt } : {}),
      ...(renewsAt ? { subscriptionRenewsAt: renewsAt } : {}),
      subscriptionEndsAt: scheduledCancelAt,
      cancelAtPeriodEnd: Boolean(scheduledCancelAt),
      ...(status === "active"
        ? {
            dunningAttempts: 0,
            lastDunningAt: null,
            canceledAt: null,
            accessPreservedUntil: null,
            downgradeScheduled: false
          }
        : {}),
      ...(total !== null ? { total, paidAmount: total, subscriptionPaidAmount: total } : {}),
      ...(subtotal !== null ? { subtotal } : {}),
      ...(currency ? { currency, subscriptionCurrency: currency } : {}),
      lastBillingEventId: payload.event_id || null,
      lastBillingEventType: eventType,
      ...orgWatermarkFields
    };

    const subUpdate: Record<string, unknown> = {
      schemaVersion: BILLING_SCHEMA_VERSION,
      provider: "paddle",
      subscriptionId,
      orgId,
      ...(data.customer_id ? { customerId: data.customer_id } : {}),
      status,
      ...(periodStartsAt ? { currentBillingPeriodStartsAt: periodStartsAt } : {}),
      ...(periodEndsAt ? { currentBillingPeriodEndsAt: periodEndsAt } : {}),
      ...(renewsAt ? { nextBilledAt: renewsAt } : {}),
      scheduledCancelAt,
      ...(status === "active"
        ? {
            dunningAttempts: 0,
            canceledAt: null,
            accessPreservedUntil: null,
            downgradeScheduled: false
          }
        : {}),
      lastEventId: payload.event_id || null,
      lastEventType: eventType,
      ...subWatermarkFields
    };

    let resolvedTier: SubscriptionTier | undefined;
    let resolvedSeatLimit: number | undefined;

    if (tierInfo) {
      resolvedTier = tierInfo.tier;
      resolvedSeatLimit = tierInfo.seatLimit * quantity;
      orgUpdate.tier = tierInfo.tier;
      orgUpdate.subscriptionTier = tierInfo.tier;
      orgUpdate.seatLimit = resolvedSeatLimit;
      orgUpdate.subscriptionQuantity = quantity;
      orgUpdate.billingCycle = tierInfo.billingCycle;
      if (item?.price?.id) orgUpdate.paddlePriceId = item.price.id;

      subUpdate.tier = tierInfo.tier;
      subUpdate.billingCycle = tierInfo.billingCycle;
      subUpdate.seatLimit = resolvedSeatLimit;
      subUpdate.quantity = quantity;
      if (item?.price?.id) subUpdate.priceId = item.price.id;
    } else if (hasItems && typeof item?.quantity === "number" && item.quantity > 0) {
      orgUpdate.subscriptionQuantity = quantity;
      subUpdate.quantity = quantity;
    }

    return {
      orgWrite: { orgId, fields: orgUpdate },
      subWrite: { subscriptionId, fields: subUpdate },
      auditWrite: {
        orgId,
        eventId: auditId,
        entry: buildAuditEntry(auditId, eventType, "subscription_updated", orgId, {
          subscriptionId,
          tier: resolvedTier ?? null,
          seatLimit: resolvedSeatLimit ?? null,
          quantity: hasItems ? quantity : null,
          subscriptionStatus: status,
          scheduledCancelAt
        })
      },
      result: {
        received: true,
        action: "subscription_updated",
        disposition: "applied",
        eventId: payload.event_id ?? null,
        eventType,
        orgId,
        subscriptionId,
        ...(resolvedTier ? { tier: resolvedTier } : {}),
        ...(resolvedSeatLimit !== undefined ? { seatLimit: resolvedSeatLimit } : {}),
        subscriptionStatus: status
      },
      disposition: "applied",
      applied: true,
      logLevel: "info",
      logMessage: "Paddle subscription updated",
      logFields: {
        eventId: payload.event_id,
        eventType,
        orgId,
        subscriptionId,
        tier: resolvedTier,
        seatLimit: resolvedSeatLimit,
        status
      }
    };
  }

  // 3. subscription.canceled
  if (eventType === "subscription.canceled") {
    if (!orgId) {
      return {
        result: {
          received: true,
          action: "missing_org_id",
          disposition: "missing_org_id",
          eventId: payload.event_id ?? null,
          eventType
        },
        disposition: "missing_org_id",
        applied: false,
        logLevel: "warn",
        logMessage: "Paddle subscription.canceled event missing orgId",
        logFields: { eventId: payload.event_id, eventType, subscriptionId }
      };
    }

    const periodEndsAt =
      data.current_billing_period?.ends_at ||
      (data.scheduled_change?.action === "cancel" ? data.scheduled_change.effective_at : null) ||
      null;
    const periodEndsMs = periodEndsAt ? Date.parse(periodEndsAt) : Number.NaN;
    const preserveAccess = Number.isFinite(periodEndsMs) && periodEndsMs > nowMs;
    const canceledAt = data.canceled_at || new Date(nowMs).toISOString();

    const action: PaddleWebhookAction = preserveAccess
      ? "subscription_canceled_grace_period"
      : "subscription_canceled_downgraded";

    const orgUpdate: Record<string, unknown> = {
      billingSchemaVersion: BILLING_SCHEMA_VERSION,
      billingProvider: "paddle",
      paddleSubscriptionId: subscriptionId,
      billingSubscriptionId: subscriptionId,
      subscriptionStatus: "canceled",
      canceledAt,
      subscriptionEndsAt: preserveAccess ? periodEndsAt : canceledAt,
      currentBillingPeriodEndsAt: periodEndsAt,
      accessPreservedUntil: preserveAccess ? periodEndsAt : null,
      downgradeScheduled: preserveAccess,
      lastBillingEventId: payload.event_id || null,
      lastBillingEventType: eventType,
      ...orgWatermarkFields,
      ...(preserveAccess
        ? {}
        : {
            tier: "community",
            subscriptionTier: "community",
            seatLimit: 1
          })
    };

    const subUpdate: Record<string, unknown> = {
      schemaVersion: BILLING_SCHEMA_VERSION,
      provider: "paddle",
      subscriptionId,
      orgId,
      status: "canceled",
      canceledAt,
      currentBillingPeriodEndsAt: periodEndsAt,
      accessPreservedUntil: preserveAccess ? periodEndsAt : null,
      downgradeScheduled: preserveAccess,
      ...(preserveAccess ? {} : { tier: "community", seatLimit: 1 }),
      lastEventId: payload.event_id || null,
      lastEventType: eventType,
      ...subWatermarkFields
    };

    return {
      orgWrite: { orgId, fields: orgUpdate },
      subWrite: { subscriptionId, fields: subUpdate },
      auditWrite: {
        orgId,
        eventId: auditId,
        entry: buildAuditEntry(auditId, eventType, action, orgId, {
          subscriptionId,
          subscriptionStatus: "canceled",
          canceledAt,
          accessPreservedUntil: preserveAccess ? periodEndsAt : null,
          downgradedToCommunity: !preserveAccess
        })
      },
      result: {
        received: true,
        action,
        disposition: "applied",
        eventId: payload.event_id ?? null,
        eventType,
        orgId,
        subscriptionId,
        ...(preserveAccess ? {} : { tier: "community", seatLimit: 1 }),
        subscriptionStatus: "canceled"
      },
      disposition: "applied",
      applied: true,
      logLevel: "info",
      logMessage: "Paddle subscription canceled",
      logFields: {
        eventId: payload.event_id,
        eventType,
        orgId,
        subscriptionId,
        preserveAccess,
        accessPreservedUntil: preserveAccess ? periodEndsAt : null
      }
    };
  }

  // 4. subscription.past_due (and transaction.payment_failed dunning signal)
  if (eventType === "subscription.past_due" || eventType === "transaction.payment_failed") {
    if (!orgId) {
      return {
        result: {
          received: true,
          action: "missing_org_id",
          disposition: "missing_org_id",
          eventId: payload.event_id ?? null,
          eventType
        },
        disposition: "missing_org_id",
        applied: false,
        logLevel: "warn",
        logMessage: "Paddle dunning event missing orgId",
        logFields: { eventId: payload.event_id, eventType, subscriptionId }
      };
    }

    const dunningAt = payload.occurred_at || new Date(nowMs).toISOString();
    const nextOrgDunning = (Number(existingOrg?.dunningAttempts) || 0) + 1;
    const nextSubDunning = (Number(existingSub?.dunningAttempts) || 0) + 1;

    return {
      orgWrite: {
        orgId,
        incrementDunning: true,
        fields: {
          billingSchemaVersion: BILLING_SCHEMA_VERSION,
          billingProvider: "paddle",
          subscriptionStatus: "past_due",
          paddleSubscriptionId: subscriptionId,
          billingSubscriptionId: subscriptionId,
          dunningAttempts: nextOrgDunning,
          lastDunningAt: dunningAt,
          ...(data.management_urls?.update_payment_method
            ? { updatePaymentMethodUrl: data.management_urls.update_payment_method }
            : {}),
          lastBillingEventId: payload.event_id || null,
          lastBillingEventType: eventType,
          ...orgWatermarkFields
        }
      },
      subWrite: {
        subscriptionId,
        incrementDunning: true,
        fields: {
          schemaVersion: BILLING_SCHEMA_VERSION,
          provider: "paddle",
          subscriptionId,
          orgId,
          status: "past_due",
          dunningAttempts: nextSubDunning,
          lastDunningAt: dunningAt,
          lastEventId: payload.event_id || null,
          lastEventType: eventType,
          ...subWatermarkFields
        }
      },
      auditWrite: {
        orgId,
        eventId: auditId,
        entry: buildAuditEntry(auditId, eventType, "subscription_past_due_recorded", orgId, {
          kind: "dunning",
          subscriptionId,
          transactionId: eventType === "transaction.payment_failed" ? data.id : null,
          subscriptionStatus: "past_due",
          dunningAt,
          updatePaymentMethodUrl: data.management_urls?.update_payment_method || null
        })
      },
      result: {
        received: true,
        action: "subscription_past_due_recorded",
        disposition: "applied",
        eventId: payload.event_id ?? null,
        eventType,
        orgId,
        subscriptionId,
        subscriptionStatus: "past_due"
      },
      disposition: "applied",
      applied: true,
      logLevel: "warn",
      logMessage: "Paddle subscription past_due dunning recorded",
      logFields: {
        eventId: payload.event_id,
        eventType,
        orgId,
        subscriptionId,
        dunningAt
      }
    };
  }

  // 5. transaction.completed
  if (eventType === "transaction.completed") {
    const transactionId = data.id;
    const subId = data.subscription_id || null;
    if (!orgId && !subId) {
      return {
        result: {
          received: true,
          action: "missing_org_id",
          disposition: "missing_org_id",
          eventId: payload.event_id ?? null,
          eventType,
          transactionId
        },
        disposition: "missing_org_id",
        applied: false,
        logLevel: "warn",
        logMessage: "Paddle transaction.completed event missing orgId and subscription_id",
        logFields: { eventId: payload.event_id, transactionId }
      };
    }

    // Transaction-level deduplication: suppress double-credit if a different event_id
    // already recorded this transactionId.
    const alreadyCredited =
      existingBillingHistory !== null || (!orgId && existingSubTx !== null);
    if (alreadyCredited) {
      const dupTxResult: PaddleWebhookProcessResult = {
        received: true,
        duplicate: true,
        disposition: "duplicate_transaction_ignored",
        action: "duplicate_transaction_ignored",
        eventId: payload.event_id ?? null,
        eventType,
        orgId,
        subscriptionId: subId,
        transactionId
      };
      return {
        ...(orgId
          ? {
              auditWrite: {
                orgId,
                eventId: auditId,
                entry: buildAuditEntry(auditId, eventType, "duplicate_transaction_ignored", orgId, {
                  transactionId,
                  subscriptionId: subId,
                  originalEventId: readNonEmptyString(
                    existingBillingHistory?.eventId ?? existingSubTx?.eventId
                  )
                })
              }
            }
          : {}),
        result: dupTxResult,
        disposition: "duplicate_transaction_ignored",
        applied: false,
        logLevel: "info",
        logMessage: "Duplicate Paddle transaction credit suppressed",
        logFields: {
          eventId: payload.event_id,
          orgId,
          subscriptionId: subId,
          transactionId
        }
      };
    }

    const billedAt = data.billed_at || payload.occurred_at || new Date(nowMs).toISOString();
    const billedAtMs =
      parseOccurredAtMs(data.billed_at) ?? parseOccurredAtMs(payload.occurred_at) ?? nowMs;

    const receiptRecord: Record<string, unknown> = {
      schemaVersion: BILLING_SCHEMA_VERSION,
      provider: "paddle",
      transactionId,
      eventId: payload.event_id || null,
      orgId,
      subscriptionId: subId,
      customerId: data.customer_id || null,
      status: data.status || "completed",
      origin: data.origin || null,
      invoiceId: data.invoice_id || null,
      invoiceNumber: data.invoice_number || null,
      receiptUrl: data.receipt_url || data.checkout?.url || null,
      subtotal,
      tax,
      total,
      currency,
      billedAt,
      billedAtMs,
      billingPeriodStartsAt: data.billing_period?.starts_at || null,
      billingPeriodEndsAt: data.billing_period?.ends_at || null,
      traceId
    };

    const existingLastPaymentMs =
      readFiniteNumber(existingOrg?.lastPaymentAtMs) ??
      parseOccurredAtMs(readNonEmptyString(existingOrg?.lastPaymentAt));
    const isLatestPayment = existingLastPaymentMs === null || billedAtMs >= existingLastPaymentMs;
    const nextCreditedCount = (Number(existingOrg?.creditedTransactionCount) || 0) + 1;

    return {
      ...(orgId
        ? {
            billingHistoryWrite: { orgId, transactionId, record: receiptRecord },
            orgWrite: {
              orgId,
              fields: {
                billingSchemaVersion: BILLING_SCHEMA_VERSION,
                billingProvider: "paddle",
                creditedTransactionCount: nextCreditedCount,
                ...(isLatestPayment
                  ? {
                      lastTransactionId: transactionId,
                      lastPaymentAt: billedAt,
                      lastPaymentAtMs: billedAtMs,
                      ...(total !== null ? { lastPaidAmount: total, subscriptionPaidAmount: total } : {}),
                      ...(currency ? { subscriptionCurrency: currency } : {}),
                      lastBillingEventId: payload.event_id || null,
                      lastBillingEventType: eventType
                    }
                  : {})
              }
            },
            auditWrite: {
              orgId,
              eventId: auditId,
              entry: buildAuditEntry(auditId, eventType, "transaction_recorded", orgId, {
                transactionId,
                subscriptionId: subId,
                total,
                currency,
                invoiceNumber: data.invoice_number || null,
                billedAt,
                isLatestPayment
              })
            }
          }
        : {}),
      ...(subId
        ? {
            subTxWrite: { subscriptionId: subId, transactionId, record: receiptRecord }
          }
        : {}),
      result: {
        received: true,
        action: "transaction_recorded",
        disposition: "applied",
        eventId: payload.event_id ?? null,
        eventType,
        orgId,
        subscriptionId: subId,
        transactionId
      },
      disposition: "applied",
      applied: true,
      logLevel: "info",
      logMessage: "Paddle transaction recorded",
      logFields: {
        eventId: payload.event_id,
        orgId,
        subscriptionId: subId,
        transactionId,
        total,
        currency
      }
    };
  }

  return {
    result: {
      received: true,
      action: "unhandled_event_ignored",
      disposition: "unhandled_event_ignored",
      eventId: payload.event_id ?? null,
      eventType,
      orgId
    },
    disposition: "unhandled_event_ignored",
    applied: false,
    logLevel: "info",
    logMessage: "Unhandled Paddle webhook event ignored",
    logFields: { eventId: payload.event_id, eventType, orgId }
  };
}

function emitPlannedLog(plan: PlannedMutation): void {
  if (!plan.logMessage) return;
  const fields = { action: "paddleWebhook", ...(plan.logFields ?? {}) };
  if (plan.logLevel === "warn") {
    logger.warn(plan.logMessage, fields);
  } else {
    logger.info(plan.logMessage, fields);
  }
}

export interface ProcessPaddleEventOptions {
  store?: PaddleWebhookStore;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Skip idempotency store (useful only when event_id is absent in direct unit tests). */
  skipIdempotency?: boolean;
}

/**
 * Core Paddle Billing v2 event processor & subscription lifecycle state machine.
 * When `store.runAtomicTransaction` is available (default Firestore path),
 * idempotency claim, state reads, monotonic ordering checks, state writes,
 * audit logging, and event completion commit in a single atomic transaction.
 */
export async function processPaddleEvent(
  payload: PaddleNotificationPayload,
  options: ProcessPaddleEventOptions = {}
): Promise<PaddleWebhookProcessResult> {
  const eventType = payload?.event_type;
  const data = payload?.data;
  if (!eventType || !data || !data.id) {
    throw new Error("Invalid Paddle webhook payload: missing event_type or data.id");
  }

  let eventId: string | null = null;
  if (payload.event_id !== undefined && payload.event_id !== null) {
    const validated = validatePaddleEventId(payload.event_id);
    if (!validated) {
      throw new PaddleInvalidEventIdError(payload.event_id);
    }
    eventId = validated;
  }

  const store = options.store ?? firestorePaddleWebhookStore();
  const env = options.env ?? process.env;
  const nowMs = (options.now ?? Date.now)();
  const directOrgId = extractPaddleOrgId(payload);
  const userId = extractPaddleUserId(payload);
  const traceId = getTraceId() ?? null;
  const payloadHash = computePayloadHash(payload);

  if (directOrgId) {
    setContext({ orgId: directOrgId });
  }

  // Safe rollout gate: operators can disable Paddle webhook mutations via feature flag.
  if (
    !isFeatureEnabled(
      PADDLE_WEBHOOK_FLAG,
      { orgId: directOrgId ?? undefined, userId: userId ?? undefined },
      true
    )
  ) {
    logger.warn("Paddle webhook processing disabled by feature flag", {
      action: "paddleWebhook",
      eventId,
      eventType,
      orgId: directOrgId
    });
    return {
      received: true,
      action: "feature_flag_disabled",
      eventId,
      eventType,
      orgId: directOrgId
    };
  }

  // Atomic single-transaction path (production Firestore & transactional test mocks).
  if (store.runAtomicTransaction) {
    const lookupSubId =
      eventType === "transaction.completed"
        ? data.subscription_id || null
        : data.subscription_id || data.id;

    const outcome = await store.runAtomicTransaction(async (tx) => {
      // Phase 1: READS ONLY (strictly before any write)
      let existingEvent: StoredPaddleEventDoc | null = null;
      if (eventId && !options.skipIdempotency) {
        existingEvent = await tx.getEvent(eventId);
        if (existingEvent?.status === "completed") {
          const previousResult = parseStoredResult(existingEvent.result);
          const payloadHashMismatch = Boolean(
            existingEvent.payloadHash && existingEvent.payloadHash !== payloadHash
          );
          return {
            kind: "duplicate" as const,
            previousResult,
            payloadHashMismatch,
            orgId: previousResult?.orgId ?? existingEvent.orgId ?? directOrgId,
            subscriptionId: previousResult?.subscriptionId ?? existingEvent.subscriptionId ?? null
          };
        }
        if (
          existingEvent?.status === "processing" &&
          typeof existingEvent.claimedAt === "number" &&
          nowMs - existingEvent.claimedAt < LEASE_MS
        ) {
          throw new PaddleEventInProgressError(eventId);
        }
      }

      const existingSub = lookupSubId ? await tx.getSubscription(lookupSubId) : null;
      const resolvedOrgId = directOrgId ?? readNonEmptyString(existingSub?.orgId);
      const existingOrg = resolvedOrgId ? await tx.getOrg(resolvedOrgId) : null;

      let existingBillingHistory: Record<string, unknown> | null = null;
      let existingSubTx: Record<string, unknown> | null = null;
      if (eventType === "transaction.completed") {
        existingBillingHistory = resolvedOrgId
          ? await tx.getBillingHistory(resolvedOrgId, data.id)
          : null;
        existingSubTx = data.subscription_id
          ? await tx.getSubscriptionTransaction(data.subscription_id, data.id)
          : null;
      }

      // Phase 2: PURE DETERMINISTIC PLANNING
      const plan = planPaddleStateTransition({
        payload,
        orgId: resolvedOrgId,
        userId,
        existingOrg,
        existingSub,
        existingBillingHistory,
        existingSubTx,
        env,
        nowMs,
        traceId
      });

      // Phase 3: ATOMIC WRITES ONLY
      if (plan.billingHistoryWrite) {
        tx.recordBillingHistory(
          plan.billingHistoryWrite.orgId,
          plan.billingHistoryWrite.transactionId,
          plan.billingHistoryWrite.record
        );
      }
      if (plan.orgWrite) {
        tx.mergeOrgBilling(plan.orgWrite.orgId, plan.orgWrite.fields);
      }
      if (plan.subWrite) {
        tx.upsertSubscription(plan.subWrite.subscriptionId, plan.subWrite.fields);
      }
      if (plan.subTxWrite) {
        tx.recordSubscriptionTransaction(
          plan.subTxWrite.subscriptionId,
          plan.subTxWrite.transactionId,
          plan.subTxWrite.record
        );
      }
      if (plan.auditWrite) {
        tx.recordAuditLog(plan.auditWrite.orgId, plan.auditWrite.eventId, plan.auditWrite.entry);
      }

      if (eventId && !options.skipIdempotency) {
        const occurredAt = readNonEmptyString(payload.occurred_at);
        const eventLogDoc: Record<string, unknown> = {
          eventId,
          eventType,
          orgId: plan.result.orgId ?? resolvedOrgId ?? null,
          subscriptionId: plan.result.subscriptionId ?? lookupSubId ?? null,
          transactionId: plan.result.transactionId ?? null,
          status: "completed",
          schemaVersion: PADDLE_EVENT_SCHEMA_VERSION,
          claimedAt: existingEvent?.claimedAt ?? nowMs,
          completedAt: nowMs,
          traceId,
          payloadHash,
          occurredAt,
          occurredAtMs: parseOccurredAtMs(occurredAt),
          eventRank: getPaddleEventRank(eventType),
          disposition: plan.disposition,
          applied: plan.applied,
          action: plan.result.action,
          staleReason: plan.staleReason ?? null,
          result: JSON.stringify(plan.result)
        };
        tx.setEvent(eventId, eventLogDoc, false);
      }

      return { kind: "processed" as const, resolvedOrgId, plan };
    });

    if (outcome.kind === "duplicate") {
      if (outcome.orgId) setContext({ orgId: outcome.orgId });
      if (outcome.payloadHashMismatch) {
        logger.warn("Duplicate Paddle event_id received with modified payload hash", {
          action: "paddleWebhook",
          eventId,
          eventType,
          orgId: outcome.orgId
        });
      } else {
        logger.info("Duplicate Paddle webhook event suppressed", {
          action: "paddleWebhook",
          eventId,
          eventType,
          orgId: outcome.orgId
        });
      }
      return {
        received: true,
        duplicate: true,
        disposition: "duplicate",
        action: "duplicate_ignored",
        eventId,
        eventType,
        orgId: outcome.orgId,
        subscriptionId: outcome.subscriptionId
      };
    }

    if (outcome.resolvedOrgId) {
      setContext({ orgId: outcome.resolvedOrgId });
    }
    emitPlannedLog(outcome.plan);
    return outcome.plan.result;
  }

  // Legacy store fallback path (supports custom `PaddleWebhookStore` implementations
  // that omit `runAtomicTransaction`).
  let orgId = directOrgId;
  const lookupSubId =
    eventType === "transaction.completed" ? data.subscription_id || null : data.subscription_id || data.id;
  const existingSub = lookupSubId ? await store.getSubscription(lookupSubId) : null;
  if (!orgId && existingSub && typeof existingSub.orgId === "string" && existingSub.orgId.trim()) {
    orgId = existingSub.orgId.trim();
  }
  if (orgId) {
    setContext({ orgId });
  }

  if (eventId && !options.skipIdempotency) {
    const claim = await store.claimEvent(
      eventId,
      { eventId, eventType, orgId, traceId },
      nowMs
    );

    if (claim.status === "duplicate") {
      logger.info("Duplicate Paddle webhook event suppressed", {
        action: "paddleWebhook",
        eventId,
        eventType,
        orgId
      });
      return {
        received: true,
        duplicate: true,
        disposition: "duplicate",
        action: "duplicate_ignored",
        eventId,
        eventType,
        orgId: claim.previousResult?.orgId ?? orgId,
        subscriptionId: claim.previousResult?.subscriptionId ?? null
      };
    }

    if (claim.status === "in_progress") {
      throw new PaddleEventInProgressError(eventId);
    }
  }

  try {
    const plan = planPaddleStateTransition({
      payload,
      orgId,
      userId,
      existingOrg: null,
      existingSub,
      existingBillingHistory: null,
      existingSubTx: null,
      env,
      nowMs,
      traceId
    });

    if (plan.billingHistoryWrite) {
      await store.recordBillingHistory(
        plan.billingHistoryWrite.orgId,
        plan.billingHistoryWrite.transactionId,
        plan.billingHistoryWrite.record
      );
    }
    if (plan.orgWrite) {
      const legacyOrgFields = { ...plan.orgWrite.fields };
      if (plan.orgWrite.incrementDunning) {
        delete legacyOrgFields.dunningAttempts;
      }
      await store.mergeOrgBilling(plan.orgWrite.orgId, legacyOrgFields, {
        incrementDunning: plan.orgWrite.incrementDunning
      });
    }
    if (plan.subWrite) {
      const legacySubFields = { ...plan.subWrite.fields };
      if (plan.subWrite.incrementDunning) {
        delete legacySubFields.dunningAttempts;
      }
      await store.upsertSubscription(plan.subWrite.subscriptionId, legacySubFields, {
        incrementDunning: plan.subWrite.incrementDunning
      });
    }
    if (plan.subTxWrite) {
      await store.recordSubscriptionTransaction(
        plan.subTxWrite.subscriptionId,
        plan.subTxWrite.transactionId,
        plan.subTxWrite.record
      );
    }
    if (plan.auditWrite) {
      await store.recordAuditLog(
        plan.auditWrite.orgId,
        plan.auditWrite.eventId,
        plan.auditWrite.entry
      );
    }

    emitPlannedLog(plan);

    if (eventId && !options.skipIdempotency) {
      await store.completeEvent(eventId, plan.result);
    }

    return plan.result;
  } catch (err) {
    if (eventId && !options.skipIdempotency) {
      await store.releaseEvent(eventId).catch(() => undefined);
    }
    throw err;
  }
}

export interface HandlePaddleHttpOptions {
  secret?: string;
  requireSignature?: boolean;
  requireEventId?: boolean;
  toleranceSeconds?: number;
  now?: () => number;
  store?: PaddleWebhookStore;
  env?: NodeJS.ProcessEnv;
}

export interface PaddleHttpResponse {
  status: number;
  body: unknown;
}

function readSignatureHeader(
  headers: Record<string, string | string[] | undefined>
): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "paddle-signature") {
      return Array.isArray(value) ? value[0] : value;
    }
  }
  return undefined;
}

/**
 * Pure HTTP pipeline for Paddle webhooks: validates signature against untouched rawBody,
 * parses JSON envelope, enforces valid `event_id`, and invokes `processPaddleEvent`.
 */
export async function handlePaddleWebhookHttp(
  rawBody: Buffer | string,
  headers: Record<string, string | string[] | undefined>,
  options: HandlePaddleHttpOptions = {}
): Promise<PaddleHttpResponse> {
  const env = options.env ?? process.env;
  const requireSignature = options.requireSignature ?? !env.FUNCTIONS_EMULATOR;
  const requireEventId = options.requireEventId ?? true;
  const toleranceSeconds = options.toleranceSeconds ?? PADDLE_SIGNATURE_TOLERANCE_SECONDS;
  const nowFn = options.now ?? Date.now;
  const nowSeconds = Math.floor(nowFn() / 1000);
  const secret = options.secret ?? env.PADDLE_WEBHOOK_SECRET ?? "";

  if (requireSignature) {
    const signature = readSignatureHeader(headers);
    if (!signature) {
      logger.warn("Paddle webhook rejected: missing Paddle-Signature header", {
        action: "paddleWebhook",
        reason: "missing_header"
      });
      return { status: 401, body: "Unauthorized: Missing Paddle-Signature header" };
    }
    const verification = verifyPaddleWebhookSignature(rawBody, signature, {
      secret,
      toleranceSeconds,
      nowSeconds
    });
    if (!verification.valid) {
      logger.warn("Paddle webhook rejected: invalid or expired signature", {
        action: "paddleWebhook",
        reason: verification.reason,
        skewSeconds: verification.skewSeconds
      });
      return { status: 401, body: "Unauthorized: Invalid Paddle signature" };
    }
  }

  let payload: PaddleNotificationPayload;
  try {
    const text = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
    payload = JSON.parse(text) as PaddleNotificationPayload;
  } catch {
    return { status: 400, body: "Bad Request: Invalid JSON payload" };
  }

  if (!payload || typeof payload.event_type !== "string" || !payload.data || !payload.data.id) {
    return { status: 400, body: "Bad Request: Missing event_type or data.id" };
  }

  if (requireEventId && (!payload.event_id || typeof payload.event_id !== "string")) {
    return { status: 400, body: "Bad Request: Missing event_id" };
  }

  if (payload.event_id !== undefined && payload.event_id !== null && !validatePaddleEventId(payload.event_id)) {
    return { status: 400, body: "Bad Request: Invalid event_id" };
  }

  try {
    const result = await processPaddleEvent(payload, {
      store: options.store,
      env,
      now: nowFn
    });
    return { status: 200, body: result };
  } catch (err: unknown) {
    if (err instanceof PaddleEventInProgressError || (err instanceof Error && err.name === "PaddleEventInProgressError")) {
      return { status: 409, body: err.message };
    }
    if (err instanceof PaddleInvalidEventIdError || (err instanceof Error && err.name === "PaddleInvalidEventIdError")) {
      return { status: 400, body: "Bad Request: Invalid event_id" };
    }
    throw err;
  }
}

/** Extracts untouched raw bytes from Firebase Functions v2 / Express request for HMAC verification. */
export function extractRawBody(req: { rawBody?: Buffer | string; body?: unknown }): Buffer {
  if (Buffer.isBuffer(req.rawBody)) {
    return req.rawBody;
  }
  if (typeof req.rawBody === "string") {
    return Buffer.from(req.rawBody, "utf8");
  }
  if (Buffer.isBuffer(req.body)) {
    return req.body;
  }
  if (typeof req.body === "string") {
    return Buffer.from(req.body, "utf8");
  }
  return Buffer.from(JSON.stringify(req.body ?? {}), "utf8");
}

export interface PaddleWebhookRequestLike {
  method: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
  rawBody?: Buffer | string;
}

export interface PaddleWebhookResponseLike {
  setHeader?: (name: string, value: string) => unknown;
  status: (code: number) => {
    json: (body: unknown) => unknown;
    send: (body: unknown) => unknown;
  };
}

/**
 * Reusable Express / Firebase Functions v2 request handler for Paddle Billing v2 webhooks.
 * Separated from `onRequest(...)` so unit tests can invoke it directly without starting emulators.
 */
export function createPaddleWebhookExpressHandler(options: HandlePaddleHttpOptions = {}) {
  return async (
    req: PaddleWebhookRequestLike,
    res: PaddleWebhookResponseLike
  ): Promise<void> => {
    if (req.method !== "POST") {
      res.status(405).send("Method Not Allowed");
      return;
    }

    const traceId = normalizeCorrelationId(req.headers[CORRELATION_HEADER]);
    await runWithContext({ traceId, action: "paddleWebhook" }, async () => {
      try {
        res.setHeader?.("X-Correlation-ID", traceId);
      } catch {
        /* header already sent or unsupported */
      }

      try {
        const rawBody = extractRawBody(req);
        const result = await handlePaddleWebhookHttp(rawBody, req.headers, options);
        if (result.status === 200) {
          res.status(200).json(result.body);
        } else {
          res.status(result.status).send(result.body);
        }
      } catch (err: unknown) {
        logger.error("Failed to process Paddle webhook", { action: "paddleWebhook" }, err);
        res.status(500).send("Internal Server Error");
      }
    });
  };
}

/**
 * HTTPS Cloud Function endpoint for Paddle Billing v2 webhook notifications.
 * Verifies raw-body HMAC-SHA256 signatures and reconciles Firestore billing state atomically.
 */
export const paddleWebhook = onRequest(createPaddleWebhookExpressHandler());
