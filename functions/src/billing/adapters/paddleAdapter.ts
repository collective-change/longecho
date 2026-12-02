import * as crypto from "crypto";
import { billingFetch } from "../resilience";
import {
  BillingCycle,
  BillingDomainEvent,
  BillingEventType,
  BillingProvider,
  BillingProviderError,
  CancelSubscriptionOptions,
  CheckoutSessionResult,
  CreateCheckoutOptions,
  DomainSubscriptionStatus,
  ResumeSubscriptionOptions,
  SubscriptionStatusResult,
  SubscriptionTier
} from "../types";

/** Subset of a Paddle Billing v2 notification used for domain mapping. */
export interface PaddleWebhookPayload {
  event_id?: string;
  event_type: string;
  data: {
    id: string;
    subscription_id?: string | null;
    status?: string;
    customer_id?: string;
    currency_code?: string;
    custom_data?: { orgId?: string; userId?: string; [key: string]: unknown } | null;
    next_billed_at?: string | null;
    canceled_at?: string | null;
    scheduled_change?: { action?: string; effective_at?: string } | null;
    management_urls?: { update_payment_method?: string | null; cancel?: string | null } | null;
    items?: Array<{
      price?: {
        name?: string | null;
        description?: string | null;
        unit_price?: { amount?: string; currency_code?: string };
      };
      product?: { name?: string | null };
    }>;
    details?: { totals?: { subtotal?: string; total?: string; currency_code?: string } };
  };
}

export const PADDLE_LIVE_API = "https://api.paddle.com";
export const PADDLE_SANDBOX_API = "https://sandbox-api.paddle.com";

const EVENT_MAP: Record<string, BillingEventType> = {
  "subscription.created": "subscription.created",
  "subscription.activated": "subscription.updated",
  "subscription.updated": "subscription.updated",
  "subscription.trialing": "subscription.updated",
  "subscription.resumed": "subscription.updated",
  "subscription.paused": "subscription.updated",
  "subscription.past_due": "subscription.updated",
  // Paddle cancellation is immediate and final, so it maps to the domain's "expired".
  "subscription.canceled": "subscription.expired",
  "transaction.payment_failed": "payment.failed"
};

const STATUS_MAP: Record<string, DomainSubscriptionStatus> = {
  active: "active",
  trialing: "trialing",
  past_due: "past_due",
  paused: "paused",
  canceled: "cancelled"
};

/** Maps a Paddle Billing v2 status string to a domain subscription status. */
export function mapPaddleStatus(status: string | undefined): DomainSubscriptionStatus {
  return STATUS_MAP[status || ""] ?? "unknown";
}

/**
 * Verifies a `Paddle-Signature` header (`ts=<unix>;h1=<hex>`):
 * HMAC-SHA256 of `${ts}:${rawBody}` using constant-time comparison.
 */
