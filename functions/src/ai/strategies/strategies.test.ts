import { describe, it } from "node:test";
import * as assert from "node:assert/strict";

const expect = (actual: unknown) => ({
  toBe: (e: unknown) => assert.equal(actual, e),
  toBeCloseTo: (e: number, d = 2) => assert.ok(Math.abs((actual as number) - e) < Math.pow(10, -d) / 2),
  toBeInstanceOf: (c: new (...a: never[]) => unknown) => assert.ok(actual instanceof c),
  toMatchObject: (e: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(e)) assert.equal((actual as Record<string, unknown>)[k], v);
  }
});
import {
  CommunityAllowancePolicy,
  FixedTierAllowancePolicy,
  RevenueMarginGuardPolicy,
  TIER_AI_ALLOWANCES,
  STARTER_VERIFIED_ALLOWANCE,
  STARTER_UNVERIFIED_TEASER,
  DEFAULT_AI_CEILING_FLOOR,
  DEFAULT_AI_CEILING_ABSOLUTE_CAP,
  DEFAULT_AI_MARGIN_PCT,
  DEFAULT_AI_UNIT_COST_USD,
  CLAUDE_HAIKU_5_5_PRICING,
  TieredTokenPricing,
  DEFAULT_PRICING_MODEL_ID,
  isPooledTier,
  resolveAllowancePolicy,
  resolvePricingStrategy,
  registerAllowancePolicy,
  registerPricingStrategy,
  resolveMarginGuardPolicy,
  setMarginGuardPolicy
} from "./index";

const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

describe("allowance policies", () => {
  it("fixed tier returns its limit regardless of context", () => {
    const p = new FixedTierAllowancePolicy(7);
    expect(p.limitFor()).toBe(7);
  });
  it("community policy splits verified and unverified, honouring injected clock", () => {
    const p = new CommunityAllowancePolicy();
    const now = new Date("2026-01-01T00:00:00Z");
    expect(p.limitFor({ isEmailVerified: true, now })).toBe(STARTER_VERIFIED_ALLOWANCE);
    expect(p.limitFor({ isEmailVerified: false, now })).toBe(STARTER_UNVERIFIED_TEASER);
    expect(p.limitFor({})).toBe(2);
    expect(new CommunityAllowancePolicy(5, 1).limitFor({ isEmailVerified: true })).toBe(5);
  });
  it("registry resolves every paid tier to its configured allowance", () => {
    for (const [tier, limit] of Object.entries(TIER_AI_ALLOWANCES)) {
      expect(resolveAllowancePolicy(tier).limitFor({ tier })).toBe(limit);
      expect(resolveAllowancePolicy(tier.toUpperCase()).limitFor({ tier })).toBe(limit);
      expect(isPooledTier(tier)).toBe(true);
    }
    expect(TIER_AI_ALLOWANCES).toMatchObject({ starter: 100, growth: 990, pro: 1500, enterprise: 5000 });
  });
  it("community, missing and unknown tiers are not pooled and fall to community policy", () => {
    expect(isPooledTier()).toBe(false);
    expect(isPooledTier("community")).toBe(false);
    expect(isPooledTier("mystery")).toBe(false);
    expect(resolveAllowancePolicy().limitFor({ isEmailVerified: true })).toBe(10);
    expect(resolveAllowancePolicy("community").limitFor({})).toBe(2);
    expect(resolveAllowancePolicy("mystery").limitFor({})).toBe(2);
  });
  it("custom policies can be registered", () => {
    registerAllowancePolicy("Custom-Test", new FixedTierAllowancePolicy(3));
    expect(isPooledTier("custom-test")).toBe(true);
    expect(resolveAllowancePolicy("custom-test").limitFor({})).toBe(3);
  });
});

describe("margin guard policy", () => {
  const base = { revenueBasis: 0, marginPct: DEFAULT_AI_MARGIN_PCT, unitCostUsd: DEFAULT_AI_UNIT_COST_USD, floor: DEFAULT_AI_CEILING_FLOOR, absoluteCap: DEFAULT_AI_CEILING_ABSOLUTE_CAP };
  const p = new RevenueMarginGuardPolicy();
  it("clamps to floor, scales, and clamps to cap", () => {
    expect(p.ceilingOps(base)).toBe(5000);
    expect(p.ceilingOps({ ...base, revenueBasis: -10 })).toBe(5000);
    expect(p.ceilingOps({ ...base, revenueBasis: 10000 })).toBe(200000 > 100000 ? 100000 : 200000);
    expect(p.ceilingOps({ ...base, revenueBasis: 3000 })).toBe(60000);
    expect(p.ceilingOps({ ...base, revenueBasis: 1e9 })).toBe(100000);
  });
  it("returns floor when unit cost is not positive", () => {
    expect(p.ceilingOps({ ...base, revenueBasis: 3000, unitCostUsd: 0 })).toBe(5000);
  });
  it("registry policy is swappable", () => {
    const original = resolveMarginGuardPolicy();
    expect(original).toBeInstanceOf(RevenueMarginGuardPolicy);
    setMarginGuardPolicy({ ceilingOps: () => 42 });
    expect(resolveMarginGuardPolicy().ceilingOps(base)).toBe(42);
    setMarginGuardPolicy(original);
  });
});

describe("pricing strategies", () => {
  const s = new TieredTokenPricing(CLAUDE_HAIKU_5_5_PRICING);
  it("zero and negative usage cost nothing", () => {
    expect(s.costUsd(zero)).toBe(0);
    expect(s.costUsd({ inputTokens: -5, outputTokens: -5, cacheReadTokens: -5, cacheWriteTokens: -5 })).toBe(0);
    expect(s.costUsd({} as never)).toBe(0);
  });
  it("prices the base input band", () => {
    expect(s.costUsd({ ...zero, inputTokens: 100_000 })).toBeCloseTo(0.01, 10);
  });
  it("prices input above the threshold at the tier-2 rate", () => {
    expect(s.costUsd({ ...zero, inputTokens: 200_000 })).toBeCloseTo(0.01 + 0.05, 10);
  });
  it("prices cache read, cache write and output", () => {
    expect(s.costUsd({ ...zero, cacheReadTokens: 1_000_000 })).toBeCloseTo(0.01, 10);
    expect(s.costUsd({ ...zero, cacheWriteTokens: 1_000_000 })).toBeCloseTo(0.125, 10);
    expect(s.costUsd({ ...zero, outputTokens: 1_000_000 })).toBeCloseTo(0.5, 10);
  });
  it("registry resolves default for unknown or missing model", () => {
    const u = { ...zero, outputTokens: 1_000_000 };
    expect(resolvePricingStrategy(DEFAULT_PRICING_MODEL_ID).costUsd(u)).toBeCloseTo(0.5, 10);
    expect(resolvePricingStrategy().costUsd(u)).toBeCloseTo(0.5, 10);
    expect(resolvePricingStrategy("unknown-model").costUsd(u)).toBeCloseTo(0.5, 10);
  });
  it("custom pricing can be registered by model id", () => {
    registerPricingStrategy("Flat-Test", { costUsd: () => 9 });
    expect(resolvePricingStrategy("flat-test").costUsd(zero)).toBe(9);
  });
});

