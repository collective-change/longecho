/**
 * Daily Fixer API Exchange Rate Cache & Conservative Currency Margin Buffer (todo562).
 *
 * Addresses systemic FX compute-loss risk across TWD, USD, and EUR by:
 *  1. Caching Fixer API exchange rates daily in `adHocDocs/exchangeRates` + in-memory L1
 *     with single-flight refresh deduplication and monotonic timestamp writes.
 *  2. Enforcing a deterministic cache state machine:
 *       EMPTY -> FRESH -> STALE -> EXPIRED -> FALLBACK
 *     Refuses corrupted/poisoned payloads (zero, negative, NaN, missing core currencies).
 *  3. Applying an asymmetric conservative FX margin buffer:
 *     - `revenue_to_usd`: haircuts non-USD revenue (`spotRate * (1 - buffer)`), never inflating MRR.
 *     - `cost_from_usd`: marks up non-USD cost (`spotRate * (1 + buffer)`), never under-reserving.
 *     - Buffer escalates monotonically as cache degrades (`FRESH` 5% <= `STALE` 10% <= `FALLBACK` 15%).
 *     - Unknown currencies fail closed to 0 USD on revenue conversion.
 */

import { Firestore, getFirestore } from "firebase-admin/firestore";
import { CircuitBreaker, CircuitOpenError } from "../utils/circuitBreaker";
import { FlagContext, isFeatureEnabled } from "../utils/featureFlags";
import { logger } from "../utils/logger";
import { fetchWithRetry } from "../retry";

export const FX_CACHE_SCHEMA_VERSION = 1;
export const FX_MARGIN_GUARD_FLAG = "fxMarginGuard";
export const EXCHANGE_RATES_COLLECTION = "adHocDocs";
export const EXCHANGE_RATES_DOC_ID = "exchangeRates";
export const CORE_BILLING_CURRENCIES = ["USD", "EUR", "TWD"] as const;
export const ZERO_DECIMAL_CURRENCIES = new Set(["JPY", "KRW", "VND", "CLP", "ISK", "UGX"]);

export const FX_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const FX_CACHE_MAX_STALE_MS = 72 * 60 * 60 * 1000;
export const FX_FETCH_TIMEOUT_MS = 15_000;

export const DEFAULT_FX_MARGIN_BUFFER_FRESH = 0.05;
export const DEFAULT_FX_MARGIN_BUFFER_STALE = 0.10;
export const DEFAULT_FX_MARGIN_BUFFER_FALLBACK = 0.15;

export const STATIC_FALLBACK_RATES: Readonly<Record<string, number>> = {
  EUR: 1,
  USD: 1.08,
  TWD: 35.0,
  GBP: 0.85,
  JPY: 165.0,
  SGD: 1.45,
  HKD: 8.45,
  CAD: 1.50,
  AUD: 1.65
};

export type ExchangeRateCacheState = "EMPTY" | "FRESH" | "STALE" | "EXPIRED" | "FALLBACK";
export type ActiveExchangeRateState = Exclude<ExchangeRateCacheState, "EMPTY" | "EXPIRED">;
export type ConversionDirection = "revenue_to_usd" | "cost_from_usd" | "spot";

export interface FixerRatesPayload {
  success: boolean;
  base?: string;
  date?: string;
  timestamp?: number;
  rates?: Record<string, number>;
  error?: unknown;
}

export interface CachedExchangeRatesDoc extends FixerRatesPayload {
  schemaVersion: number;
  base: string;
  date: string;
  cacheDate: string;
  fetchedAtMs: number;
  rates: Record<string, number>;
  source: "fixer" | "fallback";
}

export interface ResolvedExchangeRates {
  state: ActiveExchangeRateState;
  base: string;
  cacheDate: string;
  fetchedAtMs: number;
  rates: Record<string, number>;
  marginBufferPct: number;
  source: "fixer" | "fallback";
  ageMs: number;
}

export interface MarginBufferSchedule {
  fresh: number;
  stale: number;
  fallback: number;
}

