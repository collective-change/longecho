import { describe, it, expect } from "vitest";
import * as fsm from "@/core/fsm";

const {
  createMachine, makeLease, heartbeat, isLeaseLive, isLeaseExpired, isValidLease,
  actionMachine, modelMachine, orgMachine, userMachine, invitationMachine, calcRunMachine, mailTaskMachine
} = fsm;

const NOW = 1_000_000;
const lease = makeLease("worker-1", NOW, 60_000);
// payload satisfying every guard, so the table (not the guard) is under test
const OK = { lease, expiresAt: NOW + 1, attempts: 1, maxAttempts: 3, idempotencyKey: "k" };
const EXPIRED = { expiresAt: NOW - 1, lease };

// Expected tables, written independently of the machine definitions.
const EXPECTED = {
  action: [actionMachine, {
    initiating: { CANCEL: "canceled", APPROVAL_NOT_NEEDED: "eligible", REQUEST_APPROVAL: "to_approve" },
    eligible: { CANCEL: "canceled", FINISH: "done", APPROVAL_NEEDED: "initiating" },
    to_approve: { REJECT: "rejected", APPROVE: "approved" },
    rejected: { REQUEST_APPROVAL: "to_approve" },
    approved: { APPROVAL_NEEDED: "initiating", REQUEST_CANCELLATION: "cancellation_requested", FINISH: "done" },
    cancellation_requested: { APPROVE_CANCELLATION: "canceled", REJECT_CANCELLATION: "approved" },
    canceled: { REVIVE: "eligible" },
    done: { REVERT_FINISH: "eligible" }
  }],
  model: [modelMachine, {
    draft: { PUBLISH: "published" },
    published: { EDIT: "draft", ENQUEUE: "queued" },
    queued: { EDIT: "draft", CLAIM: "computing" },
    computing: { HEARTBEAT: "computing", COMPLETE: "completed", FAIL: "failed", EDIT: "draft" },
    completed: { EDIT: "draft", ENQUEUE: "queued" },
    failed: { EDIT: "draft", RETRY: "queued" }
  }],
  org: [orgMachine, {
    trialing: { PAY: "active", TRIAL_END: "restricted", CANCEL: "canceled" },
    active: { PAYMENT_FAILED: "past_due", CANCEL: "canceled" },
    past_due: { PAY: "active", GRACE_END: "restricted", CANCEL: "canceled" },
    restricted: { PAY: "active", CANCEL: "canceled" },
    canceled: {}
  }],
  user: [userMachine, {
    invited: { ACTIVATE: "active", ANONYMIZE: "anonymized" },
    active: { SUSPEND: "suspended", ANONYMIZE: "anonymized" },
    suspended: { REINSTATE: "active", ANONYMIZE: "anonymized" },
    anonymized: {}
  }],
  invitation: [invitationMachine, {
    pending: { ACCEPT: "accepted", DECLINE: "declined", REVOKE: "revoked", EXPIRE: "expired" },
    accepted: {}, declined: {}, revoked: {}, expired: {}
  }],
  calcRun: [calcRunMachine, {
    queued: { START: "running", MODEL_EDITED: "stale" },
    running: { HEARTBEAT: "running", SUCCEED: "succeeded", FAIL: "failed", MODEL_EDITED: "stale" },
    succeeded: { MODEL_EDITED: "stale" },
    failed: {}, stale: {}
  }],
  mailTask: [mailTaskMachine, {
    draft: { ENQUEUE: "enqueued" },
    enqueued: { CLAIM: "sending" },
    sending: { HEARTBEAT: "sending", SENT: "sent", RETRY: "enqueued" },
    sent: {}, dead_letter: {}
  }]
};

