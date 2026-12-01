import { AllowancePolicy, MarginGuardPolicy, PricingStrategy } from "./types";
import {
  CommunityAllowancePolicy,
  FixedTierAllowancePolicy,
  RevenueMarginGuardPolicy,
  TIER_AI_ALLOWANCES
} from "./allowancePolicies";
import { CLAUDE_HAIKU_5_5_PRICING, TieredTokenPricing } from "./pricingStrategies";

export const DEFAULT_PRICING_MODEL_ID = "claude-haiku-5.5";

const communityPolicy = new CommunityAllowancePolicy();
const tierPolicies = new Map<string, AllowancePolicy>(
  Object.entries(TIER_AI_ALLOWANCES).map(([tier, limit]) => [tier, new FixedTierAllowancePolicy(limit)])
);
const pricingByModel = new Map<string, PricingStrategy>([
  [DEFAULT_PRICING_MODEL_ID, new TieredTokenPricing(CLAUDE_HAIKU_5_5_PRICING)]
]);
let marginGuard: MarginGuardPolicy = new RevenueMarginGuardPolicy();

function normalizeTier(tier?: string): string {
  return (tier || "community").toLowerCase();
}

/** True for tiers that own a pooled paid allowance (everything except community). */
export function isPooledTier(tier?: string): boolean {
  const t = normalizeTier(tier);
  return t !== "community" && tierPolicies.has(t);
}

/** Policy for the tier; unknown tiers resolve to the community (free) policy. */
export function resolveAllowancePolicy(tier?: string): AllowancePolicy {
  const t = normalizeTier(tier);
  if (t === "community") return communityPolicy;
  return tierPolicies.get(t) ?? communityPolicy;
}

/** Pricing for a model id; unknown or missing ids resolve to the default model. */
export function resolvePricingStrategy(modelId?: string): PricingStrategy {
  return pricingByModel.get((modelId || "").toLowerCase()) ?? pricingByModel.get(DEFAULT_PRICING_MODEL_ID)!;
}

export function registerAllowancePolicy(tier: string, policy: AllowancePolicy): void {
  tierPolicies.set(normalizeTier(tier), policy);
}

export function registerPricingStrategy(modelId: string, strategy: PricingStrategy): void {
  pricingByModel.set(modelId.toLowerCase(), strategy);
}

export function resolveMarginGuardPolicy(): MarginGuardPolicy {
  return marginGuard;
}

export function setMarginGuardPolicy(policy: MarginGuardPolicy): void {
  marginGuard = policy;
}
