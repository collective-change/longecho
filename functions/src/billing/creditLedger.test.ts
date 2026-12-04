import { test } from "node:test";
import * as assert from "node:assert/strict";
import type { Firestore } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import {
  buildUsageBucketId,
  classifyOperationTrack,
  computeBucketCreditCost,
  CREDIT_LEDGER_SCHEMA_VERSION,
  DEFAULT_OPERATION_CREDIT_COSTS,
  DEFAULT_ROUTINE_DB_UNIT_RATES,
  firestoreOrgCreditStore,
  getUsageBucketWindowStartMs,
  hasInitializedOrgWallet,
  inMemoryOrgCreditStore,
  isFreeOperation,
  ORG_CREDIT_LEDGER_FLAG,
  parseOrgWallet,
  planCreditReservation,
  planCreditRollback,
  planCreditSettlement,
  reconcileOrgWallet,
  resolveOperationCreditCost,
  roundCredits,
  serializeWalletOrgPatch,
  USAGE_BUCKET_WINDOW_MS
} from "./creditLedger";
import {
  flushCompletedUsageBuckets,
  RoutineDbUsageBuffer,
  withBatchDbCreditDeduction,
  withDirectAiCreditDeduction
} from "./creditHooks";
import { draftModelWithCreditProtection } from "../ai/draftModel";
import { detectArchetypesWithCreditProtection } from "../ai/detectArchetypes";
import { ProviderReplyError } from "../ai/providers";
import { DraftReply } from "../ai/schema";
import { ModelContextFactor } from "../ai/prompt";
import { initFeatureFlags, resetFeatureFlags } from "../utils/featureFlags";
import { runWithContext } from "../utils/logger";

function utcMs(iso: string): number {
  return Date.parse(iso);
}

/** Minimal transactional Firestore mock supporting `doc()`, `collection().where().limit().get()`, and `runTransaction()`. */
function createMockFirestore() {
  const docs = new Map<string, Record<string, unknown>>();
  let txCount = 0;

  const readDoc = (path: string) => {
    const data = docs.get(path);
    return {
      id: path.split("/").pop() || "",
      exists: data !== undefined,
      data: () => (data ? { ...data } : undefined),
      get: (field: string) => {
        if (!data) return undefined;
        if (field.includes(".")) {
          const [root, key] = field.split(".");
          const nested = data[root];
          return nested && typeof nested === "object"
            ? (nested as Record<string, unknown>)[key]
            : undefined;
        }
        return data[field];
      }
    };
  };

  const writeDoc = (path: string, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
    const base = opts?.merge ? { ...(docs.get(path) || {}) } : {};
    const merged: Record<string, unknown> = { ...base };
    for (const [k, v] of Object.entries(data)) {
      if (v && typeof v === "object" && "operand" in (v as Record<string, unknown>)) {
        const delta = (v as { operand: number }).operand;
        if (k.includes(".")) {
          const [root, sub] = k.split(".");
          const curMap = { ...((merged[root] as Record<string, number>) || {}) };
          curMap[sub] = (curMap[sub] || 0) + delta;
          merged[root] = curMap;
        } else {
          merged[k] = ((merged[k] as number) || 0) + delta;
        }
      } else {
        merged[k] = v;
      }
    }
    docs.set(path, merged);
  };

  const makeQuery = (
    collName: string,
    filters: Array<{ field: string; op: string; value: unknown }> = [],
    maxDocs?: number
  ) => ({
    where(field: string, op: string, value: unknown) {
      return makeQuery(collName, [...filters, { field, op, value }], maxDocs);
    },
    limit(n: number) {
      return makeQuery(collName, filters, n);
    },
    async get() {
      const prefix = `${collName}/`;
      const matched: Array<{ id: string; data: () => Record<string, unknown> }> = [];
      for (const [path, raw] of docs.entries()) {
        if (!path.startsWith(prefix)) continue;
        const remainder = path.slice(prefix.length);
        if (remainder.includes("/")) continue;
        let ok = true;
        for (const f of filters) {
          const val = raw[f.field];
          if (f.op === "==" && val !== f.value) ok = false;
          if (f.op === "<=" && !(typeof val === "number" && typeof f.value === "number" && val <= f.value)) {
            ok = false;
          }
        }
        if (ok) {
          matched.push({ id: remainder, data: () => ({ ...raw }) });
          if (maxDocs !== undefined && matched.length >= maxDocs) break;
        }
      }
      return { docs: matched };
    }
  });

  const db = {
    doc(path: string) {
      return {
        id: path.split("/").pop() || "",
        path,
        get: async () => readDoc(path),
        set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => writeDoc(path, data, opts)
      };
    },
    collection(name: string) {
      return {
        ...makeQuery(name),
        doc(id?: string) {
          const docId = id || `auto-${docs.size + 1}`;
          const path = `${name}/${docId}`;
          return {
            id: docId,
            path,
            get: async () => readDoc(path),
            set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) =>
              writeDoc(path, data, opts),
            collection(sub: string) {
              return makeQuery(`${path}/${sub}`);
            }
          };
        }
      };
    },
    async runTransaction<R>(cb: (tx: unknown) => Promise<R>): Promise<R> {
      txCount += 1;
      const staged: Array<() => void> = [];
      const tx = {
        get: async (ref: { path: string }) => readDoc(ref.path),
        set: (ref: { path: string }, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
          staged.push(() => writeDoc(ref.path, data, opts));
        }
      };
      const out = await cb(tx);
      for (const commit of staged) commit();
      return out;
    }
  } as unknown as Firestore;

  return { db, docs, getTxCount: () => txCount };
}

