import { test } from "node:test";
import * as assert from "node:assert/strict";
import { HttpsError, CallableRequest } from "firebase-functions/v2/https";
import {
  guardCallable,
  firestoreIdempotencyStore,
  guardWebhookEvent,
  IdempotencyRecord,
  IdempotencyStore,
  LEASE_MS,
  runIdempotent,
  stableStringify,
  validateIdempotencyKey
} from "./idempotency";

/** Atomic in-memory store with the same claim semantics as the Firestore transaction. */
function memoryStore() {
  const docs = new Map<string, IdempotencyRecord>();
  const store: IdempotencyStore = {
    async claim(id, fingerprint, now) {
      const rec = docs.get(id);
      if (rec) {
        if (rec.fingerprint !== fingerprint) return { status: "mismatch" };
        if (rec.state === "completed") return { status: "replay", result: rec.result ?? "null" };
        if (now - rec.claimedAt < LEASE_MS) return { status: "in_progress" };
      }
      docs.set(id, { state: "in_progress", fingerprint, claimedAt: now });
      return { status: "claimed" };
    },
    async complete(id, result) {
      docs.set(id, { ...docs.get(id)!, state: "completed", result });
    },
    async release(id) {
      docs.delete(id);
    }
  };
  return { store, docs };
}

const KEY = "key-12345678";
const code = (e: unknown) => (e as HttpsError).code;

test("validateIdempotencyKey requires a well-formed key", () => {
  assert.equal(validateIdempotencyKey(KEY), KEY);
  for (const bad of [undefined, null, 42, "", "short", "has space!!", "x".repeat(129)]) {
    assert.throws(() => validateIdempotencyKey(bad), (e) => code(e) === "invalid-argument");
  }
});

test("stableStringify ignores key order", () => {
  assert.equal(stableStringify({ b: 1, a: [{ d: 1, c: 2 }] }), stableStringify({ a: [{ c: 2, d: 1 }], b: 1 }));
  assert.equal(stableStringify(undefined), "null");
  assert.equal(stableStringify(null), "null");
});

test("double-submit: sequential replay runs the effect exactly once and returns the cached result", async () => {
  const { store } = memoryStore();
  let runs = 0;
  const effect = async () => ({ n: ++runs });
  const a = await runIdempotent("s", KEY, { x: 1 }, effect, { store });
  const b = await runIdempotent("s", KEY, { x: 1 }, effect, { store });
  const c = await runIdempotent("s", KEY, { x: 1 }, effect, { store });
  assert.deepEqual([a, b, c], [{ n: 1 }, { n: 1 }, { n: 1 }]);
  assert.equal(runs, 1);
});

test("double-submit: concurrent submissions execute once, the loser is told to wait (aborted)", async () => {
  const { store } = memoryStore();
  let runs = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const effect = async () => { runs++; await gate; return "done"; };
  const first = runIdempotent("s", KEY, {}, effect, { store });
  const results = await Promise.allSettled([
    runIdempotent("s", KEY, {}, effect, { store }),
    runIdempotent("s", KEY, {}, effect, { store })
  ]);
  for (const r of results) {
    assert.equal(r.status, "rejected");
    assert.equal(code((r as PromiseRejectedResult).reason), "aborted");
  }
  release();
  assert.equal(await first, "done");
  assert.equal(runs, 1);
  assert.equal(await runIdempotent("s", KEY, {}, effect, { store }), "done");
  assert.equal(runs, 1);
});

test("a failed effect releases the claim so a retry can run it", async () => {
  const { store, docs } = memoryStore();
  let runs = 0;
  await assert.rejects(
    runIdempotent("s", KEY, {}, async () => { runs++; throw new Error("boom"); }, { store }),
    /boom/
  );
  assert.equal(docs.size, 0);
  assert.equal(await runIdempotent("s", KEY, {}, async () => ++runs, { store }), 2);
});

test("release failure does not mask the original error", async () => {
  const { store } = memoryStore();
  store.release = async () => { throw new Error("release failed"); };
  await assert.rejects(runIdempotent("s", KEY, {}, async () => { throw new Error("orig"); }, { store }), /orig/);
});

test("same key with a different payload is rejected, other scopes are independent", async () => {
  const { store } = memoryStore();
  let runs = 0;
  await runIdempotent("s", KEY, { a: 1 }, async () => ++runs, { store });
  await assert.rejects(
    runIdempotent("s", KEY, { a: 2 }, async () => ++runs, { store }),
    (e) => code(e) === "failed-precondition"
  );
  await runIdempotent("other", KEY, { a: 2 }, async () => ++runs, { store });
  assert.equal(runs, 2);
});

test("an abandoned in-progress claim is retaken after the lease expires", async () => {
  const { store } = memoryStore();
  let t = 1_000;
  const now = () => t;
  let runs = 0;
  let hang!: () => void;
  const stuck = new Promise<void>((r) => (hang = r));
  void runIdempotent("s", KEY, {}, async () => { runs++; await stuck; return 1; }, { store, now });
  await assert.rejects(runIdempotent("s", KEY, {}, async () => ++runs, { store, now }), (e) => code(e) === "aborted");
  t += LEASE_MS + 1;
  assert.equal(await runIdempotent("s", KEY, {}, async () => ++runs, { store, now }), 2);
  hang();
});

