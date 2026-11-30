import { createMachine, isLeaseLive, isLeaseExpired } from "../harness";

export const calcRunMachine = createMachine({
  id: "calcRun",
  initial: "queued",
  states: {
    queued: { on: { START: "running", MODEL_EDITED: "stale" } },
    running: {
      lease: true,
      on: { HEARTBEAT: "running", SUCCEED: "succeeded", FAIL: "failed", MODEL_EDITED: "stale" }
    },
    succeeded: { on: { MODEL_EDITED: "stale" } },
    failed: {},
    stale: {}
  }
});

/** artifacts: { modelHash, currentModelHash, lease, finished: { outcome } } */
export function deriveCalcRunState(a, now) {
  if (a.modelHash !== a.currentModelHash && !(a.finished && a.finished.outcome === "failed")) {
    return { status: "stale" };
  }
  if (a.finished) return { status: a.finished.outcome === "succeeded" ? "succeeded" : "failed" };
  if (a.lease && isLeaseLive(a.lease, now)) return { status: "running", owner: a.lease.owner };
  if (a.lease && isLeaseExpired(a.lease, now)) return { status: "failed", reason: "lease_expired" };
  return { status: "queued" };
}