export type CurrencyConversionErrorCode =
  | "invalid_amount"
  | "unsupported_currency"
  | "invalid_rate";

export class CurrencyConversionError extends Error {
  constructor(
    message: string,
    public readonly code: CurrencyConversionErrorCode
  ) {
    super(message);
    this.name = "CurrencyConversionError";
  }
}

export interface CurrencyConversionResult {
  amount: number;
  fromCurrency: string;
  toCurrency: string;
  spotRate: number;
  effectiveRate: number;
  marginBufferPct: number;
  spotAmount: number;
  convertedAmount: number;
  direction: ConversionDirection;
  fxState: ActiveExchangeRateState;
  hedged: boolean;
  unsupportedCurrency?: boolean;
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** Returns UTC calendar date key (`YYYY-MM-DD`) for the given timestamp. */
export function getUtcDateKey(ms: number = Date.now()): string {
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  return new Date(safeMs).toISOString().slice(0, 10);
}

/**
 * Resolves the FX margin buffer schedule from env (`FX_MARGIN_BUFFER_PCT`),
 * preserving the monotonicity invariant `0 <= fresh <= stale <= fallback <= 0.50`.
 */
export function resolveMarginBuffers(env: NodeJS.ProcessEnv = process.env): MarginBufferSchedule {
  let fresh = DEFAULT_FX_MARGIN_BUFFER_FRESH;
  const raw = env.FX_MARGIN_BUFFER_PCT;
  if (raw !== undefined && raw !== "") {
    const parsed = Number.parseFloat(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      fresh = Math.min(0.5, parsed);
    }
  }
  const stale = Math.min(0.5, Math.max(fresh + 0.05, DEFAULT_FX_MARGIN_BUFFER_STALE));
  const fallback = Math.min(0.5, Math.max(stale + 0.05, DEFAULT_FX_MARGIN_BUFFER_FALLBACK));
  return {
    fresh: round6(fresh),
    stale: round6(stale),
    fallback: round6(fallback)
  };
}

export interface RatesValidationResult {
  valid: boolean;
  reason?: string;
  base?: string;
  rates?: Record<string, number>;
}

/**
 * Validates a Fixer API response payload. Rejects non-positive, NaN, infinite,
 * or empty rate maps and optionally enforces core currency presence and bounds.
 */
export function validateFixerRates(
  payload: FixerRatesPayload | null | undefined,
  options: { requireCoreCurrencies?: boolean } = {}
): RatesValidationResult {
  if (!payload || typeof payload !== "object") {
    return { valid: false, reason: "empty-payload" };
  }
  if (payload.success !== true) {
    return { valid: false, reason: "fixer-success-false" };
  }
  if (!payload.rates || typeof payload.rates !== "object" || Array.isArray(payload.rates)) {
    return { valid: false, reason: "missing-rates-map" };
  }

  const base =
    typeof payload.base === "string" && payload.base.trim().length > 0
      ? payload.base.trim().toUpperCase()
      : "EUR";

  const normalized: Record<string, number> = {};
  for (const [rawCode, rawRate] of Object.entries(payload.rates)) {
    const code = rawCode.trim().toUpperCase();
    if (!code) continue;
    if (typeof rawRate !== "number" || !Number.isFinite(rawRate) || rawRate <= 0) {
      return { valid: false, reason: `invalid-rate:${code}` };
    }
    normalized[code] = rawRate;
  }

  if (Object.keys(normalized).length === 0) {
    return { valid: false, reason: "empty-rates-map" };
  }

  if (normalized[base] === undefined) {
    normalized[base] = 1;
  }

  if (options.requireCoreCurrencies !== false) {
    for (const code of CORE_BILLING_CURRENCIES) {
      if (typeof normalized[code] !== "number" || !Number.isFinite(normalized[code]) || normalized[code] <= 0) {
        return { valid: false, reason: `missing-core-currency:${code}` };
      }
    }

    // Sanity bounds relative to EUR-based cross rates to reject poisoned feeds
    const eurRate = normalized.EUR;
    const usdPerEur = normalized.USD / eurRate;
    const twdPerEur = normalized.TWD / eurRate;
    if (usdPerEur < 0.1 || usdPerEur > 10) {
      return { valid: false, reason: "out-of-bounds-rate:USD" };
    }
    if (twdPerEur < 5 || twdPerEur > 200) {
      return { valid: false, reason: "out-of-bounds-rate:TWD" };
    }
  }

  return { valid: true, base, rates: normalized };
}

/**
 * Expand/contract reader adapting both v0 legacy `adHocDocs/exchangeRates` docs
 * (without `schemaVersion`/`fetchedAtMs`/`cacheDate`) and v1 docs.
 */
export function adaptCachedExchangeRatesDoc(
  raw: CachedExchangeRatesDoc | Record<string, unknown> | null | undefined,
  fallbackNowMs?: number
): CachedExchangeRatesDoc | null {
  if (!raw || typeof raw !== "object") return null;

  const payload: FixerRatesPayload = {
    success: raw.success === true,
    base: typeof raw.base === "string" ? raw.base : undefined,
    date: typeof raw.date === "string" ? raw.date : undefined,
    timestamp: typeof raw.timestamp === "number" ? raw.timestamp : undefined,
    rates:
      raw.rates && typeof raw.rates === "object" && !Array.isArray(raw.rates)
        ? (raw.rates as Record<string, number>)
        : undefined
  };

  const validation = validateFixerRates(payload, { requireCoreCurrencies: true });
  if (!validation.valid || !validation.rates || !validation.base) {
    return null;
  }

  let fetchedAtMs: number | null = null;
  if (typeof raw.fetchedAtMs === "number" && Number.isFinite(raw.fetchedAtMs) && raw.fetchedAtMs > 0) {
    fetchedAtMs = raw.fetchedAtMs;
  } else if (typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp) && raw.timestamp > 0) {
    fetchedAtMs = raw.timestamp * 1000;
  } else if (typeof raw.cacheDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.cacheDate)) {
    const parsed = Date.parse(`${raw.cacheDate}T00:00:00Z`);
    if (Number.isFinite(parsed)) fetchedAtMs = parsed;
  } else if (typeof raw.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.date)) {
    const parsed = Date.parse(`${raw.date}T00:00:00Z`);
    if (Number.isFinite(parsed)) fetchedAtMs = parsed;
  }

  if (fetchedAtMs === null) {
    if (typeof fallbackNowMs === "number" && Number.isFinite(fallbackNowMs)) {
      fetchedAtMs = fallbackNowMs;
    } else {
      return null;
    }
  }

  const cacheDate =
    typeof raw.cacheDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.cacheDate)
      ? raw.cacheDate
      : getUtcDateKey(fetchedAtMs);
  const date =
    typeof raw.date === "string" && raw.date.trim().length > 0 ? raw.date.trim() : cacheDate;
  const source: "fixer" | "fallback" = raw.source === "fallback" ? "fallback" : "fixer";
  const schemaVersion =
    typeof raw.schemaVersion === "number" && Number.isInteger(raw.schemaVersion) && raw.schemaVersion > 0
      ? raw.schemaVersion
      : FX_CACHE_SCHEMA_VERSION;

  return {
    schemaVersion,
    success: true,
    base: validation.base,
    date,
    cacheDate,
    fetchedAtMs,
    ...(typeof payload.timestamp === "number" ? { timestamp: payload.timestamp } : {}),
    rates: validation.rates,
    source
  };
}

