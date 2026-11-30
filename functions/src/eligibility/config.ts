/**
 * Config for the free-tier eligibility gate (todo337). The mechanism is config-driven; these are
 * the spec's defaults. The qualifying category list and the seat cap are Ted's to trim.
 */

export interface EligibilityConfig {
  /** Seats in one free group (education and non-profit). Ted decided 5 on 2026-11-28. */
  seatCap: number;
  /** Monthly free AI ops shared by ALL free orgs under one verified legal identity. */
  identityMonthlyOps: number;
  /** A verification is good for this long; after it the annual job must re-check. */
  reverifyAfterDays: number;
  /**
   * How long past the due date an unrenewed identity keeps its pool before falling back to the
   * individual allowance. The job renews on "unverifiable", so this only bites if the job is down.
   */
  reverifyGraceDays: number;
  /** Categories that qualify as non-profit. Ted may trim (K-12, libraries, museums, religious bodies?). */
  nonprofitCategories: readonly string[];
  /** IRS EO BMF SUBSECTION code for 501(c)(3). */
  usSubsection: string;
}

export const DEFAULT_ELIGIBILITY_CONFIG: EligibilityConfig = {
  seatCap: 5,
  identityMonthlyOps: 50,
  reverifyAfterDays: 365,
  reverifyGraceDays: 30,
  nonprofitCategories: ["charity", "education", "foundation", "association", "religious", "library", "museum", "k12"],
  usSubsection: "03"
};

/** Reads overrides from env (ELIGIBILITY_SEAT_CAP, ...). Invalid values are ignored. */
export function getEligibilityConfig(env: Record<string, string | undefined> = process.env): EligibilityConfig {
  const num = (k: string, d: number): number => {
    const v = Number.parseInt(env[k] ?? "", 10);
    return Number.isFinite(v) && v > 0 ? v : d;
  };
  const cats = (env.ELIGIBILITY_NONPROFIT_CATEGORIES ?? "")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return {
    ...DEFAULT_ELIGIBILITY_CONFIG,
    seatCap: num("ELIGIBILITY_SEAT_CAP", DEFAULT_ELIGIBILITY_CONFIG.seatCap),
    identityMonthlyOps: num("ELIGIBILITY_IDENTITY_MONTHLY_OPS", DEFAULT_ELIGIBILITY_CONFIG.identityMonthlyOps),
    reverifyAfterDays: num("ELIGIBILITY_REVERIFY_DAYS", DEFAULT_ELIGIBILITY_CONFIG.reverifyAfterDays),
    reverifyGraceDays: num("ELIGIBILITY_REVERIFY_GRACE_DAYS", DEFAULT_ELIGIBILITY_CONFIG.reverifyGraceDays),
    nonprofitCategories: cats.length ? cats : DEFAULT_ELIGIBILITY_CONFIG.nonprofitCategories
  };
}
