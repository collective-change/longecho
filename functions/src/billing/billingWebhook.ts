import { onRequest, HttpsError, Request, Response } from "firebase-functions/v2/https";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import {
  CORRELATION_HEADER,
  logger,
  normalizeCorrelationId,
  runWithContext,
  setContext
} from "../utils/logger";
import { guardWebhookEvent, IdempotencyStore } from "../idempotency";
import { getBillingProvider } from "./providerFactory";
import { resolveTierInfo } from "./tiers";
import {
  BILLING_SCHEMA_VERSION,
  BillingDomainEvent,
  BillingHeaders,
  BillingProvider,
  BillingProviderError,
  BillingProviderName
} from "./types";

export interface DomainEventResult {
  success: boolean;
  action: string;
  orgId?: string;
}

/** Minimal persistence port for applying normalized billing state to an org document. */
export interface BillingOrgStore {
  mergeOrgBilling(orgId: string, fields: Record<string, unknown>): Promise<void>;
}

/** Default Firestore implementation for BillingOrgStore. */
export function firestoreBillingOrgStore(): BillingOrgStore {
  return {
    async mergeOrgBilling(orgId: string, fields: Record<string, unknown>): Promise<void> {
      await getFirestore().doc(`orgs/${orgId}`).set(
        {
          ...fields,
          updatedAt: FieldValue.serverTimestamp()
        },
        { merge: true }
      );
    }
  };
}

/**
 * Applies a vendor-neutral billing event to the org store.
 * Contains zero vendor-specific field names or branching.
 */
export async function processDomainEvent(
  event: BillingDomainEvent,
  store: BillingOrgStore = firestoreBillingOrgStore()
): Promise<DomainEventResult> {
  const { orgId } = event;
  if (!orgId) {
    logger.warn("Billing event received without orgId", {
      action: "billingWebhook",
      provider: event.provider,
      eventType: event.rawType
    });
    return { success: false, action: "missing_org_id" };
  }

  setContext({ orgId });

  if (event.type === "subscription.created" || event.type === "subscription.updated") {
    const tierInfo = resolveTierInfo(event.planName, event.productName);
    const paidAmount = event.total ?? event.subtotal;

    await store.mergeOrgBilling(orgId, {
      billingSchemaVersion: BILLING_SCHEMA_VERSION,
      subscriptionTier: tierInfo.tier,
      seatLimit: tierInfo.seatLimit,
      billingCycle: tierInfo.billingCycle,
      subscriptionStatus: event.status,
      paidAmount,
      subtotal: event.subtotal,
      total: event.total,
      currency: event.currency,
      subscriptionPaidAmount: paidAmount,
      subscriptionCurrency: event.currency,
      billingProvider: event.provider,
      billingSubscriptionId: event.subscriptionId,
      billingCustomerId: event.customerId,
      ...(event.legacyOrgFields ?? {}),
      customerPortalUrl: event.customerPortalUrl,
      updatePaymentMethodUrl: event.updatePaymentMethodUrl,
      subscriptionRenewsAt: event.renewsAt,
      subscriptionEndsAt: event.endsAt
    });

    return { success: true, action: "subscription_synced", orgId };
  }

  if (event.type === "subscription.cancelled" || event.type === "subscription.expired") {
    const isExpired = event.status === "expired" || event.type === "subscription.expired";
    await store.mergeOrgBilling(orgId, {
      billingSchemaVersion: BILLING_SCHEMA_VERSION,
      subscriptionStatus: event.status,
      subscriptionEndsAt: event.endsAt,
      ...(isExpired ? { subscriptionTier: "community", seatLimit: 1 } : {})
    });

    return {
      success: true,
      action: isExpired ? "downgraded_to_community" : "cancellation_recorded",
      orgId
    };
  }

  if (event.type === "payment.failed") {
    await store.mergeOrgBilling(orgId, {
      billingSchemaVersion: BILLING_SCHEMA_VERSION,
      subscriptionStatus: "past_due",
      updatePaymentMethodUrl: event.updatePaymentMethodUrl
    });

    return { success: true, action: "payment_failed_marked", orgId };
  }

  return { success: true, action: "unhandled_event_ignored", orgId };
}

