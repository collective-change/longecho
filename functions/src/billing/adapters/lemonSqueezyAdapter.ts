import * as crypto from "crypto";
import { billingFetch } from "../resilience";
import {
  BillingCycle,
  BillingDomainEvent,
  BillingEventType,
  BillingHeaders,
  BillingProvider,
  BillingProviderError,
  CheckoutSessionResult,
  CreateCheckoutOptions,
  DomainSubscriptionStatus,
  SubscriptionStatusResult,
  SubscriptionTier
} from "../types";
import { logger } from "../../utils/logger";

export interface LemonSqueezyWebhookMeta {
  event_name: string;
  custom_data?: {
    orgId?: string;
    userId?: string;
    [key: string]: unknown;
  };
}

export interface LemonSqueezySubscriptionAttributes {
  customer_id: number | string;
  status: "active" | "past_due" | "unpaid" | "cancelled" | "expired" | "paused" | string;
  product_name?: string;
  variant_name?: string;
  variant_id?: number | string;
  urls?: {
    customer_portal?: string;
    update_payment_method?: string;
  };
  renews_at?: string | null;
  ends_at?: string | null;
  subtotal?: number;
  total?: number;
  subtotal_usd?: number;
  total_usd?: number;
  currency?: string;
  currency_rate?: string | number;
  first_subscription_item?: {
    price?: number;
    subtotal?: number;
    total?: number;
    meta?: {
      custom_data?: {
        orgId?: string;
      };
    };
  };
}

export interface LemonSqueezyWebhookPayload {
  meta: LemonSqueezyWebhookMeta;
  data: {
    id: string | number;
    type: string;
    attributes: LemonSqueezySubscriptionAttributes;
  };
}

const API_BASE = "https://api.lemonsqueezy.com/v1";

const EVENT_MAP: Record<string, BillingEventType> = {
  subscription_created: "subscription.created",
  subscription_updated: "subscription.updated",
  subscription_cancelled: "subscription.cancelled",
  subscription_expired: "subscription.expired",
  subscription_payment_failed: "payment.failed"
};

const STATUS_MAP: Record<string, DomainSubscriptionStatus> = {
  active: "active",
  on_trial: "trialing",
  past_due: "past_due",
  unpaid: "unpaid",
  cancelled: "cancelled",
  expired: "expired",
  paused: "paused"
};

/** Maps a Lemon Squeezy subscription status string to a domain status. */
export function mapLemonSqueezyStatus(status: string | undefined): DomainSubscriptionStatus {
  return STATUS_MAP[status || ""] ?? "unknown";
}

/**
 * Verify cryptographic HMAC-SHA256 signature from Lemon Squeezy webhook header.
 */
export function verifyLemonSqueezySignature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  secret: string
): boolean {
  if (!signatureHeader || !secret) {
    return false;
  }
  if (!/^[0-9a-fA-F]+$/.test(signatureHeader) || signatureHeader.length % 2 !== 0) {
    return false;
  }
  try {
    const hmac = crypto.createHmac("sha256", secret);
    const digest = hmac.update(rawBody).digest("hex");
    const signatureBuffer = Buffer.from(signatureHeader, "hex");
    const digestBuffer = Buffer.from(digest, "hex");
    if (signatureBuffer.length !== digestBuffer.length) {
      return false;
    }
    return crypto.timingSafeEqual(signatureBuffer, digestBuffer);
  } catch (err) {
    logger.error("Signature verification error", { action: "lemonSqueezyWebhook" }, err);
    return false;
  }
}

export interface LemonSqueezyAdapterConfig {
  apiKey?: string;
  storeId?: string;
  webhookSecret?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/**
 * Legacy/secondary Merchant of Record adapter for Lemon Squeezy.
 */
export class LemonSqueezyAdapter implements BillingProvider {
  readonly name = "lemonSqueezy" as const;
  readonly webhookSignatureHeader = "x-signature" as const;
  private readonly config: LemonSqueezyAdapterConfig;