/** Stamps a validated Fixer payload into a v1 cached document while keeping v0 fields intact. */
export function buildCachedExchangeRatesDoc(
  payload: FixerRatesPayload,
  nowMs: number = Date.now()
): CachedExchangeRatesDoc {
  const validation = validateFixerRates(payload, { requireCoreCurrencies: false });
  if (!validation.valid || !validation.rates || !validation.base) {
    throw new CurrencyConversionError(
      `Invalid exchange rates payload (${validation.reason || "unknown"})`,
      "invalid_rate"
    );
  }
  const cacheDate = getUtcDateKey(nowMs);
  const date =
    typeof payload.date === "string" && payload.date.trim().length > 0 ? payload.date.trim() : cacheDate;

  return {
    schemaVersion: FX_CACHE_SCHEMA_VERSION,
    success: true,
    base: validation.base,
    date,
    cacheDate,
    fetchedAtMs: nowMs,
    ...(typeof payload.timestamp === "number" ? { timestamp: payload.timestamp } : {}),
    rates: validation.rates,
    source: "fixer"
  };
}

/** Classifies a cached exchange-rate document against `nowMs`, UTC day key, and TTL/max-stale windows. */
export function classifyCacheState(
  doc: CachedExchangeRatesDoc | null,
  nowMs: number,
  options: { ttlMs?: number; maxStaleMs?: number } = {}
): ExchangeRateCacheState {
  if (!doc) return "EMPTY";
  const check = validateFixerRates(doc, { requireCoreCurrencies: true });
  if (!check.valid) return "EMPTY";

  const ttlMs = options.ttlMs ?? FX_CACHE_TTL_MS;
  const maxStaleMs = options.maxStaleMs ?? FX_CACHE_MAX_STALE_MS;
  const ageMs = Math.max(0, nowMs - doc.fetchedAtMs);

  if (doc.cacheDate === getUtcDateKey(nowMs) && ageMs <= ttlMs) {
    return "FRESH";
  }
  if (ageMs <= maxStaleMs) {
    return "STALE";
  }
  return "EXPIRED";
}

