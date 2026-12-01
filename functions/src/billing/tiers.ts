import { BillingCycle, TierInfo } from "./types";

/**
 * Resolves subscription tier, seat limit, and billing cycle from vendor-neutral
 * plan and product descriptors.
 */
export function resolveTierInfo(planName = "", productName = ""): TierInfo {
  const combined = `${productName} ${planName}`.toLowerCase();

  const billingCycle: BillingCycle =
    combined.includes("annual") || combined.includes("yearly") ? "annual" : "monthly";

  // The Independent (Individual) tier is a one-seat plan bought by a person on their own.
  if (combined.includes("individual") || combined.includes("independent")) {
    return { tier: "individual", seatLimit: 1, billingCycle };
  }
  if (combined.includes("enterprise")) {
    return { tier: "enterprise", seatLimit: 150, billingCycle };
  }
  if (combined.includes("pro")) {
    return { tier: "pro", seatLimit: 50, billingCycle };
  }
  if (combined.includes("growth")) {
    return { tier: "growth", seatLimit: 20, billingCycle };
  }
  if (combined.includes("starter")) {
    return { tier: "starter", seatLimit: 5, billingCycle };
  }

  // Default to starter tier if subscribed to unknown paid plan
  return { tier: "starter", seatLimit: 5, billingCycle };
}

/**
 * Static fallback pricing table keyed by tier and billing cycle (in USD).
 * Used when calculating MRR revenue basis for orgs without recorded paid amounts.
 */
export const FALLBACK_TIER_PRICES: Record<string, Record<BillingCycle, number>> = {
  community: {
    monthly: 0,
    annual: 0
  },
  individual: {
    monthly: 6,
    annual: 60
  },
  starter: {
    monthly: 29,
    annual: 290
  },
  growth: {
    monthly: 99,
    annual: 990
  },
  pro: {
    monthly: 199,
    annual: 1990
  },
  enterprise: {
    monthly: 499,
    annual: 4990
  }
};