// ---------------------------------------------------------------------------
// 1. Organization Wallet Schema & Expand/Contract Compatibility
// ---------------------------------------------------------------------------

test("todo637: org wallet schema parses v1 structured wallet, flat legacy fields, and pre-wallet docs", () => {
  const now = utcMs("2026-12-04T04:00:00Z");

  // Pre-wallet org document
  assert.equal(hasInitializedOrgWallet({ name: "Legacy Org" }), false);
  const empty = parseOrgWallet({ name: "Legacy Org" }, "org-legacy", now);
  assert.equal(empty.schemaVersion, CREDIT_LEDGER_SCHEMA_VERSION);
  assert.equal(empty.balanceCredits, 0);
  assert.equal(empty.reservedCredits, 0);
  assert.equal(empty.storageBytes, 0);
  assert.equal(empty.lastBucketFlushAtMs, null);

  // Flat legacy balanceCredits / storageBytes shape
  assert.equal(hasInitializedOrgWallet({ balanceCredits: 42.5, storageBytes: 8192 }), true);
  const flat = parseOrgWallet({ balanceCredits: 42.5, storageBytes: 8192 }, "org-flat", now);
  assert.equal(flat.balanceCredits, 42.5);
  assert.equal(flat.storageBytes, 8192);

  // Versioned nested wallet shape
  const nestedDoc = {
    wallet: {
      schemaVersion: 1,
      orgId: "org-v1",
      balanceCredits: 120.25,
      reservedCredits: 2.5,
      storageBytes: 65536,
      lifetimeCredited: 200,
      lifetimeDeducted: 77.25,
      lastBucketFlushAtMs: now - 3600_000,
      updatedAtMs: now
    }
  };
  assert.equal(hasInitializedOrgWallet(nestedDoc), true);
  const parsed = parseOrgWallet(nestedDoc, "org-v1", now);
  assert.equal(parsed.balanceCredits, 120.25);
  assert.equal(parsed.reservedCredits, 2.5);
  assert.equal(parsed.storageBytes, 65536);
  assert.equal(parsed.lifetimeCredited, 200);
  assert.equal(parsed.lifetimeDeducted, 77.25);

  const patch = serializeWalletOrgPatch(parsed);
  assert.equal(patch.balanceCredits, 120.25);
  assert.equal(patch.storageBytes, 65536);
  assert.deepEqual((patch.wallet as Record<string, unknown>).balanceCredits, 120.25);
});

test("todo637: credit grants are idempotent by executionKey and storageBytes clamps >= 0", async () => {
  const store = inMemoryOrgCreditStore();
  const t0 = utcMs("2026-12-04T04:00:00Z");

  const first = await runWithContext({ traceId: "trace-grant-1", orgId: "org-1" }, () =>
    store.grantCredits({
      orgId: "org-1",
      executionKey: "grant:welcome-pack",
      credits: 100,
      uid: "admin-1",
      reason: "Initial allocation",
      nowMs: t0
    })
  );
  assert.equal(first.granted, true);
  assert.equal(first.idempotentReplay, false);
  assert.equal(first.wallet.balanceCredits, 100);
  assert.equal(first.entry.traceId, "trace-grant-1");

  // Duplicate grant replay must be a strict no-op
  const replay = await store.grantCredits({
    orgId: "org-1",
    executionKey: "grant:welcome-pack",
    credits: 100,
    nowMs: t0 + 1000
  });
  assert.equal(replay.granted, true);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.mutated, false);
  assert.equal(replay.wallet.balanceCredits, 100);

  // Storage bytes tracking (add, subtract, never below 0)
  const w1 = await store.updateStorageBytes("org-1", 4096, t0 + 2000);
  assert.equal(w1.storageBytes, 4096);
  const w2 = await store.updateStorageBytes("org-1", -10_000, t0 + 3000);
  assert.equal(w2.storageBytes, 0);
});