  constructor(config: LemonSqueezyAdapterConfig = {}) {
    this.config = config;
  }

  /** Builds an adapter from environment variables (read lazily per call). */
  static fromEnv(): LemonSqueezyAdapter {
    return new LemonSqueezyAdapter({
      apiKey: process.env.LEMON_SQUEEZY_API_KEY,
      storeId: process.env.LEMON_SQUEEZY_STORE_ID,
      webhookSecret: process.env.LEMON_SQUEEZY_WEBHOOK_SECRET
    });
  }

  resolvePlanId(
    tier: SubscriptionTier,
    billingCycle: BillingCycle,
    env: NodeJS.ProcessEnv = process.env
  ): string {
    return env[`LEMON_SQUEEZY_VARIANT_${tier.toUpperCase()}_${billingCycle.toUpperCase()}`] || "";
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.config.apiKey}`,
      Accept: "application/vnd.api+json",
      "Content-Type": "application/vnd.api+json"
    };
  }

  private async request(path: string, init: { method: string; body?: string }): Promise<Response> {
    return billingFetch(
      "lemonSqueezy",
      `${API_BASE}${path}`,
      {
        method: init.method,
        headers: this.headers(),
        body: init.body
      },
      {
        fetchImpl: this.config.fetchImpl,
        timeoutMs: this.config.timeoutMs,
        maxAttempts: this.config.maxAttempts,
        baseDelayMs: this.config.baseDelayMs,
        maxDelayMs: this.config.maxDelayMs,
        sleep: this.config.sleep,
        random: this.config.random
      }
    );
  }

  async subscribe(options: CreateCheckoutOptions): Promise<CheckoutSessionResult> {
    const { apiKey, storeId } = this.config;
    const tier = (options.tier || "starter") as SubscriptionTier;
    const cycle = options.billingCycle || "monthly";
    const planId = options.planId || this.resolvePlanId(tier, cycle);

    if (!apiKey || !storeId || !planId) {
      // Graceful fallback for test/sandbox/emulator environments
      return {
        checkoutUrl: `https://mipa.lemonsqueezy.com/checkout/buy/mock-${tier}-${cycle}?checkout[custom][orgId]=${encodeURIComponent(options.orgId)}`,
        sandbox: true
      };
    }

    const response = await this.request("/checkouts", {
      method: "POST",
      body: JSON.stringify({
        data: {
          type: "checkouts",
          attributes: {
            checkout_data: {
              custom: { orgId: options.orgId, userId: options.userId },
              email: options.email || undefined,
              name: options.name || undefined
            }
          },
          relationships: {
            store: { data: { type: "stores", id: String(storeId) } },
            variant: { data: { type: "variants", id: String(planId) } }
          }
        }
      })
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new BillingProviderError(
        `Lemon Squeezy API error: ${response.status}${errorText ? ` ${errorText}` : ""}`,
        "api_error",
        response.status
      );
    }

    const resJson = (await response.json()) as { data?: { attributes?: { url?: string } } };
    const url = resJson.data?.attributes?.url;
    if (!url) {
      throw new BillingProviderError("Lemon Squeezy API returned no checkout url", "api_error");
    }
    return { checkoutUrl: url };
  }

  async createCheckoutSession(options: CreateCheckoutOptions): Promise<CheckoutSessionResult> {
    return this.subscribe(options);
  }

  verifyWebhookSignature(rawBody: string | Buffer, signature: string): boolean {
    return verifyLemonSqueezySignature(rawBody, signature, this.config.webhookSecret || "");
  }

  parseWebhookEvent(rawBody: string | Buffer, headers?: BillingHeaders): BillingDomainEvent {
    let payload: LemonSqueezyWebhookPayload;
    try {
      payload = JSON.parse(rawBody.toString("utf8")) as LemonSqueezyWebhookPayload;
    } catch {
      throw new BillingProviderError("Webhook body is not valid JSON", "invalid_payload");
    }
    return this.normalizePayload(payload, headers);
  }

  /** Maps an already-parsed Lemon Squeezy payload to a vendor-neutral domain event. */
  normalizePayload(payload: LemonSqueezyWebhookPayload, headers?: BillingHeaders): BillingDomainEvent {
    const rawType = payload?.meta?.event_name;
    const attributes = payload?.data?.attributes;
    if (!rawType || !attributes || payload.data.id === undefined) {
      throw new BillingProviderError("Webhook payload missing meta.event_name or data", "invalid_payload");
    }

    const item = attributes.first_subscription_item;
    const subtotal = attributes.subtotal ?? item?.subtotal;
    const total = attributes.total ?? item?.total ?? item?.price;
    const headerEventId = headers?.["x-event-id"];
    const subscriptionId = String(payload.data.id);
    const customerId = String(attributes.customer_id);

    return {
      provider: "lemonSqueezy",
      type: EVENT_MAP[rawType] ?? "unknown",
      rawType,
      orgId: payload.meta.custom_data?.orgId || item?.meta?.custom_data?.orgId || null,
      userId: payload.meta.custom_data?.userId || null,
      subscriptionId,
      customerId,
      status: rawType === "subscription_payment_failed" ? "past_due" : mapLemonSqueezyStatus(attributes.status),
      planName: attributes.variant_name || "",
      productName: attributes.product_name || "",
      subtotal: typeof subtotal === "number" ? subtotal : null,
      total: typeof total === "number" ? total : null,
      currency: attributes.currency || "USD",
      customerPortalUrl: attributes.urls?.customer_portal || null,
      updatePaymentMethodUrl: attributes.urls?.update_payment_method || null,
      renewsAt: attributes.renews_at || null,
      endsAt: attributes.ends_at || null,
      eventId: (Array.isArray(headerEventId) ? headerEventId[0] : headerEventId) || null,
      legacyOrgFields: {
        lemonSqueezySubscriptionId: subscriptionId,
        lemonSqueezyCustomerId: customerId
      }
    };
  }

  private async subscriptionRequest(
    subscriptionId: string,
    init: { method: string; body?: string }
  ): Promise<SubscriptionStatusResult> {
    if (!this.config.apiKey) {
      throw new BillingProviderError("Lemon Squeezy API key not configured", "not_configured");
    }
    const response = await this.request(`/subscriptions/${encodeURIComponent(subscriptionId)}`, init);
    if (!response.ok) {
      throw new BillingProviderError(`Lemon Squeezy API error: ${response.status}`, "api_error", response.status);
    }
    const json = (await response.json()) as { data?: { attributes?: LemonSqueezySubscriptionAttributes } };
    const attrs = json.data?.attributes;
    if (!attrs) {
      throw new BillingProviderError("Lemon Squeezy API returned no subscription", "api_error");
    }
    return {
      subscriptionId,
      status: mapLemonSqueezyStatus(attrs.status),
      renewsAt: attrs.renews_at || null,
      endsAt: attrs.ends_at || null,
      customerPortalUrl: attrs.urls?.customer_portal || null
    };
  }

  async cancel(subscriptionId: string): Promise<SubscriptionStatusResult> {
    return this.subscriptionRequest(subscriptionId, { method: "DELETE" });
  }

  async resume(subscriptionId: string): Promise<SubscriptionStatusResult> {
    return this.subscriptionRequest(subscriptionId, {
      method: "PATCH",
      body: JSON.stringify({
        data: {
          type: "subscriptions",
          id: subscriptionId,
          attributes: { cancelled: false }
        }
      })
    });
  }

  async getSubscriptionStatus(subscriptionId: string): Promise<SubscriptionStatusResult> {
    return this.subscriptionRequest(subscriptionId, { method: "GET" });
  }
}
