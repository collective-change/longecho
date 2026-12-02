/**
 * Production-grade Paddle Billing v2 webhook receiver (todo529).
 *
 * Responsibilities:
 *  1. Cryptographic signature verification (`Paddle-Signature`: ts=<unix>;h1=<hex>)
 *     with HMAC-SHA256 over `${ts}:${rawBody}`, constant-time comparison, key-rotation
 *     support, and 5-minute replay-window enforcement.
 *  2. Atomic idempotency guard backed by `paddleEvents/{eventId}` in Firestore so
 *     duplicate or replayed notifications are acknowledged with 200 OK without
 *     re-executing state transitions.
 *  3. Subscription & transaction lifecycle state machine reconciling `orgs/{orgId}`,
 *     `subscriptions/{subscriptionId}`, `orgs/{orgId}/billingHistory/{transactionId}`,
 *     `subscriptions/{subscriptionId}/transactions/{transactionId}`, and
 *     `orgs/{orgId}/billingAuditLogs/{eventId}`.
 *  4. Observability (structured JSON logging + X-Correlation-ID propagation) and
 *     safe rollout gating via feature flags.
 */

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
import { LEASE_MS } from "../idempotency";
import { BILLING_PADDLE_FLAG } from "./providerFactory";
import { verifyPaddleSignature } from "./adapters/paddleAdapter";
import { resolveTierInfo } from "./tiers";
import { BILLING_SCHEMA_VERSION, BillingCycle, SubscriptionTier, TierInfo } from "./types";

export { verifyPaddleSignature };

export const PADDLE_EVENTS_COLLECTION = "paddleEvents";
export const PADDLE_SUBSCRIPTIONS_COLLECTION = "subscriptions";
export const PADDLE_EVENT_SCHEMA_VERSION = 1;
export const PADDLE_SIGNATURE_TOLERANCE_SECONDS = 300;
export const PADDLE_WEBHOOK_FLAG = BILLING_PADDLE_FLAG;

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

export type PaddleWebhookAction =
  | "subscription_activated"
  | "subscription_updated"
  | "subscription_canceled_grace_period"
  | "subscription_canceled_downgraded"
  | "subscription_past_due_recorded"
  | "transaction_recorded"
  | "duplicate_ignored"
  | "feature_flag_disabled"
  | "missing_org_id"
  | "unhandled_event_ignored";

