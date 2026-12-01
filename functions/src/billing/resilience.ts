/**
 * Resilience wrapper for outbound billing provider API calls:
 * timeout + adaptive retry with full jitter + per-provider circuit breaker.
 *
 * Only genuine provider outages (network failures, timeouts, 408/425/429/5xx,
 * reported as BillingProviderError code "unavailable") trip the breaker.
 * Non-retryable 4xx errors ("api_error") do not indicate an outage.
 */

import { CircuitBreaker, CircuitMetrics, CircuitOpenError } from "../utils/circuitBreaker";
import { fetchWithRetry, isRetryableStatus } from "../retry";
import { logger } from "../utils/logger";
import { BillingProviderError, BillingProviderName } from "./types";

export const BILLING_FAILURE_THRESHOLD = 5;
export const BILLING_COOLDOWN_MS = 30_000;
export const BILLING_DEFAULT_TIMEOUT_MS = 10_000;

const breakers = new Map<string, CircuitBreaker>();

/** Returns or initializes the circuit breaker for a billing provider. */
export function getBillingBreaker(provider: BillingProviderName, now?: () => number): CircuitBreaker {
  let breaker = breakers.get(provider);
  if (!breaker) {
    breaker = new CircuitBreaker({
      name: `billing:${provider}`,
      failureThreshold: BILLING_FAILURE_THRESHOLD,
      cooldownMs: BILLING_COOLDOWN_MS,
      ...(now ? { now } : {}),
      isFailure: (err) => err instanceof BillingProviderError && err.code === "unavailable",
      onStateChange: ({ name, from, to }) =>
        logger.warn("Billing provider circuit changed state", { action: "billingCircuit", name, from, to })
    });
    breakers.set(provider, breaker);
  }
  return breaker;
}

/** Runs an operation through the provider's circuit breaker, mapping open circuits to "degraded". */
export async function guardBillingCall<T>(provider: BillingProviderName, fn: () => Promise<T>): Promise<T> {
  return getBillingBreaker(provider).exec(fn, (err) => {
    if (err instanceof CircuitOpenError) {
      throw new BillingProviderError(
        "Billing provider is temporarily unavailable. Please try again shortly.",
        "degraded"
      );
    }
    throw err;
  }) as Promise<T>;
}

export interface BillingFetchOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/**
 * Executes an outbound billing HTTP request with timeout, full-jitter retry,
 * and circuit-breaker protection. Throws "unavailable" on transport/timeout/5xx/429.
 */
export async function billingFetch(
  provider: BillingProviderName,
  url: string,
  init: RequestInit,
  options: BillingFetchOptions = {}
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? BILLING_DEFAULT_TIMEOUT_MS;
  const baseFetch = options.fetchImpl ?? fetch;
  const timedFetch: typeof fetch = (input, reqInit) =>
    baseFetch(input, {
      ...reqInit,
      signal: AbortSignal.timeout(timeoutMs)
    });
  return guardBillingCall(provider, async () => {
    let response: Response;
    try {
      response = await fetchWithRetry(url, init, {
        maxAttempts: options.maxAttempts ?? 3,
        baseDelayMs: options.baseDelayMs,
        maxDelayMs: options.maxDelayMs,
        fetchImpl: timedFetch,
        sleep: options.sleep,
        random: options.random,
        isRetryableError: () => true
      });
    } catch (err) {
      throw new BillingProviderError(
        `${provider} API request failed: ${(err as Error).message}`,
        "unavailable"
      );
    }

    if (!response.ok && isRetryableStatus(response.status)) {
      const errorText = await response.text().catch(() => "");
      throw new BillingProviderError(
        `${provider} API error: ${response.status}${errorText ? ` ${errorText}` : ""}`,
        "unavailable",
        response.status
      );
    }

    return response;
  });
}

/** Snapshot of billing circuit breaker metrics for diagnostics/tests. */
export function getBillingCircuitMetrics(): CircuitMetrics[] {
  return [...breakers.values()].map((b) => b.getMetrics());
}

/** Clears cached billing circuit breakers (for test isolation). */
export function resetBillingCircuits(): void {
  breakers.clear();
}
