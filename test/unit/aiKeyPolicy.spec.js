import { describe, it, expect } from "vitest";
import {
  isFreeTier,
  isVerifiedOrg,
  mayUseOwnKey,
  VERIFIED_STATUSES
} from "@/utils/aiKeyPolicy";
import {
  isFreeTier as fnIsFreeTier,
  isVerifiedOrg as fnIsVerifiedOrg,
  mayUseOwnKey as fnMayUseOwnKey,
  VERIFIED_STATUSES as fnVerifiedStatuses
} from "../../functions/src/ai/keyPolicy";

describe("aiKeyPolicy utility (client-server consistency)", () => {
  it("matches verified statuses with functions/src/ai/keyPolicy.ts", () => {
    expect(VERIFIED_STATUSES).toEqual(fnVerifiedStatuses);
  });

  it("identifies free tier identically to backend", () => {
    const testCases = [
      undefined,
      null,
      "",
      "community",
      "COMMUNITY",
      "Community",
      "starter",
      "growth",
      "pro",
      "enterprise"
    ];

    for (const tier of testCases) {
      expect(isFreeTier(tier)).toBe(fnIsFreeTier(tier));
    }
  });

  it("identifies verified org identically to backend", () => {
    const testCases = [
      undefined,
      null,
      "",
      "education",
      "EDUCATION",
      "nonprofit",
      "NONPROFIT",
      "commercial",
      "personal"
    ];

    for (const status of testCases) {
      expect(isVerifiedOrg(status)).toBe(fnIsVerifiedOrg(status));
    }
  });

  it("determines key rights identically across tiers and verification statuses", () => {
    const testOrgs = [
      { subscriptionTier: "community" },
      { subscriptionTier: "community", verifiedStatus: "" },
      { subscriptionTier: "community", verifiedStatus: "nonprofit" },
      { subscriptionTier: "community", verifiedStatus: "education" },
      { subscriptionTier: "starter" },
      { subscriptionTier: "growth" },
      { subscriptionTier: "pro" },
      { subscriptionTier: "enterprise" },
      {}
    ];

    for (const org of testOrgs) {
      expect(mayUseOwnKey(org)).toBe(fnMayUseOwnKey(org));
    }
  });

  it("returns false for null/undefined org", () => {
    expect(mayUseOwnKey(null)).toBe(false);
    expect(mayUseOwnKey(undefined)).toBe(false);
  });
});
