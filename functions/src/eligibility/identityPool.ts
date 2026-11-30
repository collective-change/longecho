/**
 * Per-legal-identity AI pool and annual re-verification (todo337). Pure logic.
 *
 * Pool: `identities/{统編|EIN key}.monthlyAiUsage[yyyy-mm]`. Every free org carrying the same
 * `verifiedIdentityKey` draws on it, so N chapters != N pools.
 *
 * Re-verify: a verification is good for `reverifyAfterDays`. Past that plus the grace window the
 * pool is no longer active, so the org falls back to the individual allowance. The scheduled job
 * (eligibility.ts) renews on "unverifiable" and revokes only on an authoritative miss.
 */

import { DEFAULT_ELIGIBILITY_CONFIG, EligibilityConfig } from "./config";

export interface IdentityDocData {
  reverifyDueAt?: string | null;
  revokedAt?: string | null;
  monthlyAiUsage?: Record<string, number>;
}

export interface PoolState {
  /** True when the org should be metered against the shared identity pool. */
  active: boolean;
  used: number;
  ceiling: number;
  reason?: "no-identity-doc" | "revoked" | "reverify-overdue";
}

export function resolveIdentityPool(
  data: IdentityDocData | undefined,
  yearMonth: string,
  now: Date = new Date(),
  config: EligibilityConfig = DEFAULT_ELIGIBILITY_CONFIG
): PoolState {
  const used = data?.monthlyAiUsage?.[yearMonth] ?? 0;
  const ceiling = config.identityMonthlyOps;
  if (!data) return { active: false, used: 0, ceiling, reason: "no-identity-doc" };
  if (data.revokedAt) return { active: false, used, ceiling, reason: "revoked" };
  if (data.reverifyDueAt) {
    const cutoff = Date.parse(data.reverifyDueAt) + config.reverifyGraceDays * 86_400_000;
    if (Number.isFinite(cutoff) && now.getTime() > cutoff) return { active: false, used, ceiling, reason: "reverify-overdue" };
  }
  return { active: true, used, ceiling };
}

export function isReverifyDue(reverifyDueAt: string | null | undefined, now: Date = new Date()): boolean {
  if (!reverifyDueAt) return false;
  const t = Date.parse(reverifyDueAt);
  return Number.isFinite(t) && t <= now.getTime();
}

export type ReverifyAction = "renew" | "renew_flagged" | "revoke";

/**
 * What the annual job does with a fresh decision. Only an authoritative rejection revokes;
 * an unverifiable re-check keeps the grant and flags it (a wrong "no" is invisible and permanent).
 */
export function reverifyAction(verdict: string): ReverifyAction {
  if (verdict === "rejected") return "revoke";
  if (verdict === "verified") return "renew";
  return "renew_flagged";
}
