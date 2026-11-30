/**
 * Untrusted-extraction boundary (todo337).
 *
 * The applicant's website and uploads are UNTRUSTED. A model may read them, but its output is
 * only ever a bag of candidate FIELDS. This module reduces whatever came back to a fixed
 * schema of plain strings; the yes/no is produced elsewhere, by code comparing the field to an
 * identifier (decision.ts). There is deliberately no field, flag or key in this schema that can
 * carry a verdict, and unknown keys (`verified: true`, `eligible`, ...) are dropped and counted.
 */

export interface ExtractedFields {
  /** Identifier-shaped string found on the page (EIN or 統編), as printed. */
  identifier?: string;
  /** Legal name as printed. Evidence only; never compared. */
  legalName?: string;
  /** URL it was read from. */
  sourceUrl?: string;
  /** Verbatim quote the model saw. Evidence only. */
  quote?: string;
}

export interface SanitizedExtraction {
  fields: ExtractedFields;
  /** Keys the model returned that are not part of the schema (possible injection residue). */
  droppedKeys: string[];
}

const MAX_LEN = 300;
const SCHEMA_KEYS = ["identifier", "legalName", "sourceUrl", "quote"] as const;

function cleanString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, MAX_LEN);
  return s || undefined;
}

export function sanitizeExtraction(raw: unknown): SanitizedExtraction {
  const fields: ExtractedFields = {};
  const droppedKeys: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { fields, droppedKeys };
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!(SCHEMA_KEYS as readonly string[]).includes(k)) droppedKeys.push(k);
  }
  for (const k of SCHEMA_KEYS) {
    const v = cleanString(obj[k]);
    if (v !== undefined) fields[k] = v;
  }
  return { fields, droppedKeys };
}

/** Reduces an identifier string to digits, so "統編：04595257" and "04-595-257" compare equal. */
export function identifierDigits(s: string | undefined): string {
  return (s ?? "").replace(/\D/g, "");
}

/**
 * Code-side comparison: does the identifier the page printed equal the one the applicant claimed?
 * This is a signal that upgrades assurance; it can never create an entitlement on its own.
 */
export function siteIdentifierMatches(fields: ExtractedFields, claimedCanonical: string): boolean {
  const printed = identifierDigits(fields.identifier);
  return printed.length > 0 && printed === claimedCanonical;
}
