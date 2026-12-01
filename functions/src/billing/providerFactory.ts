import { FlagContext, isFeatureEnabled } from "../utils/featureFlags";
import { BillingProvider, BillingProviderError, BillingProviderName } from "./types";
import { PaddleBillingAdapter } from "./adapters/paddleAdapter";
import { LemonSqueezyAdapter } from "./adapters/lemonSqueezyAdapter";
import { StripeAdapter } from "./adapters/stripeAdapter";

export const DEFAULT_BILLING_PROVIDER: BillingProviderName = "paddle";
export const BILLING_PADDLE_FLAG = "billing_provider_paddle";

/**
 * Resolves the active billing provider name. Paddle is the primary Merchant of Record
 * (Decision M-2). Operators can roll back via `BILLING_PROVIDER` env override or the
 * `billing_provider_paddle` feature flag without redeploying code.
 */
export function resolveProviderName(
  env: NodeJS.ProcessEnv = process.env,
  flagContext?: FlagContext
): BillingProviderName {
  const raw = (env.BILLING_PROVIDER || "").trim();
  if (raw) {
    if (raw === "paddle" || raw === "lemonSqueezy" || raw === "stripe") {
      return raw;
    }
    throw new BillingProviderError(`Unknown BILLING_PROVIDER "${raw}"`, "not_configured");
  }

  return isFeatureEnabled(BILLING_PADDLE_FLAG, flagContext, true)
    ? DEFAULT_BILLING_PROVIDER
    : "lemonSqueezy";
}

/** Instantiates the concrete BillingProvider adapter for the resolved or specified name. */
export function getBillingProvider(
  name: BillingProviderName = resolveProviderName()
): BillingProvider {
  switch (name) {
    case "paddle":
      return PaddleBillingAdapter.fromEnv();
    case "lemonSqueezy":
      return LemonSqueezyAdapter.fromEnv();
    case "stripe":
      return new StripeAdapter({
        secretKey: process.env.STRIPE_SECRET_KEY,
        webhookSecret: process.env.STRIPE_WEBHOOK_SECRET
      });
  }
}