/** Returns static conservative fallback rates with the fallback margin buffer. */
export function buildFallbackExchangeRates(
  nowMs: number = Date.now(),
  buffers: MarginBufferSchedule = resolveMarginBuffers()
): ResolvedExchangeRates {
  return {
    state: "FALLBACK",
    base: "EUR",
    cacheDate: getUtcDateKey(nowMs),
    fetchedAtMs: nowMs,
    rates: { ...STATIC_FALLBACK_RATES },
    marginBufferPct: buffers.fallback,
    source: "fallback",
    ageMs: 0
  };
}

function toResolvedRates(
  doc: CachedExchangeRatesDoc,
  state: "FRESH" | "STALE",
  nowMs: number,
  buffers: MarginBufferSchedule
): ResolvedExchangeRates {
  return {
    state,
    base: doc.base,
    cacheDate: doc.cacheDate,
    fetchedAtMs: doc.fetchedAtMs,
    rates: { ...doc.rates },
    marginBufferPct: state === "FRESH" ? buffers.fresh : buffers.stale,
    source: doc.source,
    ageMs: Math.max(0, nowMs - doc.fetchedAtMs)
  };
}

/**
 * Pure synchronous resolver from a raw Firestore document (e.g., inside MRR calculation).
 * Returns `FRESH`, `STALE`, or `FALLBACK` when missing/corrupted/expired.
 */
export function resolveRatesFromCachedDoc(
  rawDoc: CachedExchangeRatesDoc | Record<string, unknown> | null | undefined,
  nowMs: number = Date.now(),
  options: { ttlMs?: number; maxStaleMs?: number; env?: NodeJS.ProcessEnv } = {}
): ResolvedExchangeRates {
  const buffers = resolveMarginBuffers(options.env);
  const adapted = adaptCachedExchangeRatesDoc(rawDoc);
  const state = classifyCacheState(adapted, nowMs, options);

  if (adapted && (state === "FRESH" || state === "STALE")) {
    return toResolvedRates(adapted, state, nowMs, buffers);
  }
  return buildFallbackExchangeRates(nowMs, buffers);
}

/**
 * Normalizes a stored billing amount to major currency units.
 * For zero-decimal currencies (JPY, KRW, ...), minor === major.
 * For 2-decimal currencies (USD, EUR, TWD), v2 webhook amounts are always minor units (cents);
 * legacy docs without `isMinorUnits` retain the `>= 1000` heuristic for backwards compatibility.
 */
