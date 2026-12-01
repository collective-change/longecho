import { ModelUsage, PricingStrategy } from "./types";

export interface TieredPricingConfig {
  inputPerMillionBase: number;
  inputPerMillionTier2: number;
  inputTierThreshold: number;
  cacheReadPerMillion: number;
  cacheWritePerMillion: number;
  outputPerMillion: number;
}

export const CLAUDE_HAIKU_5_5_PRICING: TieredPricingConfig = {
  inputPerMillionBase: 0.10,
  inputPerMillionTier2: 0.50,
  inputTierThreshold: 100_000,
  cacheReadPerMillion: 0.01,
  cacheWritePerMillion: 0.125,
  outputPerMillion: 0.50
};

/** Input priced in two bands around a threshold; cache and output flat. */
export class TieredTokenPricing implements PricingStrategy {
  constructor(private readonly config: TieredPricingConfig) {}

  costUsd(usage: ModelUsage): number {
    const c = this.config;
    const inTok = Math.max(0, usage.inputTokens || 0);
    const outTok = Math.max(0, usage.outputTokens || 0);
    const readTok = Math.max(0, usage.cacheReadTokens || 0);
    const writeTok = Math.max(0, usage.cacheWriteTokens || 0);

    const inCost =
      inTok <= c.inputTierThreshold
        ? (inTok / 1_000_000) * c.inputPerMillionBase
        : (c.inputTierThreshold / 1_000_000) * c.inputPerMillionBase +
          ((inTok - c.inputTierThreshold) / 1_000_000) * c.inputPerMillionTier2;

    return (
      inCost +
      (readTok / 1_000_000) * c.cacheReadPerMillion +
      (writeTok / 1_000_000) * c.cacheWritePerMillion +
      (outTok / 1_000_000) * c.outputPerMillion
    );
  }
}
