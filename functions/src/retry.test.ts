import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  computeBackoffMs,
  defaultIsRetryableError,
  fetchWithRetry,
  isRetryableStatus,
  parseRetryAfterMs,
  withRetry
} from "./retry";

const noSleep = () => {
  const waits: number[] = [];
  return { waits, sleep: async (ms: number) => void waits.push(ms) };
};

test("computeBackoffMs: full jitter within [0, min(cap, base*2^n))", () => {
  assert.equal(computeBackoffMs(0, 100, 1000, () => 0), 0);
  assert.equal(computeBackoffMs(0, 100, 1000, () => 0.999999), 99);
  assert.equal(computeBackoffMs(3, 100, 1000, () => 0.5), 400);
  assert.equal(computeBackoffMs(10, 100, 1000, () => 0.5), 500); // capped
  const v = computeBackoffMs(2);
  assert.ok(v >= 0 && v < 1000);
});

test("parseRetryAfterMs handles seconds, dates and junk", () => {
  assert.equal(parseRetryAfterMs("3"), 3000);
  assert.equal(parseRetryAfterMs(null), undefined);
  assert.equal(parseRetryAfterMs("nonsense"), undefined);
  assert.equal(parseRetryAfterMs(new Date(5000).toUTCString(), 1000), 4000);
  assert.equal(parseRetryAfterMs(new Date(0).toUTCString(), 1000), 0);
});

test("status and error classification", () => {
  assert.ok(isRetryableStatus(429) && isRetryableStatus(503));
  assert.ok(!isRetryableStatus(400) && !isRetryableStatus(401));
  assert.equal(defaultIsRetryableError({ status: 503 }), true);
  assert.equal(defaultIsRetryableError({ status: 401 }), false);
  assert.equal(defaultIsRetryableError({ name: "AbortError" }), false);
  assert.equal(defaultIsRetryableError({ name: "TimeoutError" }), false);
  assert.equal(defaultIsRetryableError(new TypeError("fetch failed")), true);
  assert.equal(defaultIsRetryableError("boom"), true);
});

test("withRetry retries then succeeds with growing jitter ceilings", async () => {
  const { waits, sleep } = noSleep();
  const seen: number[] = [];
  let calls = 0;
  const result = await withRetry(
    async () => {
      if (++calls < 3) throw new Error("flaky");
      return "ok";
    },
    { sleep, random: () => 0.5, baseDelayMs: 100, onRetry: (i) => seen.push(i.attempt) }
  );
  assert.equal(result, "ok");
  assert.equal(calls, 3);
  assert.deepEqual(waits, [50, 100]);
  assert.deepEqual(seen, [1, 2]);
});

test("withRetry gives up after maxAttempts and rethrows the last error", async () => {
  const { waits, sleep } = noSleep();
  let calls = 0;
  await assert.rejects(
    withRetry(async () => { calls++; throw new Error(`fail${calls}`); }, { sleep, maxAttempts: 3 }),
    /fail3/
  );
  assert.equal(calls, 3);
  assert.equal(waits.length, 2);
});

test("withRetry does not retry non-retryable errors, and validates maxAttempts", async () => {
  const { waits, sleep } = noSleep();
  let calls = 0;
  await assert.rejects(
    withRetry(async () => { calls++; throw Object.assign(new Error("auth"), { status: 401 }); }, { sleep }),
    /auth/
  );
  assert.equal(calls, 1);
  assert.equal(waits.length, 0);
  await assert.rejects(withRetry(async () => 1, { maxAttempts: 0 }), /maxAttempts/);
});

test("withRetry uses real timers and Math.random by default", async () => {
  let calls = 0;
  const r = await withRetry(async () => { if (++calls < 2) throw new Error("x"); return 1; }, { baseDelayMs: 1, maxDelayMs: 2 });
  assert.equal(r, 1);
});

const res = (status: number, headers: Record<string, string> = {}) => new Response("{}", { status, headers });

