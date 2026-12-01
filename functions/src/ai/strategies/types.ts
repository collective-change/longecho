/** Pure strategy contracts for AI allowance and pricing. No I/O, no Firestore. */

export interface AllowanceContext {
  /** Subscription tier, any case. Missing means community. */
  tier?: string;
  isEmailVerified?: boolean;
  /** Injectable clock; unused by the built-in policies but available to time-based ones. */
  now?: Date;
}

export interface AllowancePolicy {
  /** Credit limit that applies to the context; 0 when this policy grants no pooled credits. */
  limitFor(ctx: AllowanceContext): number;
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface PricingStrategy {
  costUsd(usage: ModelUsage): number;
}

export interface MarginGuardParams {
  revenueBasis: number;
  marginPct: number;
  unitCostUsd: number;
  floor: number;
  absoluteCap: number;
}

export interface MarginGuardPolicy {
  /** Monthly operation capacity the margin rule allows. */
  ceilingOps(params: MarginGuardParams): number;
}