// ---------------------------------------------------------------------------
// 2. Track 0: Normal Canvas & Local Web Worker Math Solving Remain Free
// ---------------------------------------------------------------------------

test("todo637: canvas manipulations and local Web Worker math solving incur 0 credits and 0 wallet calls", async () => {
  const freeOps = [
    "canvasNodeMove",
    "canvasPanZoom",
    "canvasLayout",
    "localMathSolve",
    "localWorkerSimulation",
    "parserRepair"
  ] as const;

  let storeTouched = false;
  const strictStore = {
    getWallet: async () => {
      storeTouched = true;
      throw new Error("Free operation must not read org wallet");
    },
    reserveCredits: async () => {
      storeTouched = true;
      throw new Error("Free operation must not reserve org credits");
    }
  } as unknown as ReturnType<typeof inMemoryOrgCreditStore>;

  const buffer = new RoutineDbUsageBuffer();

  for (const op of freeOps) {
    assert.equal(classifyOperationTrack(op), "free");
    assert.equal(isFreeOperation(op), true);
    assert.equal(resolveOperationCreditCost(op, 99), 0);

    const { result, deduction } = await withDirectAiCreditDeduction(
      {
        orgId: "org-free",
        uid: "u1",
        operationType: op,
        reserveCredits: 50,
        store: strictStore,
        requireInitializedWallet: true
      },
      async () => ({ ok: true })
    );
    assert.deepEqual(result, { ok: true });
    assert.equal(deduction.track, "free");
    assert.equal(deduction.creditsDeducted, 0);
    assert.equal(deduction.bypassed, true);

    const bufRes = buffer.record({ orgId: "org-free", operationType: op, count: 100 });
    assert.equal(bufRes.recorded, false);
    assert.equal(bufRes.bucketId, null);
  }

  assert.equal(storeTouched, false);
  assert.equal(buffer.pendingBucketCount, 0);
});

// ---------------------------------------------------------------------------
// 3. Track 1a: Direct Atomic AI Pre-Check, Deduction, Concurrency & Rollback
// ---------------------------------------------------------------------------

test("todo637: AI pre-check rejects insufficient balance before invoking provider", async () => {
  const store = inMemoryOrgCreditStore({
    "org-low": { balanceCredits: 1.0, storageBytes: 512 }
  });
  let providerCalled = false;

  await assert.rejects(
    () =>
      withDirectAiCreditDeduction(
        {
          orgId: "org-low",
          uid: "u1",
          operationType: "draftModel",
          reserveCredits: 2.5,
          store
        },
        async () => {
          providerCalled = true;
          return { ok: true };
        }
      ),
    (err: unknown) => {
      assert.ok(err instanceof HttpsError);
      assert.equal(err.code, "resource-exhausted");
      const details = err.details as Record<string, unknown>;
      assert.equal(details.reason, "insufficient-credits");
      assert.equal(details.balanceCredits, 1.0);
      assert.equal(details.requiredCredits, 2.5);
      return true;
    }
  );

  assert.equal(providerCalled, false, "Provider must never be called when pre-check fails");
  const { wallet } = await store.getWallet("org-low");
  assert.equal(wallet.balanceCredits, 1.0);
  assert.equal(wallet.reservedCredits, 0);
  assert.equal(wallet.lifetimeDeducted, 0);
});

test("todo637: concurrent AI reservations near zero balance never overspend or go negative", async () => {
  const store = inMemoryOrgCreditStore({
    "org-race": { balanceCredits: 10.0, lifetimeCredited: 10.0 }
  });

  const attempts = Array.from({ length: 5 }, (_, idx) =>
    withDirectAiCreditDeduction(
      {
        orgId: "org-race",
        uid: `u-${idx}`,
        operationType: "draftModel",
        executionKey: `race-op-${idx}`,
        reserveCredits: 3.0,
        store
      },
      async () => {
        await new Promise((r) => setTimeout(r, 5));
        return { idx };
      }
    )
  );

  const settled = await Promise.allSettled(attempts);
  const succeeded = settled.filter((r) => r.status === "fulfilled");
  const rejected = settled.filter((r) => r.status === "rejected");

  assert.equal(succeeded.length, 3);
  assert.equal(rejected.length, 2);

  const { wallet } = await store.getWallet("org-race");
  assert.equal(wallet.balanceCredits, 1.0);
  assert.equal(wallet.reservedCredits, 0);
  assert.equal(wallet.lifetimeDeducted, 9.0);
});