export function verifyPaddleSignature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  secret: string = process.env.PADDLE_WEBHOOK_SECRET || "",
  toleranceSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000)
): boolean {
  if (!signatureHeader || !secret) return false;
  const parts: Record<string, string[]> = {};
  for (const piece of signatureHeader.split(";")) {
    const idx = piece.indexOf("=");
    if (idx < 0) continue;
    const key = piece.slice(0, idx).trim();
    (parts[key] ||= []).push(piece.slice(idx + 1).trim());
  }
  const ts = parts.ts?.[0];
  const candidates = parts.h1 || [];
  if (!ts || candidates.length === 0 || !/^\d+$/.test(ts)) return false;
  if (toleranceSeconds > 0 && Math.abs(nowSeconds - Number(ts)) > toleranceSeconds) return false;

  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${ts}:${rawBody.toString("utf8")}`)
    .digest();

  return candidates.some((h1) => {
    if (!/^[0-9a-fA-F]+$/.test(h1) || h1.length % 2 !== 0) return false;
    const given = Buffer.from(h1, "hex");
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
}

export interface PaddleAdapterConfig {
  apiKey?: string;
  webhookSecret?: string;
  sandbox?: boolean;
  toleranceSeconds?: number;
  fetchImpl?: typeof fetch;
  /** Request timeout for outbound API calls. */
  timeoutMs?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/**
 * Paddle Billing v2 adapter implementing the vendor-neutral BillingProvider port.
 */
export class PaddleBillingAdapter implements BillingProvider {
  readonly name = "paddle" as const;
  readonly webhookSignatureHeader = "paddle-signature" as const;
  private readonly config: PaddleAdapterConfig;

  constructor(config: PaddleAdapterConfig = {}) {
    this.config = config;
  }

  /** Builds a PaddleBillingAdapter from environment variables. */
  static fromEnv(): PaddleBillingAdapter {
    return new PaddleBillingAdapter({
      apiKey: process.env.PADDLE_API_KEY,
      webhookSecret: process.env.PADDLE_WEBHOOK_SECRET,
      sandbox: process.env.PADDLE_ENVIRONMENT === "sandbox"
    });
  }

  private get base(): string {
    return this.config.sandbox ? PADDLE_SANDBOX_API : PADDLE_LIVE_API;
  }

  resolvePlanId(
    tier: SubscriptionTier,
    billingCycle: BillingCycle,
    env: NodeJS.ProcessEnv = process.env
  ): string {
    return env[`PADDLE_PRICE_${tier.toUpperCase()}_${billingCycle.toUpperCase()}`] || "";
  }

  private async request(path: string, init: { method: string; body?: string }): Promise<Response> {
    return billingFetch(
      "paddle",
      `${this.base}${path}`,
      {
        method: init.method,
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          "Content-Type": "application/json"
        },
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
    const tier = (options.tier || "starter") as SubscriptionTier;
    const cycle = options.billingCycle || "monthly";
    const planId = options.planId || this.resolvePlanId(tier, cycle);

    if (!this.config.apiKey || !planId) {
      return {
        checkoutUrl: `https://checkout.paddle.com/mock/${tier}-${cycle}?orgId=${encodeURIComponent(options.orgId)}`,
        sandbox: true
      };
    }

    const response = await this.request("/transactions", {
      method: "POST",
      body: JSON.stringify({
        items: [{ price_id: planId, quantity: 1 }],
        custom_data: { orgId: options.orgId, userId: options.userId },
        collection_mode: "automatic"
      })
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new BillingProviderError(
        `Paddle API error: ${response.status}${errorText ? ` ${errorText}` : ""}`,
        "api_error",
        response.status
      );
    }

    const json = (await response.json()) as {
      data?: { id?: string; checkout?: { url?: string | null } };
    };
    const url = json.data?.checkout?.url;
    if (!url) {
      throw new BillingProviderError("Paddle API returned no checkout url", "api_error");
    }
    return {
      checkoutUrl: url,
      ...(json.data?.id ? { transactionId: json.data.id } : {}),
      ...(planId ? { priceId: planId } : {}),
      ...(this.config.sandbox ? { sandbox: true } : {})
    };
  }

  async createCheckoutSession(options: CreateCheckoutOptions): Promise<CheckoutSessionResult> {
    return this.subscribe(options);
  }

  verifyWebhookSignature(rawBody: string | Buffer, signature: string): boolean {
    return verifyPaddleSignature(rawBody, signature, this.config.webhookSecret || "", this.config.toleranceSeconds);
  }

  parseWebhookEvent(rawBody: string | Buffer): BillingDomainEvent {
    let payload: PaddleWebhookPayload;
    try {
      payload = JSON.parse(rawBody.toString("utf8")) as PaddleWebhookPayload;
    } catch {
      throw new BillingProviderError("Webhook body is not valid JSON", "invalid_payload");
    }
    return this.normalizePayload(payload);
  }

  /** Maps a parsed Paddle Billing v2 notification into a vendor-neutral domain event. */
  normalizePayload(payload: PaddleWebhookPayload): BillingDomainEvent {
    const rawType = payload?.event_type;
    const data = payload?.data;
    if (!rawType || !data || !data.id) {
      throw new BillingProviderError("Webhook payload missing event_type or data", "invalid_payload");
    }

    const item = data.items?.[0];
    const totals = data.details?.totals;
    const unit = item?.price?.unit_price;
    const toMinor = (v: string | undefined | null): number | null => {
      if (v === undefined || v === null || v.trim() === "") return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const scheduledCancel = data.scheduled_change?.action === "cancel" ? data.scheduled_change.effective_at : null;
    const type = EVENT_MAP[rawType] ?? "unknown";

    let status: DomainSubscriptionStatus;
    if (rawType === "subscription.canceled") {
      status = "cancelled";
    } else if (rawType === "transaction.payment_failed") {
      status = "past_due";
    } else {
      status = mapPaddleStatus(data.status);
    }

    return {
      provider: "paddle",
      type,
      rawType,
      orgId: data.custom_data?.orgId || null,
      userId: data.custom_data?.userId || null,
      subscriptionId: data.subscription_id || data.id,
      customerId: data.customer_id || "",
      status,
      planName: [item?.price?.name, item?.price?.description].filter(Boolean).join(" "),
      productName: item?.product?.name || "",
      subtotal: toMinor(totals?.subtotal),
      total: toMinor(totals?.total) ?? toMinor(unit?.amount),
      currency: totals?.currency_code || data.currency_code || unit?.currency_code || "USD",
      customerPortalUrl: null,
      updatePaymentMethodUrl: data.management_urls?.update_payment_method || null,
      renewsAt: data.next_billed_at || null,
      endsAt: data.canceled_at || scheduledCancel || null,
      eventId: payload.event_id || null
    };
  }

  private toSubscriptionStatus(
    subscriptionId: string,
    d: PaddleWebhookPayload["data"]
  ): SubscriptionStatusResult {
    const scheduledCancel = d.scheduled_change?.action === "cancel" ? d.scheduled_change.effective_at : null;
    return {
      subscriptionId,
      status: mapPaddleStatus(d.status),
      renewsAt: d.next_billed_at || null,
      endsAt: d.canceled_at || scheduledCancel || null,
      customerPortalUrl: null
    };
  }

  private async mutateSubscription(
    subscriptionId: string,
    action: "cancel" | "resume",
    effectiveFrom: "immediately" | "next_billing_period"
  ): Promise<SubscriptionStatusResult> {
    if (!this.config.apiKey) {
      throw new BillingProviderError("Paddle API key not configured", "not_configured");
    }
    const response = await this.request(
      `/subscriptions/${encodeURIComponent(subscriptionId)}/${action}`,
      {
        method: "POST",
        body: JSON.stringify({ effective_from: effectiveFrom })
      }
    );
    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new BillingProviderError(
        `Paddle API error: ${response.status}${errorText ? ` ${errorText}` : ""}`,
        "api_error",
        response.status
      );
    }
    const json = (await response.json()) as { data?: PaddleWebhookPayload["data"] };
    if (!json.data) {
      throw new BillingProviderError("Paddle API returned no subscription", "api_error");
    }
    return this.toSubscriptionStatus(subscriptionId, json.data);
  }

  async cancel(
    subscriptionId: string,
    options?: CancelSubscriptionOptions
  ): Promise<SubscriptionStatusResult> {
    return this.mutateSubscription(
      subscriptionId,
      "cancel",
      options?.effectiveFrom ?? "next_billing_period"
    );
  }

  async resume(
    subscriptionId: string,
    options?: ResumeSubscriptionOptions
  ): Promise<SubscriptionStatusResult> {
    return this.mutateSubscription(
      subscriptionId,
      "resume",
      options?.effectiveFrom ?? "immediately"
    );
  }

  async getSubscriptionStatus(subscriptionId: string): Promise<SubscriptionStatusResult> {
    if (!this.config.apiKey) {
      throw new BillingProviderError("Paddle API key not configured", "not_configured");
    }
    const response = await this.request(`/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      method: "GET"
    });
    if (!response.ok) {
      throw new BillingProviderError(`Paddle API error: ${response.status}`, "api_error", response.status);
    }
    const json = (await response.json()) as { data?: PaddleWebhookPayload["data"] };
    const d = json.data;
    if (!d) {
      throw new BillingProviderError("Paddle API returned no subscription", "api_error");
    }
    return this.toSubscriptionStatus(subscriptionId, d);
  }
}

export { PaddleBillingAdapter as PaddleAdapter };
