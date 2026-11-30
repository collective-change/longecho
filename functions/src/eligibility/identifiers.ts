/**
 * Identifier validation for the free-tier eligibility gate (todo337).
 *
 * L0, pure code, no network. Shape and checksum are checked BEFORE any register is
 * contacted. A failed checksum is a FLAG, never a rejection: only an authoritative register
 * miss may reject (see decision.ts).
 */

const BAN_WEIGHTS = [1, 2, 1, 2, 1, 2, 4, 1];

function digitSum(n: number): number {
  return Math.floor(n / 10) + (n % 10);
}

/** 統一編號 is exactly eight digits. */
export function isBanShape(input: string): boolean {
  return /^\d{8}$/.test(input);
}

/**
 * 統一編號 checksum, the CURRENT rule (財政部, effective 112-04-01).
 *
 * Weights 1,2,1,2,1,2,4,1; each product is replaced by the sum of its digits; the total must
 * be divisible by 5 (the pre-112 rule was 10). When the 7th digit is 7 the product is 28 and
 * that position may contribute 1 or 0, so either total divisible by 5 passes.
 *
 * Measured on the 100,003 real 統編 in the 非營利事業機關團體資料集: the old %10 rule fails
 * 5,892 legitimate organisations, %5 passes 100,001 (99.998%).
 *
 * Because this is only typing protection it must never be used to reject an applicant.
 */
export function banChecksumValid(input: string): boolean {
  if (!isBanShape(input)) return false;
  const digits = input.split("").map(Number);
  let total = 0;
  for (let i = 0; i < 8; i++) {
    if (i === 6 && digits[i] === 7) continue; // handled below
    total += digitSum(digits[i] * BAN_WEIGHTS[i]);
  }
  if (digits[6] === 7) {
    return total % 5 === 0 || (total + 1) % 5 === 0;
  }
  return total % 5 === 0;
}

/** EIN is nine digits, written NN-NNNNNNN or NNNNNNNNN. */
export function normalizeEin(input: string): string | null {
  const s = input.trim();
  const m = /^(\d{2})-?(\d{7})$/.exec(s);
  return m ? `${m[1]}${m[2]}` : null;
}

export type IdentifierKind = "TW_BAN" | "US_EIN";

export interface ParsedIdentifier {
  kind: IdentifierKind;
  /** Canonical form: 8 digits for 統編, 9 digits (no hyphen) for EIN. */
  value: string;
  flags: string[];
}

/**
 * Parses an applicant-supplied identifier for the given country. Returns null when the shape
 * is wrong (no network call may follow). A bad 統編 checksum yields a flag, not null.
 */
export function parseIdentifier(country: string, raw: unknown): ParsedIdentifier | null {
  if (typeof raw !== "string") return null;
  const c = country.toUpperCase();
  if (c === "TW") {
    const v = raw.trim();
    if (!isBanShape(v)) return null;
    return { kind: "TW_BAN", value: v, flags: banChecksumValid(v) ? [] : ["ban_checksum_failed"] };
  }
  if (c === "US") {
    const ein = normalizeEin(raw);
    return ein ? { kind: "US_EIN", value: ein, flags: [] } : null;
  }
  return null;
}

/** Key of the per-legal-identity pool document: identities/{key}. */
export function identityKey(id: Pick<ParsedIdentifier, "kind" | "value">): string {
  return id.kind === "TW_BAN" ? `TW-${id.value}` : `US-${id.value}`;
}
