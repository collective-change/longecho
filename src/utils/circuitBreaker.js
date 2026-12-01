/**
 * Circuit breaker (browser-compatible, no dependencies).
 *
 * States: CLOSED -> (failureThreshold consecutive failures) -> OPEN
 *         OPEN -> (cooldownMs elapsed) -> HALF_OPEN (one probe call allowed)
 *         HALF_OPEN -> success -> CLOSED, failure -> OPEN (cooldown restarts)
 *
 * Keep behaviour identical to functions/src/utils/circuitBreaker.ts.
 */

export const CircuitState = Object.freeze({
  CLOSED: "CLOSED",
  OPEN: "OPEN",
  HALF_OPEN: "HALF_OPEN"
});

export class CircuitOpenError extends Error {
  constructor(name, retryAfterMs) {
    super(`Circuit "${name}" is open; retry in ${retryAfterMs} ms.`);
    this.name = "CircuitOpenError";
    this.circuitName = name;
    this.retryAfterMs = retryAfterMs;
  }
}

export class CircuitTimeoutError extends Error {
  constructor(name, timeoutMs) {
    super(`Circuit "${name}" call timed out after ${timeoutMs} ms.`);
    this.name = "CircuitTimeoutError";
    this.circuitName = name;
    this.timeoutMs = timeoutMs;
  }
}

export class CircuitBreaker {
  /**
   * @param {object} options
   * @param {string} [options.name]
   * @param {number} [options.failureThreshold=5] consecutive failures that open the circuit
   * @param {number} [options.cooldownMs=30000] time OPEN before a probe is allowed
   * @param {number} [options.timeoutMs=0] per-call timeout; 0 disables
   * @param {() => number} [options.now] clock, injectable for tests
   * @param {(err: unknown) => boolean} [options.isFailure] false = error does not count (e.g. 4xx)
   * @param {(change: {name: string, from: string, to: string}) => void} [options.onStateChange]
   */
  constructor(options = {}) {
    this.name = options.name || "circuit";
    this.failureThreshold = options.failureThreshold > 0 ? options.failureThreshold : 5;
    this.cooldownMs = options.cooldownMs >= 0 ? options.cooldownMs : 30000;
    this.timeoutMs = options.timeoutMs > 0 ? options.timeoutMs : 0;
    this.now = options.now || (() => Date.now());
    this.isFailure = options.isFailure || (() => true);
    this.onStateChange = options.onStateChange || null;
    this._state = CircuitState.CLOSED;
    this._consecutiveFailures = 0;
    this._openedAt = null;
    this._probeInFlight = false;
    this._metrics = {
      successes: 0,
      failures: 0,
      timeouts: 0,
      rejected: 0,
      fallbacks: 0,
      lastFailureAt: null,
      lastSuccessAt: null,
      lastError: null
    };
  }

  /** Current state; lazily moves OPEN -> HALF_OPEN once the cooldown has elapsed. */
  get state() {
    if (
      this._state === CircuitState.OPEN &&
      this.now() - this._openedAt >= this.cooldownMs
    ) {
      this._transition(CircuitState.HALF_OPEN);
    }
    return this._state;
  }

  getState() {
    return this.state;
  }

  isOpen() {
    return this.state === CircuitState.OPEN;
  }

  /** True when callers should expect degraded service (not CLOSED). */
  isDegraded() {
    return this.state !== CircuitState.CLOSED;
  }

  getMetrics() {
    const state = this.state;
    return {
      name: this.name,
      state,
      consecutiveFailures: this._consecutiveFailures,
      failureThreshold: this.failureThreshold,
      cooldownMs: this.cooldownMs,
      timeoutMs: this.timeoutMs,
      openedAt: this._openedAt,
      retryAfterMs:
        state === CircuitState.OPEN
          ? Math.max(0, this.cooldownMs - (this.now() - this._openedAt))
          : 0,
      ...this._metrics
    };
  }

  reset() {
    this._consecutiveFailures = 0;
    this._openedAt = null;
    this._probeInFlight = false;
    this._transition(CircuitState.CLOSED);
  }

  /**
   * Runs fn through the breaker. fn receives an AbortSignal (aborted on timeout).
   * If the circuit is open, or fn fails/times out and `fallback` is given, the
   * fallback result is returned instead of throwing. Otherwise the error is rethrown.
   *
   * @param {(signal?: AbortSignal) => Promise<any>} fn
   * @param {(err: Error) => any} [fallback]
   */
  async exec(fn, fallback) {
    const state = this.state;
    if (state === CircuitState.OPEN || (state === CircuitState.HALF_OPEN && this._probeInFlight)) {
      this._metrics.rejected += 1;
      const err = new CircuitOpenError(
        this.name,
        Math.max(0, this.cooldownMs - (this.now() - (this._openedAt ?? 0)))
      );
      return this._fallbackOrThrow(err, fallback);
    }
    if (state === CircuitState.HALF_OPEN) this._probeInFlight = true;
    try {
      const result = await this._run(fn);
      this._onSuccess();
      return result;
    } catch (err) {
      if (err instanceof CircuitTimeoutError) this._metrics.timeouts += 1;
      if (this.isFailure(err)) {
        this._onFailure(err);
      } else {
        // A non-counting error (e.g. 4xx) still proves the dependency is reachable.
        this._onSuccess();
      }
      return this._fallbackOrThrow(err, fallback);
    }
  }

  _fallbackOrThrow(err, fallback) {
    if (typeof fallback === "function") {
      this._metrics.fallbacks += 1;
      return fallback(err);
    }
    throw err;
  }

  _run(fn) {
    if (!this.timeoutMs) return Promise.resolve().then(() => fn());
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (controller) controller.abort();
        reject(new CircuitTimeoutError(this.name, this.timeoutMs));
      }, this.timeoutMs);
    });
    return Promise.race([Promise.resolve().then(() => fn(controller?.signal)), timeout]).finally(() =>
      clearTimeout(timer)
    );
  }

  _onSuccess() {
    this._metrics.successes += 1;
    this._metrics.lastSuccessAt = this.now();
    this._consecutiveFailures = 0;
    this._probeInFlight = false;
    this._openedAt = null;
    this._transition(CircuitState.CLOSED);
  }

  _onFailure(err) {
    this._metrics.failures += 1;
    this._metrics.lastFailureAt = this.now();
    this._metrics.lastError = err && err.message ? String(err.message) : String(err);
    this._consecutiveFailures += 1;
    this._probeInFlight = false;
    if (
      this._state === CircuitState.HALF_OPEN ||
      this._consecutiveFailures >= this.failureThreshold
    ) {
      this._openedAt = this.now();
      this._transition(CircuitState.OPEN);
    }
  }

  _transition(to) {
    const from = this._state;
    if (from === to) return;
    this._state = to;
    if (this.onStateChange) {
      try {
        this.onStateChange({ name: this.name, from, to });
      } catch {
        // a listener must never break the call path
      }
    }
  }
}

export function createCircuitBreaker(options) {
  return new CircuitBreaker(options);
}
