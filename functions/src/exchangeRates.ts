import { onSchedule } from "firebase-functions/v2/scheduler";
import { defineSecret } from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import { getFirestore } from "firebase-admin/firestore";
import { CircuitBreaker, CircuitOpenError } from "./utils/circuitBreaker";
import { fetchWithRetry } from "./retry";

// Configuration (replaces the removed `functions.config()`):
//  - functions/.env: UPDATE_EXCHANGE_RATES_REGION, _SCHEDULE, _TIME_ZONE
//    (see .env.example)
//  - secret: firebase functions:secrets:set FIXER_IO_ACCESS_KEY
const fixerAccessKey = defineSecret("FIXER_IO_ACCESS_KEY");

interface FixerResponse {
  success: boolean;
  base?: string;
  date?: string;
  rates?: Record<string, number>;
  error?: unknown;
}

export const RATES_FETCH_TIMEOUT_MS = 15_000;

export const ratesBreaker = new CircuitBreaker({
  name: "exchangeRates",
  failureThreshold: 3,
  cooldownMs: 6 * 60 * 60 * 1000,
  timeoutMs: RATES_FETCH_TIMEOUT_MS,
  onStateChange: ({ name, from, to }) => logger.warn("Exchange rates circuit changed state", { name, from, to })
});

export const updateExchangeRates = onSchedule(
  {
    schedule: process.env.UPDATE_EXCHANGE_RATES_SCHEDULE ?? "every 24 hours",
    timeZone: process.env.UPDATE_EXCHANGE_RATES_TIME_ZONE ?? "Etc/UTC",
    region: process.env.UPDATE_EXCHANGE_RATES_REGION ?? "us-central1",
    secrets: [fixerAccessKey]
  },
  async () => {
    await refreshExchangeRates(fixerAccessKey.value());
  }
);

export interface RatesDeps {
  fetchRates: (accessKey: string, signal?: AbortSignal) => Promise<FixerResponse>;
  save: (rates: FixerResponse) => Promise<void>;
  breaker: CircuitBreaker;
}

/**
 * Refreshes the stored rates. On any failure (5xx, timeout, bad payload, open circuit) the
 * last-known rates already in adHocDocs/exchangeRates are deliberately left untouched and the
 * outcome is "stale", so currency conversion keeps working with cached values.
 */
export async function refreshExchangeRates(
  accessKey: string,
  deps: RatesDeps = { fetchRates: fetchFixer, save: saveExchangeRates, breaker: ratesBreaker }
): Promise<"fresh" | "stale"> {
  return deps.breaker.exec(
    async (signal) => {
      const data = await deps.fetchRates(accessKey, signal);
      if (!data.success || !data.rates) {
        throw new Error("Failed to retrieve exchange rates");
      }
      await deps.save(data);
      logger.info("Retrieved exchange rates");
      return "fresh" as const;
    },
    (err) => {
      const reason = err instanceof CircuitOpenError ? "circuit open" : err.message;
      logger.warn("Exchange rates unavailable; keeping last-known cached rates", { reason });
      return "stale" as const;
    }
  );
}

async function fetchFixer(accessKey: string, signal?: AbortSignal): Promise<FixerResponse> {
  // fixer.io's free plan only serves plain http.
  const url = `http://data.fixer.io/api/latest?access_key=${encodeURIComponent(
    accessKey
  )}&format=1`;
  const response = await fetchWithRetry(url, signal ? { signal } : undefined);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()) as FixerResponse;
}

async function saveExchangeRates(exchangeRates: FixerResponse) {
  if (!exchangeRates.rates) {
    logger.error("Missing exchangeRates.rates");
    return;
  }
  await getFirestore()
    .collection("adHocDocs")
    .doc("exchangeRates")
    .set(exchangeRates);
}
