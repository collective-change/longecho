import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  TIER_DEFINITIONS,
  formatSeatLimit,
  getNextUpgradeTier,
  getAnnualSavingsPercent,
  requestCheckoutUrl,
  requestPersonalCheckout,
  requestCustomerPortalUrl,
  requestCreditTopUpCheckout
} from "@/utils/billing";

// Mock Firebase functions
vi.mock("@/boot/firebase", () => ({
  firebaseFunctions: {}
}));

const mockCallable = vi.fn(async (params) => {
  if (params.tier === "pro") {
    return { data: { checkoutUrl: "https://mipa.lemonsqueezy.com/checkout/buy/pro-variant" } };
  }
  return { data: { checkoutUrl: "https://mipa.lemonsqueezy.com/checkout/buy/mock-starter", sandbox: true } };
});

const mockPortalCallable = vi.fn(async () => {
  return { data: { portalUrl: "https://mipa.lemonsqueezy.com/billing/portal/xyz" } };
});

vi.mock("firebase/functions", () => ({
  httpsCallable: vi.fn((_functions, name) => {
    if (name === "getCustomerPortalUrl") {
      return mockPortalCallable;
    }
    return mockCallable;
  })
}));

describe("billing.js utility", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("requestPersonalCheckout (todo360)", () => {
    it("checks out the individual tier against the person's own org, same call shape as a team", async () => {
      const createPersonalOrg = vi.fn(async () => ({ orgId: "org-solo" }));
      const result = await requestPersonalCheckout({ createPersonalOrg });
      expect(createPersonalOrg).toHaveBeenCalledOnce();
      expect(mockCallable).toHaveBeenCalledWith({ orgId: "org-solo", tier: "individual", billingCycle: "monthly", idempotencyKey: expect.any(String) });
      expect(result.orgId).toBe("org-solo");
      expect(result.checkoutUrl).toContain("lemonsqueezy.com");
    });

    it("does not start a checkout when no org can be created", async () => {
      const createPersonalOrg = vi.fn(async () => { throw new Error("no org"); });
      await expect(requestPersonalCheckout({ createPersonalOrg })).rejects.toThrow("no org");
      expect(mockCallable).not.toHaveBeenCalled();
    });

    it("defines the individual tier at US$6 / US$60 with one seat", () => {
      expect(TIER_DEFINITIONS.individual).toMatchObject({ seatLimit: 1, priceMonthly: 6, priceAnnual: 60 });
    });
  });

  describe("TIER_DEFINITIONS", () => {
    it("defines tiers with accurate seat limits and features", () => {
      expect(TIER_DEFINITIONS.community.seatLimit).toBe(1);
      expect(TIER_DEFINITIONS.starter.seatLimit).toBe(5);
      expect(TIER_DEFINITIONS.growth.seatLimit).toBe(20);
      expect(TIER_DEFINITIONS.pro.seatLimit).toBe(50);
      expect(TIER_DEFINITIONS.enterprise.seatLimit).toBe(150);

      expect(TIER_DEFINITIONS.starter.priceMonthly).toBe(29);
      expect(TIER_DEFINITIONS.pro.priceAnnual).toBe(1990);
    });
  });

  describe("formatSeatLimit", () => {
    it("formats singular and plural seat counts", () => {
      expect(formatSeatLimit(1)).toBe("1 seat");
      expect(formatSeatLimit(0)).toBe("1 seat");
      expect(formatSeatLimit(null)).toBe("1 seat");
      expect(formatSeatLimit(5)).toBe("5 seats");
      expect(formatSeatLimit(50)).toBe("50 seats");
    });
  });

  describe("requestCheckoutUrl", () => {
    it("throws error when orgId is omitted", async () => {
      await expect(requestCheckoutUrl({})).rejects.toThrow("orgId is required");
    });

    it("invokes Cloud Function and returns checkout URL", async () => {
      const res = await requestCheckoutUrl({ orgId: "org-1", tier: "pro", billingCycle: "annual" });
      expect(res.checkoutUrl).toContain("pro-variant");
      expect(mockCallable).toHaveBeenCalledWith({
        orgId: "org-1",
        tier: "pro",
        billingCycle: "annual",
        idempotencyKey: expect.any(String)
      });
    });

    it("reuses explicit idempotencyKey when supplied for checkout retries (todo535)", async () => {
      await requestCheckoutUrl({
        orgId: "org-1",
        tier: "starter",
        billingCycle: "monthly",
        idempotencyKey: "fixed-key-123"
      });
      expect(mockCallable).toHaveBeenCalledWith({
        orgId: "org-1",
        tier: "starter",
        billingCycle: "monthly",
        idempotencyKey: "fixed-key-123"
      });
    });
  });

  describe("getNextUpgradeTier & getAnnualSavingsPercent (todo535)", () => {
    it("resolves upgrade ladder and annual savings percentages", () => {
      expect(getNextUpgradeTier("community")).toBe("starter");
      expect(getNextUpgradeTier("individual")).toBe("starter");
      expect(getNextUpgradeTier("starter")).toBe("growth");
      expect(getNextUpgradeTier("growth")).toBe("pro");
      expect(getNextUpgradeTier("pro")).toBe("enterprise");
      expect(getNextUpgradeTier("enterprise")).toBe("enterprise");

      expect(getAnnualSavingsPercent("community")).toBe(0);
      expect(getAnnualSavingsPercent("starter")).toBe(17);
      expect(getAnnualSavingsPercent("growth")).toBe(17);
    });
  });

  describe("requestCustomerPortalUrl", () => {
    it("throws error when orgId is omitted", async () => {
      await expect(requestCustomerPortalUrl({})).rejects.toThrow("orgId is required");
    });

    it("invokes Cloud Function and returns customer portal URL", async () => {
      const res = await requestCustomerPortalUrl({ orgId: "org-1" });
      expect(res.portalUrl).toContain("mipa.lemonsqueezy.com/billing/portal");
      expect(mockPortalCallable).toHaveBeenCalledWith({ orgId: "org-1" });
    });
  });

  describe("requestCreditTopUpCheckout (todo638)", () => {
    it("rejects missing orgId or unsupported package amounts", async () => {
      await expect(requestCreditTopUpCheckout({ packageUsd: 50 })).rejects.toThrow("orgId is required");
      await expect(requestCreditTopUpCheckout({ orgId: "org-1", packageUsd: 25 })).rejects.toThrow(
        "Unsupported credit package amount"
      );
    });

    it("invokes getCheckoutUrl with credit_topup payload and idempotency key", async () => {
      const res = await requestCreditTopUpCheckout({
        orgId: "org-1",
        packageUsd: 100,
        credits: 1000,
        autoReload: true,
        idempotencyKey: "topup-key-1"
      });
      expect(res.checkoutUrl).toBeTruthy();
      expect(mockCallable).toHaveBeenCalledWith({
        orgId: "org-1",
        purchaseType: "credit_topup",
        packageUsd: 100,
        credits: 1000,
        autoReload: true,
        idempotencyKey: "topup-key-1"
      });
    });
  });
});
