import { createMachine } from "../harness";

const hasPaidTarget = (payload) =>
  Boolean(
    payload &&
      typeof payload.orgId === "string" &&
      payload.orgId.trim().length > 0 &&
      typeof payload.tier === "string" &&
      payload.tier.trim().length > 0 &&
      payload.tier !== "community"
  );

export const checkoutMachine = createMachine({
  id: "checkout",
  initial: "idle",
  states: {
    idle: {
      on: {
        START: { target: "preparing", guard: hasPaidTarget }
      }
    },
    preparing: {
      on: {
        OVERLAY_OPENED: "overlay_open",
        REDIRECTED: "redirected",
        CANCEL: "idle",
        FAIL: "error"
      }
    },
    overlay_open: {
      on: {
        CHECKOUT_COMPLETED: "reconciling",
        OVERLAY_CLOSED: "idle",
        FAIL: "error"
      }
    },
    reconciling: {
      on: {
        RECONCILED: "completed",
        RECONCILE_TIMEOUT: "pending_confirmation",
        FAIL: "error"
      }
    },
    redirected: {
      on: {
        RECONCILED: "completed",
        RESET: "idle"
      }
    },
    pending_confirmation: {
      on: {
        RECONCILED: "completed",
        RETRY_CHECK: "reconciling",
        RESET: "idle"
      }
    },
    completed: {
      on: {
        RESET: "idle"
      }
    },
    error: {
      on: {
        RETRY: { target: "preparing", guard: hasPaidTarget },
        REDIRECTED: "redirected",
        RESET: "idle"
      }
    }
  }
});

/**
 * Captures an organization's pre-checkout billing snapshot so deterministic
 * reconciliation can distinguish a new webhook landing from pre-existing state.
 *
 * @param {Record<string, any> | null | undefined} org
 */
export function snapshotOrgBillingBaseline(org) {
  if (!org || typeof org !== "object") {
    return {
      tier: "community",
      billingCycle: null,
      subscriptionStatus: null,
      seatLimit: 1,
      lastBillingEventId: null,
      paddleSubscriptionId: null
    };
  }
  return {
    tier: org.subscriptionTier || org.tier || "community",
    billingCycle: org.billingCycle || null,
    subscriptionStatus: org.subscriptionStatus || null,
    seatLimit: Number(org.seatLimit) || 1,
    lastBillingEventId: org.lastBillingEventId || null,
    paddleSubscriptionId: org.paddleSubscriptionId || org.billingSubscriptionId || null
  };
}

function isStatusActive(status) {
  return status === "active" || status === "trialing";
}

/**
 * Pure, deterministic reconciliation check between live org state (as written
 * authoritatively by billing webhooks) and the target checkout plan.
 *
 * @param {Record<string, any> | null | undefined} org
 * @param {{ tier?: string, billingCycle?: string, minSeatLimit?: number } | null | undefined} target
 * @param {ReturnType<typeof snapshotOrgBillingBaseline>} [baseline]
 * @returns {{ reconciled: boolean, reason: string }}
 */
export function reconcileOrgSubscription(org, target, baseline = {}) {
  if (!org || !target || !target.tier) {
    return { reconciled: false, reason: "missing_inputs" };
  }

  const orgStatus = org.subscriptionStatus || null;
  if (!isStatusActive(orgStatus)) {
    return { reconciled: false, reason: "status_not_active" };
  }

  const orgTier = org.subscriptionTier || org.tier || "community";
  if (orgTier !== target.tier) {
    return { reconciled: false, reason: "tier_mismatch" };
  }

  if (Number.isFinite(target.minSeatLimit) && Number(org.seatLimit || 0) < target.minSeatLimit) {
    return { reconciled: false, reason: "seat_limit_pending" };
  }

  if (
    baseline &&
    isStatusActive(baseline.subscriptionStatus) &&
    baseline.tier === target.tier
  ) {
    if (
      target.billingCycle &&
      baseline.billingCycle &&
      target.billingCycle !== baseline.billingCycle
    ) {
      return org.billingCycle === target.billingCycle
        ? { reconciled: true, reason: "billing_cycle_updated" }
        : { reconciled: false, reason: "billing_cycle_pending" };
    }

    const orgSubId = org.paddleSubscriptionId || org.billingSubscriptionId || null;
    const eventAdvanced = Boolean(
      (org.lastBillingEventId && org.lastBillingEventId !== baseline.lastBillingEventId) ||
        (orgSubId && orgSubId !== baseline.paddleSubscriptionId)
    );
    return eventAdvanced
      ? { reconciled: true, reason: "event_advanced" }
      : { reconciled: false, reason: "awaiting_new_event" };
  }

  return { reconciled: true, reason: "tier_activated" };
}
