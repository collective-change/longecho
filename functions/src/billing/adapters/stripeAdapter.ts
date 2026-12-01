import * as crypto from "crypto";
import {
  BillingCycle,
  BillingDomainEvent,
  BillingEventType,
  BillingProvider,
  BillingProviderError,
  CheckoutSessionResult,
  DomainSubscriptionStatus,
  SubscriptionStatusResult,
  SubscriptionTier
} from "../types";

/** Minimal subset of a Stripe event used for domain mapping. */
export interface StripeEvent {
  id: string;
  type: string;
  data: {
    object: {
      id: string;
      customer?: string;
      subscription?: string;
      status?: string;
      currency?: string;
      metadata?: Record<string, string>;
      current_period_end?: number;
      cancel_at?: number | null;
      amount_due?: number;
      items?: { data?: Array<{ price?: { nickname?: string | null; unit_amount?: number | null; product?: string } }> };
    };
  };
}

export interface StripeAdapterConfig {
  secretKey?: string;
  webhookSecret?: string;
  /** Allowed clock skew for the signature timestamp, in seconds. */
  toleranceSeconds?: number;
}

const EVENT_MAP: Record<string, BillingEventType> = {
  "customer.subscription.created": "subscription.created",
  "customer.subscription.updated": "subscription.updated",
  "customer.subscription.deleted": "subscription.expired",
  "invoice.payment_failed": "payment.failed"
};

const STATUS_MAP: Record<string, DomainSubscriptionStatus> = {
  active: "active",
  trialing: "trialing",
  past_due: "past_due",
  unpaid: "unpaid",
  canceled: "cancelled",
  incomplete_expired: "expired",
  paused: "paused"
};

/** Maps a Stripe subscription status string to a domain status. */
export function mapStripeStatus(status: string | undefined): DomainSubscriptionStatus {
  return STATUS_MAP[status || ""] ?? "unknown";
}

const toIso = (seconds: number | null | undefined): string | null =>
  typeof seconds === "number" ? new Date(seconds * 1000).toISOString() : null;

/**
 * Extensibility-proof Stripe adapter. Webhook verification and event mapping work;
 * outbound API calls throw "not_implemented" until Stripe SDK credentials are wired in.
 */
export class StripeAdapter implements BillingProvider {
  readonly name = "stripe" as const;
  readonly webhookSignatureHeader = "stripe-signature" as const;
  private readonly config: StripeAdapterConfig;

  constructor(config: StripeAdapterConfig = {}) {
    this.config = config;
  }

  resolvePlanId(
    tier: SubscriptionTier,
    billingCycle: BillingCycle,
    env: NodeJS.ProcessEnv = process.env
  ): string {
    return env[`STRIPE_PRICE_${tier.toUpperCase()}_${billingCycle.toUpperCase()}`] || "";
  }

  private assertConfiguredAndUnimplemented(operation: string): never {
    if (!this.config.secretKey) {
      throw new BillingProviderError("Stripe secret key not configured", "not_configured");
    }
    throw new BillingProviderError(`Stripe ${operation} is not implemented yet`, "not_implemented");
  }

  async subscribe(): Promise<CheckoutSessionResult> {
    return this.assertConfiguredAndUnimplemented("checkout");
  }

  async createCheckoutSession(): Promise<CheckoutSessionResult> {
    return this.subscribe();
  }

  async cancel(): Promise<SubscriptionStatusResult> {
    return this.assertConfiguredAndUnimplemented("subscription cancellation");
  }

  async resume(): Promise<SubscriptionStatusResult> {
    return this.assertConfiguredAndUnimplemented("subscription resume");
  }

  /** Verifies a `Stripe-Signature` header of the form `t=<ts>,v1=<hmac>`. */
  verifyWebhookSignature(rawBody: string | Buffer, signature: string): boolean {
    const secret = this.config.webhookSecret;
    if (!signature || !secret) {
      return false;
    }
    const parts: Record<string, string[]> = {};
    for (const piece of signature.split(",")) {
      const idx = piece.indexOf("=");
      if (idx < 0) continue;
      const key = piece.slice(0, idx).trim();
      (parts[key] ||= []).push(piece.slice(idx + 1).trim());
    }
    const timestamp = parts.t?.[0];
    const candidates = parts.v1 || [];
    if (!timestamp || candidates.length === 0 || !/^\d+$/.test(timestamp)) {
      return false;
    }
    const tolerance = this.config.toleranceSeconds ?? 300;
    if (tolerance > 0 && Math.abs(Date.now() / 1000 - Number(timestamp)) > tolerance) {
      return false;
    }
    const expected = crypto
      .createHmac("sha256", secret)
      .update(`${timestamp}.${rawBody.toString("utf8")}`)
      .digest();

    return candidates.some((v1) => {
      if (!/^[0-9a-fA-F]+$/.test(v1) || v1.length % 2 !== 0) return false;
      const given = Buffer.from(v1, "hex");
      return given.length === expected.length && crypto.timingSafeEqual(given, expected);
    });
  }

  parseWebhookEvent(rawBody: string | Buffer): BillingDomainEvent {
    let event: StripeEvent;
    try {
      event = JSON.parse(rawBody.toString("utf8")) as StripeEvent;
    } catch {
      throw new BillingProviderError("Webhook body is not valid JSON", "invalid_payload");
    }
    const obj = event?.data?.object;
    if (!event?.type || !obj?.id) {
      throw new BillingProviderError("Stripe event missing type or data.object", "invalid_payload");
    }
    const price = obj.items?.data?.[0]?.price;
    const amount = price?.unit_amount ?? obj.amount_due;
    const isPaymentFailed = event.type === "invoice.payment_failed";

    return {
      provider: "stripe",
      type: EVENT_MAP[event.type] ?? "unknown",
      rawType: event.type,
      orgId: obj.metadata?.orgId || null,
      userId: obj.metadata?.userId || null,
      subscriptionId: obj.subscription || obj.id,
      customerId: obj.customer || "",
      status: isPaymentFailed ? "past_due" : mapStripeStatus(obj.status),
      planName: price?.nickname || "",
      productName: price?.product || "",
      subtotal: typeof amount === "number" ? amount : null,
      total: typeof amount === "number" ? amount : null,
      currency: (obj.currency || "usd").toUpperCase(),
      customerPortalUrl: null,
      updatePaymentMethodUrl: null,
      renewsAt: toIso(obj.current_period_end),
      endsAt: toIso(obj.cancel_at),
      eventId: event.id || null
    };
  }

  async getSubscriptionStatus(): Promise<SubscriptionStatusResult> {
    return this.assertConfiguredAndUnimplemented("subscription lookup");
  }
}