describe.each(Object.entries(EXPECTED))("%s transition matrix", (name, [machine, table]) => {
  it("declares exactly the expected states", () => {
    expect([...machine.states].sort()).toEqual(Object.keys(table).sort());
  });

  it("every state x event cell is legal iff in the table, with the right target", () => {
    for (const state of machine.states) {
      for (const event of machine.events) {
        // pick the payload that satisfies guards; DEAD_LETTER needs exhausted attempts
        const payload = event === "DEAD_LETTER" ? { ...OK, attempts: 3 }
          : event === "EXPIRE" ? EXPIRED : OK;
        const expected = table[state][event];
        const r = machine.transition(state, event, payload, NOW);
        if (expected) {
          expect(r, `${name}:${state}+${event}`).toMatchObject({ ok: true, state: expected });
        } else if (!(name === "mailTask" && state === "sending" && event === "DEAD_LETTER")) {
          expect(r, `${name}:${state}+${event}`).toMatchObject({ ok: false, reason: "illegal_transition" });
        }
      }
    }
  });

  it("rejects unknown states and events without throwing", () => {
    expect(machine.transition("nope", machine.events[0]).reason).toBe("unknown_state");
    expect(machine.transition(machine.initial, "NOT_AN_EVENT").ok).toBe(false);
  });

  it("terminal states have no outgoing events", () => {
    for (const s of machine.states) {
      expect(machine.isTerminal(s)).toBe(Object.keys(table[s]).length === 0);
    }
  });

  it("assertTransition returns the target or throws", () => {
    const s = machine.states.find((x) => Object.keys(table[x]).length > 0);
    const [ev, target] = Object.entries(table[s])[0];
    expect(machine.assertTransition(s, ev, OK, NOW)).toBe(target);
    expect(() => machine.assertTransition(s, "NOT_AN_EVENT")).toThrow();
  });
});

describe("harness", () => {
  it("validates the table at creation", () => {
    expect(() => createMachine({ id: "x", initial: "a", states: { a: {} } , })).not.toThrow();
    expect(() => createMachine({ id: "x", initial: "z", states: { a: {} } })).toThrow(/initial/);
    expect(() => createMachine({ id: "x", initial: "a", states: { a: { on: { GO: "b" } } } })).toThrow(/unknown state/);
  });
  it("lease helpers", () => {
    expect(isValidLease(lease)).toBe(true);
    expect(isValidLease(null)).toBe(false);
    expect(isValidLease({ owner: "", heartbeatAt: 1, ttlMs: 1 })).toBe(false);
    expect(isValidLease({ owner: "a", heartbeatAt: 1, ttlMs: 0 })).toBe(false);
    expect(isLeaseLive(lease, NOW + 59_999)).toBe(true);
    expect(isLeaseExpired(lease, NOW + 60_000)).toBe(true);
    expect(isLeaseExpired(null, NOW)).toBe(false);
    expect(heartbeat(lease, NOW + 5).heartbeatAt).toBe(NOW + 5);
  });
  it("leased (active) states require owner + live heartbeat", () => {
    const stale = makeLease("w", NOW - 100_000, 1000);
    for (const [m, from, ev] of [[modelMachine, "queued", "CLAIM"], [calcRunMachine, "queued", "START"], [mailTaskMachine, "enqueued", "CLAIM"]]) {
      expect(m.needsLease(m.transition(from, ev, OK, NOW).state)).toBe(true);
      expect(m.transition(from, ev, {}, NOW).reason).toBe("lease_required");
      expect(m.transition(from, ev, { lease: stale }, NOW).reason).toBe("lease_required");
      expect(m.transition(from, ev, { lease: { owner: "", heartbeatAt: NOW, ttlMs: 5 } }, NOW).reason).toBe("lease_required");
    }
    expect(modelMachine.needsLease("draft")).toBe(false);
    expect(modelMachine.needsLease("nope")).toBe(false);
  });
  it("heartbeat self-transition needs a live lease", () => {
    expect(modelMachine.can("computing", "HEARTBEAT", { lease }, NOW)).toBe(true);
    expect(modelMachine.can("computing", "HEARTBEAT", {}, NOW)).toBe(false);
  });
});