export function normalizeMinorUnits(
  rawAmount: number,
  currency: string,
  options: { isMinorUnits?: boolean } = {}
): number {
  if (!Number.isFinite(rawAmount) || rawAmount <= 0) return 0;
  const code = (currency || "USD").trim().toUpperCase() || "USD";
  if (ZERO_DECIMAL_CURRENCIES.has(code)) {
    return rawAmount;
  }
  if (options.isMinorUnits === true) {
    return rawAmount / 100;
  }
  if (options.isMinorUnits === false) {
    return rawAmount;
  }
  return rawAmount >= 1000 ? rawAmount / 100 : rawAmount;
}

/**
 * Converts `amount` from `fromCurrency` to `toCurrency` using Fixer cross-rates
 * (`toRate / fromRate`) and applies the asymmetric conservative margin buffer:
 *  - `revenue_to_usd`: haircuts converted revenue (`spotRate * (1 - buffer)`), failing closed to 0 on unknown currencies.
 *  - `cost_from_usd`: marks up converted cost (`spotRate * (1 + buffer)`), throwing on unknown currencies.
 *  - `spot`: unbuffered cross-rate conversion.
 */
export function convertCurrencyWithBuffer(params: {
  amount: number;
  fromCurrency: string;
  toCurrency: string;
  snapshot: ResolvedExchangeRates;
  direction: ConversionDirection;
  flagContext?: FlagContext;
}): CurrencyConversionResult {
  const { amount, snapshot, direction } = params;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {
    throw new CurrencyConversionError(`Invalid conversion amount: ${String(amount)}`, "invalid_amount");
  }

  const fromCurrency = (params.fromCurrency || "").trim().toUpperCase();
  const toCurrency = (params.toCurrency || "").trim().toUpperCase();

  if (!fromCurrency || !toCurrency) {
    if (direction === "revenue_to_usd") {
      logger.warn("Missing currency code during revenue conversion; failing closed to 0", {
        action: "fxConversion",
        fromCurrency,
        toCurrency
      });
      return {
        amount,
        fromCurrency,
        toCurrency,
        spotRate: 0,
        effectiveRate: 0,
        marginBufferPct: snapshot.marginBufferPct,
        spotAmount: 0,
        convertedAmount: 0,
        direction,
        fxState: snapshot.state,
        hedged: true,
        unsupportedCurrency: true
      };
    }
    throw new CurrencyConversionError("Currency code is required", "unsupported_currency");
  }

  if (fromCurrency === toCurrency) {
    const roundedAmount = round6(amount);
    return {
      amount,
      fromCurrency,
      toCurrency,
      spotRate: 1,
      effectiveRate: 1,
      marginBufferPct: 0,
      spotAmount: roundedAmount,
      convertedAmount: roundedAmount,
      direction,
      fxState: snapshot.state,
      hedged: false
    };
  }

  const fromRate = snapshot.rates[fromCurrency];
  const toRate = snapshot.rates[toCurrency];
  if (
    typeof fromRate !== "number" ||
    !Number.isFinite(fromRate) ||
    fromRate <= 0 ||
    typeof toRate !== "number" ||
    !Number.isFinite(toRate) ||
    toRate <= 0
  ) {
    if (direction === "revenue_to_usd") {
      logger.warn("Unsupported currency in FX snapshot; failing closed to 0 USD revenue", {
        action: "fxConversion",
        fromCurrency,
        toCurrency,
        fxState: snapshot.state
      });
      return {
        amount,
        fromCurrency,
        toCurrency,
        spotRate: 0,
        effectiveRate: 0,
        marginBufferPct: snapshot.marginBufferPct,
        spotAmount: 0,
        convertedAmount: 0,
        direction,
        fxState: snapshot.state,
        hedged: true,
        unsupportedCurrency: true
      };
    }
    throw new CurrencyConversionError(
      `Unsupported currency pair: ${fromCurrency} -> ${toCurrency}`,
      "unsupported_currency"
    );
  }

  const spotRate = toRate / fromRate;
  const guardEnabled = isFeatureEnabled(FX_MARGIN_GUARD_FLAG, params.flagContext, true);
  const buffer = direction === "spot" || !guardEnabled ? 0 : Math.min(0.5, Math.max(0, snapshot.marginBufferPct));

  let effectiveRate = spotRate;
  if (direction === "revenue_to_usd") {
    effectiveRate = spotRate * (1 - buffer);
  } else if (direction === "cost_from_usd") {
    effectiveRate = spotRate * (1 + buffer);
  }

  const spotAmount = round6(amount * spotRate);
  const convertedAmount = round6(amount * effectiveRate);

  return {
    amount,
    fromCurrency,
    toCurrency,
    spotRate: round6(spotRate),
    effectiveRate: round6(effectiveRate),
    marginBufferPct: buffer,
    spotAmount,
    convertedAmount,
    direction,
    fxState: snapshot.state,
    hedged: buffer > 0
  };
}

