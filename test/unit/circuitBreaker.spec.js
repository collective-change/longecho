import { describe, it, expect } from "vitest";
import { CircuitBreaker, CircuitOpenError, CircuitState, CircuitTimeoutError } from "../../src/utils/circuitBreaker.js";

function make(opts = {}) {
  const clock = { t: 0 };
  const b = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1000, now: () => clock.t, ...opts });
  return { b, clock };
}
const fail5xx = async () => { throw new Error("HTTP 503"); };

describe("circuitBreaker (browser)", () => {
  it("opens after threshold of 5xx failures and rejects without calling", async () => {
    const { b } = make();
    for (let i = 0; i < 3; i++) await expect(b.exec(fail5xx)).rejects.toThrow("503");
    expect(b.state).toBe(CircuitState.OPEN);
    let called = false;
    await expect(b.exec(async () => { called = true; })).rejects.toBeInstanceOf(CircuitOpenError);
    expect(called).toBe(false);
  });

  it("goes HALF_OPEN after cooldown, closes on probe success", async () => {
    const { b, clock } = make();
    for (let i = 0; i < 3; i++) await b.exec(fail5xx).catch(() => {});
    clock.t = 1000;
    expect(await b.exec(async () => "ok")).toBe("ok");
    expect(b.state).toBe(CircuitState.CLOSED);
  });

  it("re-opens when the half-open probe fails", async () => {
    const { b, clock } = make();
    for (let i = 0; i < 3; i++) await b.exec(fail5xx).catch(() => {});
    clock.t = 1000;
    await b.exec(fail5xx).catch(() => {});
    expect(b.state).toBe(CircuitState.OPEN);
    await expect(b.exec(async () => "x")).rejects.toBeInstanceOf(CircuitOpenError);
  });

  it("times out hung calls and counts them as failures", async () => {
    const { b } = make({ timeoutMs: 20, failureThreshold: 1 });
    await expect(b.exec(() => new Promise(() => {}))).rejects.toBeInstanceOf(CircuitTimeoutError);
    expect(b.state).toBe(CircuitState.OPEN);
    expect(b.getMetrics().timeouts).toBe(1);
  });

  it("uses the fallback for failures and open circuit", async () => {
    const { b } = make({ failureThreshold: 1 });
    expect(await b.exec(fail5xx, () => "local")).toBe("local");
    expect(await b.exec(async () => "remote", (e) => (e instanceof CircuitOpenError ? "open" : "other"))).toBe("open");
  });

  it("does not count non-failures (4xx) and resets consecutive count on success", async () => {
    const { b } = make({ isFailure: (e) => e.status >= 500 });
    for (let i = 0; i < 5; i++) await b.exec(async () => { throw Object.assign(new Error("bad"), { status: 400 }); }).catch(() => {});
    expect(b.state).toBe(CircuitState.CLOSED);
    await b.exec(fail5xx).catch(() => {});
    await b.exec(fail5xx).catch(() => {});
    await b.exec(async () => 1);
    await b.exec(fail5xx).catch(() => {});
    expect(b.state).toBe(CircuitState.CLOSED);
  });
});