test("todo637: draftModel and detectArchetypes deduct atomically on success and roll back to 0 on 5xx, timeout, and validation errors", async () => {
  const { db } = createMockFirestore();
  const store = inMemoryOrgCreditStore({
    "org-ai": { balanceCredits: 20.0, lifetimeCredited: 20.0, storageBytes: 1024 }
  });

  // 1. Successful draftModel settles to exact measured credits (returning excess reserve)
  const validDraftReply: DraftReply = {
    kind: "draft",
    message: "",
    questions: [],
    summary: "Basic model",
    groups: ["Finance"],
    changesToExisting: [],
    factors: [
      {
        name: "Revenue",
        symbol: "rev",
        formula: "1000",
        unit: "USD",
        group: "Finance",
        explanation: "Monthly revenue",
        isEstimate: false,
        estimateReasoning: "",
        isHourlyCost: false
      }
    ]
  };
  const draftOk = await draftModelWithCreditProtection({
    db,
    uid: "u1",
    orgId: "org-ai",
    auth: { token: { email_verified: true } },
    useSystemFallback: true,
    turns: [{ role: "user", text: "Build a model" }],
    mustDraft: true,
    creditStore: store,
    executionKey: "ai-draft-ok-1",
    adapter: {
      draft: async () => ({
        reply: validDraftReply,
        usage: { inputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0 }
      })
    }
  });
  assert.ok(draftOk.walletDeduction);
  assert.equal(draftOk.walletDeduction.bypassed, false);
  assert.equal(draftOk.walletDeduction.rolledBack, false);
  assert.ok(draftOk.walletDeduction.creditsDeducted > 0);
  const balanceAfterDraft = (await store.getWallet("org-ai")).wallet.balanceCredits;
  assert.equal(
    balanceAfterDraft,
    roundCredits(20.0 - draftOk.walletDeduction.creditsDeducted)
  );

  // 2. Failed draftModel (provider 5xx) rolls back with exact 0 credits deducted
  await assert.rejects(
    () =>
      draftModelWithCreditProtection({
        db,
        uid: "u1",
        orgId: "org-ai",
        auth: { token: { email_verified: true } },
        useSystemFallback: true,
        turns: [{ role: "user", text: "Fail 503" }],
        mustDraft: true,
        creditStore: store,
        executionKey: "ai-draft-5xx",
        adapter: {
          draft: async () => {
            const err = new Error("Provider HTTP 503 Service Unavailable") as Error & { status: number };
            err.status = 503;
            throw err;
          }
        }
      }),
    /503/
  );
  assert.equal((await store.getWallet("org-ai")).wallet.balanceCredits, balanceAfterDraft);
  assert.equal((await store.getWallet("org-ai")).wallet.reservedCredits, 0);

  // 3. Failed draftModel (validation error / ProviderReplyError) rolls back with 0 credits deducted
  await assert.rejects(
    () =>
      draftModelWithCreditProtection({
        db,
        uid: "u1",
        orgId: "org-ai",
        auth: { token: { email_verified: true } },
        useSystemFallback: true,
        turns: [{ role: "user", text: "Bad schema" }],
        mustDraft: true,
        creditStore: store,
        executionKey: "ai-draft-validation",
        adapter: {
          draft: async () => {
            throw new ProviderReplyError("Schema validation failed", "invalid-reply");
          }
        }
      }),
    (err: unknown) => err instanceof HttpsError && err.code === "failed-precondition"
  );
  assert.equal((await store.getWallet("org-ai")).wallet.balanceCredits, balanceAfterDraft);

  // 4. Parser repair turn in draftModel is free (0 credits deducted)
  const repairRes = await draftModelWithCreditProtection({
    db,
    uid: "u1",
    orgId: "org-ai",
    auth: { token: { email_verified: true } },
    useSystemFallback: true,
    turns: [{ role: "user", text: "Repair formula" }],
    mustDraft: true,
    repair: true,
    creditStore: store,
    adapter: {
      draft: async () => ({
        reply: validDraftReply,
        usage: { inputTokens: 1_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 }
      })
    }
  });
  assert.equal(repairRes.walletDeduction?.track, "free");
  assert.equal(repairRes.walletDeduction?.creditsDeducted, 0);
  assert.equal((await store.getWallet("org-ai")).wallet.balanceCredits, balanceAfterDraft);

  // 5. detectArchetypes succeeds and atomically deducts default 1.0 credit
  const sampleFactors: ModelContextFactor[] = [
    { id: "a", name: "Demand", symbol: "demand", formula: "sales * 1.1", unit: "units", group: "", influencers: ["b"], class: "" },
    { id: "b", name: "Sales", symbol: "sales", formula: "demand * 0.9", unit: "units", group: "", influencers: ["a"], class: "" }
  ];
  const archOk = await detectArchetypesWithCreditProtection({
    orgId: "org-ai",
    uid: "u1",
    factors: sampleFactors,
    creditStore: store,
    executionKey: "ai-arch-ok-1"
  });
  assert.equal(archOk.walletDeduction.creditsDeducted, DEFAULT_OPERATION_CREDIT_COSTS.detectArchetypes);
  const balanceAfterArch = roundCredits(balanceAfterDraft - DEFAULT_OPERATION_CREDIT_COSTS.detectArchetypes);
  assert.equal((await store.getWallet("org-ai")).wallet.balanceCredits, balanceAfterArch);

  // 6. detectArchetypes timeout error rolls back to 0 credits deducted
  await assert.rejects(
    () =>
      detectArchetypesWithCreditProtection({
        orgId: "org-ai",
        uid: "u1",
        factors: sampleFactors,
        creditStore: store,
        executionKey: "ai-arch-timeout",
        analyze: async () => {
          const timeoutErr = new Error("Upstream request timed out after 30000ms");
          timeoutErr.name = "TimeoutError";
          throw timeoutErr;
        }
      }),
    /timed out/
  );
  assert.equal((await store.getWallet("org-ai")).wallet.balanceCredits, balanceAfterArch);
  assert.equal((await store.getWallet("org-ai")).wallet.reservedCredits, 0);

  // Verify ledger recorded rolled_back entries with settledCredits === 0
  const entries = await store.listLedgerEntries("org-ai");
  const rolledBack = entries.filter((e) => e.state === "rolled_back");
  assert.equal(rolledBack.length, 3);
  for (const entry of rolledBack) {
    assert.equal(entry.settledCredits, 0);
    assert.equal(entry.balanceAfter, entry.balanceBefore);
  }
});