test("undefined results are cached as null", async () => {
  const { store } = memoryStore();
  let runs = 0;
  const effect = async () => { runs++; return undefined; };
  assert.equal(await runIdempotent("s", KEY, {}, effect, { store }), null);
  assert.equal(await runIdempotent("s", KEY, {}, effect, { store }), null);
  assert.equal(runs, 1);
});

const req = (data: unknown, uid: string | null = "u1") =>
  ({ data, auth: uid ? { uid } : undefined }) as unknown as CallableRequest<Record<string, unknown>>;

test("guardCallable rejects an invalid idempotencyKey without running the handler", async () => {
  const { store } = memoryStore();
  let runs = 0;
  const fn = guardCallable("op", async () => ++runs, { store });
  await assert.rejects(fn(req({ idempotencyKey: "short", orgId: "o" })), (e) => code(e) === "invalid-argument");
  await assert.rejects(fn(req({ idempotencyKey: "invalid space key!!", orgId: "o" })), (e) => code(e) === "invalid-argument");
  assert.equal(runs, 0);
});

test("guardCallable falls back to randomUUID when idempotencyKey is omitted", async () => {
  const { store } = memoryStore();
  let runs = 0;
  const fn = guardCallable("op", async () => ++runs, { store });
  const a = await fn(req({ orgId: "o" }));
  const b = await fn(req(undefined));
  assert.equal(runs, 2);
  assert.equal(a, 1);
  assert.equal(b, 2);
});

test("guardCallable: double-submit runs handler once; payload key order and the key itself are ignored in fingerprint", async () => {
  const { store } = memoryStore();
  let runs = 0;
  const fn = guardCallable("op", async (r) => ({ runs: ++runs, org: r.data.orgId }), { store });
  const a = await fn(req({ idempotencyKey: KEY, orgId: "o", role: "admin" }));
  const b = await fn(req({ role: "admin", orgId: "o", idempotencyKey: KEY }));
  assert.deepEqual(a, { runs: 1, org: "o" });
  assert.deepEqual(b, a);
  assert.equal(runs, 1);
});

test("guardCallable scopes keys per caller: another user cannot replay or poison a key", async () => {
  const { store } = memoryStore();
  let runs = 0;
  const fn = guardCallable("op", async () => ++runs, { store });
  await fn(req({ idempotencyKey: KEY }, "alice"));
  await fn(req({ idempotencyKey: KEY }, "bob"));
  await fn(req({ idempotencyKey: KEY }, null));
  assert.equal(runs, 3);
});

test("webhook replay attack: the same event id executes the side-effect exactly once", async () => {
  const { store } = memoryStore();
  let credited = 0;
  const payload = { event: "subscription_created", id: 7 };
  const deliver = () => guardWebhookEvent("ls", "evt_0123456789", payload, async () => ({ credited: ++credited }), { store });
  const results = [];
  for (let i = 0; i < 5; i++) results.push(await deliver());
  assert.equal(credited, 1);
  assert.ok(results.every((r) => r.credited === 1));
  // A forged replay of the id with altered content is refused, not executed.
  await assert.rejects(
    guardWebhookEvent("ls", "evt_0123456789", { ...payload, id: 8 }, async () => ++credited, { store }),
    (e) => code(e) === "failed-precondition"
  );
  assert.equal(credited, 1);
  // Missing / malformed event id is refused.
  await assert.rejects(guardWebhookEvent("ls", undefined, payload, async () => 1, { store }), (e) => code(e) === "invalid-argument");
});

test("firestoreIdempotencyStore claims inside a transaction and maps states", async () => {
  const data = new Map<string, IdempotencyRecord & { completedAt?: number }>();
  const ref = (id: string) => ({ id });
  const tx = {
    get: async (r: { id: string }) => ({ exists: data.has(r.id), data: () => data.get(r.id) }),
    set: (r: { id: string }, v: IdempotencyRecord) => void data.set(r.id, v)
  };
  const fakeDb = {
    collection: () => ({
      doc: (id: string) => ({
        ...ref(id),
        update: async (v: object) => void data.set(id, { ...data.get(id)!, ...v } as IdempotencyRecord),
        delete: async () => void data.delete(id)
      })
    }),
    runTransaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)
  };
  const store = firestoreIdempotencyStore(() => fakeDb as never);
  assert.deepEqual(await store.claim("a", "f1", 1000), { status: "claimed" });
  assert.deepEqual(await store.claim("a", "f1", 1001), { status: "in_progress" });
  assert.deepEqual(await store.claim("a", "other", 1001), { status: "mismatch" });
  await store.complete("a", '{"v":1}');
  assert.deepEqual(await store.claim("a", "f1", 1002), { status: "replay", result: '{"v":1}' });
  data.set("a", { state: "completed", fingerprint: "f1", claimedAt: 1 });
  assert.deepEqual(await store.claim("a", "f1", 1002), { status: "replay", result: "null" });
  data.set("b", { state: "in_progress", fingerprint: "f1", claimedAt: 0 });
  assert.deepEqual(await store.claim("b", "f1", LEASE_MS + 1), { status: "claimed" });
  await store.release("b");
  assert.equal(data.has("b"), false);
});

test("runIdempotent defaults to the Firestore store and real clock (rejects fast without admin app)", async () => {
  await assert.rejects(runIdempotent("s", KEY, {}, async () => 1));
});
