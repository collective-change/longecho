/**
 * Vendor-neutral billing domain types and the BillingProvider adapter port.
 * Nothing in this file may reference a payment vendor's field names.
 */

export const BILLING_SCHEMA_VERSION = 2;
export const BILLING_PADDLE_FLAG = "billing_provider_paddle";

export type BillingProviderName = "paddle" | "lemonSqueezy" | "stripe";

export type SubscriptionTier =
  | "community"
  | "individual"
  | "starter"
  | "growth"
  | "pro"
  | "enterprise";

export type BillingCycle = "monthly" | "annual";

export interface TierInfo {
  tier: SubscriptionTier;
  seatLimit: number;
  billingCycle: BillingCycle;
}

export type BillingHeaders = Record<string, string | string[] | undefined>;

export type DomainSubscriptionStatus =
  | "active"
  | "past_due"
  | "unpaid"
  | "cancelled"
  | "expired"
  | "paused"
  | "trialing"
  | "unknown";

export type BillingEventType =
  | "subscription.created"
  | "subscription.updated"
  | "subscription.cancelled"
  | "subscription.expired"
  | "payment.failed"
  | "unknown";

export interface CreateCheckoutOptions {
  orgId: string;
  userId: string;
  /** Vendor price/variant identifier. */
  planId: string;
  tier?: string;
  billingCycle?: BillingCycle;
  email?: string;
  name?: string;
  successUrl?: string;
  cancelUrl?: string;
}

export interface CheckoutSessionResult {
  checkoutUrl: string;
  sandbox?: boolean;
  transactionId?: string;
  priceId?: string;
}

export interface CancelSubscriptionOptions {
  effectiveFrom?: "immediately" | "next_billing_period";
}

export interface ResumeSubscriptionOptions {
  effectiveFrom?: "immediately" | "next_billing_period";
}

export interface SubscriptionStatusResult {
  subscriptionId: string;
  status: DomainSubscriptionStatus;
  renewsAt: string | null;
  endsAt: string | null;
  customerPortalUrl: string | null;
}

export interface BillingDomainEvent {
  provider: BillingProviderName;
  type: BillingEventType;
  /** Vendor event type string, kept only for logging. */
  rawType: string;
  orgId: string | null;
  userId: string | null;
  subscriptionId: string;
  customerId: string;
  status: DomainSubscriptionStatus;
  /** Plan descriptors used to resolve a tier. */
  planName: string;
  productName: string;
  /** Amounts in minor units. */
  subtotal: number | null;
  total: number | null;
  currency: string;
  customerPortalUrl: string | null;
  updatePaymentMethodUrl: string | null;
  renewsAt: string | null;
  endsAt: string | null;
  /** Vendor event id when carried in the payload/headers. */
  eventId: string | null;
  /** Optional expand/contract fields emitted by legacy adapters. */
  legacyOrgFields?: Record<string, string>;
}

export type BillingProviderErrorCode =
  | "invalid_payload"
  | "not_configured"
  | "not_implemented"
  | "api_error"
  | "unavailable"
  | "degraded";

export class BillingProviderError extends Error {
  constructor(
    message: string,
    public readonly code: BillingProviderErrorCode,
    public readonly statusCode?: number
  ) {
    super(message);
    this.name = "BillingProviderError";
  }
}

export interface BillingProvider {
  readonly name: BillingProviderName;
  readonly webhookSignatureHeader: string;
  resolvePlanId(tier: SubscriptionTier, billingCycle: BillingCycle, env?: NodeJS.ProcessEnv): string;
  subscribe(options: CreateCheckoutOptions): Promise<CheckoutSessionResult>;
  createCheckoutSession(options: CreateCheckoutOptions): Promise<CheckoutSessionResult>;
  cancel(subscriptionId: string, options?: CancelSubscriptionOptions): Promise<SubscriptionStatusResult>;
  resume(subscriptionId: string, options?: ResumeSubscriptionOptions): Promise<SubscriptionStatusResult>;
  verifyWebhookSignature(rawBody: string | Buffer, signature: string): boolean;
  parseWebhookEvent(rawBody: string | Buffer, headers?: BillingHeaders): BillingDomainEvent;
  getSubscriptionStatus(subscriptionId: string): Promise<SubscriptionStatusResult>;
}
