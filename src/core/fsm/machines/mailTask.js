import { createMachine, isLeaseLive, isLeaseExpired } from "../harness";

export const mailTaskMachine = createMachine({
  id: "mailTask",
  initial: "draft",
  states: {
    draft: { on: { ENQUEUE: { target: "enqueued", guard: (p) => !!p.idempotencyKey } } },
    enqueued: { on: { CLAIM: "sending" } },
    sending: {
      lease: true,
      on: {
        HEARTBEAT: "sending",
        SENT: "sent",
        RETRY: { target: "enqueued", guard: (p) => p.attempts < p.maxAttempts },
        DEAD_LETTER: { target: "dead_letter", guard: (p) => p.attempts >= p.maxAttempts }
      }
    },
    sent: {},
    dead_letter: {}
  }
});

/** artifacts: { idempotencyKey, enqueuedAt, lease, sentAt, attempts, maxAttempts } */
export function deriveMailTaskState(a, now) {
  if (Number.isFinite(a.sentAt)) return { status: "sent" };
  if (a.lease && isLeaseLive(a.lease, now)) return { status: "sending", owner: a.lease.owner };
  if (a.lease && isLeaseExpired(a.lease, now) && a.attempts >= a.maxAttempts) {
    return { status: "dead_letter" };
  }
  if (Number.isFinite(a.enqueuedAt) && a.idempotencyKey) return { status: "enqueued" };
  return { status: "draft" };
}
