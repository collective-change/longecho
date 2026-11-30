import { createMachine, isLeaseLive, isLeaseExpired } from "../harness";

export const modelMachine = createMachine({
  id: "model",
  initial: "draft",
  states: {
    draft: { on: { PUBLISH: "published" } },
    published: { on: { EDIT: "draft", ENQUEUE: "queued" } },
    queued: { on: { EDIT: "draft", CLAIM: "computing" } },
    computing: {
      lease: true,
      on: { HEARTBEAT: "computing", COMPLETE: "completed", FAIL: "failed", EDIT: "draft" }
    },
    completed: { on: { EDIT: "draft", ENQUEUE: "queued" } },
    failed: { on: { EDIT: "draft", RETRY: "queued" } }
  }
});

/**
 * artifacts: { draftHash, publishedHash, queuedAt, lease, result: { outcome, modelHash } }
 * Returns a discriminated union; `computing` carries the owner, nothing else does.
 */
export function deriveModelState(a, now) {
  const result = a.result;
  if (result && result.modelHash === a.draftHash) {
    return { status: result.outcome === "completed" ? "completed" : "failed" };
  }
  if (a.lease && isLeaseLive(a.lease, now)) return { status: "computing", owner: a.lease.owner };
  if (a.lease && isLeaseExpired(a.lease, now)) return { status: "failed", reason: "lease_expired" };
  if (Number.isFinite(a.queuedAt) && a.publishedHash === a.draftHash) return { status: "queued" };
  if (a.publishedHash && a.publishedHash === a.draftHash) return { status: "published" };
  return { status: "draft" };
}

