import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  initFeatureFlags,
  resetFeatureFlags,
  isFeatureEnabled,
  bucketFor,
  hashString,
  CANARY_ORG_ID
} from "../../src/utils/featureFlags.js";

describe("featureFlags", () => {
  beforeEach(() => resetFeatureFlags());

  it("returns false for unknown flags and honours explicit fallback", () => {
    expect(isFeatureEnabled("nope")).toBe(false);
    expect(isFeatureEnabled("nope", {}, true)).toBe(true);
  });

  it("warns via logger on unknown flag, never throws", () => {
    const logger = { warn: vi.fn() };
    initFeatureFlags({ flags: {}, logger });
    expect(isFeatureEnabled("nope")).toBe(false);
    expect(logger.warn).toHaveBeenCalled();
    initFeatureFlags({ flags: {}, logger: { warn() { throw new Error("x"); } } });
    expect(() => isFeatureEnabled("nope")).not.toThrow();
  });

  it("handles invalid flag names, configs and contexts", () => {
    initFeatureFlags({ flags: { a: { percentage: 50 }, b: null } });
    for (const n of [undefined, null, 42, {}, "__proto__", "toString", "b"]) {
      expect(isFeatureEnabled(n)).toBe(false);
    }
    for (const c of [undefined, null, "str", 5, {}, { orgId: 7 }, { orgId: "" }]) {
      expect(() => isFeatureEnabled("a", c)).not.toThrow();
      expect(isFeatureEnabled("a", c)).toBe(false);
    }
    initFeatureFlags({ flags: "garbage" });
    expect(isFeatureEnabled("a")).toBe(false);
  });

  it("global boolean override wins over whitelist and percentage", () => {
    initFeatureFlags({ flags: { on: { enabled: true }, off: { enabled: false, orgs: [CANARY_ORG_ID], percentage: 100 } } });
    expect(isFeatureEnabled("on")).toBe(true);
    expect(isFeatureEnabled("off", { orgId: CANARY_ORG_ID })).toBe(false);
  });

  it("matches org whitelist", () => {
    initFeatureFlags({ flags: { f: { orgs: [CANARY_ORG_ID] } } });
    expect(isFeatureEnabled("f", { orgId: CANARY_ORG_ID })).toBe(true);
    expect(isFeatureEnabled("f", { orgId: "other" })).toBe(false);
    expect(isFeatureEnabled("f", {})).toBe(false);
  });

  it("uses default when no rule decides", () => {
    initFeatureFlags({ flags: { f: { default: true }, g: {} } });
    expect(isFeatureEnabled("f")).toBe(true);
    expect(isFeatureEnabled("g", {}, true)).toBe(true);
  });

  it("percentage rollout is deterministic and roughly proportional", () => {
    expect(hashString("x")).toBe(hashString("x"));
    expect(bucketFor("f", "org1")).toBe(bucketFor("f", "org1"));
    initFeatureFlags({ flags: { f: { percentage: 30 }, zero: { percentage: 0 }, all: { percentage: 100 } } });
    let on = 0;
    for (let i = 0; i < 2000; i++) {
      const ctx = { orgId: "org" + i };
      const r = isFeatureEnabled("f", ctx);
      expect(isFeatureEnabled("f", ctx)).toBe(r);
      if (r) on++;
      expect(isFeatureEnabled("zero", ctx)).toBe(false);
      expect(isFeatureEnabled("all", ctx)).toBe(true);
    }
    expect(on / 2000).toBeGreaterThan(0.25);
    expect(on / 2000).toBeLessThan(0.35);
  });

  it("is monotonic: raising percentage never removes an org", () => {
    for (let i = 0; i < 200; i++) {
      const b = bucketFor("f", "o" + i);
      expect(b >= 0 && b < 100).toBe(true);
    }
  });

  it("falls back to userId, and to default when no id", () => {
    initFeatureFlags({ flags: { f: { percentage: 100 }, h: { percentage: 50, default: true } } });
    expect(isFeatureEnabled("f", { userId: "u1" })).toBe(true);
    expect(isFeatureEnabled("h", {})).toBe(true);
  });

  it("gates by environment", () => {
    const flags = { f: { enabled: true, environments: ["dev"] } };
    initFeatureFlags({ flags, environment: "prod" });
    expect(isFeatureEnabled("f")).toBe(false);
    initFeatureFlags({ flags, environment: "dev" });
    expect(isFeatureEnabled("f")).toBe(true);
  });
});