/** Persistence port for cached exchange-rate snapshots. */
export interface ExchangeRateStore {
  read(): Promise<CachedExchangeRatesDoc | null>;
  write(doc: CachedExchangeRatesDoc): Promise<{ written: boolean; reason?: string }>;
}

/** Firestore persistence port backed by `adHocDocs/exchangeRates` with monotonic `fetchedAtMs` guard. */
export function firestoreExchangeRateStore(
  dbFactory: () => Firestore = getFirestore
): ExchangeRateStore {
  return {
    async read() {
      const db = dbFactory();
      if (typeof db.collection !== "function") return null;
      const snap = await db.collection(EXCHANGE_RATES_COLLECTION).doc(EXCHANGE_RATES_DOC_ID).get();
      if (!snap || !snap.exists) return null;
      const data = typeof snap.data === "function" ? snap.data() : undefined;
      return adaptCachedExchangeRatesDoc(data as Record<string, unknown> | undefined);
    },

    async write(doc) {
      const db = dbFactory();
      const ref = db.collection(EXCHANGE_RATES_COLLECTION).doc(EXCHANGE_RATES_DOC_ID);
      if (typeof db.runTransaction !== "function") {
        await ref.set(doc);
        return { written: true };
      }

      return db.runTransaction(async (tx) => {
        const existingSnap = await tx.get(ref);
        if (existingSnap && existingSnap.exists) {
          const existingData =
            typeof existingSnap.data === "function"
              ? (existingSnap.data() as Record<string, unknown> | undefined)
              : undefined;
          const existingFetchedAt =
            typeof existingData?.fetchedAtMs === "number" ? existingData.fetchedAtMs : 0;
          if (existingFetchedAt > doc.fetchedAtMs) {
            return { written: false, reason: "stale-write-rejected" };
          }
        }
        tx.set(ref, doc);
        return { written: true };
      });
    }
  };
}

/** In-memory exchange-rate store for isolated unit tests. */
export function inMemoryExchangeRateStore(initial: CachedExchangeRatesDoc | null = null): ExchangeRateStore {
  let stored: CachedExchangeRatesDoc | null = initial ? { ...initial, rates: { ...initial.rates } } : null;
  return {
    async read() {
      return stored ? { ...stored, rates: { ...stored.rates } } : null;
    },
    async write(doc) {
      if (stored && stored.fetchedAtMs > doc.fetchedAtMs) {
        return { written: false, reason: "stale-write-rejected" };
      }
      stored = { ...doc, rates: { ...doc.rates } };
      return { written: true };
    }
  };
}