test("todo637: rollback retries transient persistence failures and stays idempotent on replay", async () => {
  const baseStore = inMemoryOrgCreditStore({
    "org-retry": { balanceCredits: 10.0, lifetimeCredited: 10.0 }
  });
  let rollbackAttempts = 0;
  const flakyStore = {
    ...baseStore,
    async rollbackCredits(params: Parameters<typeof baseStore.rollbackCredits>[0]) {
      rollbackAttempts += 1;
      if (rollbackAttempts === 1) {
        throw new Error("Transient Firestore ABORTED");
      }
      return baseStore.rollbackCredits(params);
    }
  };

  await assert.rejects(
    () =>
      withDirectAiCreditDeduction(
        {
          orgId: "org-retry",
          uid: "u1",
          operationType: "detectArchetypes",
          executionKey: "retry-rb-1",
          reserveCredits: 2.0,
          store: flakyStore,
          retryOptions: {
            maxAttempts: 3,
            baseDelayMs: 1,
            maxDelayMs: 5,
            sleep: async () => undefined
          }
        },
        async () => {
          throw new Error("AI provider 502 Bad Gateway");
        }
      ),
    /502 Bad Gateway/
  );

  assert.equal(rollbackAttempts, 2);
  const { wallet } = await baseStore.getWallet("org-retry");
  assert.equal(wallet.balanceCredits, 10.0);
  assert.equal(wallet.reservedCredits, 0);

  // Duplicate manual rollback replay must NOT double-credit the wallet
  const replayRb = await baseStore.rollbackCredits({
    orgId: "org-retry",
    executionKey: "retry-rb-1",
    reason: "duplicate"
  });
  assert.equal(replayRb.idempotentReplay, true);
  assert.equal(replayRb.restoredCredits, 0);
  assert.equal((await baseStore.getWallet("org-retry")).wallet.balanceCredits, 10.0);
});

// ---------------------------------------------------------------------------
// 4. Track 1b: Heavy Batch DB Operations (Bulk Ingestion & Monte Carlo)
// ---------------------------------------------------------------------------

