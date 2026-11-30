import { test } from "node:test";
import * as assert from "node:assert/strict";
import { FieldValue, Firestore } from "firebase-admin/firestore";
import { CallableRequest, HttpsError } from "firebase-functions/v2/https";
import { setAiSettingsHandler, loadProvider, consumeByoCall } from "./aiSettings";
import { evaluateAiAllowance } from "./starterAllowance";
import { BYO_MONTHLY_CALL_LIMIT, FREE_TIER_KEY_REFUSAL, mayUseOwnKey } from "./keyPolicy";
import { seal } from "./keyBox";

type Doc = Record<string, unknown>;

interface FakeRef {
  path: string;
  get: () => Promise<{
    exists: boolean;
    data: () => Doc | undefined;
    get: (f: string) => unknown;
  }>;
  set: (d: Doc, opts?: { merge?: boolean }) => Promise<void>;
}

// A tiny in-memory Firestore: documents, set(merge), batch, transactions.
function fakeDb(initial: Record<string, Doc>) {
  const store: Record<string, Doc> = JSON.parse(JSON.stringify(initial));
  const isDelete = (v: unknown) =>
    !!v && typeof v === "object" && typeof (v as Record<string, unknown>).isEqual === "function" &&
    (v as { isEqual: (o: unknown) => boolean }).isEqual(FieldValue.delete());
  const isSentinel = (v: unknown) =>
    !!v && typeof v === "object" && Boolean((v as { constructor?: { name?: string } }).constructor?.name?.includes("Transform"));
  function merge(target: Doc, data: Doc) {
    for (const [k, v] of Object.entries(data)) {
      if (isDelete(v)) delete target[k];
      else if (isSentinel(v)) target[k] = "server-value";
      else if (v && typeof v === "object" && !Array.isArray(v)) {
        target[k] = (target[k] as Doc) || {};
        merge(target[k] as Doc, v as Doc);
      } else target[k] = v;
    }
  }
  const ref = (path: string): FakeRef => ({
    path,
    get: async () => ({
      exists: path in store,
      data: () => store[path],
      get: (f: string) => f.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), store[path])
    }),
    set: async (d: Doc, opts?: { merge?: boolean }) => {
      if (opts?.merge) merge((store[path] = store[path] || {}), d);
      else store[path] = JSON.parse(JSON.stringify(d));
    }
  });
  const db = {
    doc: ref,
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        set: (r: FakeRef, d: Doc, o?: { merge?: boolean }) => ops.push(() => void r.set(d, o)),
        delete: (r: FakeRef) => ops.push(() => void delete store[r.path]),
        commit: async () => ops.forEach((op) => op())
      };
    },
    runTransaction: async (cb: (tx: { get: (r: FakeRef) => ReturnType<FakeRef["get"]>; set: (r: FakeRef, d: Doc, o?: { merge?: boolean }) => void }) => Promise<void>) =>
      cb({ get: (r: FakeRef) => r.get(), set: (r: FakeRef, d: Doc, o?: { merge?: boolean }) => void r.set(d, o) })
  };
  return { db: db as unknown as Firestore, store };
}

const KEY_ENV = Buffer.alloc(32, 7).toString("base64");
function withKey<T>(fn: () => Promise<T>) {
  process.env.AI_KEY_ENCRYPTION_KEY = KEY_ENV;
  return fn();
}

function request(orgId: string, extra: Doc = {}) {
  return {
    auth: { uid: "admin" },
    // Stops at argument validation, after the tier check: no network call is made.
    data: { orgId, provider: "openai-compatible", model: "m", baseUrl: "http://insecure", apiKey: "k", ...extra }
  } as unknown as CallableRequest;
}

function orgs(org: Doc) {
  return fakeDb({ "orgs/o1": { superAdmins: ["admin"], users: ["admin"], ...org } });
}

async function refusal(db: Firestore, org = "o1") {
  try {
    await setAiSettingsHandler(request(org), db);
  } catch (e) {
    return e as HttpsError;
  }
  return null;
}

test("a free-tier organization calling setAiSettings is refused, naming headroom", async () => {
  for (const org of [{}, { subscriptionTier: "community" }, { subscriptionTier: "COMMUNITY", verifiedStatus: "" }]) {
    const { db } = orgs(org);
    const err = await refusal(db);
    assert.ok(err, "must be refused");
    assert.equal(err!.code, "failed-precondition");
    assert.equal(err!.message, FREE_TIER_KEY_REFUSAL);
    assert.match(err!.message, /headroom/i);
    assert.match(err!.message, /top-up/i);
  }
});

