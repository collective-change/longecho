import { createMachine } from "../harness";

export const orgMachine = createMachine({
  id: "org",
  initial: "trialing",
  states: {
    trialing: { on: { PAY: "active", TRIAL_END: "restricted", CANCEL: "canceled" } },
    active: { on: { PAYMENT_FAILED: "past_due", CANCEL: "canceled" } },
    past_due: { on: { PAY: "active", GRACE_END: "restricted", CANCEL: "canceled" } },
    restricted: { on: { PAY: "active", CANCEL: "canceled" } },
    canceled: {}
  }
});

// Entitlements are a pure function of status, never stored.
const ENTITLEMENTS = {
  trialing: { read: true, write: true, runCalc: true, useAi: true, invite: true },
  active: { read: true, write: true, runCalc: true, useAi: true, invite: true },
  past_due: { read: true, write: true, runCalc: true, useAi: false, invite: false },
  restricted: { read: true, write: false, runCalc: false, useAi: false, invite: false },
  canceled: { read: true, write: false, runCalc: false, useAi: false, invite: false }
};
export const GRACE_MS = 7 * 24 * 3600 * 1000;

export function entitlementsFor(status) {
  return Object.freeze({ ...(ENTITLEMENTS[status] || ENTITLEMENTS.canceled) });
}

/** artifacts: { trialEndsAt, paidThrough, canceledAt } (ms epoch) */
export function deriveOrgState(a, now) {
  if (Number.isFinite(a.canceledAt) && a.canceledAt <= now) return "canceled";
  if (Number.isFinite(a.paidThrough)) {
    if (now < a.paidThrough) return "active";
    return now < a.paidThrough + GRACE_MS ? "past_due" : "restricted";
  }
  if (Number.isFinite(a.trialEndsAt) && now >= a.trialEndsAt) return "restricted";
  return "trialing";
}