test("todo637: heavy batch DB operations deduct credits and update storageBytes atomically, rolling back on failure", async () => {
  const store = inMemoryOrgCreditStore({
    "org-batch": { balanceCredits: 25.0, lifetimeCredited: 25.0, storageBytes: 10_000 }
  });

  // Bulk dataset ingestion: deducts 5.0 credits and adds 250_000 storageBytes
  const ingest = await withBatchDbCreditDeduction(
    {
      orgId: "org-batch",
      uid: "u1",
      operationType: "bulkDatasetIngestion",
      executionKey: "batch-ingest-1",
      storageBytesDelta: (res) => res.bytesWritten,
      store
    },
    async () => ({ rowsImported: 5000, bytesWritten: 250_000 })
  );
  assert.equal(ingest.deduction.track, "direct_batch");
  assert.equal(ingest.deduction.creditsDeducted, DEFAULT_OPERATION_CREDIT_COSTS.bulkDatasetIngestion);
  assert.equal(ingest.deduction.balanceAfter, 20.0);
  assert.equal(ingest.deduction.storageBytesAfter, 260_000);

  // Failed Monte Carlo batch rolls back credits and leaves storageBytes untouched
  await assert.rejects(
    () =>
      withBatchDbCreditDeduction(
        {
          orgId: "org-batch",
          uid: "u1",
          operationType: "monteCarloBatch",
          executionKey: "batch-mc-fail",
          storageBytesDelta: 50_000,
          store
        },
        async () => {
          throw new Error("Batch simulation aborted");
        }
      ),
    /Batch simulation aborted/
  );
  const { wallet } = await store.getWallet("org-batch");
  assert.equal(wallet.balanceCredits, 20.0);
  assert.equal(wallet.reservedCredits, 0);
  assert.equal(wallet.storageBytes, 260_000);
});

// ---------------------------------------------------------------------------
// 5. Track 2: 60-Minute Bucketed Aggregation Flush for Routine DB Operations
// ---------------------------------------------------------------------------

test("todo637: routine micro DB operations coalesce into 60-minute buckets and flush atomically once per hour", async () => {
  const store = inMemoryOrgCreditStore({
    "org-db": { balanceCredits: 50.0, lifetimeCredited: 50.0, storageBytes: 4096 }
  });
  const baseHour = utcMs("2026-12-04T03:00:00Z");
  const buffer = new RoutineDbUsageBuffer({ now: () => baseHour + 120_000 });

  // Simulate 1,000 micro reads, 200 micro writes, and 50 deletes within the same 60-minute window
  for (let i = 0; i < 100; i++) {
    buffer.record({
      orgId: "org-db",
      operationType: "routineDbRead",
      count: 10,
      timestampMs: baseHour + i * 10_000
    });
  }
  for (let i = 0; i < 20; i++) {
    buffer.record({
      orgId: "org-db",
      operationType: "routineDbWrite",
      count: 10,
      storageBytesDelta: 512,
      timestampMs: baseHour + 1_200_000 + i * 10_000
    });
  }
  buffer.record({
    orgId: "org-db",
    operationType: "routineDbDelete",
    count: 50,
    storageBytesDelta: -1024,
    timestampMs: baseHour + 2_400_000
  });

  // Coalesced into exactly ONE 60-minute bucket in memory
  assert.equal(buffer.pendingBucketCount, 1);

  // Persist buffered deltas to orgUsageBuckets (wallet must STILL be untouched!)
  const persistedBuckets = await buffer.flushToBuckets(store);
  assert.equal(persistedBuckets.length, 1);
  assert.equal(buffer.pendingBucketCount, 0);

  const bucketId = buildUsageBucketId("org-db", getUsageBucketWindowStartMs(baseHour));
  const openBucket = await store.getUsageBucket(bucketId);
  assert.ok(openBucket);
  assert.equal(openBucket.windowStartMs, baseHour);
  assert.equal(openBucket.windowEndMs, baseHour + USAGE_BUCKET_WINDOW_MS);
  assert.equal(openBucket.readCount, 1000);
  assert.equal(openBucket.writeCount, 200);
  assert.equal(openBucket.deleteCount, 50);
  assert.equal(openBucket.storageBytesDelta, 20 * 512 - 1024);
  assert.equal(openBucket.status, "open");

  // Wallet has NOT been hot-spotted before the 60-minute flush boundary
  assert.equal((await store.getWallet("org-db")).wallet.balanceCredits, 50.0);
  assert.equal((await store.getWallet("org-db")).wallet.storageBytes, 4096);

  // Premature flush (59 minutes into window) must skip the still-open bucket
  const earlySummary = await flushCompletedUsageBuckets(store, {
    nowMs: baseHour + USAGE_BUCKET_WINDOW_MS - 60_000
  });
  assert.equal(earlySummary.scanned, 0);
  assert.equal(earlySummary.flushed, 0);
  assert.equal((await store.getWallet("org-db")).wallet.balanceCredits, 50.0);

  // Flush at the 60-minute boundary deducts exact aggregated credits in ONE transaction
  const expectedCost = computeBucketCreditCost(
    { readCount: 1000, writeCount: 200, deleteCount: 50 },
    DEFAULT_ROUTINE_DB_UNIT_RATES
  );
  // 1000*0.0001 + 200*0.0005 + 50*0.0002 = 0.1 + 0.1 + 0.01 = 0.21 credits
  assert.equal(expectedCost, 0.21);

  const flushSummary = await flushCompletedUsageBuckets(store, {
    nowMs: baseHour + USAGE_BUCKET_WINDOW_MS
  });
  assert.equal(flushSummary.scanned, 1);
  assert.equal(flushSummary.flushed, 1);
  assert.equal(flushSummary.totalCreditsDeducted, 0.21);
  assert.deepEqual(flushSummary.flushedBucketIds, [bucketId]);

  const { wallet: afterFlush } = await store.getWallet("org-db");
  assert.equal(afterFlush.balanceCredits, roundCredits(50.0 - 0.21));
  assert.equal(afterFlush.storageBytes, 4096 + 20 * 512 - 1024);
  assert.equal(afterFlush.lastBucketFlushAtMs, baseHour + USAGE_BUCKET_WINDOW_MS);

  const flushedBucket = await store.getUsageBucket(bucketId);
  assert.equal(flushedBucket?.status, "flushed");
  assert.equal(flushedBucket?.flushedCredits, 0.21);

  // Replay flush must be strictly idempotent (0 additional credits deducted)
  const replayFlush = await flushCompletedUsageBuckets(store, {
    nowMs: baseHour + USAGE_BUCKET_WINDOW_MS + 1000,
    forceFlushBucketIds: [bucketId]
  });
  assert.equal(replayFlush.flushed, 0);
  assert.equal(replayFlush.idempotentReplays, 1);
  assert.equal(replayFlush.totalCreditsDeducted, 0);
  assert.equal((await store.getWallet("org-db")).wallet.balanceCredits, roundCredits(50.0 - 0.21));
});

