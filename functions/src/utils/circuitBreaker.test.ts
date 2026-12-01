import { test } from "node:test";
import assert from "node:assert/strict";
import { CircuitBreaker, CircuitOpenError, CircuitTimeoutError } from "./circuitBreaker";
import { buildRegisterPort, resetRegisterBreakers, getRegisterBreaker, clearRegisterCache } from "../eligibility/eligibility";
import { refreshExchangeRates } from "../exchangeRates";
import { guardProvider, resetAiCircuits, getProviderBreaker } from "../ai/providerResilience";
import { ProviderReplyError } from "../ai/providers";

const mk = (opts: Record<string, unknown> = {}) => {
  const clock = { t: 0 };
  const b = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1000, now: () => clock.t, ...opts });
  return { b, clock };
};
const boom = async () => { throw new Error("HTTP 503"); };

test("closed -> open -> half-open -> closed on 5xx then recovery", async () => {
  const { b, clock } = mk();
  for (let i = 0; i < 3; i++) await assert.rejects(b.exec(boom));
  assert.equal(b.state, "OPEN");
  await assert.rejects(b.exec(async () => "x"), CircuitOpenError);
  clock.t = 1000;
  assert.equal(await b.exec(async () => "ok"), "ok");
  assert.equal(b.state, "CLOSED");
});

test("half-open probe failure re-opens", async () => {
  const { b, clock } = mk();
  for (let i = 0; i < 3; i++) await assert.rejects(b.exec(boom));
  clock.t = 1000;
  await assert.rejects(b.exec(boom));
  assert.equal(b.state, "OPEN");
});

test("timeouts abort hung calls and open the circuit", async () => {
  const { b } = mk({ timeoutMs: 20, failureThreshold: 1 });
  await assert.rejects(b.exec(() => new Promise(() => {})), CircuitTimeoutError);
  assert.equal(b.state, "OPEN");
});

test("exchange rates fail open to stale cached rates on 5xx/timeouts", async () => {
  const { b } = mk({ failureThreshold: 2 });
  let saved = 0;
  const deps = { fetchRates: boom as never, save: async () => { saved++; }, breaker: b };
  assert.equal(await refreshExchangeRates("k", deps), "stale");
  assert.equal(await refreshExchangeRates("k", deps), "stale");
  assert.equal(b.state, "OPEN");
  assert.equal(await refreshExchangeRates("k", deps), "stale"); // circuit open, still no throw
  assert.equal(saved, 0);
  const ok = { fetchRates: (async () => ({ success: true, rates: { USD: 1 } })) as never, save: async () => { saved++; }, breaker: mk().b };
  assert.equal(await refreshExchangeRates("k", ok), "fresh");
  assert.equal(saved, 1);
});

test("register outage returns unavailable (grant + audit) never a miss, and opens circuit", async () => {
  resetRegisterBreakers();
  clearRegisterCache();
  let calls = 0;
  const port = buildRegisterPort((async () => { calls++; return { ok: false, status: 503, json: async () => ({}), text: async () => "" }; }) as never);
  for (let i = 0; i < 5; i++) {
    const r = await port({ kind: "US_EIN", value: "12-3456789" } as never);
    assert.equal(r.status, "unavailable");
  }
  assert.equal(getRegisterBreaker("us").state, "OPEN");
  assert.ok(calls <= 3, `breaker should stop calling the register (calls=${calls})`);
  const last = await port({ kind: "US_EIN", value: "12-3456789" } as never);
  assert.equal(last.status, "unavailable");
  assert.match((last as { reason: string }).reason, /circuit open|HTTP 503/);
  resetRegisterBreakers();
});

test("AI provider circuit opens on unavailable and short-circuits as degraded", async () => {
  resetAiCircuits();
  const down = async () => { throw new ProviderReplyError("down", "unavailable"); };
  for (let i = 0; i < 5; i++) await assert.rejects(guardProvider("p", down), (e: ProviderReplyError) => e.reason === "unavailable");
  assert.equal(getProviderBreaker("p").state, "OPEN");
  await assert.rejects(guardProvider("p", async () => "x"), (e: ProviderReplyError) => e.reason === "degraded");
  resetAiCircuits();
});

test("AI auth/refusal errors do not trip the circuit", async () => {
  resetAiCircuits();
  for (let i = 0; i < 8; i++) await assert.rejects(guardProvider("q", async () => { throw new ProviderReplyError("k", "auth"); }));
  assert.equal(getProviderBreaker("q").state, "CLOSED");
  resetAiCircuits();
});
