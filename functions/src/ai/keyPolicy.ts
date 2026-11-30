// Who may bring their own AI key, and how often it may be used.
//
// The key right belongs to the verified and paid tiers. A free (community)
// organization must not carry a key: each call reads the whole node
// collection and no meter runs on it. Headroom (a top-up) is the friendlier
// route to more AI for those organizations.
//
// Verification is read from the organization document's `verifiedStatus`
// field: "education" or "nonprofit". Only an operator sets it.

export const VERIFIED_STATUSES = ["education", "nonprofit"];

/** Calls per organization per calendar month on a connected key. */
export const BYO_MONTHLY_CALL_LIMIT = 2000;

export const FREE_TIER_KEY_REFUSAL =
  "Connecting your own AI key is for verified education and non-profit organizations and paid plans. " +
  "To get more AI on the free tier, add headroom (a top-up) instead.";

export interface KeyRightInput {
  subscriptionTier?: string | null;
  verifiedStatus?: string | null;
}

export function isFreeTier(tier?: string | null): boolean {
  return (tier || "community").toLowerCase() === "community";
}

export function isVerifiedOrg(status?: string | null): boolean {
  return VERIFIED_STATUSES.includes(String(status || "").toLowerCase());
}

/** True when the organization may hold and use its own key. */
export function mayUseOwnKey(org: KeyRightInput): boolean {
  return !isFreeTier(org.subscriptionTier) || isVerifiedOrg(org.verifiedStatus);
}

/** Pure rate decision: may one more call be made after `used` this month? */
export function withinByoLimit(used: number, limit = BYO_MONTHLY_CALL_LIMIT): boolean {
  return used < limit;
}