test("todo637: bucket flush clamps at 0 balance, records unbilled deficit, and never wedges", async () => {
  const store = inMemoryOrgCreditStore({
    "org-tiny": { balanceCredits: 0.05, lifetimeCredited: 0.05 }
  });
  const baseHour = utcMs("2026-12-04T05:00:00Z");

  await store.recordUsageBucketDelta({
    orgId: "org-tiny",
    readCount: 1000, // 0.10 credits > 0.05 balance
    timestampMs: baseHour + 1000
  });

  const summary = await flushCompletedUsageBuckets(store, {
    nowMs: baseHour + USAGE_BUCKET_WINDOW_MS
  });
  assert.equal(summary.flushed, 1);
  assert.equal(summary.totalCreditsDeducted, 0.05);
  assert.equal(summary.totalUnbilledDeficitCredits, 0.05);

  const { wallet } = await store.getWallet("org-tiny");
  assert.equal(wallet.balanceCredits, 0);
});

// ---------------------------------------------------------------------------
// 6. Feature Flag Gate, Expand/Contract Bypass, Reconciliation & Firestore Store
// ---------------------------------------------------------------------------

test("todo637: orgCreditLedger feature flag and expand-phase uninitialized wallet bypass work safely", async () => {
  try {
    // 1. Legacy org without initialized wallet passes through unless requireInitializedWallet=true
    const uninitStore = inMemoryOrgCreditStore();
    const passRes = await withDirectAiCreditDeduction(
      {
        orgId: "org-pre-wallet",
        uid: "u1",
        operationType: "draftModel",
        store: uninitStore
      },
      async () => "ok"
    );
    assert.equal(passRes.result, "ok");
    assert.equal(passRes.deduction.bypassed, true);
    assert.equal(passRes.deduction.bypassReason, "wallet-not-initialized");

    // 2. Strict mode rejects uninitialized wallet (0 balance)
    await assert.rejects(
      () =>
        withDirectAiCreditDeduction(
          {
            orgId: "org-pre-wallet",
            uid: "u1",
            operationType: "draftModel",
            store: uninitStore,
            requireInitializedWallet: true
          },
          async () => "should-not-run"
        ),
      (err: unknown) => err instanceof HttpsError && err.code === "resource-exhausted"
    );

    // 3. Disabling feature flag bypasses wallet deduction cleanly
    initFeatureFlags({ flags: { [ORG_CREDIT_LEDGER_FLAG]: { enabled: false } } });
    const fundedStore = inMemoryOrgCreditStore({ "org-flag": { balanceCredits: 5 } });
    const flagBypass = await withDirectAiCreditDeduction(
      {
        orgId: "org-flag",
        uid: "u1",
        operationType: "draftModel",
        store: fundedStore,
        requireInitializedWallet: true
      },
      async () => "flag-off-ok"
    );
    assert.equal(flagBypass.result, "flag-off-ok");
    assert.equal(flagBypass.deduction.bypassed, true);
    assert.equal(flagBypass.deduction.bypassReason, "feature-disabled");
    assert.equal((await fundedStore.getWallet("org-flag")).wallet.balanceCredits, 5);
  } finally {
    resetFeatureFlags();
  }
});

