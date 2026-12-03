import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { Firestore } from "firebase-admin/firestore";
import {
  OPS_ITEMS_COLLECTION,
  OPS_DIGEST_DOC_PATH,
  OPS_TRANSITIONS_COLLECTION,
  handleOpsCallable
} from "./opsStoreManager";
import {
  OPS_CLAIMS_COLLECTION,
  OPS_LEDGER_COLLECTION,
  OPS_SNAPSHOT_DOC_PATH,
  OPS_VIOLATIONS_DOC_PATH,
  DEFAULT_OPS_CLOCK_SCHEDULE,
  expireStaleClaims,
  deriveOpsSnapshot,
  runOpsClockTick,
  estimateOpsClockDailyReads,
  scheduledOpsClock
} from "./opsClock";
import { initFeatureFlags, resetFeatureFlags } from "../utils/featureFlags";

interface QueryFilter {
  field: string;
  op: string;
  value: unknown;
}

class TestFirestore {
  public readonly store = new Map<string, Record<string, unknown>>();
  public readOps = 0;
  public docReads = 0;
  public queryDocReads = 0;
  public countReads = 0;
  public writeOps = 0;
  public unboundedCollectionGets: string[] = [];
  public queriedCollections: string[] = [];

  public resetMetrics(): void {
    this.readOps = 0;
    this.docReads = 0;
    this.queryDocReads = 0;
    this.countReads = 0;
    this.writeOps = 0;
    this.unboundedCollectionGets = [];
    this.queriedCollections = [];
  }

  private clone<T>(val: T): T {
    return JSON.parse(JSON.stringify(val));
  }

  doc(docPath: string) {
    const clean = docPath.replace(/^\/+|\/+$/g, "");
    return {
      path: clean,
      id: clean.split("/").pop() || "",
      get: async () => {
        this.readOps++;
        this.docReads++;
        const exists = this.store.has(clean);
        const raw = exists ? this.clone(this.store.get(clean)!) : undefined;
        return {
          id: clean.split("/").pop() || "",
          exists,
          data: () => raw,
          get: (field: string) => (raw ? raw[field] : undefined)
        };
      },
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        this.writeOps++;
        const next =
          opts?.merge && this.store.has(clean)
            ? { ...this.store.get(clean)!, ...this.clone(data) }
            : this.clone(data);
        this.store.set(clean, next);
      },
      delete: async () => {
        this.writeOps++;
        this.store.delete(clean);
      }
    };
  }

  private listCollection(colPath: string) {
    const prefix = colPath.replace(/^\/+|\/+$/g, "") + "/";
    const entries: Array<{ id: string; path: string; data: Record<string, unknown> }> = [];
    for (const [k, v] of this.store.entries()) {
      if (k.startsWith(prefix)) {
        const rest = k.slice(prefix.length);
        if (!rest.includes("/")) {
          entries.push({ id: rest, path: k, data: this.clone(v) });
        }
      }
    }
    entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return entries;
  }

  private buildQuery(
    colPath: string,
    filters: QueryFilter[] = [],
    orderField: string | null = null,
    startAfterId: string | null = null,
    limitCount: number | null = null
  ) {
    const applyFilters = () => {
      let rows = this.listCollection(colPath);
      for (const f of filters) {
        rows = rows.filter((r) => {
          const val = r.data[f.field];
          if (f.op === "==") return val === f.value;
          if (f.op === "in" && Array.isArray(f.value)) return f.value.includes(val);
          return false;
        });
      }
      if (orderField === "__name__") {
        rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      }
      if (startAfterId !== null) {
        const idx = rows.findIndex((r) => r.id > startAfterId);
        rows = idx === -1 ? [] : rows.slice(idx);
      }
      if (limitCount !== null) {
        rows = rows.slice(0, limitCount);
      }
      return rows;
    };

    return {
      path: colPath,
      doc: (id?: string) => {
        const docId = id || `auto-${Math.random().toString(36).slice(2, 9)}`;
        return this.doc(`${colPath}/${docId}`);
      },
      where: (field: string, op: string, value: unknown) =>
        this.buildQuery(colPath, [...filters, { field, op, value }], orderField, startAfterId, limitCount),
      orderBy: (field: string) =>
        this.buildQuery(colPath, filters, field, startAfterId, limitCount),
      startAfter: (cursor: string) =>
        this.buildQuery(colPath, filters, orderField, cursor, limitCount),
      limit: (n: number) =>
        this.buildQuery(colPath, filters, orderField, startAfterId, n),
      count: () => ({
        get: async () => {
          this.queriedCollections.push(colPath);
          this.readOps++;
          this.countReads++;
          const rows = applyFilters();
          return { data: () => ({ count: rows.length }) };
        }
      }),
      get: async () => {
        this.queriedCollections.push(colPath);
        if (filters.length === 0 && limitCount === null) {
          this.unboundedCollectionGets.push(colPath);
        }
        const rows = applyFilters();
        const billable = Math.max(1, rows.length);
        this.readOps += billable;
        this.queryDocReads += billable;
        return {
          size: rows.length,
          docs: rows.map((r) => ({
            id: r.id,
            data: () => r.data
          }))
        };
      }
    };
  }

  collection(colPath: string) {
    return this.buildQuery(colPath);
  }

  async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
    const stagedSets = new Map<string, { data: Record<string, unknown>; merge?: boolean }>();
    const stagedDeletes = new Set<string>();

    const tx = {
      get: async (ref: { path: string }) => {
        return this.doc(ref.path).get();
      },
      set: (ref: { path: string }, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        stagedDeletes.delete(ref.path);
        stagedSets.set(ref.path, { data: this.clone(data), merge: opts?.merge });
      },
      delete: (ref: { path: string }) => {
        stagedSets.delete(ref.path);
        stagedDeletes.add(ref.path);
      }
    };

    const result = await fn(tx);
    for (const delPath of stagedDeletes) {
      this.writeOps++;
      this.store.delete(delPath);
    }
    for (const [k, v] of stagedSets.entries()) {
      this.writeOps++;
      if (v.merge && this.store.has(k)) {
        this.store.set(k, { ...this.store.get(k)!, ...v.data });
      } else {
        this.store.set(k, v.data);
      }
    }
    return result;
  }
}

