import { onCall, HttpsError, CallableRequest } from "firebase-functions/v2/https";
import { getFirestore } from "firebase-admin/firestore";
import { withCorrelation, logger } from "../utils/logger";
import { guardCallable, guardWebhookEvent, IdempotencyStore } from "../idempotency";
import {
  BillingOrgStore,
  createWebhookHandler,
  DomainEventResult,
  processDomainEvent
} from "./billingWebhook";
import { getBillingProvider, resolveProviderName } from "./providerFactory";
import {
  LemonSqueezyAdapter,
  LemonSqueezySubscriptionAttributes,
  LemonSqueezyWebhookMeta,
  LemonSqueezyWebhookPayload,
  verifyLemonSqueezySignature
} from "./adapters/lemonSqueezyAdapter";
import { FALLBACK_TIER_PRICES, resolveTierInfo } from "./tiers";
import { BillingCycle, BillingProviderError, SubscriptionTier, TierInfo } from "./types";

export {
  type LemonSqueezyWebhookMeta,
  type LemonSqueezySubscriptionAttributes,
  type LemonSqueezyWebhookPayload,
  type SubscriptionTier,
  type TierInfo,
  resolveTierInfo,
  FALLBACK_TIER_PRICES,
  verifyLemonSqueezySignature
};

/**
 * Process a validated Lemon Squeezy webhook payload and update Firestore.
 * Kept for backwards compatibility; delegates to LemonSqueezyAdapter + processDomainEvent.
 */
export async function processWebhookPayload(
  payload: LemonSqueezyWebhookPayload,
  eventId?: string,
  store?: BillingOrgStore,
  idempotencyStore?: IdempotencyStore
): Promise<DomainEventResult> {
  const adapter = new LemonSqueezyAdapter();
  const headers = eventId ? { "x-event-id": eventId } : undefined;
  const event = adapter.normalizePayload(payload, headers);
  if (eventId) {
    return guardWebhookEvent(
      "lemonSqueezy",
      eventId,
      event,
      () => processDomainEvent(event, store),
      { store: idempotencyStore }
    );
  }
  return processDomainEvent(event, store);
}

/**
 * HTTP Webhook endpoint for Lemon Squeezy Merchant of Record notifications.
 */
export const lemonSqueezyWebhook = createWebhookHandler("lemonSqueezy", "lemonSqueezyWebhook");

/**
 * Callable Function: Generate checkout URL for organization tier upgrade.
 * Delegates to the active BillingProvider adapter (Paddle primary; Decision M-2).
 */
export const getCheckoutUrl = onCall(
  withCorrelation(
    "getCheckoutUrl",
    guardCallable("getCheckoutUrl", async (request: CallableRequest) => {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Please sign in to manage billing.");
      }

      const orgId = request.data?.orgId;
      const tier = (request.data?.tier || "starter") as SubscriptionTier;
      const billingCycle = (request.data?.billingCycle || "monthly") as BillingCycle;

      if (!orgId || typeof orgId !== "string") {
        throw new HttpsError("invalid-argument", "orgId is required.");
      }

      const db = getFirestore();
      const orgDoc = await db.doc(`orgs/${orgId}`).get();
      if (!orgDoc.exists) {
        throw new HttpsError("not-found", "Organization not found.");
      }

      const superAdmins = (orgDoc.get("superAdmins") as string[]) || [];
      if (!superAdmins.includes(request.auth.uid)) {
        throw new HttpsError(
          "permission-denied",
          "Only organization administrators can initiate billing checkouts."
        );
      }

      const providerName = resolveProviderName(process.env, {
        orgId,
        userId: request.auth.uid
      });
      const provider = getBillingProvider(providerName);
      const planId =
        request.data?.planId ||
        request.data?.variantId ||
        provider.resolvePlanId(tier, billingCycle);

      try {
        const session = await provider.subscribe({
          orgId,
          userId: request.auth.uid,
          planId,
          tier,
          billingCycle,
          email: request.auth.token.email || undefined,
          name: request.auth.token.name || undefined
        });
        return {
          checkoutUrl: session.checkoutUrl,
          provider: providerName,
          ...(session.sandbox ? { sandbox: true } : {}),
          ...(session.transactionId ? { transactionId: session.transactionId } : {}),
          ...(session.priceId || planId ? { priceId: session.priceId || planId } : {}),
          ...(providerName === "paddle" && process.env.PADDLE_CLIENT_TOKEN
            ? { clientToken: process.env.PADDLE_CLIENT_TOKEN }
            : {})
        };
      } catch (err: unknown) {
        if (err instanceof BillingProviderError && err.code === "degraded") {
          throw new HttpsError("unavailable", err.message);
        }
        logger.error("Error creating billing checkout", { provider: providerName }, err);
        throw new HttpsError(
          "internal",
          "Failed to create checkout session with Merchant of Record."
        );
      }
    })
  )
);

/**
 * Callable Function: Retrieve Customer Portal link for managing cards and subscriptions.
 */
export const getCustomerPortalUrl = onCall(
  withCorrelation("getCustomerPortalUrl", async (request: CallableRequest) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Please sign in.");
    }

    const orgId = request.data?.orgId;
    if (!orgId || typeof orgId !== "string") {
      throw new HttpsError("invalid-argument", "orgId is required.");
    }

    const db = getFirestore();
    const orgDoc = await db.doc(`orgs/${orgId}`).get();
    if (!orgDoc.exists) {
      throw new HttpsError("not-found", "Organization not found.");
    }

    const superAdmins = (orgDoc.get("superAdmins") as string[]) || [];
    if (!superAdmins.includes(request.auth.uid)) {
      throw new HttpsError(
        "permission-denied",
        "Only organization administrators can access the customer portal."
      );
    }

    const portalUrl =
      (orgDoc.get("customerPortalUrl") as string | undefined) ||
      (orgDoc.get("updatePaymentMethodUrl") as string | undefined);
    if (!portalUrl) {
      throw new HttpsError(
        "not-found",
        "No active Merchant of Record subscription or billing portal found for this organization."
      );
    }

    return { portalUrl };
  })
);