test("todo637: deterministic ledger reconciliation and firestoreOrgCreditStore end-to-end persistence", async () => {
  const { db, docs } = createMockFirestore();
  const fsStore = firestoreOrgCreditStore(() => db);
  const t0 = utcMs("2026-12-04T06:00:00Z");

  // Grant 100 credits
  await fsStore.grantCredits({
    orgId: "org-fs",
    executionKey: "grant-1",
    credits: 100,
    nowMs: t0
  });

  // Direct AI reserve + settle (2.5 -> 1.75)
  await fsStore.reserveCredits({
    orgId: "org-fs",
    executionKey: "ai-1",
    operationType: "draftModel",
    requestedCredits: 2.5,
    uid: "u1",
    nowMs: t0 + 100
  });
  await fsStore.settleCredits({
    orgId: "org-fs",
    executionKey: "ai-1",
    actualCredits: 1.75,
    nowMs: t0 + 200
  });

  // Direct AI reserve + rollback (1.0 -> 0)
  await fsStore.reserveCredits({
    orgId: "org-fs",
    executionKey: "ai-2",
    operationType: "detectArchetypes",
    requestedCredits: 1.0,
    uid: "u1",
    nowMs: t0 + 300
  });
  await fsStore.rollbackCredits({
    orgId: "org-fs",
    executionKey: "ai-2",
    reason: "provider-500",
    nowMs: t0 + 400
  });

  // Bucketed DB accumulation + 60-minute flush (1000 reads = 0.1 credits, +2048 bytes)
  await fsStore.recordUsageBucketDelta({
    orgId: "org-fs",
    readCount: 1000,
    storageBytesDelta: 2048,
    timestampMs: t0 + 500
  });
  const flushRes = await flushCompletedUsageBuckets(fsStore, {
    nowMs: t0 + USAGE_BUCKET_WINDOW_MS
  });
  assert.equal(flushRes.flushed, 1);

  // Verify raw Firestore org document contains mirrored top-level fields and structured wallet
  const rawOrg = docs.get("orgs/org-fs");
  assert.ok(rawOrg);
  assert.equal(rawOrg.balanceCredits, 98.15);
  assert.equal(rawOrg.storageBytes, 2048);

  // Reconcile wallet against immutable ledger entries -> 0 drift
  const { wallet } = await fsStore.getWallet("org-fs");
  const entries = await fsStore.listLedgerEntries("org-fs");
  assert.equal(entries.length, 4);
  const cleanCheck = reconcileOrgWallet(wallet, entries, t0 + USAGE_BUCKET_WINDOW_MS + 1000);
  assert.equal(cleanCheck.hadDrift, false);
  assert.equal(cleanCheck.balanceDrift, 0);

  // Inject synthetic drift and verify reconciliation repairs it deterministically
  const drifted = { ...wallet, balanceCredits: 50.0 };
  const repairCheck = reconcileOrgWallet(drifted, entries, t0 + USAGE_BUCKET_WINDOW_MS + 2000);
  assert.equal(repairCheck.hadDrift, true);
  assert.equal(repairCheck.reconciled.balanceCredits, 98.15);
});

test("todo637: pure planners enforce invalid state transition guards", () => {
  const wallet = parseOrgWallet({ balanceCredits: 10 }, "org-pure", 1000);
  const res = planCreditReservation(wallet, null, {
    orgId: "org-pure",
    executionKey: "k1",
    operationType: "draftModel",
    requestedCredits: 2.5,
    nowMs: 1000
  });
  assert.equal(res.allowed, true);
  assert.equal(res.wallet.balanceCredits, 7.5);
  assert.equal(res.wallet.reservedCredits, 2.5);

  const settled = planCreditSettlement(res.wallet, res.entry, {
    actualCredits: 1.5,
    nowMs: 1100
  });
  assert.equal(settled.settled, true);
  assert.equal(settled.refundedExcessCredits, 1.0);
  assert.equal(settled.wallet.balanceCredits, 8.5);
  assert.equal(settled.wallet.reservedCredits, 0);

  // Rolling back an already-settled entry must be rejected
  const invalidRb = planCreditRollback(settled.wallet, settled.entry, { reason: "too-late" });
  assert.equal(invalidRb.rolledBack, false);
  assert.equal(invalidRb.reason, "invalid-transition");
});