describe("guards", () => {
  it("invitation: accept/decline only before expiry, expire only after", () => {
    expect(invitationMachine.transition("pending", "ACCEPT", EXPIRED, NOW).reason).toBe("guard_failed");
    expect(invitationMachine.transition("pending", "DECLINE", EXPIRED, NOW).reason).toBe("guard_failed");
    expect(invitationMachine.transition("pending", "EXPIRE", OK, NOW).reason).toBe("guard_failed");
    expect(invitationMachine.can("pending", "REVOKE")).toBe(true);
  });
  it("mailTask: idempotency key to enqueue; retry vs dead-letter by attempts", () => {
    expect(mailTaskMachine.transition("draft", "ENQUEUE", {}, NOW).reason).toBe("guard_failed");
    expect(mailTaskMachine.transition("sending", "RETRY", { lease, attempts: 3, maxAttempts: 3 }, NOW).reason).toBe("guard_failed");
    expect(mailTaskMachine.transition("sending", "DEAD_LETTER", { lease, attempts: 1, maxAttempts: 3 }, NOW).reason).toBe("guard_failed");
    expect(mailTaskMachine.transition("sending", "DEAD_LETTER", { lease, attempts: 3, maxAttempts: 3 }, NOW)).toMatchObject({ ok: true, state: "dead_letter" });
  });
});

