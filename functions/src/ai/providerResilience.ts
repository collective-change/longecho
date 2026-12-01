/**
 * Circuit breakers around external AI provider calls.
 *
 * Only genuine provider outages (timeouts, connection errors, 5xx, rate limits - reported as
 * ProviderReplyError reason "unavailable") count as failures. A bad API key, a refusal or an
 * invalid reply says nothing about the provider's health.
 *
 * While a circuit is open the call is NOT sent. The deterministic fallback is an immediate,
 * typed ProviderReplyError with reason "degraded" so the callers' existing error mapping
 * (HttpsError failed-precondition, details.reason) tells the browser the AI is degraded.
 */

import * as logger from "firebase-functions/logger";
import { CircuitBreaker, CircuitMetrics, CircuitOpenError } from "../utils/circuitBreaker";
import { ProviderReplyError } from "./providers";

export const AI_FAILURE_THRESHOLD = 5;
export const AI_COOLDOWN_MS = 30_000;

const breakers = new Map<string, CircuitBreaker>();

export function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return "invalid";
  }
}

export function getProviderBreaker(key: string, now?: () => number): CircuitBreaker {
  let b = breakers.get(key);
  if (!b) {
    b = new CircuitBreaker({
      name: `ai:${key}`,
      failureThreshold: AI_FAILURE_THRESHOLD,
      cooldownMs: AI_COOLDOWN_MS,
      ...(now ? { now } : {}),
      isFailure: (err) => err instanceof ProviderReplyError && err.reason === "unavailable",
      onStateChange: ({ name, from, to }) => logger.warn("AI provider circuit changed state", { name, from, to })
    });
    breakers.set(key, b);
  }
  return b;
}

export async function guardProvider<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return getProviderBreaker(key).exec(fn, (err) => {
    if (err instanceof CircuitOpenError) {
      throw new ProviderReplyError(
        "The AI provider is temporarily degraded. Please try again in a minute.",
        "degraded"
      );
    }
    throw err;
  }) as Promise<T>;
}

/** Snapshot for diagnostics / monitoring. */
export function getAiCircuitMetrics(): CircuitMetrics[] {
  return [...breakers.values()].map((b) => b.getMetrics());
}

export function resetAiCircuits(): void {
  breakers.clear();
}