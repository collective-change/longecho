import { AllowanceContext, AllowancePolicy, MarginGuardParams, MarginGuardPolicy } from "./types";

export const TIER_AI_ALLOWANCES: Record<string, number> = {
  individual: 50,
  starter: 100,
  growth: 990,
  pro: 1500,
  enterprise: 5000
};

export const STARTER_VERIFIED_ALLOWANCE = 10;
export const STARTER_UNVERIFIED_TEASER = 2;

export const DEFAULT_AI_MARGIN_PCT = 0.10;
// 0.005 is the unmeasured assumption the pricing rests on; do not retune without real usage (todo355).
export const DEFAULT_AI_UNIT_COST_USD = 0.005;
export const DEFAULT_AI_CEILING_FLOOR = 5000;
export const DEFAULT_AI_CEILING_ABSOLUTE_CAP = 100000;

/** A paid tier with a fixed monthly pooled allowance. */
export class FixedTierAllowancePolicy implements AllowancePolicy {
  constructor(readonly limit: number) {}
  limitFor(): number {
    return this.limit;
  }
}

/** Free tier: user-level starter credits, higher once the email is verified. */
export class CommunityAllowancePolicy implements AllowancePolicy {
  constructor(
    private readonly verified: number = STARTER_VERIFIED_ALLOWANCE,
    private readonly unverified: number = STARTER_UNVERIFIED_TEASER
  ) {}
  limitFor(ctx: AllowanceContext): number {
    return ctx.isEmailVerified ? this.verified : this.unverified;
  }
}

/** clamp(floor, revenue * margin / unitCost, cap), matching the original margin guard. */
export class RevenueMarginGuardPolicy implements MarginGuardPolicy {
  ceilingOps(p: MarginGuardParams): number {
    const revenue = Math.max(0, p.revenueBasis || 0);
    const raw = p.unitCostUsd > 0 ? (revenue * p.marginPct) / p.unitCostUsd : 0;
    return Math.min(p.absoluteCap, Math.max(p.floor, Math.round(raw)));
  }
}