describe("derived readers", () => {
  it("action: stored state, legacy completed flag, default", () => {
    expect(fsm.deriveActionState({ actionMchState: { value: "approved" } })).toBe("approved");
    expect(fsm.deriveActionState({ actionMchState: { value: "bogus" }, completed: true })).toBe("done");
    expect(fsm.deriveActionState({})).toBe("initiating");
    expect(fsm.deriveActionState(null)).toBe("initiating");
    expect(fsm.nextActionState("initiating", "CANCEL")).toBe("canceled");
    expect(fsm.nextActionState("done", "CANCEL")).toBeNull();
  });
  it("model", () => {
    const base = { draftHash: "h1", publishedHash: null };
    expect(fsm.deriveModelState(base, NOW)).toEqual({ status: "draft" });
    expect(fsm.deriveModelState({ ...base, publishedHash: "h0" }, NOW)).toEqual({ status: "draft" });
    expect(fsm.deriveModelState({ ...base, publishedHash: "h1" }, NOW)).toEqual({ status: "published" });
    expect(fsm.deriveModelState({ ...base, publishedHash: "h1", queuedAt: 5 }, NOW)).toEqual({ status: "queued" });
    expect(fsm.deriveModelState({ ...base, publishedHash: "h1", queuedAt: 5, lease }, NOW)).toEqual({ status: "computing", owner: "worker-1" });
    expect(fsm.deriveModelState({ ...base, lease }, NOW + 60_000)).toEqual({ status: "failed", reason: "lease_expired" });
    expect(fsm.deriveModelState({ ...base, result: { outcome: "completed", modelHash: "h1" } }, NOW)).toEqual({ status: "completed" });
    expect(fsm.deriveModelState({ ...base, result: { outcome: "failed", modelHash: "h1" } }, NOW)).toEqual({ status: "failed" });
    // an edit (new hash) invalidates the old result
    expect(fsm.deriveModelState({ draftHash: "h2", publishedHash: "h1", result: { outcome: "completed", modelHash: "h1" } }, NOW)).toEqual({ status: "draft" });
  });
  it("org states and entitlements", () => {
    const DAY = 24 * 3600 * 1000;
    expect(fsm.deriveOrgState({ trialEndsAt: NOW + 1 }, NOW)).toBe("trialing");
    expect(fsm.deriveOrgState({}, NOW)).toBe("trialing");
    expect(fsm.deriveOrgState({ trialEndsAt: NOW }, NOW)).toBe("restricted");
    expect(fsm.deriveOrgState({ paidThrough: NOW + 1 }, NOW)).toBe("active");
    expect(fsm.deriveOrgState({ paidThrough: NOW - DAY }, NOW)).toBe("past_due");
    expect(fsm.deriveOrgState({ paidThrough: NOW - 8 * DAY }, NOW)).toBe("restricted");
    expect(fsm.deriveOrgState({ paidThrough: NOW + DAY, canceledAt: NOW }, NOW)).toBe("canceled");
    expect(fsm.deriveOrgState({ canceledAt: NOW + 1 }, NOW)).toBe("trialing");
    expect(fsm.entitlementsFor("active").write).toBe(true);
    expect(fsm.entitlementsFor("past_due")).toMatchObject({ write: true, useAi: false });
    expect(fsm.entitlementsFor("restricted")).toMatchObject({ read: true, write: false, runCalc: false });
    expect(fsm.entitlementsFor("canceled").write).toBe(false);
    expect(fsm.entitlementsFor("unknown").write).toBe(false);
    expect(Object.isFrozen(fsm.entitlementsFor("active"))).toBe(true);
  });
  it("user", () => {
    expect(fsm.deriveUserState({ invitedAt: 1 })).toBe("invited");
    expect(fsm.deriveUserState({ invitedAt: 1, activatedAt: 2 })).toBe("active");
    expect(fsm.deriveUserState({ activatedAt: 2, suspendedAt: 3 })).toBe("suspended");
    expect(fsm.deriveUserState({ activatedAt: 2, suspendedAt: 3, reinstatedAt: 4 })).toBe("active");
    expect(fsm.deriveUserState({ activatedAt: 2, suspendedAt: 3, anonymizedAt: 9 })).toBe("anonymized");
  });
  it("invitation", () => {
    const e = NOW + 100;
    expect(fsm.deriveInvitationState({ expiresAt: e }, NOW)).toBe("pending");
    expect(fsm.deriveInvitationState({ expiresAt: e }, e)).toBe("expired");
    expect(fsm.deriveInvitationState({ expiresAt: e, acceptedAt: NOW }, NOW)).toBe("accepted");
    expect(fsm.deriveInvitationState({ expiresAt: e, declinedAt: NOW }, NOW)).toBe("declined");
    expect(fsm.deriveInvitationState({ expiresAt: e, revokedAt: NOW }, NOW)).toBe("revoked");
    // earliest terminal artifact wins; accept before expiry stays accepted
    expect(fsm.deriveInvitationState({ expiresAt: e, acceptedAt: NOW, revokedAt: NOW + 5 }, e + 50)).toBe("accepted");
    // artifact recorded after expiry loses to expiry
    expect(fsm.deriveInvitationState({ expiresAt: e, acceptedAt: e + 10 }, e + 50)).toBe("expired");
  });
  it("calcRun", () => {
    const a = { modelHash: "h", currentModelHash: "h" };
    expect(fsm.deriveCalcRunState(a, NOW)).toEqual({ status: "queued" });
    expect(fsm.deriveCalcRunState({ ...a, lease }, NOW)).toEqual({ status: "running", owner: "worker-1" });
    expect(fsm.deriveCalcRunState({ ...a, lease }, NOW + 60_000)).toEqual({ status: "failed", reason: "lease_expired" });
    expect(fsm.deriveCalcRunState({ ...a, finished: { outcome: "succeeded" } }, NOW)).toEqual({ status: "succeeded" });
    expect(fsm.deriveCalcRunState({ ...a, finished: { outcome: "failed" } }, NOW)).toEqual({ status: "failed" });
    expect(fsm.deriveCalcRunState({ ...a, currentModelHash: "h2", finished: { outcome: "succeeded" } }, NOW)).toEqual({ status: "stale" });
    expect(fsm.deriveCalcRunState({ ...a, currentModelHash: "h2" }, NOW)).toEqual({ status: "stale" });
    expect(fsm.deriveCalcRunState({ ...a, currentModelHash: "h2", finished: { outcome: "failed" } }, NOW)).toEqual({ status: "failed" });
  });
  it("mailTask", () => {
    const m = { idempotencyKey: "k", attempts: 1, maxAttempts: 3 };
    expect(fsm.deriveMailTaskState({}, NOW)).toEqual({ status: "draft" });
    expect(fsm.deriveMailTaskState({ enqueuedAt: 1 }, NOW)).toEqual({ status: "draft" });
    expect(fsm.deriveMailTaskState({ ...m, enqueuedAt: 1 }, NOW)).toEqual({ status: "enqueued" });
    expect(fsm.deriveMailTaskState({ ...m, enqueuedAt: 1, lease }, NOW)).toEqual({ status: "sending", owner: "worker-1" });
    expect(fsm.deriveMailTaskState({ ...m, enqueuedAt: 1, lease }, NOW + 60_000)).toEqual({ status: "enqueued" });
    expect(fsm.deriveMailTaskState({ ...m, attempts: 3, enqueuedAt: 1, lease }, NOW + 60_000)).toEqual({ status: "dead_letter" });
    expect(fsm.deriveMailTaskState({ ...m, sentAt: 9, lease }, NOW)).toEqual({ status: "sent" });
  });
});
