/**
 * The eligibility decision (todo337). Pure code: the register lookup is injected, no model is
 * called here, and no free text from the applicant is read.
 *
 * Verdicts
 *   verified         identifier found in an authoritative register
 *   granted_flagged  could not verify (malformed id, register down, contract drift): GRANT + FLAG
 *   rejected         ONLY an authoritative register miss (or a found, non-qualifying record)
 *   pending          waiting for the applicant to click the emailed link
 *   not_applicable   nothing to grant here; the individual free allowance is unaffected
 *
 * A failed 統編 checksum is a flag. It never rejects.
 */

import { EligibilityConfig, DEFAULT_ELIGIBILITY_CONFIG } from "./config";
import { educationGroupDomain, emailDomain, isAcademicDomain, isPublicMailDomain, nonprofitGroupDomain, registrableDomain } from "./domains";
import { ExtractedFields, siteIdentifierMatches } from "./extraction";
import { IdentifierKind, identityKey, parseIdentifier } from "./identifiers";
import { RegisterLookup } from "./registers";

export type Verdict = "verified" | "granted_flagged" | "rejected" | "pending" | "not_applicable";
export type Entitlement = "none" | "individual_free" | "education_free" | "nonprofit_free";
export type Assurance = "A" | "B" | "C";

export interface DecisionRecord {
  segment: "education" | "nonprofit";
  verdict: Verdict;
  entitlement: Entitlement;
  /** What was matched on: canonical 統編 / EIN, or the confirmed academic domain. Never a name. */
  identifier: string | null;
  identifierKind: IdentifierKind | "ACADEMIC_DOMAIN" | null;
  /** identities/{key}: the per-legal-identity pool. Non-profit only. */
  identityKey: string | null;
  /** Shared registrable-domain identity for group membership. */
  groupDomain: string | null;
  method: string;
  assurance: Assurance | null;
  flags: string[];
  evidence: {
    registerId?: string;
    /** Name as the register spelled it. Evidence only. */
    registerName?: string;
    reason?: string;
    /** Extraction keys that were ignored. */
    droppedExtractionKeys?: string[];
  };
  decidedAt: string;
  reverifyDueAt: string | null;
  decidedBy: "code";
}

export type RegisterPort = (parsed: { kind: IdentifierKind; value: string }) => Promise<RegisterLookup>;

function addDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 86_400_000).toISOString();
}

export interface NonprofitInput {
  country: string;
  identifier: unknown;
  /** Already sanitised extraction fields from the applicant's own site (optional). */
  extraction?: { fields: ExtractedFields; droppedKeys: string[] };
  /** Domain of an address the applicant has proven they control by clicking a link. */
  confirmedEmailDomain?: string | null;
  now?: Date;
  config?: EligibilityConfig;
}