export interface FetchFixerOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/** Fetches latest rates from Fixer API using adaptive retry with full jitter. */
export async function fetchFixerLatest(
  accessKey: string,
  options: FetchFixerOptions = {}
): Promise<FixerRatesPayload> {
  // fixer.io's free plan only serves plain http.
  const url = `http://data.fixer.io/api/latest?access_key=${encodeURIComponent(accessKey)}&format=1`;
  const response = await fetchWithRetry(
    url,
    options.signal ? { signal: options.signal } : undefined,
    {
      fetchImpl: options.fetchImpl,
      maxAttempts: options.maxAttempts,
      baseDelayMs: options.baseDelayMs,
      maxDelayMs: options.maxDelayMs,
      sleep: options.sleep,
      random: options.random
    }
  );
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return (await response.json()) as FixerRatesPayload;
}

export interface DailyExchangeRateCacheOptions {
  store?: ExchangeRateStore;
  fetchRates?: (accessKey: string, signal?: AbortSignal) => Promise<FixerRatesPayload>;
  breaker?: CircuitBreaker;
  now?: () => number;
  ttlMs?: number;
  maxStaleMs?: number;
  env?: NodeJS.ProcessEnv;
}

/**
 * Two-tier (in-memory L1 + Firestore L2) daily Fixer API exchange-rate cache
 * with single-flight refresh deduplication and circuit-breaker fallback.
 */
export class DailyExchangeRateCache {
  private readonly store: ExchangeRateStore;
  private readonly fetchRates: (accessKey: string, signal?: AbortSignal) => Promise<FixerRatesPayload>;
  private readonly breaker: CircuitBreaker;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxStaleMs: number;
  private readonly env: NodeJS.ProcessEnv;

  private memoryDoc: CachedExchangeRatesDoc | null = null;
  private inFlightRefresh: Promise<ResolvedExchangeRates> | null = null;

  constructor(options: DailyExchangeRateCacheOptions = {}) {
    this.store = options.store ?? firestoreExchangeRateStore();
    this.fetchRates = options.fetchRates ?? ((key, signal) => fetchFixerLatest(key, { signal }));
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? FX_CACHE_TTL_MS;
    this.maxStaleMs = options.maxStaleMs ?? FX_CACHE_MAX_STALE_MS;
    this.env = options.env ?? process.env;
    this.breaker =
      options.breaker ??
      new CircuitBreaker({
        name: "billing:exchangeRates",
        failureThreshold: 3,
        cooldownMs: 6 * 60 * 60 * 1000,
        timeoutMs: FX_FETCH_TIMEOUT_MS,
        now: this.now,
        onStateChange: ({ name, from, to }) =>
          logger.warn("FX cache circuit changed state", { action: "fxCacheCircuit", name, from, to })
      });
  }

  /** Updates the in-memory L1 cache directly (used after scheduled writes). */
  prime(doc: CachedExchangeRatesDoc): void {
    const check = validateFixerRates(doc, { requireCoreCurrencies: true });
    if (check.valid) {
      this.memoryDoc = { ...doc, rates: { ...doc.rates } };
    }
  }

  /** Clears the in-memory L1 cache (for tests or forced reload). */
  clearMemoryCache(): void {
    this.memoryDoc = null;
  }

  async getRates(options: { accessKey?: string; forceRefresh?: boolean } = {}): Promise<ResolvedExchangeRates> {
    const nowMs = this.now();
    const buffers = resolveMarginBuffers(this.env);

    // 1. L1 in-memory fast path
    if (!options.forceRefresh && this.memoryDoc) {
      const memState = classifyCacheState(this.memoryDoc, nowMs, {
        ttlMs: this.ttlMs,
        maxStaleMs: this.maxStaleMs
      });
      if (memState === "FRESH") {
        return toResolvedRates(this.memoryDoc, "FRESH", nowMs, buffers);
      }
    }

    // 2. L2 store read path
    let storedDoc: CachedExchangeRatesDoc | null = null;
    try {
      storedDoc = await this.store.read();
    } catch (err) {
      logger.warn("Failed to read cached FX rates from store", { action: "fxCacheRead" }, err);
    }

    if (storedDoc) {
      this.memoryDoc = storedDoc;
      if (!options.forceRefresh) {
        const storedState = classifyCacheState(storedDoc, nowMs, {
          ttlMs: this.ttlMs,
          maxStaleMs: this.maxStaleMs
        });
        if (storedState === "FRESH") {
          return toResolvedRates(storedDoc, "FRESH", nowMs, buffers);
        }
      }
    }

    // 3. Single-flight deduplicated refresh
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    const fallbackCandidate = storedDoc ?? this.memoryDoc;
    const accessKey = options.accessKey ?? this.env.FIXER_IO_ACCESS_KEY;

    const refreshPromise = this.performRefresh(accessKey, fallbackCandidate, buffers).finally(() => {
      this.inFlightRefresh = null;
    });
    this.inFlightRefresh = refreshPromise;
    return refreshPromise;
  }

