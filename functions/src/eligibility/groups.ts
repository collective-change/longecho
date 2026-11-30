/**
 * Free-group shape (todo337, spec 3b). Pure planners over snapshots; the callables read state in
 * a transaction and apply the plan.
 *
 *  - A free group has at most `seatCap` (5) seats.
 *  - Every member must have verified an address at the SAME group domain as the org.
 *  - There is NO cap on the number of free orgs per domain (Red Cross chapters, a university's
 *    many groups): `planCreateFreeOrg` never looks at other orgs.
 *  - A person belongs to at most one free org at a time; joining another releases the first.
 *  - A public mail provider can never be an org's domain. Such members get the individual
 *    free allowance instead.
 */

import { DecisionRecord } from "./decision";
import { DEFAULT_ELIGIBILITY_CONFIG, EligibilityConfig } from "./config";
import { educationGroupDomain, emailDomain, isPublicMailDomain, nonprofitGroupDomain } from "./domains";

export type FreeOrgKind = "education" | "nonprofit";

export interface FreeOrgState {
  orgId: string;
  kind: FreeOrgKind;
  /** Group identity domain fixed at creation. */
  domain: string;
  memberUids: readonly string[];
}

export type GroupDenial =
  | "decision_not_granted"
  | "public_mail_domain"
  | "no_verifiable_domain"
  | "email_not_verified"
  | "domain_mismatch"
  | "org_full"
  | "already_member";

export type GroupPlan =
  | { allowed: true; domain?: string; releaseOrgId: string | null; fallback?: never }
  | { allowed: false; reason: GroupDenial; /** What the person gets instead. */ fallback: "individual_free" };

function deny(reason: GroupDenial): GroupPlan {
  return { allowed: false, reason, fallback: "individual_free" };
}

/** Group identity of a verified mailbox for the given kind, or a denial reason. */
export function memberGroupDomain(kind: FreeOrgKind, email: string): { domain: string } | { reason: GroupDenial } {
  const host = emailDomain(email);
  if (!host) return { reason: "no_verifiable_domain" };
  if (isPublicMailDomain(host)) return { reason: "public_mail_domain" };
  const domain = kind === "education" ? educationGroupDomain(host) : nonprofitGroupDomain(host);
  return domain ? { domain } : { reason: "no_verifiable_domain" };
}

function entitlementOk(kind: FreeOrgKind, d: DecisionRecord | null): boolean {
  if (!d) return false;
  if (d.verdict !== "verified" && d.verdict !== "granted_flagged") return false;
  return kind === "education" ? d.entitlement === "education_free" : d.entitlement === "nonprofit_free";
}

export interface CreateParams {
  kind: FreeOrgKind;
  creatorUid: string;
  creatorEmail: string;
  creatorEmailVerified: boolean;
  /** The creator's current decision for this segment. */
  decision: DecisionRecord | null;
  /** The free org the creator currently belongs to, if any. */
  currentFreeOrgId: string | null;
}

/** Creating a free org. Deliberately takes no information about other orgs on the domain. */
export function planCreateFreeOrg(p: CreateParams): GroupPlan {
  if (!entitlementOk(p.kind, p.decision)) return deny("decision_not_granted");
  if (!p.creatorEmailVerified) return deny("email_not_verified");
  const g = memberGroupDomain(p.kind, p.creatorEmail);
  if ("reason" in g) return deny(g.reason);
  return { allowed: true, domain: g.domain, releaseOrgId: p.currentFreeOrgId };
}

export interface JoinParams {
  uid: string;
  email: string;
  emailVerified: boolean;
  org: FreeOrgState;
  currentFreeOrgId: string | null;
  config?: EligibilityConfig;
}

export function planJoinFreeOrg(p: JoinParams): GroupPlan {
  const cap = (p.config ?? DEFAULT_ELIGIBILITY_CONFIG).seatCap;
  if (p.org.memberUids.includes(p.uid)) return deny("already_member");
  if (!p.emailVerified) return deny("email_not_verified");
  const g = memberGroupDomain(p.org.kind, p.email);
  if ("reason" in g) return deny(g.reason);
  if (g.domain !== p.org.domain) return deny("domain_mismatch");
  if (p.org.memberUids.length >= cap) return deny("org_full");
  return {
    allowed: true,
    domain: g.domain,
    releaseOrgId: p.currentFreeOrgId && p.currentFreeOrgId !== p.org.orgId ? p.currentFreeOrgId : null
  };
}
