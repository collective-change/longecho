import { describe, it, expect, vi } from "vitest";
import { SubscriptionReconciler } from "@/store/subscription-reconciler";

function harness() {
  const live = new Set();
  const subscribe = vi.fn((key, spec) => {
    const token = `${key}@${spec.path}`;
    live.add(token);
    return vi.fn(() => live.delete(token));
  });
  return { live, subscribe, rec: new SubscriptionReconciler(subscribe) };
}
const orgDesired = (org) => ({
  nodes: { path: `orgs/${org}/nodes` },
  actions: { path: `orgs/${org}/actions` },
});

describe("SubscriptionReconciler", () => {
  it("starts desired listeners", () => {
    const { rec, subscribe, live } = harness();
    const r = rec.reconcile(orgDesired("a"));
    expect(r.started.sort()).toEqual(["actions", "nodes"]);
    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(live.size).toBe(2);
  });

  it("is a no-op when desired state is identical", () => {
    const { rec, subscribe } = harness();
    rec.reconcile(orgDesired("a"));
    subscribe.mockClear();
    const r = rec.reconcile(orgDesired("a"));
    expect(r.started).toEqual([]);
    expect(r.stopped).toEqual([]);
    expect(r.kept.sort()).toEqual(["actions", "nodes"]);
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("unsubscribes previous org collections when switching orgs", () => {
    const { rec, live } = harness();
    rec.reconcile(orgDesired("a"));
    const r = rec.reconcile(orgDesired("b"));
    expect(r.stopped.sort()).toEqual(["actions", "nodes"]);
    expect(r.started.sort()).toEqual(["actions", "nodes"]);
    expect([...live].sort()).toEqual(["actions@orgs/b/actions", "nodes@orgs/b/nodes"]);
  });

  it("tears down listeners removed from desired set, keeping others", () => {
    const { rec, subscribe, live } = harness();
    rec.reconcile(orgDesired("a"));
    subscribe.mockClear();
    const r = rec.reconcile({ nodes: { path: "orgs/a/nodes" } });
    expect(r).toEqual({ started: [], stopped: ["actions"], kept: ["nodes"] });
    expect(subscribe).not.toHaveBeenCalled();
    expect([...live]).toEqual(["nodes@orgs/a/nodes"]);
  });

  it("leaks no listeners after switches and dispose", () => {
    const { rec, live } = harness();
    for (const org of ["a", "b", "c", "a"]) rec.reconcile(orgDesired(org));
    expect(live.size).toBe(2);
    rec.reconcile({ x: null });
    expect(live.size).toBe(0);
    rec.reconcile(orgDesired("z"));
    rec.dispose();
    expect(live.size).toBe(0);
    expect(rec.size).toBe(0);
  });
});