  private async performRefresh(
    accessKey: string | undefined,
    fallbackDoc: CachedExchangeRatesDoc | null,
    buffers: MarginBufferSchedule
  ): Promise<ResolvedExchangeRates> {
    const nowMs = this.now();

    const degradeGracefully = (reason: string): ResolvedExchangeRates => {
      const fallbackState = classifyCacheState(fallbackDoc, nowMs, {
        ttlMs: this.ttlMs,
        maxStaleMs: this.maxStaleMs
      });
      if (fallbackDoc && fallbackState === "STALE") {
        logger.warn("FX refresh degraded; serving STALE cached rates with elevated buffer", {
          action: "fxCacheFallback",
          reason,
          cacheDate: fallbackDoc.cacheDate,
          marginBufferPct: buffers.stale
        });
        return toResolvedRates(fallbackDoc, "STALE", nowMs, buffers);
      }
      logger.warn("FX refresh degraded; serving static FALLBACK rates with conservative buffer", {
        action: "fxCacheFallback",
        reason,
        previousState: fallbackState,
        marginBufferPct: buffers.fallback
      });
      return buildFallbackExchangeRates(nowMs, buffers);
    };

    if (!accessKey) {
      return degradeGracefully("missing-access-key");
    }

    return this.breaker.exec(
      async (signal) => {
        const payload = await this.fetchRates(accessKey, signal);
        const validation = validateFixerRates(payload, { requireCoreCurrencies: true });
        if (!validation.valid) {
          throw new CurrencyConversionError(
            `Fixer returned invalid rates (${validation.reason || "unknown"})`,
            "invalid_rate"
          );
        }

        const refreshTimeMs = this.now();
        const doc = buildCachedExchangeRatesDoc(payload, refreshTimeMs);
        const writeOutcome = await this.store.write(doc);
        if (!writeOutcome.written) {
          // A newer concurrent snapshot won the monotonic write race; re-read it.
          const latest = await this.store.read();
          if (latest) {
            this.memoryDoc = latest;
            const latestState = classifyCacheState(latest, refreshTimeMs, {
              ttlMs: this.ttlMs,
              maxStaleMs: this.maxStaleMs
            });
            if (latestState === "FRESH" || latestState === "STALE") {
              return toResolvedRates(latest, latestState, refreshTimeMs, buffers);
            }
          }
        }

        this.memoryDoc = doc;
        logger.info("Refreshed daily Fixer FX rate cache", {
          action: "fxCacheRefresh",
          cacheDate: doc.cacheDate,
          base: doc.base,
          usdRate: doc.rates.USD,
          twdRate: doc.rates.TWD,
          marginBufferPct: buffers.fresh
        });
        return toResolvedRates(doc, "FRESH", refreshTimeMs, buffers);
      },
      (err) => {
        const reason = err instanceof CircuitOpenError ? "circuit-open" : err.message;
        return degradeGracefully(reason);
      }
    );
  }
}

export const defaultExchangeRateCache = new DailyExchangeRateCache();

/** Convenience helper resolving daily FX rates from the shared singleton cache. */
export async function getDailyExchangeRates(options?: {
  accessKey?: string;
  forceRefresh?: boolean;
}): Promise<ResolvedExchangeRates> {
  return defaultExchangeRateCache.getRates(options);
}
