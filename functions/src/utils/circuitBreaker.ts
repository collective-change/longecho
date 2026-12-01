/**
 * Circuit breaker for Cloud Functions (Node, no dependencies).
 *
 * States: CLOSED -> (failureThreshold consecutive failures) -> OPEN
 *         OPEN -> (cooldownMs elapsed) -> HALF_OPEN (one probe call allowed)
 *         HALF_OPEN -> success -> CLOSED, failure -> OPEN (cooldown restarts)
 *
 * Keep behaviour identical to src/utils/circuitBreaker.js (browser).
 */

export type CircuitStateName = "CLOSED" | "OPEN" | "HALF_OPEN";

export const CircuitState = {
  CLOSED: "CLOSED" as CircuitStateName,
  OPEN: "OPEN" as CircuitStateName,
  HALF_OPEN: "HALF_OPEN" as CircuitStateName
};

export class CircuitOpenError extends Error {
  constructor(public readonly circuitName: string, public readonly retryAfterMs: number) {
    super(`Circuit "${circuitName}" is open; retry in ${retryAfterMs} ms.`);
    this.name = "CircuitOpenError";
  }
}

export class CircuitTimeoutError extends Error {
  constructor(public readonly circuitName: string, public readonly timeoutMs: number) {
    super(`Circuit "${circuitName}" call timed out after ${timeoutMs} ms.`);
    this.name = "CircuitTimeoutError";
  }
}

export interface CircuitBreakerOptions {
  name?: string;
  /** Consecutive failures that open the circuit. Default 5. */
  failureThreshold?: number;
  /** Time spent OPEN before a probe is allowed. Default 30000. */
  cooldownMs?: number;
  /** Per-call timeout; 0 disables. Default 0. */
  timeoutMs?: number;
  /** Clock, injectable for tests. */
  now?: () => number;
  /** Return false for errors that must not count (e.g. 4xx). */
  isFailure?: (err: unknown) => boolean;
  onStateChange?: (change: { name: string; from: CircuitStateName; to: CircuitStateName }) => void;
}

export interface CircuitMetrics {
  name: string;
  state: CircuitStateName;
  consecutiveFailures: number;
  failureThreshold: number;
  cooldownMs: number;
  timeoutMs: number;
  openedAt: number | null;
  retryAfterMs: number;
  successes: number;
  failures: number;
  timeouts: number;
  rejected: number;
  fallbacks: number;
  lastFailureAt: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
}

export class CircuitBreaker {
  readonly name: string;
  readonly failureThreshold: number;
  readonly cooldownMs: number;
  readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly isFailure: (err: unknown) => boolean;
  private readonly onStateChange?: CircuitBreakerOptions["onStateChange"];
  private _state: CircuitStateName = "CLOSED";
  private consecutiveFailures = 0;
  private openedAt: number | null = null;
  private probeInFlight = false;
  private counters = {
    successes: 0,
    failures: 0,
    timeouts: 0,
    rejected: 0,
    fallbacks: 0,
    lastFailureAt: null as number | null,
    lastSuccessAt: null as number | null,
    lastError: null as string | null
  };

  constructor(options: CircuitBreakerOptions = {}) {
    this.name = options.name || "circuit";
    this.failureThreshold = (options.failureThreshold ?? 0) > 0 ? (options.failureThreshold as number) : 5;
    this.cooldownMs = (options.cooldownMs ?? -1) >= 0 ? (options.cooldownMs as number) : 30000;
    this.timeoutMs = (options.timeoutMs ?? 0) > 0 ? (options.timeoutMs as number) : 0;
    this.now = options.now || (() => Date.now());
    this.isFailure = options.isFailure || (() => true);
    this.onStateChange = options.onStateChange;
  }

  /** Current state; lazily moves OPEN -> HALF_OPEN once the cooldown has elapsed. */
  get state(): CircuitStateName {
    if (this._state === "OPEN" && this.now() - (this.openedAt ?? 0) >= this.cooldownMs) {
      this.transition("HALF_OPEN");
    }
    return this._state;
  }