test("fetchWithRetry retries 5xx/429 and returns the first good response", async () => {
  const { waits, sleep } = noSleep();
  const queue = [res(503), res(429), res(200)];
  let calls = 0;
  const out = await fetchWithRetry("https://x.test", undefined, {
    sleep, random: () => 0.5, baseDelayMs: 100,
    fetchImpl: (async () => { calls++; return queue.shift()!; }) as typeof fetch
  });
  assert.equal(out.status, 200);
  assert.equal(calls, 3);
  assert.deepEqual(waits, [50, 100]);
});

test("fetchWithRetry honors Retry-After (capped) and never retries 4xx", async () => {
  const { waits, sleep } = noSleep();
  let q = [res(429, { "retry-after": "2" }), res(429, { "retry-after": "999" }), res(200)];
  const out = await fetchWithRetry("https://x.test", undefined, {
    sleep, random: () => 0, maxDelayMs: 5000, onRetry: () => undefined,
    fetchImpl: (async () => q.shift()!) as typeof fetch
  });
  assert.equal(out.status, 200);
  assert.deepEqual(waits, [2000, 5000]);

  q = [res(400), res(200)];
  const bad = await fetchWithRetry("https://x.test", undefined, { sleep, fetchImpl: (async () => q.shift()!) as typeof fetch });
  assert.equal(bad.status, 400);
  assert.equal(q.length, 1);
});

test("fetchWithRetry returns the last response when attempts run out", async () => {
  const { sleep } = noSleep();
  let calls = 0;
  const out = await fetchWithRetry("https://x.test", undefined, {
    sleep, maxAttempts: 2,
    fetchImpl: (async () => { calls++; return res(500); }) as typeof fetch
  });
  assert.equal(out.status, 500);
  assert.equal(calls, 2);
});

test("fetchWithRetry retries network errors, stops on non-retryable, validates args", async () => {
  const { waits, sleep } = noSleep();
  let calls = 0;
  const out = await fetchWithRetry("https://x.test", undefined, {
    sleep, random: () => 0.5,
    fetchImpl: (async () => { if (++calls < 2) throw new TypeError("fetch failed"); return res(200); }) as typeof fetch
  });
  assert.equal(out.status, 200);
  assert.equal(waits.length, 1);

  await assert.rejects(
    fetchWithRetry("https://x.test", undefined, {
      sleep, isRetryableError: () => false,
      fetchImpl: (async () => { throw new Error("nope"); }) as typeof fetch
    }),
    /nope/
  );
  await assert.rejects(
    fetchWithRetry("https://x.test", undefined, {
      sleep, maxAttempts: 2,
      fetchImpl: (async () => { throw new Error("down"); }) as typeof fetch
    }),
    /down/
  );
  await assert.rejects(fetchWithRetry("https://x.test", undefined, { maxAttempts: 0 }), /maxAttempts/);
});

test("fetchWithRetry defaults to global fetch and real sleep", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => (++calls < 2 ? res(503) : res(200))) as typeof fetch;
  try {
    const out = await fetchWithRetry("https://x.test", undefined, { baseDelayMs: 1, maxDelayMs: 2 });
    assert.equal(out.status, 200);
  } finally {
    globalThis.fetch = original;
  }
});

test("parseRetryAfterMs defaults to the current clock", () => {
  const ms = parseRetryAfterMs(new Date(Date.now() + 60_000).toUTCString());
  assert.ok(ms !== undefined && ms > 0 && ms <= 60_000);
});

test("fetchWithRetry reports network-error retries via onRetry", async () => {
  const events: unknown[] = [];
  let calls = 0;
  await fetchWithRetry("https://x.test", undefined, {
    sleep: async () => undefined,
    onRetry: (i) => events.push(i.error instanceof Error),
    fetchImpl: (async () => { if (++calls < 2) throw new Error("net"); return res(200); }) as typeof fetch
  });
  assert.deepEqual(events, [true]);
});