export interface PaddleWebhookProcessResult {
  received: boolean;
  action: PaddleWebhookAction;
  duplicate?: boolean;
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

/**
 * Persistence port for Paddle webhook processing.
 * Production uses `firestorePaddleWebhookStore()`; tests inject an in-memory store.
 */
export interface PaddleWebhookStore {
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

interface StoredPaddleEventDoc {
  eventId: string;
  eventType: string;
  orgId: string | null;
  status: "processing" | "completed";
  schemaVersion: number;
  claimedAt: number;
  completedAt?: number;
  traceId: string | null;
  result?: string;
}

/** Default Firestore implementation backed by Admin SDK transactions and merge writes. */
export function firestorePaddleWebhookStore(
  dbFactory: () => Firestore = getFirestore
): PaddleWebhookStore {
  return {
    async claimEvent(eventId, meta, nowMs) {
      const db = dbFactory();
      const ref = db.collection(PADDLE_EVENTS_COLLECTION).doc(eventId);
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (snap.exists) {
          const existing = snap.data() as StoredPaddleEventDoc | undefined;
          if (existing?.status === "completed") {
            let previousResult: PaddleWebhookProcessResult | undefined;
            if (existing.result) {
              try {
                previousResult = JSON.parse(existing.result) as PaddleWebhookProcessResult;
              } catch {
                previousResult = undefined;
              }
            }
            return { status: "duplicate" as const, previousResult };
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

export interface ProcessPaddleEventOptions {
  store?: PaddleWebhookStore;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Skip idempotency store (useful only when event_id is absent in direct unit tests). */
  skipIdempotency?: boolean;
}

/**
 * Core Paddle Billing v2 event processor & subscription lifecycle state machine.
 * Enforces atomic idempotency via `paddleEvents/{eventId}` before executing transitions.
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

  const store = options.store ?? firestorePaddleWebhookStore();
  const env = options.env ?? process.env;
  const nowMs = (options.now ?? Date.now)();
  const eventId = payload.event_id || null;
  let orgId = extractPaddleOrgId(payload);
  const userId = extractPaddleUserId(payload);
  const traceId = getTraceId() ?? null;

  // For transaction.completed without custom_data.orgId, resolve orgId from stored subscription.
  if (!orgId && eventType === "transaction.completed" && data.subscription_id) {
    const existingSub = await store.getSubscription(data.subscription_id);
    if (existingSub && typeof existingSub.orgId === "string" && existingSub.orgId.trim()) {
      orgId = existingSub.orgId.trim();
    }
  }

  if (orgId) {
    setContext({ orgId });
  }

  // Safe rollout gate: operators can disable Paddle webhook mutations via feature flag.
  if (!isFeatureEnabled(PADDLE_WEBHOOK_FLAG, { orgId: orgId ?? undefined, userId: userId ?? undefined }, true)) {
    logger.warn("Paddle webhook processing disabled by feature flag", {
      action: "paddleWebhook",
      eventId,
      eventType,
      orgId
    });
    return {
      received: true,
      action: "feature_flag_disabled",
      eventId,
      eventType,
      orgId
    };
  }

  // Atomic idempotency claim on `paddleEvents/{eventId}`.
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
        action: "duplicate_ignored",
        eventId,
        eventType,
        orgId: claim.previousResult?.orgId ?? orgId,
        subscriptionId: claim.previousResult?.subscriptionId ?? null
      };
    }

    if (claim.status === "in_progress") {
      const err = new Error(`Paddle event ${eventId} is currently being processed`);
      err.name = "PaddleEventInProgressError";
      throw err;
    }
  }

  try {
    const result = await applyPaddleStateTransition(
      payload,
      orgId,
      userId,
      store,
      env,
      nowMs
    );

    if (eventId && !options.skipIdempotency) {
      await store.completeEvent(eventId, result);
    }

    return result;
  } catch (err) {
    if (eventId && !options.skipIdempotency) {
      await store.releaseEvent(eventId).catch(() => undefined);
    }
    throw err;
  }
}

async function applyPaddleStateTransition(
  payload: PaddleNotificationPayload,
  orgId: string | null,
  userId: string | null,
  store: PaddleWebhookStore,
  env: NodeJS.ProcessEnv,
  nowMs: number
): Promise<PaddleWebhookProcessResult> {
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

  // 1. subscription.created / subscription.activated
  if (eventType === "subscription.created" || eventType === "subscription.activated") {
    if (!orgId) {
      logger.warn("Paddle subscription activation event missing orgId", {
        action: "paddleWebhook",
        eventId: payload.event_id,
        eventType,
        subscriptionId
      });
      return { received: true, action: "missing_org_id", eventId: payload.event_id ?? null, eventType };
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

    await store.mergeOrgBilling(orgId, {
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
      accessPreservedUntil: null,
      downgradeScheduled: false,
      dunningAttempts: 0,
      lastDunningAt: null,
      lastBillingEventId: payload.event_id || null,
      lastBillingEventType: eventType
    });

    await store.upsertSubscription(subscriptionId, {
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
      dunningAttempts: 0,
      lastEventId: payload.event_id || null,
      lastEventType: eventType
    });

    await store.recordAuditLog(
      orgId,
      auditId,
      buildAuditEntry(auditId, eventType, "subscription_activated", orgId, {
        subscriptionId,
        customerId: data.customer_id || null,
        priceId: item?.price?.id || null,
        tier: tierInfo.tier,
        billingCycle: tierInfo.billingCycle,
        quantity,
        seatLimit,
        subscriptionStatus: status
      })
    );

    logger.info("Paddle subscription activated", {
      action: "paddleWebhook",
      eventId: payload.event_id,
      eventType,
      orgId,
      subscriptionId,
      tier: tierInfo.tier,
      seatLimit,
      status
    });

    return {
      received: true,
      action: "subscription_activated",
      eventId: payload.event_id ?? null,
      eventType,
      orgId,
      subscriptionId,
      tier: tierInfo.tier,
      seatLimit,
      subscriptionStatus: status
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
      logger.warn("Paddle subscription update event missing orgId", {
        action: "paddleWebhook",
        eventId: payload.event_id,
        eventType,
        subscriptionId
      });
      return { received: true, action: "missing_org_id", eventId: payload.event_id ?? null, eventType };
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
      ...(status === "active" ? { dunningAttempts: 0, lastDunningAt: null } : {}),
      ...(total !== null ? { total, paidAmount: total, subscriptionPaidAmount: total } : {}),
      ...(subtotal !== null ? { subtotal } : {}),
      ...(currency ? { currency, subscriptionCurrency: currency } : {}),
      lastBillingEventId: payload.event_id || null,
      lastBillingEventType: eventType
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
      ...(status === "active" ? { dunningAttempts: 0 } : {}),
      lastEventId: payload.event_id || null,
      lastEventType: eventType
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

    await store.mergeOrgBilling(orgId, orgUpdate);
    await store.upsertSubscription(subscriptionId, subUpdate);
    await store.recordAuditLog(
      orgId,
      auditId,
      buildAuditEntry(auditId, eventType, "subscription_updated", orgId, {
        subscriptionId,
        tier: resolvedTier ?? null,
        seatLimit: resolvedSeatLimit ?? null,
        quantity: hasItems ? quantity : null,
        subscriptionStatus: status,
        scheduledCancelAt
      })
    );

    logger.info("Paddle subscription updated", {
      action: "paddleWebhook",
      eventId: payload.event_id,
      eventType,
      orgId,
      subscriptionId,
      tier: resolvedTier,
      seatLimit: resolvedSeatLimit,
      status
    });

    return {
      received: true,
      action: "subscription_updated",
      eventId: payload.event_id ?? null,
      eventType,
      orgId,
      subscriptionId,
      ...(resolvedTier ? { tier: resolvedTier } : {}),
      ...(resolvedSeatLimit !== undefined ? { seatLimit: resolvedSeatLimit } : {}),
      subscriptionStatus: status
    };
  }

  // 3. subscription.canceled
  if (eventType === "subscription.canceled") {
    if (!orgId) {
      logger.warn("Paddle subscription.canceled event missing orgId", {
        action: "paddleWebhook",
        eventId: payload.event_id,
        eventType,
        subscriptionId
      });
      return { received: true, action: "missing_org_id", eventId: payload.event_id ?? null, eventType };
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
      ...(preserveAccess
        ? {}
        : {
            tier: "community",
            subscriptionTier: "community",
            seatLimit: 1
          })
    };

    await store.mergeOrgBilling(orgId, orgUpdate);
    await store.upsertSubscription(subscriptionId, {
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
      lastEventType: eventType
    });

    await store.recordAuditLog(
      orgId,
      auditId,
      buildAuditEntry(auditId, eventType, action, orgId, {
        subscriptionId,
        subscriptionStatus: "canceled",
        canceledAt,
        accessPreservedUntil: preserveAccess ? periodEndsAt : null,
        downgradedToCommunity: !preserveAccess
      })
    );

    logger.info("Paddle subscription canceled", {
      action: "paddleWebhook",
      eventId: payload.event_id,
      eventType,
      orgId,
      subscriptionId,
      preserveAccess,
      accessPreservedUntil: preserveAccess ? periodEndsAt : null
    });

    return {
      received: true,
      action,
      eventId: payload.event_id ?? null,
      eventType,
      orgId,
      subscriptionId,
      ...(preserveAccess ? {} : { tier: "community", seatLimit: 1 }),
      subscriptionStatus: "canceled"
    };
  }

  // 4. subscription.past_due (and transaction.payment_failed dunning signal)
  if (eventType === "subscription.past_due" || eventType === "transaction.payment_failed") {
    if (!orgId) {
      logger.warn("Paddle dunning event missing orgId", {
        action: "paddleWebhook",
        eventId: payload.event_id,
        eventType,
        subscriptionId
      });
      return { received: true, action: "missing_org_id", eventId: payload.event_id ?? null, eventType };
    }

    const dunningAt = payload.occurred_at || new Date(nowMs).toISOString();

    await store.mergeOrgBilling(
      orgId,
      {
        billingSchemaVersion: BILLING_SCHEMA_VERSION,
        billingProvider: "paddle",
        subscriptionStatus: "past_due",
        paddleSubscriptionId: subscriptionId,
        billingSubscriptionId: subscriptionId,
        lastDunningAt: dunningAt,
        ...(data.management_urls?.update_payment_method
          ? { updatePaymentMethodUrl: data.management_urls.update_payment_method }
          : {}),
        lastBillingEventId: payload.event_id || null,
        lastBillingEventType: eventType
      },
      { incrementDunning: true }
    );

    await store.upsertSubscription(
      subscriptionId,
      {
        schemaVersion: BILLING_SCHEMA_VERSION,
        provider: "paddle",
        subscriptionId,
        orgId,
        status: "past_due",
        lastDunningAt: dunningAt,
        lastEventId: payload.event_id || null,
        lastEventType: eventType
      },
      { incrementDunning: true }
    );

    await store.recordAuditLog(
      orgId,
      auditId,
      buildAuditEntry(auditId, eventType, "subscription_past_due_recorded", orgId, {
        kind: "dunning",
        subscriptionId,
        transactionId: eventType === "transaction.payment_failed" ? data.id : null,
        subscriptionStatus: "past_due",
        dunningAt,
        updatePaymentMethodUrl: data.management_urls?.update_payment_method || null
      })
    );

    logger.warn("Paddle subscription past_due dunning recorded", {
      action: "paddleWebhook",
      eventId: payload.event_id,
      eventType,
      orgId,
      subscriptionId,
      dunningAt
    });

    return {
      received: true,
      action: "subscription_past_due_recorded",
      eventId: payload.event_id ?? null,
      eventType,
      orgId,
      subscriptionId,
      subscriptionStatus: "past_due"
    };
  }

  // 5. transaction.completed
  if (eventType === "transaction.completed") {
    const transactionId = data.id;
    const subId = data.subscription_id || null;
    if (!orgId && !subId) {
      logger.warn("Paddle transaction.completed event missing orgId and subscription_id", {
        action: "paddleWebhook",
        eventId: payload.event_id,
        transactionId
      });
      return {
        received: true,
        action: "missing_org_id",
        eventId: payload.event_id ?? null,
        eventType,
        transactionId
      };
    }

    const billedAt = data.billed_at || payload.occurred_at || new Date(nowMs).toISOString();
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
      billingPeriodStartsAt: data.billing_period?.starts_at || null,
      billingPeriodEndsAt: data.billing_period?.ends_at || null,
      traceId: getTraceId() ?? null
    };

    if (orgId) {
      await store.recordBillingHistory(orgId, transactionId, receiptRecord);
      await store.mergeOrgBilling(orgId, {
        billingSchemaVersion: BILLING_SCHEMA_VERSION,
        billingProvider: "paddle",
        lastTransactionId: transactionId,
        lastPaymentAt: billedAt,
        ...(total !== null ? { lastPaidAmount: total, subscriptionPaidAmount: total } : {}),
        ...(currency ? { subscriptionCurrency: currency } : {}),
        lastBillingEventId: payload.event_id || null,
        lastBillingEventType: eventType
      });
      await store.recordAuditLog(
        orgId,
        auditId,
        buildAuditEntry(auditId, eventType, "transaction_recorded", orgId, {
          transactionId,
          subscriptionId: subId,
          total,
          currency,
          invoiceNumber: data.invoice_number || null,
          billedAt
        })
      );
    }

    if (subId) {
      await store.recordSubscriptionTransaction(subId, transactionId, receiptRecord);
    }

    logger.info("Paddle transaction recorded", {
      action: "paddleWebhook",
      eventId: payload.event_id,
      orgId,
      subscriptionId: subId,
      transactionId,
      total,
      currency
    });

    return {
      received: true,
      action: "transaction_recorded",
      eventId: payload.event_id ?? null,
      eventType,
      orgId,
      subscriptionId: subId,
      transactionId
    };
  }

  logger.info("Unhandled Paddle webhook event ignored", {
    action: "paddleWebhook",
    eventId: payload.event_id,
    eventType,
    orgId
  });

  return {
    received: true,
    action: "unhandled_event_ignored",
    eventId: payload.event_id ?? null,
    eventType,
    orgId
  };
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
  const raw = headers["paddle-signature"] ?? headers["Paddle-Signature"];
  return Array.isArray(raw) ? raw[0] : raw;
}

/**
 * Pure HTTP pipeline for Paddle webhooks: validates signature against untouched rawBody,
 * parses JSON envelope, enforces required event_id, and invokes `processPaddleEvent`.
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
        action: "paddleWebhook"
      });
      return { status: 401, body: "Unauthorized: Missing Paddle-Signature header" };
    }
    if (!verifyPaddleSignature(rawBody, signature, secret, toleranceSeconds, nowSeconds)) {
      logger.warn("Paddle webhook rejected: invalid or expired signature", {
        action: "paddleWebhook"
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

  try {
    const result = await processPaddleEvent(payload, {
      store: options.store,
      env,
      now: nowFn
    });
    return { status: 200, body: result };
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "PaddleEventInProgressError") {
      return { status: 409, body: err.message };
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
 * Verifies raw-body HMAC-SHA256 signatures and reconciles Firestore billing state idempotently.
 */
export const paddleWebhook = onRequest(createPaddleWebhookExpressHandler());
