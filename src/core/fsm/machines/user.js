import { createMachine } from "../harness";

export const userMachine = createMachine({
  id: "user",
  initial: "invited",
  states: {
    invited: { on: { ACTIVATE: "active", ANONYMIZE: "anonymized" } },
    active: { on: { SUSPEND: "suspended", ANONYMIZE: "anonymized" } },
    suspended: { on: { REINSTATE: "active", ANONYMIZE: "anonymized" } },
    anonymized: {}
  }
});

/** artifacts: timestamps { invitedAt, activatedAt, suspendedAt, reinstatedAt, anonymizedAt } */
export function deriveUserState(a) {
  if (Number.isFinite(a.anonymizedAt)) return "anonymized";
  if (Number.isFinite(a.suspendedAt) && !(a.reinstatedAt >= a.suspendedAt)) return "suspended";
  if (Number.isFinite(a.activatedAt)) return "active";
  return "invited";
}