test("verified education and verified non-profit organizations can connect a key", async () => {
  for (const verifiedStatus of ["education", "nonprofit"]) {
    const { db } = orgs({ subscriptionTier: "community", verifiedStatus });
    const err = await refusal(db);
    // Past the tier gate: stopped later by the https check on the endpoint.
    assert.equal(err!.code, "invalid-argument", verifiedStatus);
    assert.match(err!.message, /https/);
  }
});

for (const tier of ["starter", "growth", "pro", "enterprise"]) {
  test(`the ${tier} paid tier can connect a key`, async () => {
    const { db } = orgs({ subscriptionTier: tier });
    const err = await refusal(db);
    assert.equal(err!.code, "invalid-argument");
    assert.match(err!.message, /https/);
    assert.equal(mayUseOwnKey({ subscriptionTier: tier }), true);
  });
}

test("a downgrade to the free tier closes the key path and disconnects the stored key", async () => {
  await withKey(async () => {
    const { db, store } = fakeDb({
      "orgs/o1": { subscriptionTier: "community", superAdmins: ["admin"] },
      "orgAiSettings/o1": { provider: "anthropic", model: "m", keyLast4: "abcd", managers: ["x"] },
      "orgSecrets/o1": { sealedKey: seal("sk-abcd", KEY_ENV) }
    });
    assert.equal(await loadProvider("o1", db), null);
    assert.equal("orgSecrets/o1" in store, false, "stored key must be deleted");
    assert.equal(store["orgAiSettings/o1"].provider, undefined);
    assert.equal(store["orgAiSettings/o1"].keyLast4, undefined);
    assert.deepEqual(store["orgAiSettings/o1"].managers, ["x"], "managers are kept");
    // And the allowance no longer treats the org as bring-your-own.
    const allowance = evaluateAiAllowance({
      userCreditsUsed: 0,
      orgCreditsUsed: 0,
      isEmailVerified: true,
      subscriptionTier: "community",
      hasByoKey: true
    });
    assert.notEqual(allowance.source, "byo");
  });
});

test("a paid organization keeps its key through loadProvider", async () => {
  await withKey(async () => {
    const { db, store } = fakeDb({
      "orgs/o1": { subscriptionTier: "growth" },
      "orgAiSettings/o1": { provider: "anthropic", model: "m" },
      "orgSecrets/o1": { sealedKey: seal("sk-abcd", KEY_ENV) }
    });
    const provider = await loadProvider("o1", db);
    assert.equal(provider?.apiKey, "sk-abcd");
    assert.ok("orgSecrets/o1" in store);
  });
});

test("the per-organization limit bounds a 10,000-calls-a-month case", async () => {
  const { db, store } = fakeDb({});
  let served = 0;
  let refused = 0;
  for (let i = 0; i < 10_000; i++) {
    try {
      await consumeByoCall("o1", "2026-11", db);
      served++;
    } catch (e) {
      assert.equal((e as HttpsError).code, "resource-exhausted");
      refused++;
    }
  }
  assert.equal(served, BYO_MONTHLY_CALL_LIMIT);
  assert.equal(refused, 10_000 - BYO_MONTHLY_CALL_LIMIT);
  assert.ok(served < 10_000);
  assert.equal((store["orgByoUsage/o1"].calls as Record<string, number>)["2026-11"], BYO_MONTHLY_CALL_LIMIT);
  // A new month starts fresh; another org is unaffected.
  await consumeByoCall("o1", "2026-12", db);
  await consumeByoCall("o2", "2026-11", db);
});

test("evaluateAiAllowance applies the limit on key-holding tiers and keeps source values", () => {
  const base = { userCreditsUsed: 0, orgCreditsUsed: 0, isEmailVerified: true, hasByoKey: true };
  for (const tier of ["starter", "growth", "pro", "enterprise"]) {
    const ok = evaluateAiAllowance({ ...base, subscriptionTier: tier, byoMonthlyUsed: 10 });
    assert.equal(ok.allowed, true);
    assert.equal(ok.source, "byo");
    const over = evaluateAiAllowance({ ...base, subscriptionTier: tier, byoMonthlyUsed: 10_000 });
    assert.equal(over.allowed, false);
    assert.equal(over.source, "byo");
  }
  const verified = evaluateAiAllowance({ ...base, subscriptionTier: "community", verifiedStatus: "nonprofit", byoMonthlyUsed: 0 });
  assert.equal(verified.source, "byo");
  assert.equal(verified.allowed, true);
});