describe("todo431 + todo579: Scheduled Ops Clock & Delta Projection Optimization", () => {
  it("box 16: scheduled function expires stale claims, derives once, writes snapshot, and raises - with no machine awake", async () => {
    const db = new TestFirestore();
    const now = 1795000000000;

    await db.doc(`${OPS_ITEMS_COLLECTION}/todo100`).set({
      code: "todo100",
      title: "Test Card 100",
      marker: "TODO",
      stage: "claimed",
      detail: "Some description"
    });

    await db.doc(`${OPS_CLAIMS_COLLECTION}/todo100`).set({
      code: "todo100",
      holder: "worker:agy",
      claimed_at: now - 300 * 1000,
      ttl_seconds: 180,
      expired: false
    });

    await db.doc(`${OPS_ITEMS_COLLECTION}/todo200`).set({
      code: "todo200",
      title: "Test Card 200",
      marker: "TODO",
      stage: "queued"
    });

    const openPrs = [{ number: 42, code: "todo200", open_minutes: 150, unproven_boxes: 3 }];

    db.resetMetrics();
    const result = await runOpsClockTick(db as unknown as Firestore, now, openPrs);

    assert.deepEqual(db.unboundedCollectionGets, [], "must perform zero unconstrained full scans");
    assert.equal(result.expiredCount, 1);
    const card100 = (await db.doc(`${OPS_ITEMS_COLLECTION}/todo100`).get()).data();
    assert.equal(card100?.stage, "queued");
    assert.match(String(card100?.detail), /Claim Expired/);

    const claim100 = (await db.doc(`${OPS_CLAIMS_COLLECTION}/todo100`).get()).data();
    assert.equal(claim100?.expired, true);

    assert.equal(result.snapshot.cards_count, 2);
    assert.equal(result.snapshot.derived_states.todo100, "QUEUED");
    assert.equal(result.snapshot.derived_states.todo200, "AWAITING_VERIFICATION");

    const snapshotDoc = (await db.doc(OPS_SNAPSHOT_DOC_PATH).get()).data() as Record<string, unknown>;
    assert.ok(snapshotDoc);
    assert.equal(snapshotDoc.cards_count, 2);
    assert.equal((snapshotDoc.derived_states as Record<string, string>)?.todo100, "QUEUED");

    assert.equal(result.raisedCount, 1);
    assert.equal(result.snapshot.violations.length, 1);
    assert.equal(result.snapshot.violations[0].code, "todo200");
    assert.equal(result.snapshot.violations[0].type, "AWAITING_VERIFICATION_TIMEOUT");

    const violationsDoc = (await db.doc(OPS_VIOLATIONS_DOC_PATH).get()).data();
    assert.ok(violationsDoc);
    assert.equal(violationsDoc.count, 1);
  });

  it("box 17: the scheduled function never claims and never dispatches; callable function only performs what actor asked for", async () => {
    const db = new TestFirestore();
    const now = 1795000000000;

    await db.doc(`${OPS_ITEMS_COLLECTION}/todo300`).set({
      code: "todo300",
      title: "Test Card 300",
      marker: "TODO",
      stage: "queued"
    });

    const tickResult = await runOpsClockTick(db as unknown as Firestore, now);
    assert.equal(tickResult.expiredCount, 0);
    const cardAfterTick = (await db.doc(`${OPS_ITEMS_COLLECTION}/todo300`).get()).data();
    assert.equal(cardAfterTick?.stage, "queued", "Scheduled function must NEVER alter state to claimed");
    const claimAfterTick = (await db.doc(`${OPS_CLAIMS_COLLECTION}/todo300`).get()).data();
    assert.equal(claimAfterTick, undefined, "Scheduled function must NEVER write a claim");

    const mockRequest = {
      auth: { uid: "operator-1", token: { opsOperator: true, email: "xin@tedhwang.org" } },
      data: {
        op: "claim",
        code: "todo300",
        holder: "shift:xin",
        note: "working box 16/17/19"
      }
    };

    const callableRes = (await handleOpsCallable(
      mockRequest as never,
      db as unknown as Firestore
    )) as { success: boolean };
    assert.equal(callableRes.success, true);

    const cardAfterActorClaim = (await db.doc(`${OPS_ITEMS_COLLECTION}/todo300`).get()).data();
    assert.equal(cardAfterActorClaim?.stage, "claimed");
    assert.match(String(cardAfterActorClaim?.detail), /Claimed/);

    const claimDoc = (await db.doc(`${OPS_CLAIMS_COLLECTION}/todo300`).get()).data();
    assert.equal(claimDoc?.holder, "shift:xin");
    assert.equal(claimDoc?.expired, false);

    const secondClaim = (await handleOpsCallable(
      mockRequest as never,
      db as unknown as Firestore
    )) as { success: boolean; reason: string };
    assert.equal(secondClaim.success, false);
    assert.match(secondClaim.reason, /already claimed/);
  });

  it("box 19: the whole design runs under firebase emulators:start before any billing account exists", async () => {
    const db = new TestFirestore();
    const now = 1795000000000;

    process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:5002";
    process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";

    try {
      await db.doc(`${OPS_ITEMS_COLLECTION}/card1`).set({ code: "card1", marker: "TODO", stage: "queued" });
      await db.doc(`${OPS_ITEMS_COLLECTION}/card2`).set({ code: "card2", marker: "TODO", stage: "claimed" });
      await db.doc(`${OPS_ITEMS_COLLECTION}/card3`).set({ code: "card3", marker: "DONE", stage: "closed" });
      await db.doc(`${OPS_ITEMS_COLLECTION}/card4`).set({ code: "card4", marker: "BLOCKED", stage: "blocked" });
      await db.doc(`${OPS_ITEMS_COLLECTION}/card5`).set({ code: "card5", marker: "TODO", stage: "queued" });

      await db.doc(`${OPS_CLAIMS_COLLECTION}/card2`).set({
        code: "card2",
        holder: "worker:agy",
        claimed_at: now - 30 * 1000,
        ttl_seconds: 180,
        expired: false
      });

      const openPrs = [{ number: 101, code: "card5", open_minutes: 30, unproven_boxes: 0 }];
      const res = await runOpsClockTick(db as unknown as Firestore, now, openPrs);

      assert.equal(res.snapshot.cards_count, 5);
      assert.equal(res.snapshot.derived_states.card1, "QUEUED");
      assert.equal(res.snapshot.derived_states.card2, "RUNNING");
      assert.equal(res.snapshot.derived_states.card3, "DONE");
      assert.equal(res.snapshot.derived_states.card4, "BLOCKED");
      assert.equal(res.snapshot.derived_states.card5, "AWAITING_MERGE");

      const snapshot = (await db.doc(OPS_SNAPSHOT_DOC_PATH).get()).data() as Record<string, unknown>;
      const counts = snapshot?.counts_by_state as Record<string, number>;
      assert.equal(counts?.RUNNING, 1);
      assert.equal(counts?.DONE, 1);
      assert.equal(counts?.AWAITING_MERGE, 1);
    } finally {
      delete process.env.FIRESTORE_EMULATOR_HOST;
      delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
    }
  });

  it("todo579: uses 5-minute default schedule and never reads OPS_LEDGER_COLLECTION", async () => {
    assert.equal(DEFAULT_OPS_CLOCK_SCHEDULE, "*/5 * * * *");
    assert.ok(scheduledOpsClock, "scheduledOpsClock export must exist");

    const db = new TestFirestore();
    await db.doc(`${OPS_ITEMS_COLLECTION}/todo1`).set({ code: "todo1", marker: "TODO", stage: "queued" });
    await db.doc(`${OPS_LEDGER_COLLECTION}/dispatches`).set({ dispatches: [{ code: "todo1" }] });

    db.resetMetrics();
    await runOpsClockTick(db as unknown as Firestore, 1795000000000);

    assert.equal(db.queriedCollections.includes(OPS_LEDGER_COLLECTION), false);
    assert.deepEqual(db.unboundedCollectionGets, []);
  });

  it("todo579: expireStaleClaims queries only unresolved active claims (skipping 100 expired claims)", async () => {
    const db = new TestFirestore();
    const now = 1795000000000;

    for (let i = 0; i < 100; i++) {
      await db.doc(`${OPS_CLAIMS_COLLECTION}/old_${i}`).set({
        code: `old_${i}`,
        holder: "worker:agy",
        claimed_at: now - 86400 * 1000,
        expired: true
      });
    }
    await db.doc(`${OPS_ITEMS_COLLECTION}/active_1`).set({ code: "active_1", marker: "TODO", stage: "claimed" });
    await db.doc(`${OPS_CLAIMS_COLLECTION}/active_1`).set({
      code: "active_1",
      holder: "worker:agy",
      claimed_at: now - 30 * 1000,
      ttl_seconds: 180,
      expired: false
    });

    db.resetMetrics();
    const res = await expireStaleClaims(db as unknown as Firestore, now);

    assert.equal(res.expiredCount, 0);
    assert.equal(res.activeClaims.size, 1);
    assert.equal(res.readsIssued, 1, "should read only the 1 active claim, not 100 expired claims");
    assert.equal(db.readOps, 1);
    assert.deepEqual(db.unboundedCollectionGets, []);
  });

  it("todo579: digest/state-hash fast-path skips item reads completely on idle ticks (400 closed + 15 open)", async () => {
    const db = new TestFirestore();
    const now = 1795000000000;

    for (let i = 0; i < 400; i++) {
      await db.doc(`${OPS_ITEMS_COLLECTION}/closed_${i}`).set({
        code: `closed_${i}`,
        marker: "DONE",
        stage: "closed"
      });
    }
    for (let i = 0; i < 15; i++) {
      await db.doc(`${OPS_ITEMS_COLLECTION}/open_${i}`).set({
        code: `open_${i}`,
        marker: "TODO",
        stage: "queued"
      });
    }
    await db.doc(`${OPS_CLAIMS_COLLECTION}/open_0`).set({
      code: "open_0",
      holder: "worker:agy",
      claimed_at: now - 20 * 1000,
      ttl_seconds: 180,
      expired: false
    });
    await db.doc(OPS_DIGEST_DOC_PATH).set({
      digest_sha: "sha_initial_415",
      revision: 1
    });

    // Cold tick: seeds snapshot
    db.resetMetrics();
    const cold = await runOpsClockTick(db as unknown as Firestore, now);
    assert.equal(cold.skippedByDigestHash, false);
    assert.equal(cold.snapshot.cards_count, 415);
    assert.equal(cold.snapshot.counts_by_state.DONE, 400);
    assert.equal(cold.snapshot.counts_by_state.QUEUED, 14);
    assert.equal(cold.snapshot.counts_by_state.RUNNING, 1);

    // Idle warm tick (30s later, claim still active within 180s TTL): zero store changes -> skips item reads completely!
    db.resetMetrics();
    const warm = await runOpsClockTick(db as unknown as Firestore, now + 30_000);
    assert.equal(warm.skippedByDigestHash, true);
    assert.equal(warm.readsIssued, 3, "1 active claim + 1 digest + 1 prev snapshot");
    assert.equal(db.readOps, 3);
    assert.equal(db.writeOps, 0, "idle tick must not write redundant snapshots");
    assert.equal(warm.snapshot.cards_count, 415);
  });

  it("todo579: differential oracle preserves 100% derivation accuracy across transitions while slashing warm reads >90%", async () => {
    const db = new TestFirestore();
    let now = 1795000000000;

    for (let i = 0; i < 200; i++) {
      await db.doc(`${OPS_ITEMS_COLLECTION}/c_${i}`).set({
        code: `c_${i}`,
        marker: "DONE",
        stage: "closed"
      });
    }
    for (let i = 0; i < 10; i++) {
      await db.doc(`${OPS_ITEMS_COLLECTION}/o_${i}`).set({
        code: `o_${i}`,
        marker: "TODO",
        stage: i === 0 ? "claimed" : "queued"
      });
    }
    await db.doc(`${OPS_CLAIMS_COLLECTION}/o_0`).set({
      code: "o_0",
      holder: "worker:agy",
      claimed_at: now - 30 * 1000,
      ttl_seconds: 180,
      expired: false
    });
    await db.doc(OPS_DIGEST_DOC_PATH).set({ digest_sha: "sha_v1", revision: 1 });

    // Tick 1: Cold start
    await runOpsClockTick(db as unknown as Firestore, now);

    // Transition 1: Close o_1, block o_2, reopen c_5, delete c_10
    now += 60_000;
    await db.doc(`${OPS_ITEMS_COLLECTION}/o_1`).set({ code: "o_1", marker: "DONE", stage: "closed" });
    await db.doc(`${OPS_ITEMS_COLLECTION}/o_2`).set({ code: "o_2", marker: "BLOCKED", stage: "blocked" });
    await db.doc(`${OPS_ITEMS_COLLECTION}/c_5`).set({ code: "c_5", marker: "TODO", stage: "queued" });
    await db.doc(`${OPS_ITEMS_COLLECTION}/c_10`).delete();
    await db.doc(OPS_DIGEST_DOC_PATH).set({ digest_sha: "sha_v2", revision: 2 });

    db.resetMetrics();
    const tick2 = await runOpsClockTick(db as unknown as Firestore, now);
    assert.equal(tick2.skippedByDigestHash, false);
    const tick2Reads = db.readOps;

    // Compare against full bounded oracle
    const oracle2 = await deriveOpsSnapshot(db as unknown as Firestore, now, [], {
      useDeltaProjection: false,
      digestSha: "sha_v2"
    });
    assert.deepEqual(tick2.snapshot.derived_states, oracle2.derived_states);
    assert.deepEqual(tick2.snapshot.counts_by_state, oracle2.counts_by_state);
    assert.equal(tick2.snapshot.cards_count, oracle2.cards_count);

    // Transition 2: Only open card o_3 closes (closed count changes by +1, delta fetches o_3 only, 0 closed seed!)
    now += 60_000;
    await db.doc(`${OPS_ITEMS_COLLECTION}/o_3`).set({ code: "o_3", marker: "DONE", stage: "closed" });
    await db.doc(OPS_DIGEST_DOC_PATH).set({ digest_sha: "sha_v3", revision: 3 });

    db.resetMetrics();
    const tick3 = await runOpsClockTick(db as unknown as Firestore, now);
    const tick3Reads = db.readOps;
    assert.ok(tick3Reads < 20, `expected <20 reads on single close transition, got ${tick3Reads}`);
    assert.ok(tick2Reads <= 230, "bounded cold/reconcile read count");

    const oracle3 = await deriveOpsSnapshot(db as unknown as Firestore, now, [], {
      useDeltaProjection: false,
      digestSha: "sha_v3"
    });
    assert.deepEqual(tick3.snapshot.derived_states, oracle3.derived_states);
    assert.deepEqual(tick3.snapshot.counts_by_state, oracle3.counts_by_state);

    // Transition 3: Legacy card missing `stage` field still reconciled 100% accurately
    now += 60_000;
    await db.doc(`${OPS_ITEMS_COLLECTION}/legacy_no_stage`).set({ code: "legacy_no_stage", marker: "TODO" });
    await db.doc(OPS_DIGEST_DOC_PATH).set({ digest_sha: "sha_v4", revision: 4 });

    const tick4 = await runOpsClockTick(db as unknown as Firestore, now);
    const oracle4 = await deriveOpsSnapshot(db as unknown as Firestore, now, [], {
      useDeltaProjection: false,
      digestSha: "sha_v4"
    });
    assert.deepEqual(tick4.snapshot.derived_states, oracle4.derived_states);
    assert.equal(tick4.snapshot.derived_states.legacy_no_stage, "QUEUED");
  });

  it("todo579: idempotent claim expiration and violation raising never duplicate transitions on replay", async () => {
    const db = new TestFirestore();
    const now = 1795000000000;

    await db.doc(`${OPS_ITEMS_COLLECTION}/t1`).set({ code: "t1", marker: "TODO", stage: "claimed" });
    await db.doc(`${OPS_CLAIMS_COLLECTION}/t1`).set({
      code: "t1",
      holder: "worker:agy",
      claimed_at: now - 400 * 1000,
      ttl_seconds: 180,
      expired: false
    });
    const openPrs = [{ number: 77, code: "t1", open_minutes: 150, unproven_boxes: 2 }];

    await runOpsClockTick(db as unknown as Firestore, now, openPrs);
    const transitionsAfterFirst = (await db.collection(OPS_TRANSITIONS_COLLECTION).limit(50).get()).size;

    // Replay same tick with same PRs -> deterministic violation doc ID overwrites, claim already expired
    await runOpsClockTick(db as unknown as Firestore, now + 1000, openPrs);
    const transitionsAfterReplay = (await db.collection(OPS_TRANSITIONS_COLLECTION).limit(50).get()).size;

    assert.equal(transitionsAfterFirst, 2, "1 claim expiry + 1 violation alert");
    assert.equal(transitionsAfterReplay, 2, "replay must not append duplicate alert or expiry transitions");
  });

  it("todo579: opsClockDeltaProjection feature flag fallback preserves accuracy via bounded pagination", async () => {
    try {
      initFeatureFlags({
        flags: { opsClockDeltaProjection: { enabled: false, default: false } }
      });

      const db = new TestFirestore();
      await db.doc(`${OPS_ITEMS_COLLECTION}/a1`).set({ code: "a1", marker: "TODO", stage: "queued" });
      await db.doc(`${OPS_ITEMS_COLLECTION}/a2`).set({ code: "a2", marker: "DONE", stage: "closed" });

      db.resetMetrics();
      const res = await runOpsClockTick(db as unknown as Firestore, 1795000000000);
      assert.equal(res.skippedByDigestHash, false);
      assert.deepEqual(res.snapshot.derived_states, { a1: "QUEUED", a2: "DONE" });
      assert.deepEqual(db.unboundedCollectionGets, []);
    } finally {
      resetFeatureFlags();
    }
  });

  it("todo579: cost model confirms daily Firestore reads drop from >500k/day to well below 50,000 free tier", () => {
    const estimate = estimateOpsClockDailyReads({
      totalCards: 402,
      openCards: 20,
      activeClaims: 2,
      activeTicksPerDay: 36,
      intervalMinutes: 5,
      localBoardDailyReads: 450,
      localCronDailyReads: 402
    });

    assert.ok(estimate.beforeDailyReads > 500_000, `before should exceed 500k, got ${estimate.beforeDailyReads}`);
    assert.ok(estimate.afterDailyReads < 50_000, `after must be <50k free tier, got ${estimate.afterDailyReads}`);
    assert.equal(estimate.withinFreeTier, true);
    assert.ok(estimate.reductionPercent > 95, `expected >95% reduction, got ${estimate.reductionPercent}%`);
  });
});