  getState(): CircuitStateName {
    return this.state;
  }

  isOpen(): boolean {
    return this.state === "OPEN";
  }

  /** True when callers should expect degraded service (not CLOSED). */
  isDegraded(): boolean {
    return this.state !== "CLOSED";
  }

  getMetrics(): CircuitMetrics {
    const state = this.state;
    return {
      name: this.name,
      state,
      consecutiveFailures: this.consecutiveFailures,
      failureThreshold: this.failureThreshold,
      cooldownMs: this.cooldownMs,
      timeoutMs: this.timeoutMs,
      openedAt: this.openedAt,
      retryAfterMs: state === "OPEN" ? Math.max(0, this.cooldownMs - (this.now() - (this.openedAt ?? 0))) : 0,
      ...this.counters
    };
  }

  reset(): void {
    this.consecutiveFailures = 0;
    this.openedAt = null;
    this.probeInFlight = false;
    this.transition("CLOSED");
  }

  /**
   * Runs fn through the breaker. fn receives an AbortSignal (aborted on timeout).
   * When the circuit is open, or fn fails/times out, and `fallback` is given, the
   * fallback result is returned instead of throwing. Otherwise the error is rethrown.
   */
  async exec<T, F = T>(fn: (signal?: AbortSignal) => Promise<T>, fallback?: (err: Error) => F | Promise<F>): Promise<T | F> {
    const state = this.state;
    if (state === "OPEN" || (state === "HALF_OPEN" && this.probeInFlight)) {
      this.counters.rejected += 1;
      const err = new CircuitOpenError(this.name, Math.max(0, this.cooldownMs - (this.now() - (this.openedAt ?? 0))));
      return this.fallbackOrThrow(err, fallback);
    }
    if (state === "HALF_OPEN") this.probeInFlight = true;
    try {
      const result = await this.run(fn);
      this.onSuccess();
      return result;
    } catch (err) {
      if (err instanceof CircuitTimeoutError) this.counters.timeouts += 1;
      if (this.isFailure(err)) {
        this.onFailure(err);
      } else {
        // A non-counting error (e.g. 4xx) still proves the dependency is reachable.
        this.onSuccess();
      }
      return this.fallbackOrThrow(err as Error, fallback);
    }
  }

  private fallbackOrThrow<F>(err: Error, fallback?: (err: Error) => F | Promise<F>): F | Promise<F> {
    if (typeof fallback === "function") {
      this.counters.fallbacks += 1;
      return fallback(err);
    }
    throw err;
  }

  private run<T>(fn: (signal?: AbortSignal) => Promise<T>): Promise<T> {
    if (!this.timeoutMs) return Promise.resolve().then(() => fn());
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new CircuitTimeoutError(this.name, this.timeoutMs));
      }, this.timeoutMs);
    });
    return Promise.race([Promise.resolve().then(() => fn(controller.signal)), timeout]).finally(() => clearTimeout(timer));
  }

  private onSuccess(): void {
    this.counters.successes += 1;
    this.counters.lastSuccessAt = this.now();
    this.consecutiveFailures = 0;
    this.probeInFlight = false;
    this.openedAt = null;
    this.transition("CLOSED");
  }

  private onFailure(err: unknown): void {
    this.counters.failures += 1;
    this.counters.lastFailureAt = this.now();
    this.counters.lastError = err instanceof Error ? err.message : String(err);
    this.consecutiveFailures += 1;
    this.probeInFlight = false;
    if (this._state === "HALF_OPEN" || this.consecutiveFailures >= this.failureThreshold) {
      this.openedAt = this.now();
      this.transition("OPEN");
    }
  }

  private transition(to: CircuitStateName): void {
    const from = this._state;
    if (from === to) return;
    this._state = to;
    try {
      this.onStateChange?.({ name: this.name, from, to });
    } catch {
      // a listener must never break the call path
    }
  }
}

export function createCircuitBreaker(options?: CircuitBreakerOptions): CircuitBreaker {
  return new CircuitBreaker(options);
}