export async function decideNonprofit(input: NonprofitInput, lookup: RegisterPort): Promise<DecisionRecord> {
  const config = input.config ?? DEFAULT_ELIGIBILITY_CONFIG;
  const decidedAt = (input.now ?? new Date()).toISOString();
  const dropped = input.extraction?.droppedKeys.length ? input.extraction.droppedKeys : undefined;
  const base = {
    segment: "nonprofit" as const,
    decidedAt,
    decidedBy: "code" as const,
    groupDomain: input.confirmedEmailDomain ? nonprofitGroupDomain(input.confirmedEmailDomain) : null
  };

  // 1. Identifier first, before any network call.
  const parsed = parseIdentifier(input.country, input.identifier);
  if (!parsed) {
    return {
      ...base,
      verdict: "granted_flagged",
      entitlement: "individual_free",
      identifier: null,
      identifierKind: null,
      identityKey: null,
      method: "no-valid-identifier",
      assurance: null,
      flags: ["identifier_malformed", "unverified"],
      evidence: { reason: "no well-formed identifier for this country; granted the individual free allowance, no register consulted", droppedExtractionKeys: dropped },
      reverifyDueAt: addDays(decidedAt, config.reverifyAfterDays)
    };
  }

  const flags = [...parsed.flags];
  const key = identityKey(parsed);

  // 2. Register lookup, by identifier only.
  let result: RegisterLookup;
  try {
    result = await lookup({ kind: parsed.kind, value: parsed.value });
  } catch (e) {
    result = { status: "unavailable", registerId: "unknown", reason: `lookup threw: ${(e as Error).message}` };
  }

  if (result.status === "unavailable") {
    return {
      ...base,
      verdict: "granted_flagged",
      entitlement: "nonprofit_free",
      identifier: parsed.value,
      identifierKind: parsed.kind,
      identityKey: key,
      method: "register-unavailable",
      assurance: null,
      flags: [...flags, "register_unavailable", "unverified"],
      evidence: { registerId: result.registerId, reason: result.reason, droppedExtractionKeys: dropped },
      reverifyDueAt: addDays(decidedAt, config.reverifyAfterDays)
    };
  }

  if (result.status === "not_found") {
    return {
      ...base,
      verdict: "rejected",
      entitlement: "none",
      identifier: parsed.value,
      identifierKind: parsed.kind,
      identityKey: null,
      method: "register-miss",
      assurance: null,
      flags,
      evidence: { registerId: result.registerId, reason: "identifier is not in the register", droppedExtractionKeys: dropped },
      reverifyDueAt: null
    };
  }

  // found
  if (parsed.kind === "US_EIN" && result.record.subsection !== config.usSubsection) {
    return {
      ...base,
      verdict: "rejected",
      entitlement: "none",
      identifier: parsed.value,
      identifierKind: parsed.kind,
      identityKey: null,
      method: "register-not-501c3",
      assurance: null,
      flags,
      evidence: { registerId: result.registerId, registerName: result.record.name, reason: `IRS SUBSECTION is ${result.record.subsection}, not ${config.usSubsection}`, droppedExtractionKeys: dropped },
      reverifyDueAt: null
    };
  }

  // Assurance: B = register hit + a confirmed mailbox + the identifier printed on the applicant's own site.
  const siteMatch = input.extraction ? siteIdentifierMatches(input.extraction.fields, parsed.value) : false;
  const mailbox = Boolean(input.confirmedEmailDomain);
  const assurance: Assurance = siteMatch && mailbox ? "B" : "C";
  if (!siteMatch) flags.push("identifier_not_on_site");
  if (!mailbox) flags.push("no_confirmed_mailbox");
  return {
    ...base,
    verdict: "verified",
    entitlement: "nonprofit_free",
    identifier: parsed.value,
    identifierKind: parsed.kind,
    identityKey: key,
    method: `register:${result.registerId}${siteMatch ? "+site-identifier" : ""}${mailbox ? "+email-link" : ""}`,
    assurance,
    flags,
    evidence: { registerId: result.registerId, registerName: result.record.name, droppedExtractionKeys: dropped },
    reverifyDueAt: addDays(decidedAt, config.reverifyAfterDays)
  };
}

export interface EducationInput {
  email: string;
  /** True only once the applicant has clicked the link delivered to `email`. */
  emailLinkClicked: boolean;
  now?: Date;
  config?: EligibilityConfig;
}

export function decideEducation(input: EducationInput): DecisionRecord {
  const config = input.config ?? DEFAULT_ELIGIBILITY_CONFIG;
  const decidedAt = (input.now ?? new Date()).toISOString();
  const domain = emailDomain(input.email);
  const base = {
    segment: "education" as const,
    decidedAt,
    decidedBy: "code" as const,
    identityKey: null,
    evidence: {} as DecisionRecord["evidence"]
  };
  if (!domain || !isAcademicDomain(domain)) {
    return {
      ...base,
      verdict: "not_applicable",
      entitlement: "none",
      identifier: null,
      identifierKind: null,
      groupDomain: null,
      method: "domain-not-allowlisted",
      assurance: null,
      flags: [],
      evidence: { reason: `${domain ?? "invalid address"} is not on the academic allowlist; the individual free allowance still applies` },
      reverifyDueAt: null
    };
  }
  const group = educationGroupDomain(domain);
  if (!input.emailLinkClicked) {
    return {
      ...base,
      verdict: "pending",
      entitlement: "none",
      identifier: registrableDomain(domain),
      identifierKind: "ACADEMIC_DOMAIN",
      groupDomain: group,
      method: "awaiting-email-link",
      assurance: null,
      flags: [],
      reverifyDueAt: null
    };
  }
  return {
    ...base,
    verdict: "verified",
    entitlement: "education_free",
    identifier: registrableDomain(domain),
    identifierKind: "ACADEMIC_DOMAIN",
    groupDomain: group,
    method: "academic-domain+email-link",
    assurance: null, // "A" is reserved for DNS TXT control; a clicked mailbox is the whole claim here
    flags: [],
    reverifyDueAt: addDays(decidedAt, config.reverifyAfterDays)
  };
}

/** Convenience: is this a public mail provider (never a group domain)? */
export { isPublicMailDomain };
