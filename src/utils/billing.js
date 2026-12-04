import { httpsCallable } from "firebase/functions";
import { withIdempotencyKey } from "@/utils/idempotencyKey";
import { firebaseFunctions } from "@/boot/firebase";
import { ALLOWED_TOPUP_AMOUNTS_USD } from "@/utils/creditWallet";

export const TIER_DEFINITIONS = {
  community: {
    key: "community",
    name: "Community",
    seatLimit: 1,
    priceMonthly: 0,
    priceAnnual: 0,
    features: ["1 active model builder", "Unlimited public view-only links", "Full Math.js simulation engine", "Client-side private calculations"]
  },
  individual: {
    key: "individual",
    name: "Independent",
    seatLimit: 1,
    priceMonthly: 6,
    priceAnnual: 60,
    features: ["1 private workspace for one person", "Unlimited models & actions", "Monthly AI drafting allowance", "Full Math.js simulation engine"]
  },
  starter: {
    key: "starter",
    name: "Starter",
    seatLimit: 5,
    priceMonthly: 29,
    priceAnnual: 290,
    features: ["5 collaborating members", "Unlimited models & actions", "BYO AI key integration", "Monte Carlo risk bounds"]
  },
  growth: {
    key: "growth",
    name: "Growth",
    seatLimit: 20,
    priceMonthly: 99,
    priceAnnual: 990,
    features: ["20 collaborating members", "Multi-model portfolio optimizer", "Immutable governance snapshots", "Priority email support"]
  },
  pro: {
    key: "pro",
    name: "Pro",
    seatLimit: 50,
    priceMonthly: 199,
    priceAnnual: 1990,
    features: ["50 collaborating members", "White-label decision briefs", "Cross-lingual team translation", "Dedicated account onboarding"]
  },
  enterprise: {
    key: "enterprise",
    name: "Enterprise",
    seatLimit: 150,
    priceMonthly: 499,
    priceAnnual: 4990,
    features: ["150 collaborating members", "Custom system dynamics archetypes", "Form W-8BEN tax-exempt invoicing", "Custom SLA & audit logging"]
  }
};

export const TIER_ORDER = ["community", "individual", "starter", "growth", "pro", "enterprise"];
export const PAID_TIERS = ["individual", "starter", "growth", "pro", "enterprise"];

/**
 * Returns the recommended next upgrade tier for a workspace's current tier.
 *
 * @param {string} [tierKey]
 * @returns {string}
 */
export function getNextUpgradeTier(tierKey) {
  const ladder = {
    community: "starter",
    individual: "starter",
    starter: "growth",
    growth: "pro",
    pro: "enterprise",
    enterprise: "enterprise"
  };
  return ladder[tierKey] || "starter";
}

/**
 * Computes annual billing discount percentage relative to 12 monthly payments.
 *
 * @param {string} tierKey
 * @returns {number}
 */
export function getAnnualSavingsPercent(tierKey) {
  const def = TIER_DEFINITIONS[tierKey];
  if (!def || !def.priceMonthly || def.priceMonthly <= 0 || !def.priceAnnual) {
    return 0;
  }
  const annualEquivalent = def.priceMonthly * 12;
  if (annualEquivalent <= def.priceAnnual) return 0;
  return Math.round((1 - def.priceAnnual / annualEquivalent) * 100);
}

/**
 * Request an authenticated checkout URL from the active Merchant of Record (Paddle primary)
 * for upgrading an organization.
 *
 * @param {{ orgId: string, tier: string, billingCycle?: "monthly" | "annual", idempotencyKey?: string }} params
 * @returns {Promise<{ checkoutUrl: string, sandbox?: boolean, provider?: string, transactionId?: string, priceId?: string, clientToken?: string }>}
 */
export async function requestCheckoutUrl({
  orgId,
  tier = "starter",
  billingCycle = "monthly",
  idempotencyKey
}) {
  if (!orgId) throw new Error("orgId is required");
  const fn = httpsCallable(firebaseFunctions, "getCheckoutUrl");
  const payload = idempotencyKey
    ? { orgId, tier, billingCycle, idempotencyKey }
    : withIdempotencyKey({ orgId, tier, billingCycle });
  const result = await fn(payload);
  return result.data;
}

/**
 * Buy a plan as a person with no organization. A personal organization is
 * created (or the existing one reused) and the checkout is started for it, so
 * the webhook receives exactly the same shape as for a team purchase.
 *
 * @param {{ createPersonalOrg: () => Promise<{ orgId: string }>, tier?: string, billingCycle?: "monthly" | "annual" }} params
 * @returns {Promise<{ orgId: string, checkoutUrl: string, sandbox?: boolean }>}
 */
export async function requestPersonalCheckout({ createPersonalOrg, tier = "individual", billingCycle = "monthly" }) {
  const { orgId } = await createPersonalOrg();
  const data = await requestCheckoutUrl({ orgId, tier, billingCycle });
  return { ...data, orgId };
}

/**
 * Request an authenticated Customer Portal URL from the active Merchant of Record
 * for card updates or cancellation.
 *
 * @param {{ orgId: string }} params
 * @returns {Promise<{ portalUrl: string }>}
 */
export async function requestCustomerPortalUrl({ orgId }) {
  if (!orgId) throw new Error("orgId is required");
  const fn = httpsCallable(firebaseFunctions, "getCustomerPortalUrl");
  const result = await fn({ orgId });
  return result.data;
}

/**
 * Request an authenticated Paddle checkout session for a prepaid credit top-up package.
 *
 * @param {{
 *   orgId: string,
 *   packageUsd: number,
 *   credits?: number,
 *   priceId?: string,
 *   autoReload?: boolean,
 *   idempotencyKey?: string
 * }} params
 * @returns {Promise<{ checkoutUrl: string, sandbox?: boolean, provider?: string, transactionId?: string, priceId?: string, clientToken?: string }>}
 */
export async function requestCreditTopUpCheckout({
  orgId,
  packageUsd,
  credits,
  priceId,
  autoReload = false,
  idempotencyKey
}) {
  if (!orgId) throw new Error("orgId is required");
  const normalizedUsd = Number(packageUsd);
  if (!ALLOWED_TOPUP_AMOUNTS_USD.includes(normalizedUsd)) {
    throw new Error(`Unsupported credit package amount: ${packageUsd}`);
  }
  const fn = httpsCallable(firebaseFunctions, "getCheckoutUrl");
  const basePayload = {
    orgId,
    purchaseType: "credit_topup",
    packageUsd: normalizedUsd,
    ...(Number.isFinite(Number(credits)) && Number(credits) > 0 ? { credits: Number(credits) } : {}),
    ...(typeof priceId === "string" && priceId.trim() ? { planId: priceId.trim() } : {}),
    autoReload: Boolean(autoReload)
  };
  const payload = idempotencyKey
    ? { ...basePayload, idempotencyKey }
    : withIdempotencyKey(basePayload);
  const result = await fn(payload);
  return result.data;
}

/**
 * Formats a seat limit string for display.
 *
 * @param {number} seatLimit
 * @returns {string}
 */
export function formatSeatLimit(seatLimit) {
  if (!seatLimit || seatLimit <= 1) return "1 seat";
  return `${seatLimit} seats`;
}
