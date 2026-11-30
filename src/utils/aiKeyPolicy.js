// Client-side AI key authorization policy.
// Matches functions/src/ai/keyPolicy.ts.
//
// The right to connect a custom AI key belongs to verified and paid tiers.
// A free (community) organization must not carry a key; headroom (a top-up)
// is the route to more AI for those organizations.

export const VERIFIED_STATUSES = ["education", "nonprofit"];

export function isFreeTier(tier) {
  return (tier || "community").toLowerCase() === "community";
}

export function isVerifiedOrg(status) {
  return VERIFIED_STATUSES.includes(String(status || "").toLowerCase());
}

/**
 * True when the organization may hold and use its own key.
 *
 * @param {{ subscriptionTier?: string | null, verifiedStatus?: string | null } | null} org
 * @returns {boolean}
 */
export function mayUseOwnKey(org) {
  if (!org) return false;
  return !isFreeTier(org.subscriptionTier) || isVerifiedOrg(org.verifiedStatus);
}