export interface WebhookHttpResult {
  status: number;
  body: unknown;
}

export interface HandleWebhookOptions {
  requireSignature: boolean;
  requireEventId?: boolean;
  orgStore?: BillingOrgStore;
  idempotencyStore?: IdempotencyStore;
}

/**
 * Provider-agnostic webhook pipeline: verify signature, parse/normalize payload,
 * enforce atomic idempotency via guardWebhookEvent, and apply domain state.
 */
export async function handleBillingWebhook(
  provider: BillingProvider,
  rawBody: Buffer | string,
  signature: string | undefined,
  headers: BillingHeaders,
  options: HandleWebhookOptions
): Promise<WebhookHttpResult> {
  if (options.requireSignature) {
    if (!signature) {
      return { status: 401, body: "Unauthorized: Missing signature" };
    }
    if (!provider.verifyWebhookSignature(rawBody, signature)) {
      return { status: 401, body: "Unauthorized: Invalid signature" };
    }
  }

  let event: BillingDomainEvent;
  try {
    event = provider.parseWebhookEvent(rawBody, headers);
  } catch (err) {
    if (err instanceof BillingProviderError && err.code === "invalid_payload") {
      return { status: 400, body: "Bad Request" };
    }
    throw err;
  }

  if (options.requireEventId && !event.eventId) {
    return { status: 400, body: "Missing event id (idempotency key)" };
  }

  try {
    const result = event.eventId
      ? await guardWebhookEvent(
          provider.name,
          event.eventId,
          event,
          () => processDomainEvent(event, options.orgStore),
          { store: options.idempotencyStore }
        )
      : await processDomainEvent(event, options.orgStore);

    return { status: 200, body: result };
  } catch (err) {
    if (err instanceof HttpsError) {
      const status = err.code === "aborted" || err.code === "failed-precondition" ? 409 : 400;
      return { status, body: err.message };
    }
    throw err;
  }
}

/** Builds a Cloud Functions HTTP webhook handler for a registered BillingProvider. */
export function createWebhookHandler(providerName: BillingProviderName, actionName: string) {
  return onRequest(async (req: Request, res: Response) => {
    if (req.method !== "POST") {
      res.status(405).send("Method Not Allowed");
      return;
    }

    const traceId = normalizeCorrelationId(req.headers[CORRELATION_HEADER]);
    await runWithContext({ traceId, action: actionName }, async () => {
      try {
        res.setHeader?.("X-Correlation-ID", traceId);
      } catch {
        /* header already sent or unsupported */
      }

      try {
        const provider = getBillingProvider(providerName);
        const rawSig = req.headers[provider.webhookSignatureHeader];
        const signature = Array.isArray(rawSig) ? rawSig[0] : rawSig;
        const rawBody =
          (req as unknown as { rawBody?: Buffer }).rawBody ||
          Buffer.from(JSON.stringify(req.body ?? {}));

        const result = await handleBillingWebhook(provider, rawBody, signature, req.headers, {
          requireSignature: !process.env.FUNCTIONS_EMULATOR,
          requireEventId: true
        });

        if (result.status === 200) {
          res.status(200).json(result.body);
        } else {
          res.status(result.status).send(result.body);
        }
      } catch (err: unknown) {
        logger.error("Failed to process billing webhook", { action: actionName, provider: providerName }, err);
        res.status(500).send("Internal Server Error");
      }
    });
  });
}

/** HTTP webhook endpoint for Paddle Billing v2 notifications (Primary MoR). */
export const paddleWebhook = createWebhookHandler("paddle", "paddleWebhook");
