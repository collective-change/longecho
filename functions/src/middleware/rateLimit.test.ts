import { test, beforeEach, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import type { Firestore } from "firebase-admin/firestore";
import type { CallableRequest, Request, Response } from "firebase-functions/v2/https";
import { HttpsError } from "firebase-functions/v2/https";
import {
  DEFAULT_SUB_BUCKET_COUNT,
  FirestoreRateLimitStore,
  InMemoryRateLimitStore,
  RATE_LIMIT_COLLECTION,
  RATE_LIMIT_SCHEMA_VERSION,
  RateLimitPolicy,
  RateLimitStore,
  evaluateSlidingWindowTokenBucket,
  extractClientIp,
  hashRateLimitKey,
  normalizePolicy,
  reconcileBucketState,
  resetDefaultRateLimitState,
  withHttpRateLimit,
  withRateLimit
} from "./rateLimit";
import { CircuitBreaker } from "../utils/circuitBreaker";
import { initFeatureFlags, resetFeatureFlags } from "../utils/featureFlags";

beforeEach(() => {
  resetDefaultRateLimitState();
  resetFeatureFlags();
});

afterEach(() => {
  resetDefaultRateLimitState();
  resetFeatureFlags();
});

// ---------------------------------------------------------------------------
// Minimal transactional FakeFirestore for store & concurrency tests
// ---------------------------------------------------------------------------
class TransactionalFakeFirestore {
  docs = new Map<string, Record<string, unknown>>();
  writes: Array<{ path: string; data: Record<string, unknown> }> = [];
  private txChain: Promise<unknown> = Promise.resolve();

  collection(name: string) {
    return {
      doc: (id: string) => ({
        path: `${name}/${id}`
      })
    };
  }

  runTransaction<T>(fn: (tx: {
    get: (ref: { path: string }) => Promise<{ exists: boolean; data: () => Record<string, unknown> | undefined }>;
    set: (ref: { path: string }, data: Record<string, unknown>) => void;
  }) => Promise<T>): Promise<T> {
    // Serialize transactions just like Firestore's optimistic/pessimistic isolation per document.
    const next = this.txChain.then(async () => {
      const stagedWrites: Array<{ path: string; data: Record<string, unknown> }> = [];
      const tx = {
        get: async (ref: { path: string }) => {
          const d = this.docs.get(ref.path);
          return {
            exists: d !== undefined,
            data: () => (d ? { ...d } : undefined)
          };
        },
        set: (ref: { path: string }, data: Record<string, unknown>) => {
          stagedWrites.push({ path: ref.path, data: { ...data } });
        }
      };
      const result = await fn(tx);
      for (const w of stagedWrites) {
        this.docs.set(w.path, w.data);
        this.writes.push(w);
      }
      return result;
    });
    this.txChain = next.catch(() => undefined);
    return next;
  }
}

test("state machine invariants: token bounds, window bounds, slot bounds, and guaranteed progress", () => {
  const policies: Array<{ policy: RateLimitPolicy; cost: number }> = [
    { policy: { name: "burst_and_window", maxTokens: 10, burstCapacity: 4, windowMs: 60_000 }, cost: 1 },
    { policy: { name: "weighted", maxTokens: 15, burstCapacity: 7, windowMs: 30_000, bucketCount: 6 }, cost: 3 },
    { policy: { name: "non_divisible", maxTokens: 10, burstCapacity: 5, windowMs: 1_000, bucketCount: 3 }, cost: 2 }
  ];

  for (const { policy, cost } of policies) {
    const norm = normalizePolicy(policy);
    let state: unknown = undefined;
    let now = 1_700_000_000_000;

    for (let step = 0; step < 30; step++) {
      const decision = evaluateSlidingWindowTokenBucket(state, norm, now, cost);

      // Invariants 1-3: bounded tokens, bounded window, bounded slot count
      assert.ok(decision.nextState.tokens >= 0 && decision.nextState.tokens <= norm.burstCapacity + 1e-9);
      assert.ok(decision.nextState.slots.length <= norm.bucketCount);
      assert.ok(decision.windowUsed <= norm.maxTokens + 1e-9);
      assert.equal(decision.nextState.schemaVersion, RATE_LIMIT_SCHEMA_VERSION);

      if (decision.allowed) {
        state = decision.nextState;
        now += 50; // rapid requests to force both burst and window exhaustion
      } else {
        assert.ok(decision.retryAfterMs >= 1);
        assert.equal(decision.phase, "THROTTLED");
        // State is NOT debited on rejection
        assert.equal(decision.nextState.totalAllowed, state && typeof state === "object" ? (state as { totalAllowed: number }).totalAllowed : 0);

        // Guaranteed progress invariant: advancing by retryAfterMs MUST allow the exact same request
        const retryDecision = evaluateSlidingWindowTokenBucket(
          decision.nextState,
          norm,
          now + decision.retryAfterMs,
          cost
        );
        assert.equal(
          retryDecision.allowed,
          true,
          `Expected guaranteed progress for policy ${policy.name} at step ${step} after ${decision.retryAfterMs}ms`
        );
        state = retryDecision.nextState;
        now += decision.retryAfterMs + 10;
      }
    }
  }
});

test("anti-boundary-burst regression: exhausting maxTokens right before window boundary stays blocked after crossing", () => {
  const policy: RateLimitPolicy = {
    name: "anti_boundary",
    maxTokens: 10,
    burstCapacity: 10,
    windowMs: 60_000,
    bucketCount: 12
  };
  const windowBoundary = 600_000;
  let state: unknown = undefined;

  // Spend all 10 tokens 1 second before the 60s fixed boundary
  const tBefore = windowBoundary - 1_000;
  for (let i = 0; i < 10; i++) {
    const d = evaluateSlidingWindowTokenBucket(state, policy, tBefore, 1);
    assert.equal(d.allowed, true);
    state = d.nextState;
  }

  // 1 second AFTER the fixed boundary (only 2 seconds elapsed total):
  // A naive fixed-window counter would reset to 0 and allow 10 more (2x burst!).
  // Sliding window MUST reject because all 10 tokens are still inside the trailing 60s window.
  const tAfter = windowBoundary + 1_000;
  const crossBoundary = evaluateSlidingWindowTokenBucket(state, policy, tAfter, 1);
  assert.equal(crossBoundary.allowed, false);
  assert.equal(crossBoundary.reason, "sliding_window_exhausted");
  assert.ok(crossBoundary.retryAfterMs > 50_000);
});

test("clock regression monotonicity: backwards clock clamps elapsedMs to 0 without NaN or regressing lastRefillMs", () => {
  const policy: RateLimitPolicy = { name: "mono", maxTokens: 10, burstCapacity: 5, windowMs: 60_000 };
  const t0 = 1_700_000_100_000;
  const first = evaluateSlidingWindowTokenBucket(undefined, policy, t0, 2);
  assert.equal(first.allowed, true);
  assert.equal(first.nextState.tokens, 3);

  // Backwards clock by 30 seconds
  const regressed = evaluateSlidingWindowTokenBucket(first.nextState, policy, t0 - 30_000, 1);
  assert.equal(regressed.allowed, true);
  assert.equal(regressed.nextState.lastRefillMs, t0);
  assert.equal(regressed.nextState.tokens, 2);
  assert.ok(Number.isFinite(regressed.nextState.tokens));
});

test("weighted cost & unsatisfiable cost rejection without mutating state", () => {
  const policy: RateLimitPolicy = { name: "weighted", maxTokens: 10, burstCapacity: 4, windowMs: 60_000 };
  const t0 = 1_000_000;

  const d1 = evaluateSlidingWindowTokenBucket(undefined, policy, t0, 3);
  assert.equal(d1.allowed, true);
  assert.equal(d1.nextState.tokens, 1);

  const d2 = evaluateSlidingWindowTokenBucket(d1.nextState, policy, t0, 2);
  assert.equal(d2.allowed, false);
  assert.equal(d2.reason, "token_bucket_exhausted");
  assert.equal(d2.nextState.tokens, 1);
  assert.equal(d2.nextState.totalAllowed, 1);

  const impossible = evaluateSlidingWindowTokenBucket(d1.nextState, policy, t0, 5);
  assert.equal(impossible.allowed, false);
  assert.equal(impossible.reason, "cost_exceeds_capacity");
  assert.equal(impossible.nextState.totalAllowed, 1);
});

test("deterministic reconciliation sanitizes corrupted, NaN, duplicate, expired, and oversized bucket docs", () => {
  const norm = normalizePolicy({ name: "reconcile", maxTokens: 12, burstCapacity: 6, windowMs: 60_000, bucketCount: 6 });
  const nowMs = 600_000; // slot = floor(600000 * 6 / 60000) = 60, active = 55..60
  const corrupted = {
    schemaVersion: 99,
    tokens: Number.NaN,
    lastRefillMs: -500,
    totalAllowed: -12.7,
    slots: [
      { slot: 10, cost: 999 },       // expired
      { slot: 99, cost: 999 },       // future
      { slot: 58.5, cost: 2 },       // non-integer slot
      { slot: 59, cost: -5 },        // negative cost
      { slot: 59, cost: 2 },         // valid
      { slot: 59, cost: 3 },         // duplicate slot (merged -> 5)
      { slot: 56, cost: 1 },         // valid, out of order
      "garbage",
      null
    ]
  };

  const reconciled = reconcileBucketState(corrupted, norm, nowMs);
  assert.equal(reconciled.schemaVersion, RATE_LIMIT_SCHEMA_VERSION);
  assert.equal(reconciled.tokens, norm.burstCapacity);
  assert.equal(reconciled.lastRefillMs, nowMs);
  assert.equal(reconciled.totalAllowed, 0);
  assert.deepEqual(reconciled.slots, [
    { slot: 56, cost: 1 },
    { slot: 59, cost: 5 }
  ]);

  // Excessive tokens above burstCapacity get clamped down
  const overfilled = reconcileBucketState({ tokens: 9999, lastRefillMs: nowMs, slots: [], totalAllowed: 4.9 }, norm, nowMs);
  assert.equal(overfilled.tokens, norm.burstCapacity);
  assert.equal(overfilled.totalAllowed, 4);
});

test("multi-dimensional atomicity: rejecting on secondary dimension leaves primary IP bucket untouched", async () => {
  const store = new InMemoryRateLimitStore();
  const ipPolicy = normalizePolicy({ name: "ip", maxTokens: 10, burstCapacity: 5, windowMs: 60_000 });
  const tokenPolicy = normalizePolicy({ name: "token", maxTokens: 2, burstCapacity: 2, windowMs: 60_000 });
  const now = 1_700_000_000_000;

  const ip1Bucket = hashRateLimitKey("ep", "ip", "198.51.100.1");
  const ip2Bucket = hashRateLimitKey("ep", "ip", "198.51.100.2");
  const ip3Bucket = hashRateLimitKey("ep", "ip", "198.51.100.3");
  const tokBucket = hashRateLimitKey("ep", "token", "shared-secret-token");

  // Two different IPs exhaust the token bucket (limit 2)
  const r1 = await store.evaluateAndConsume(
    [
      { bucketId: ip1Bucket, dimension: "ip", policy: ipPolicy, cost: 1 },
      { bucketId: tokBucket, dimension: "token", policy: tokenPolicy, cost: 1 }
    ],
    now
  );
  assert.equal(r1.allowed, true);

  const r2 = await store.evaluateAndConsume(
    [
      { bucketId: ip2Bucket, dimension: "ip", policy: ipPolicy, cost: 1 },
      { bucketId: tokBucket, dimension: "token", policy: tokenPolicy, cost: 1 }
    ],
    now + 10
  );
  assert.equal(r2.allowed, true);

  // Third IP hits the exhausted token bucket: IP3 must NOT be debited!
  const r3 = await store.evaluateAndConsume(
    [
      { bucketId: ip3Bucket, dimension: "ip", policy: ipPolicy, cost: 1 },
      { bucketId: tokBucket, dimension: "token", policy: tokenPolicy, cost: 1 }
    ],
    now + 20
  );
  assert.equal(r3.allowed, false);
  assert.equal(r3.limitingDimension, "token");
  assert.equal(store.getState(ip3Bucket), undefined, "IP3 bucket must remain untouched when token bucket rejects");
});

test("FirestoreRateLimitStore serializes concurrent callers and emits ZERO writes on rejected requests", async () => {
  const fakeDb = new TransactionalFakeFirestore();
  const store = new FirestoreRateLimitStore(() => fakeDb as unknown as Firestore);
  const ipPolicy = normalizePolicy({ name: "concurrent_ip", maxTokens: 5, burstCapacity: 3, windowMs: 60_000 });
  const bucketId = hashRateLimitKey("getPublicDossierActions", "ip", "203.0.113.99");
  const now = 1_700_000_000_000;

  // Fire 6 concurrent callers against a burstCapacity of 3
  const results = await Promise.all(
    Array.from({ length: 6 }, () =>
      store.evaluateAndConsume([{ bucketId, dimension: "ip", policy: ipPolicy, cost: 1 }], now)
    )
  );

  const allowedCount = results.filter((r) => r.allowed).length;
  const rejectedCount = results.filter((r) => !r.allowed).length;
  assert.equal(allowedCount, 3);
  assert.equal(rejectedCount, 3);

  // Write amplification protection: only the 3 allowed requests write to Firestore!
  assert.equal(fakeDb.writes.length, 3);
  const storedDoc = fakeDb.docs.get(`${RATE_LIMIT_COLLECTION}/${bucketId}`);
  assert.ok(storedDoc);
  assert.equal(storedDoc.schemaVersion, RATE_LIMIT_SCHEMA_VERSION);
  assert.ok(storedDoc.expireAt !== undefined);
});

test("privacy & IP extraction: raw IP and token never appear in bucket keys, stored docs, errors, or logs", async () => {
  const rawIp = "203.0.113.42";
  const rawToken = "super-secret-share-token-987654321";

  // IPv4-mapped IPv6 and x-forwarded-for normalization
  assert.equal(
    extractClientIp({ headers: { "x-forwarded-for": "::ffff:203.0.113.42, 10.0.0.1" } }),
    rawIp
  );
  assert.equal(extractClientIp({ ip: "::ffff:203.0.113.42" }), rawIp);
  assert.equal(extractClientIp(undefined), "unknown");

  const ipBucket = hashRateLimitKey("getDecisionShare", "ip", rawIp);
  const tokenBucket = hashRateLimitKey("getDecisionShare", "token", rawToken);
  assert.equal(ipBucket.includes(rawIp), false);
  assert.equal(tokenBucket.includes(rawToken), false);

  const fakeDb = new TransactionalFakeFirestore();
  const store = new FirestoreRateLimitStore(() => fakeDb as unknown as Firestore);

  const loggedLines: string[] = [];
  const origWarn = console.warn;
  console.warn = (line: string) => {
    loggedLines.push(String(line));
  };

  try {
    const now = 1_700_000_000_000;
    const headersSet: Record<string, string> = {};
    const handler = withRateLimit(
      {
        endpoint: "getDecisionShare",
        policy: { name: "ip", maxTokens: 2, burstCapacity: 1, windowMs: 60_000 },
        dimensions: [
          {
            name: "token",
            policy: { name: "token", maxTokens: 5, burstCapacity: 5, windowMs: 60_000 },
            key: (req: CallableRequest) => String(req.data?.token || "")
          }
        ],
        store,
        now: () => now
      },
      async () => ({ ok: true })
    );

    const makeReq = () =>
      ({
        data: { token: rawToken },
        rawRequest: {
          headers: { "x-forwarded-for": rawIp },
          res: {
            setHeader: (k: string, v: string) => {
              headersSet[k] = v;
            }
          }
        }
      }) as unknown as CallableRequest;

    const okRes = await handler(makeReq());
    assert.deepEqual(okRes, { ok: true });
    assert.equal(headersSet["X-RateLimit-Limit"], "2");
    assert.equal(headersSet["X-RateLimit-Remaining"], "0");
    assert.ok(Number(headersSet["X-RateLimit-Reset"]) > 0);

    await assert.rejects(
      () => handler(makeReq()),
      (err: unknown) => {
        assert.ok(err instanceof HttpsError);
        assert.equal(err.code, "resource-exhausted");
        const serializedErr = JSON.stringify({ message: err.message, details: err.details });
        assert.equal(serializedErr.includes(rawIp), false);
        assert.equal(serializedErr.includes(rawToken), false);
        return true;
      }
    );

    assert.ok(headersSet["Retry-After"]);
    const allDocs = JSON.stringify(Array.from(fakeDb.docs.entries()));
    assert.equal(allDocs.includes(rawIp), false);
    assert.equal(allDocs.includes(rawToken), false);

    const allLogs = loggedLines.join("\n");
    assert.equal(allLogs.includes(rawIp), false);
    assert.equal(allLogs.includes(rawToken), false);
    assert.ok(allLogs.includes("rate limit exceeded"));
  } finally {
    console.warn = origWarn;
  }
});

test("resilience: circuit breaker trips on store outage and respects local-fallback, fail-closed, and fail-open", async () => {
  const failingStore: RateLimitStore = {
    async evaluateAndConsume() {
      throw new Error("firestore unavailable");
    }
  };
  const now = 1_700_000_000_000;
  const policy: RateLimitPolicy = { name: "resilience", maxTokens: 5, burstCapacity: 2, windowMs: 60_000 };

  // 1. local-fallback: trips breaker and STILL enforces rate limits in bounded memory
  const fallbackStore = new InMemoryRateLimitStore(2);
  const breaker = new CircuitBreaker({ name: "rl-test", failureThreshold: 2, cooldownMs: 30_000, now: () => now });
  const localFallbackHandler = withRateLimit(
    {
      endpoint: "fallbackEp",
      policy,
      store: failingStore,
      fallbackStore,
      circuitBreaker: breaker,
      onStoreError: "local-fallback",
      now: () => now
    },
    async () => "ok"
  );
  const makeReq = (ip: string) =>
    ({ rawRequest: { ip } }) as unknown as CallableRequest;

  assert.equal(await localFallbackHandler(makeReq("198.51.100.1")), "ok");
  assert.equal(await localFallbackHandler(makeReq("198.51.100.1")), "ok");
  assert.equal(breaker.getState(), "OPEN");
  await assert.rejects(() => localFallbackHandler(makeReq("198.51.100.1")), (e: HttpsError) => e.code === "resource-exhausted");

  // Verify LRU eviction keeps InMemoryRateLimitStore bounded to maxKeys = 2
  assert.equal(await localFallbackHandler(makeReq("198.51.100.2")), "ok");
  assert.equal(await localFallbackHandler(makeReq("198.51.100.3")), "ok");
  assert.equal(fallbackStore.size(), 2);

  // 2. fail-closed
  const failClosedHandler = withRateLimit(
    {
      endpoint: "closedEp",
      policy,
      store: failingStore,
      circuitBreaker: new CircuitBreaker({ name: "closed", failureThreshold: 1 }),
      onStoreError: "fail-closed",
      now: () => now
    },
    async () => "ok"
  );
  await assert.rejects(
    () => failClosedHandler(makeReq("198.51.100.1")),
    (e: HttpsError) => e.code === "unavailable"
  );

  // 3. fail-open
  const failOpenHandler = withRateLimit(
    {
      endpoint: "openEp",
      policy,
      store: failingStore,
      circuitBreaker: new CircuitBreaker({ name: "open", failureThreshold: 1 }),
      onStoreError: "fail-open",
      now: () => now
    },
    async () => "ok"
  );
  assert.equal(await failOpenHandler(makeReq("198.51.100.1")), "ok");
});

test("feature flag publicApiRateLimit gates enforcement cleanly", async () => {
  initFeatureFlags({ flags: { publicApiRateLimit: { enabled: false, default: false } } });
  const store = new InMemoryRateLimitStore();
  const handler = withRateLimit(
    {
      endpoint: "flaggedEp",
      policy: { name: "tight", maxTokens: 1, burstCapacity: 1, windowMs: 60_000 },
      store
    },
    async () => "ok"
  );
  const req = { rawRequest: { ip: "198.51.100.9" } } as unknown as CallableRequest;
  assert.equal(await handler(req), "ok");
  assert.equal(await handler(req), "ok");
  assert.equal(await handler(req), "ok");
  assert.equal(store.size(), 0);
});

test("withHttpRateLimit skips OPTIONS preflight, sets headers, and returns 429 JSON on exhaustion", async () => {
  const store = new InMemoryRateLimitStore();
  const now = 1_700_000_000_000;
  let handlerCalls = 0;

  const httpHandler = withHttpRateLimit(
    {
      endpoint: "httpCalc",
      policy: { name: "http_ip", maxTokens: 2, burstCapacity: 1, windowMs: 60_000 },
      store,
      now: () => now
    },
    (_req, res) => {
      handlerCalls += 1;
      res.status(200).json({ ok: true });
    }
  );

  const makeRes = () => {
    const headers: Record<string, string> = {};
    let statusCode = 0;
    let jsonBody: unknown = null;
    let textBody = "";
    const res = {
      setHeader: (k: string, v: string) => {
        headers[k] = v;
      },
      status: (code: number) => {
        statusCode = code;
        return {
          json: (body: unknown) => {
            jsonBody = body;
          },
          send: (body: string) => {
            textBody = body;
          }
        };
      }
    } as unknown as Response;
    return { res, getResult: () => ({ headers, statusCode, jsonBody, textBody }) };
  };

  // OPTIONS preflight must NOT consume a token
  const optRes = makeRes();
  await httpHandler({ method: "OPTIONS", ip: "198.51.100.50", headers: {} } as unknown as Request, optRes.res);
  assert.equal(handlerCalls, 1);
  assert.equal(store.size(), 0);

  // First POST succeeds
  const post1 = makeRes();
  await httpHandler({ method: "POST", ip: "198.51.100.50", headers: {} } as unknown as Request, post1.res);
  assert.equal(post1.getResult().statusCode, 200);
  assert.equal(post1.getResult().headers["X-RateLimit-Remaining"], "0");

  // Second POST immediately returns 429 without invoking handler
  const post2 = makeRes();
  await httpHandler({ method: "POST", ip: "198.51.100.50", headers: {} } as unknown as Request, post2.res);
  assert.equal(post2.getResult().statusCode, 429);
  assert.equal(handlerCalls, 2);
  assert.ok(post2.getResult().headers["Retry-After"]);
  assert.equal((post2.getResult().jsonBody as { error: string }).error, "rate_limited");
});

test("normalizePolicy validates positive finite parameters", () => {
  assert.throws(() => normalizePolicy({ name: "bad1", maxTokens: 0, windowMs: 1000 }));
  assert.throws(() => normalizePolicy({ name: "bad2", maxTokens: 10, windowMs: -1 }));
  assert.throws(() => normalizePolicy({ name: "bad3", maxTokens: 10, windowMs: 1000, burstCapacity: 0 }));
  const n = normalizePolicy({ name: "cap", maxTokens: 10, windowMs: 1000, burstCapacity: 50, bucketCount: 200 });
  assert.equal(n.burstCapacity, 10);
  assert.equal(n.bucketCount, 60);
  assert.equal(normalizePolicy({ name: "def", maxTokens: 10, windowMs: 1000 }).bucketCount, DEFAULT_SUB_BUCKET_COUNT);
});
