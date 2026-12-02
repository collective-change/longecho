import { test } from "node:test";
import * as assert from "node:assert/strict";
import type { Firestore } from "firebase-admin/firestore";
import {
  adaptCachedExchangeRatesDoc,
  buildCachedExchangeRatesDoc,
  classifyCacheState,
  convertCurrencyWithBuffer,
  CurrencyConversionError,
  DailyExchangeRateCache,
  DEFAULT_FX_MARGIN_BUFFER_FALLBACK,
  DEFAULT_FX_MARGIN_BUFFER_FRESH,
  DEFAULT_FX_MARGIN_BUFFER_STALE,
  FX_CACHE_MAX_STALE_MS,
  FX_CACHE_SCHEMA_VERSION,
  FX_CACHE_TTL_MS,
  FX_MARGIN_GUARD_FLAG,
  FixerRatesPayload,
  getUtcDateKey,
  inMemoryExchangeRateStore,
  normalizeMinorUnits,
  resolveMarginBuffers,
  resolveRatesFromCachedDoc,
  validateFixerRates
} from "./exchangeRateCache";
import {
  classifyDailySpendState,
  computeDailySpendCap,
  createEmptyDailySpendLedger,
  DAILY_SPEND_CAP_FLAG,
  inMemoryDailySpendStore,
  planDailySpendRefund,
  planDailySpendReservation,
  planDailySpendSettlement,
  reconcileDailySpendLedger,
  refundDailySpend,
  reserveDailySpend,
  roundUsd,
  settleDailySpend
} from "./dailySpendCap";
import {
  computeCurrentMrr,
  computeMarginGuardCeiling,
  verifyAndConsumeAiCredit,
  withAiCreditProtection
} from "../ai/starterAllowance";
import { initFeatureFlags, resetFeatureFlags } from "../utils/featureFlags";
import { runWithContext } from "../utils/logger";
import { CircuitBreaker } from "../utils/circuitBreaker";

const SAMPLE_FIXER_RATES: FixerRatesPayload = {
  success: true,
  base: "EUR",
  date: "2026-12-02",
  rates: {
    EUR: 1,
    USD: 1.10,
    TWD: 35.20,
    GBP: 0.85,
    JPY: 165.0
  }
};

function utcMs(iso: string): number {
  return Date.parse(iso);
}

// ---------------------------------------------------------------------------
// 1. Daily Fixer Exchange Rate Cache FSM
// ---------------------------------------------------------------------------

test("FX cache FSM: EMPTY -> FRESH fetch, v1 schema stamping, and same-day cache hit", async () => {
  let clockMs = utcMs("2026-12-02T08:00:00Z");
  let fetchCalls = 0;
  let storeReads = 0;
  const baseStore = inMemoryExchangeRateStore();
  const countingStore = {
    async read() {
      storeReads++;
      return baseStore.read();
    },
    write: baseStore.write
  };

  const cache = new DailyExchangeRateCache({
    store: countingStore,
    now: () => clockMs,
    fetchRates: async () => {
      fetchCalls++;
      return SAMPLE_FIXER_RATES;
    }
  });

  // First read: EMPTY -> fetches Fixer once and writes v1 doc
  const first = await cache.getRates({ accessKey: "test-fixer-key" });
  assert.equal(first.state, "FRESH");
  assert.equal(first.source, "fixer");
  assert.equal(first.marginBufferPct, DEFAULT_FX_MARGIN_BUFFER_FRESH);
  assert.equal(first.rates.TWD, 35.20);
  assert.equal(fetchCalls, 1);
  assert.equal(storeReads, 1);

  // Verify persisted v1 schema preserves v0 fields
  const persisted = await baseStore.read();
  assert.ok(persisted);
  assert.equal(persisted.schemaVersion, FX_CACHE_SCHEMA_VERSION);
  assert.equal(persisted.success, true);
  assert.equal(persisted.base, "EUR");
  assert.equal(persisted.cacheDate, "2026-12-02");

  // Second read same UTC day: L1 FRESH hit (0 store reads, 0 Fixer API calls)
  clockMs += 2 * 60 * 60 * 1000;
  const second = await cache.getRates({ accessKey: "test-fixer-key" });
  assert.equal(second.state, "FRESH");
  assert.equal(fetchCalls, 1, "same-day hit must not call Fixer API again");
  assert.equal(storeReads, 1, "L1 memory hit must not even re-read Firestore");

  // New cache instance sharing L2 store also hits L2 without calling Fixer API
  const coldInstance = new DailyExchangeRateCache({
    store: countingStore,
    now: () => clockMs,
    fetchRates: async () => {
      fetchCalls++;
      return SAMPLE_FIXER_RATES;
    }
  });
  const third = await coldInstance.getRates({ accessKey: "test-fixer-key" });
  assert.equal(third.state, "FRESH");
  assert.equal(storeReads, 2);
  assert.equal(fetchCalls, 1, "L2 Firestore hit must suppress Fixer API call");
});

test("FX cache FSM: single-flight deduplication collapses concurrent cold fetches into 1 API call", async () => {
  const clockMs = utcMs("2026-12-02T09:00:00Z");
  let fetchCalls = 0;
  const cache = new DailyExchangeRateCache({
    store: inMemoryExchangeRateStore(),
    now: () => clockMs,
    fetchRates: async () => {
      fetchCalls++;
      await new Promise((r) => setTimeout(r, 15));
      return SAMPLE_FIXER_RATES;
    }
  });

  const results = await Promise.all([
    cache.getRates({ accessKey: "k" }),
    cache.getRates({ accessKey: "k" }),
    cache.getRates({ accessKey: "k" }),
    cache.getRates({ accessKey: "k" }),
    cache.getRates({ accessKey: "k" })
  ]);

  assert.equal(fetchCalls, 1, "5 concurrent callers must trigger strictly 1 Fixer API call");
  for (const r of results) {
    assert.equal(r.state, "FRESH");
    assert.equal(r.rates.USD, 1.10);
  }
});

test("FX cache FSM: UTC day rollover refreshes FRESH -> STALE -> FRESH, outage keeps STALE (10%), >72h triggers FALLBACK (15%)", async () => {
  let clockMs = utcMs("2026-12-02T22:00:00Z");
  let shouldFail = false;
  let fetchCalls = 0;
  const store = inMemoryExchangeRateStore();
  const breaker = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 60_000, now: () => clockMs });

  const cache = new DailyExchangeRateCache({
    store,
    breaker,
    now: () => clockMs,
    fetchRates: async () => {
      fetchCalls++;
      if (shouldFail) throw new Error("HTTP 503 Fixer down");
      return {
        ...SAMPLE_FIXER_RATES,
        date: getUtcDateKey(clockMs),
        rates: { EUR: 1, USD: 1.09, TWD: 35.5 }
      };
    }
  });

  const day1 = await cache.getRates({ accessKey: "k" });
  assert.equal(day1.state, "FRESH");
  assert.equal(day1.marginBufferPct, DEFAULT_FX_MARGIN_BUFFER_FRESH);
  assert.equal(fetchCalls, 1);

  // Advance across UTC midnight + outage -> classification before refresh is STALE, outage serves STALE (10%)
  clockMs = utcMs("2026-12-03T01:00:00Z");
  shouldFail = true;
  const storedAfterDay1 = await store.read();
  assert.equal(classifyCacheState(storedAfterDay1, clockMs), "STALE");

  const staleRes = await cache.getRates({ accessKey: "k" });
  assert.equal(staleRes.state, "STALE");
  assert.equal(staleRes.marginBufferPct, DEFAULT_FX_MARGIN_BUFFER_STALE);
  assert.equal(staleRes.rates.TWD, 35.5);

  // Second failure opens the circuit; third call still degrades cleanly to STALE without hitting fetchRates
  const staleRes2 = await cache.getRates({ accessKey: "k" });
  assert.equal(staleRes2.state, "STALE");
  assert.equal(breaker.state, "OPEN");
  const callsAtOpen = fetchCalls;
  const staleRes3 = await cache.getRates({ accessKey: "k" });
  assert.equal(staleRes3.state, "STALE");
  assert.equal(fetchCalls, callsAtOpen, "open circuit must short-circuit Fixer fetch");

  // Advance past maxStaleMs (72h) while circuit/outage persists -> EXPIRED -> FALLBACK (15%)
  clockMs += FX_CACHE_MAX_STALE_MS + 60_000;
  assert.equal(classifyCacheState(storedAfterDay1, clockMs), "EXPIRED");
  const fallbackRes = await cache.getRates({ accessKey: "k" });
  assert.equal(fallbackRes.state, "FALLBACK");
  assert.equal(fallbackRes.source, "fallback");
  assert.equal(fallbackRes.marginBufferPct, DEFAULT_FX_MARGIN_BUFFER_FALLBACK);

  // Recovery: Fixer comes back online after cooldown -> FRESH
  shouldFail = false;
  clockMs += 60_000;
  const recovered = await cache.getRates({ accessKey: "k" });
  assert.equal(recovered.state, "FRESH");
  assert.equal(recovered.marginBufferPct, DEFAULT_FX_MARGIN_BUFFER_FRESH);
});

test("FX cache FSM: monotonic write guard and poisoned payload rejection protect cached rates", async () => {
  const tNew = utcMs("2026-12-02T12:00:00Z");
  const tOld = utcMs("2026-12-02T10:00:00Z");
  const store = inMemoryExchangeRateStore();

  const newDoc = buildCachedExchangeRatesDoc(SAMPLE_FIXER_RATES, tNew);
  const oldDoc = buildCachedExchangeRatesDoc(
    { success: true, base: "EUR", date: "2026-12-02", rates: { EUR: 1, USD: 1.01, TWD: 31.0 } },
    tOld
  );

  assert.equal((await store.write(newDoc)).written, true);
  const staleWrite = await store.write(oldDoc);
  assert.equal(staleWrite.written, false);
  assert.equal(staleWrite.reason, "stale-write-rejected");
  assert.equal((await store.read())?.rates.USD, 1.10);

  // Poisoned payloads must fail validation and never overwrite good cache
  const badPayloads: FixerRatesPayload[] = [
    { success: false, rates: { EUR: 1, USD: 1.1, TWD: 35 } },
    { success: true, base: "EUR", rates: { EUR: 1, USD: 1.1 } }, // missing TWD
    { success: true, base: "EUR", rates: { EUR: 1, USD: 0, TWD: 35 } }, // zero rate
    { success: true, base: "EUR", rates: { EUR: 1, USD: -1.1, TWD: 35 } }, // negative rate
    { success: true, base: "EUR", rates: { EUR: 1, USD: Number.NaN, TWD: 35 } }, // NaN
    { success: true, base: "EUR", rates: { EUR: 1, USD: 1.1, TWD: 9999 } } // out-of-bounds TWD
  ];
  for (const bad of badPayloads) {
    assert.equal(validateFixerRates(bad, { requireCoreCurrencies: true }).valid, false);
  }

  const clockMs = tNew + FX_CACHE_TTL_MS + 1000;
  const cache = new DailyExchangeRateCache({
    store,
    now: () => clockMs,
    fetchRates: async () => badPayloads[2]
  });
  const res = await cache.getRates({ accessKey: "k" });
  assert.equal(res.state, "STALE");
  assert.equal(res.rates.USD, 1.10, "poisoned payload must leave good cached rates intact");
});

test("FX cache expand/contract: adapts legacy v0 adHocDocs/exchangeRates docs without schemaVersion", () => {
  const nowMs = utcMs("2026-12-02T12:00:00Z");
  const legacyV0 = {
    success: true,
    base: "EUR",
    date: "2026-12-02",
    rates: { EUR: 1, USD: 1.08, TWD: 34.8 }
  };
  const adapted = adaptCachedExchangeRatesDoc(legacyV0);
  assert.ok(adapted);
  assert.equal(adapted.schemaVersion, FX_CACHE_SCHEMA_VERSION);
  assert.equal(adapted.cacheDate, "2026-12-02");
  assert.equal(adapted.rates.TWD, 34.8);

  const resolved = resolveRatesFromCachedDoc(legacyV0, nowMs);
  assert.equal(resolved.state, "FRESH");
  assert.equal(resolved.marginBufferPct, DEFAULT_FX_MARGIN_BUFFER_FRESH);
});

// ---------------------------------------------------------------------------
// 2. Conservative Multi-Currency Margin Buffer Invariants
// ---------------------------------------------------------------------------

test("FX margin buffer: asymmetric direction, USD 1:1 exactness, monotonic degradation, and fail-closed unknown currency", () => {
  resetFeatureFlags();
  const baseTime = utcMs("2026-12-02T12:00:00Z");
  const freshSnap = resolveRatesFromCachedDoc(buildCachedExchangeRatesDoc(SAMPLE_FIXER_RATES, baseTime), baseTime);
  const staleSnap = resolveRatesFromCachedDoc(
    buildCachedExchangeRatesDoc(SAMPLE_FIXER_RATES, baseTime),
    baseTime + FX_CACHE_TTL_MS + 3600_000
  );
  const fallbackSnap = resolveRatesFromCachedDoc(null, baseTime);

  assert.equal(freshSnap.state, "FRESH");
  assert.equal(staleSnap.state, "STALE");
  assert.equal(fallbackSnap.state, "FALLBACK");

  // USD -> USD is always 1:1 with 0 buffer
  const usdSame = convertCurrencyWithBuffer({
    amount: 99,
    fromCurrency: "USD",
    toCurrency: "USD",
    snapshot: freshSnap,
    direction: "revenue_to_usd"
  });
  assert.equal(usdSame.convertedAmount, 99);
  assert.equal(usdSame.marginBufferPct, 0);
  assert.equal(usdSame.hedged, false);

  // TWD -> USD revenue conversion: hedged < spot, and monotonically tighter as FX degrades
  const revFresh = convertCurrencyWithBuffer({
    amount: 3200,
    fromCurrency: "TWD",
    toCurrency: "USD",
    snapshot: freshSnap,
    direction: "revenue_to_usd"
  });
  const revStale = convertCurrencyWithBuffer({
    amount: 3200,
    fromCurrency: "TWD",
    toCurrency: "USD",
    snapshot: staleSnap,
    direction: "revenue_to_usd"
  });
  const revFallback = convertCurrencyWithBuffer({
    amount: 3200,
    fromCurrency: "TWD",
    toCurrency: "USD",
    snapshot: fallbackSnap,
    direction: "revenue_to_usd"
  });

  // Spot: 3200 * (1.10 / 35.20) = 100 USD; FRESH 5% haircut -> 95 USD
  assert.equal(revFresh.spotAmount, 100);
  assert.equal(revFresh.convertedAmount, 95);
  assert.ok(revFresh.convertedAmount < revFresh.spotAmount);
  assert.ok(revFresh.convertedAmount > revStale.convertedAmount);
  assert.ok(revStale.convertedAmount > revFallback.convertedAmount);

  // EUR -> USD revenue conversion: spot 100 * 1.10 = 110 USD; FRESH 5% haircut -> 104.5 USD
  const eurRev = convertCurrencyWithBuffer({
    amount: 100,
    fromCurrency: "EUR",
    toCurrency: "USD",
    snapshot: freshSnap,
    direction: "revenue_to_usd"
  });
  assert.equal(eurRev.spotAmount, 110);
  assert.equal(eurRev.convertedAmount, 104.5);

  // USD -> TWD cost conversion: marks UP conservatively (convertedAmount > spotAmount)
  const costTwd = convertCurrencyWithBuffer({
    amount: 100,
    fromCurrency: "USD",
    toCurrency: "TWD",
    snapshot: freshSnap,
    direction: "cost_from_usd"
  });
  assert.equal(costTwd.spotAmount, 3200);
  assert.equal(costTwd.convertedAmount, 3360);
  assert.ok(costTwd.convertedAmount > costTwd.spotAmount);

  // Unknown currency fails closed to 0 on revenue_to_usd, throws on cost_from_usd
  const unknownRev = convertCurrencyWithBuffer({
    amount: 500,
    fromCurrency: "XYZ",
    toCurrency: "USD",
    snapshot: freshSnap,
    direction: "revenue_to_usd"
  });
  assert.equal(unknownRev.convertedAmount, 0);
  assert.equal(unknownRev.unsupportedCurrency, true);

  assert.throws(
    () =>
      convertCurrencyWithBuffer({
        amount: 500,
        fromCurrency: "USD",
        toCurrency: "XYZ",
        snapshot: freshSnap,
        direction: "cost_from_usd"
      }),
    (err: unknown) => err instanceof CurrencyConversionError && err.code === "unsupported_currency"
  );

  // Feature flag fxMarginGuard off disables buffer
  initFeatureFlags({ flags: { [FX_MARGIN_GUARD_FLAG]: { enabled: false } } });
  const unhedged = convertCurrencyWithBuffer({
    amount: 3200,
    fromCurrency: "TWD",
    toCurrency: "USD",
    snapshot: freshSnap,
    direction: "revenue_to_usd"
  });
  assert.equal(unhedged.convertedAmount, 100);
  assert.equal(unhedged.hedged, false);
  resetFeatureFlags();

  // Env buffer schedule monotonicity
  const envSched = resolveMarginBuffers({ FX_MARGIN_BUFFER_PCT: "0.08" });
  assert.ok(envSched.fresh <= envSched.stale && envSched.stale <= envSched.fallback);

  // Minor unit normalization across 2-decimal and zero-decimal currencies
  assert.equal(normalizeMinorUnits(90000, "TWD", { isMinorUnits: true }), 900);
  assert.equal(normalizeMinorUnits(1500, "JPY", { isMinorUnits: true }), 1500);
  assert.equal(normalizeMinorUnits(2900, "USD"), 29);
  assert.equal(normalizeMinorUnits(99, "USD"), 99);
});

// ---------------------------------------------------------------------------
// 3. Daily Spend Cap FSM & Concurrency Invariants
// ---------------------------------------------------------------------------

test("Daily spend cap FSM: OPEN -> WARNING -> CAPPED, settle/refund/idempotency, UTC rollover, and reconciliation", async () => {
  resetFeatureFlags();
  const store = inMemoryDailySpendStore();
  const utcDate = "2026-12-02";
  const capUsd = 1.00;

  // 1. Reserve 0.50 -> OPEN
  const r1 = await runWithContext({ traceId: "trace-todo562-1" }, () =>
    reserveDailySpend({
      store,
      executionKey: "exec-1",
      orgId: "org-1",
      uid: "uid-1",
      requestedUsd: 0.50,
      effectiveCapUsd: capUsd,
      utcDate
    })
  );
  assert.equal(r1.allowed, true);
  assert.equal(r1.ledger.state, "OPEN");
  assert.equal(r1.ledger.spentUsd, 0.50);
  assert.equal(r1.reservation?.traceId, "trace-todo562-1");

  // Idempotent replay with same key does NOT double-charge
  const r1Replay = await reserveDailySpend({
    store,
    executionKey: "exec-1",
    orgId: "org-1",
    uid: "uid-1",
    requestedUsd: 0.50,
    effectiveCapUsd: capUsd,
    utcDate
  });
  assert.equal(r1Replay.allowed, true);
  assert.equal(r1Replay.idempotentReplay, true);
  assert.equal(r1Replay.ledger.spentUsd, 0.50);

  // 2. Reserve 0.35 (total 0.85 >= 80%) -> WARNING
  const r2 = await reserveDailySpend({
    store,
    executionKey: "exec-2",
    orgId: "org-1",
    uid: "uid-1",
    requestedUsd: 0.35,
    effectiveCapUsd: capUsd,
    utcDate
  });
  assert.equal(r2.allowed, true);
  assert.equal(r2.ledger.state, "WARNING");
  assert.equal(r2.ledger.spentUsd, 0.85);

  // 3. Reserve 0.25 (would exceed 1.00) -> rejected CAPPED, spent stays 0.85
  const r3 = await reserveDailySpend({
    store,
    executionKey: "exec-3",
    orgId: "org-1",
    uid: "uid-1",
    requestedUsd: 0.25,
    effectiveCapUsd: capUsd,
    utcDate
  });
  assert.equal(r3.allowed, false);
  assert.equal(r3.reason, "daily-spend-cap-reached");
  assert.equal(r3.ledger.state, "CAPPED");
  assert.equal(r3.ledger.spentUsd, 0.85);
  assert.equal(r3.ledger.rejectedCount, 1);

  // 4. Settle exec-1 from 0.50 down to 0.20 -> frees 0.30, total spent = 0.55 (OPEN)
  const s1 = await settleDailySpend({
    store,
    utcDate,
    executionKey: "exec-1",
    actualUsd: 0.20
  });
  assert.equal(s1.settled, true);
  assert.equal(s1.deltaUsd, -0.30);
  assert.equal(s1.ledger.reservedUsd, 0.35);
  assert.equal(s1.ledger.settledUsd, 0.20);
  assert.equal(s1.ledger.spentUsd, 0.55);
  assert.equal(s1.ledger.state, "OPEN");

  // Duplicate settle and refund-after-settle are rejected
  const s1Dup = await settleDailySpend({ store, utcDate, executionKey: "exec-1", actualUsd: 0.20 });
  assert.equal(s1Dup.settled, false);
  assert.equal(s1Dup.idempotentReplay, true);
  const refundAfterSettle = await refundDailySpend({ store, utcDate, executionKey: "exec-1", reason: "late" });
  assert.equal(refundAfterSettle.refunded, false);
  assert.equal(refundAfterSettle.reason, "invalid-transition");

  // 5. Refund exec-2 (0.35) -> total spent = 0.20
  const rf2 = await refundDailySpend({ store, utcDate, executionKey: "exec-2", reason: "provider-503" });
  assert.equal(rf2.refunded, true);
  assert.equal(rf2.refundedUsd, 0.35);
  assert.equal(rf2.ledger.reservedUsd, 0);
  assert.equal(rf2.ledger.settledUsd, 0.20);
  assert.equal(rf2.ledger.refundedUsd, 0.35);
  assert.equal(rf2.ledger.spentUsd, 0.20);

  // Duplicate refund is a no-op
  const rf2Dup = await refundDailySpend({ store, utcDate, executionKey: "exec-2", reason: "retry" });
  assert.equal(rf2Dup.refunded, false);
  assert.equal(rf2Dup.idempotentReplay, true);

  // 6. Deterministic reconciliation repairs drifted ledger
  const reservations = await store.listReservations(utcDate);
  const drifted = { ...rf2.ledger, spentUsd: 9.99, reservedUsd: 4.44 };
  const recon = reconcileDailySpendLedger(drifted, reservations, capUsd);
  assert.equal(recon.hadDrift, true);
  assert.equal(recon.reconciled.spentUsd, 0.20);
  assert.equal(recon.reconciled.reservedUsd, 0);
  assert.equal(recon.reconciled.settledUsd, 0.20);
  assert.equal(recon.reconciled.refundedUsd, 0.35);

  // 7. UTC day rollover starts fresh at $0
  const nextDay = await reserveDailySpend({
    store,
    executionKey: "exec-day2",
    orgId: "org-1",
    uid: "uid-1",
    requestedUsd: 0.40,
    effectiveCapUsd: capUsd,
    utcDate: "2026-12-03"
  });
  assert.equal(nextDay.allowed, true);
  assert.equal(nextDay.ledger.spentUsd, 0.40);
  assert.equal(nextDay.ledger.state, "OPEN");
});

test("Daily spend cap FSM: concurrent Promise.all boundary stress enforces spentUsd <= effectiveCapUsd", async () => {
  resetFeatureFlags();
  const store = inMemoryDailySpendStore();
  const utcDate = "2026-12-02";
  const capUsd = 1.00;
  const perCallUsd = 0.35; // At most 2 calls can fit (0.70 <= 1.00 < 1.05)

  const outcomes = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      reserveDailySpend({
        store,
        executionKey: `concurrent-${i}`,
        orgId: "org-race",
        uid: `uid-${i}`,
        requestedUsd: perCallUsd,
        effectiveCapUsd: capUsd,
        utcDate
      })
    )
  );

  const allowed = outcomes.filter((o) => o.allowed);
  const rejected = outcomes.filter((o) => !o.allowed);
  assert.equal(allowed.length, 2, "strictly 2 of 8 concurrent $0.35 requests fit in $1.00 cap");
  assert.equal(rejected.length, 6);

  const ledger = await store.getLedger(utcDate);
  assert.ok(ledger);
  assert.equal(ledger.spentUsd, 0.70);
  assert.ok(ledger.spentUsd <= ledger.effectiveCapUsd);

  // Pure planner invariants sanity check
  const empty = createEmptyDailySpendLedger(utcDate, 1.0);
  const direct = planDailySpendReservation(empty, null, {
    executionKey: "k",
    utcDate,
    orgId: "o",
    uid: "u",
    requestedUsd: 1.0,
    effectiveCapUsd: 1.0
  });
  assert.equal(direct.allowed, true);
  assert.equal(classifyDailySpendState(direct.ledger.spentUsd, 1.0), "CAPPED");
  assert.equal(planDailySpendSettlement(direct.ledger, null, { actualUsd: 0.1 }).reason, "reservation-not-found");
  assert.equal(planDailySpendRefund(direct.ledger, null).reason, "reservation-not-found");

  // Feature flag dailySpendCap disabled bypasses cap check
  initFeatureFlags({ flags: { [DAILY_SPEND_CAP_FLAG]: { enabled: false } } });
  const bypassed = await reserveDailySpend({
    store,
    executionKey: "bypass-1",
    orgId: "org-race",
    uid: "uid-x",
    requestedUsd: 5.0,
    effectiveCapUsd: capUsd,
    utcDate
  });
  assert.equal(bypassed.allowed, true);
  assert.equal(bypassed.reason, "feature-flag-disabled");
  resetFeatureFlags();
});

// ---------------------------------------------------------------------------
// 4. Regression Prevention Tests in Repository `mipa`
// ---------------------------------------------------------------------------

test("Regression (todo562): computeCurrentMrr converts TWD/EUR via hedged FX rates and prevents 30x TWD MRR inflation", async () => {
  const nowMs = utcMs("2026-12-02T12:00:00Z");
  const fxDoc = buildCachedExchangeRatesDoc(SAMPLE_FIXER_RATES, nowMs); // EUR=1, USD=1.10, TWD=35.20 (1 USD = 32 TWD)

  const orgs = [
    // TWD 900.00/mo stored as 90,000 minor units (billingSchemaVersion 2).
    // Before todo562, rawAmount 90,000 -> $900 USD! Real spot is $28.125 USD; 5% hedged = $26.71875 USD.
    {
      id: "org-twd",
      subscriptionStatus: "active",
      subscriptionTier: "starter",
      billingCycle: "monthly",
      billingSchemaVersion: 2,
      paidAmount: 90_000,
      subscriptionCurrency: "TWD"
    },
    // EUR 99.00/mo stored as 9,900 minor units. Spot = $108.90 USD; 5% hedged = $103.455 USD.
    {
      id: "org-eur",
      subscriptionStatus: "active",
      subscriptionTier: "growth",
      billingCycle: "monthly",
      billingSchemaVersion: 2,
      paidAmount: 9_900,
      subscriptionCurrency: "EUR"
    },
    // Unknown currency XYZ -> must fail closed to $0 USD rather than treating as 1:1 USD
    {
      id: "org-xyz",
      subscriptionStatus: "active",
      subscriptionTier: "pro",
      billingCycle: "monthly",
      billingSchemaVersion: 2,
      paidAmount: 50_000,
      subscriptionCurrency: "XYZ"
    }
  ];

  const mkMockDb = (cachedDoc: unknown) =>
    ({
      doc: (path: string) => ({
        get: async () =>
          path === "adHocDocs/exchangeRates" && cachedDoc
            ? { exists: true, data: () => cachedDoc }
            : { exists: false, data: () => undefined }
      }),
      collection: (name: string) => ({
        where: () => ({
          get: async () => ({
            docs:
              name === "orgs"
                ? orgs.map((o) => ({ id: o.id, data: () => o }))
                : []
          })
        })
      })
    }) as unknown as Firestore;

  const freshMrr = await computeCurrentMrr(mkMockDb(fxDoc), { nowMs });
  // Expected: 26.71875 + 103.455 + 0 = 130.17 USD (must NOT be inflated to ~$999!)
  assert.ok(freshMrr > 125 && freshMrr < 135, `hedged TWD+EUR MRR should be ~$130.17, got $${freshMrr}`);

  // If TWD devalues 15% (35.20 -> 40.48 per EUR), MRR & daily spend cap strictly tighten
  const devaluedFxDoc = buildCachedExchangeRatesDoc(
    { success: true, base: "EUR", date: "2026-12-02", rates: { EUR: 1, USD: 1.10, TWD: 40.48 } },
    nowMs
  );
  const devaluedMrr = await computeCurrentMrr(mkMockDb(devaluedFxDoc), { nowMs });
  assert.ok(devaluedMrr < freshMrr, "TWD devaluation must strictly decrease USD MRR basis");

  // Monotonic FX degradation: FRESH >= STALE >= FALLBACK on daily spend cap & ceiling
  const freshSnap = resolveRatesFromCachedDoc(fxDoc, nowMs);
  const staleSnap = resolveRatesFromCachedDoc(fxDoc, nowMs + FX_CACHE_TTL_MS + 3600_000);
  const fallbackSnap = resolveRatesFromCachedDoc(null, nowMs);

  const capFresh = computeDailySpendCap({ hedgedMonthlyRevenueUsd: 3000, fxSnapshot: freshSnap });
  const capStale = computeDailySpendCap({ hedgedMonthlyRevenueUsd: 3000, fxSnapshot: staleSnap });
  const capFallback = computeDailySpendCap({ hedgedMonthlyRevenueUsd: 3000, fxSnapshot: fallbackSnap });
  assert.ok(capFresh.effectiveCapUsd >= capStale.effectiveCapUsd);
  assert.ok(capStale.effectiveCapUsd >= capFallback.effectiveCapUsd);
  assert.ok(capFallback.effectiveCapUsd > 0);

  const ceilingFresh = computeMarginGuardCeiling({ revenueBasis: freshMrr });
  const ceilingDevalued = computeMarginGuardCeiling({ revenueBasis: devaluedMrr });
  assert.ok(ceilingDevalued.capacityOps <= ceilingFresh.capacityOps);
});

test("Regression (todo562): verifyAndConsumeAiCredit and withAiCreditProtection enforce atomic dailySpendCap, settle, and refund", async () => {
  resetFeatureFlags();
  const docs = new Map<string, Record<string, unknown>>();
  docs.set("users/u-cap", { aiCreditsUsed: 0 });
  docs.set("orgs/o-cap", { aiCreditsUsed: 0, subscriptionTier: "community", monthlyAiUsage: { "2026-12": 0 } });
  docs.set("systemUsage/2026-12", { creditsUsed: 0 });
  let auditSeq = 1;
  let version = 0;

  const applyMerge = (target: Record<string, unknown>, data: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(data)) {
      const operand =
        typeof v === "object" && v !== null && "operand" in v ? (v as { operand?: unknown }).operand : undefined;
      if (k.includes(".")) {
        const [p, c] = k.split(".", 2);
        const obj =
          typeof target[p] === "object" && target[p] !== null
            ? { ...(target[p] as Record<string, unknown>) }
            : {};
        obj[c] = typeof operand === "number" ? (typeof obj[c] === "number" ? (obj[c] as number) : 0) + operand : v;
        target[p] = obj;
      } else if (typeof operand === "number") {
        target[k] = (typeof target[k] === "number" ? (target[k] as number) : 0) + operand;
      } else {
        target[k] = v;
      }
    }
  };

  const readSnap = (path: string) => {
    const data = docs.get(path);
    return {
      exists: Boolean(data),
      data: () => (data ? { ...data } : undefined),
      get: (field: string) => {
        if (!data) return undefined;
        if (field in data) return data[field];
        if (field.includes(".")) {
          const [p, c] = field.split(".", 2);
          const sub = data[p];
          return typeof sub === "object" && sub !== null ? (sub as Record<string, unknown>)[c] : undefined;
        }
        return undefined;
      }
    };
  };

  const writeSnap = (path: string, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
    const prev = docs.get(path);
    if (opts?.merge && prev) {
      const next = { ...prev };
      applyMerge(next, data);
      docs.set(path, next);
    } else {
      const next: Record<string, unknown> = {};
      applyMerge(next, data);
      docs.set(path, next);
    }
  };

  const db = {
    doc: (path: string) => ({
      id: path.split("/").pop() || "",
      path,
      get: async () => readSnap(path),
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => writeSnap(path, data, opts)
    }),
    collection: (name: string) => ({
      doc: (id?: string) => {
        const docId = id || `audit-${auditSeq++}`;
        const path = `${name}/${docId}`;
        return {
          id: docId,
          path,
          get: async () => readSnap(path),
          set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => writeSnap(path, data, opts)
        };
      }
    }),
    runTransaction: async <R>(cb: (tx: unknown) => Promise<R>): Promise<R> => {
      for (let i = 0; i < 5; i++) {
        const v = version;
        const staged: Array<() => void> = [];
        const tx = {
          get: async (ref: { path: string }) => readSnap(ref.path),
          set: (ref: { path: string }, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
            staged.push(() => writeSnap(ref.path, data, opts));
          }
        };
        const out = await cb(tx);
        if (staged.length > 0 && v !== version) continue;
        for (const fn of staged) fn();
        if (staged.length > 0) version++;
        return out;
      }
      throw new Error("Mock transaction contention exceeded");
    }
  } as unknown as Firestore;

  const utcDate = "2026-12-02";
  // Unit cost = $0.005/credit -> 2 credits = $0.010, daily cap = $0.015 (allows 1st weight=2, rejects 2nd weight=2)
  const opts = {
    yearMonth: "2026-12",
    utcDate,
    globalMonthlyCeiling: 5000,
    orgMonthlyCeiling: 50,
    dailySpendCapUsd: 0.015,
    weight: 2
  };

  // 1. First call succeeds and settles down to measured weight 0.5 ($0.0025)
  const first = await withAiCreditProtection(
    db,
    "u-cap",
    "o-cap",
    { token: { email_verified: true } },
    true,
    async () => "ok",
    { creditOptions: opts, settle: () => 0.5 }
  );
  assert.equal(first.result, "ok");
  assert.equal(docs.get(`systemDailySpend/${utcDate}`)?.settledUsd, 0.0025);
  assert.equal(docs.get(`systemDailySpend/${utcDate}`)?.reservedUsd, 0);

  // 2. Second call reserves $0.010 then provider fails -> refunds daily spend back to $0.0025
  await assert.rejects(
    () =>
      withAiCreditProtection(
        db,
        "u-cap",
        "o-cap",
        { token: { email_verified: true } },
        true,
        async () => {
          throw new Error("upstream 503");
        },
        { creditOptions: opts }
      ),
    /upstream 503/
  );
  assert.equal(docs.get(`systemDailySpend/${utcDate}`)?.spentUsd, 0.0025);

  // 3. Third call reserves $0.010 (spentUsd = $0.0125) and succeeds without settlement
  const third = await verifyAndConsumeAiCredit(db, "u-cap", "o-cap", { token: { email_verified: true } }, opts);
  assert.equal(third.allowed, true);
  assert.equal(docs.get(`systemDailySpend/${utcDate}`)?.spentUsd, 0.0125);

  // 4. Fourth call requests $0.010 (would reach $0.0225 > $0.015) -> atomically rejected!
  const userBeforeReject = docs.get("users/u-cap")?.aiCreditsUsed;
  await assert.rejects(
    () => verifyAndConsumeAiCredit(db, "u-cap", "o-cap", { token: { email_verified: true } }, opts),
    (err: unknown) => {
      const e = err as { code?: string; details?: { reason?: string; effectiveCapUsd?: number } };
      assert.equal(e.code, "resource-exhausted");
      assert.equal(e.details?.reason, "daily-spend-cap-reached");
      assert.equal(e.details?.effectiveCapUsd, 0.015);
      return true;
    }
  );
  assert.equal(docs.get("users/u-cap")?.aiCreditsUsed, userBeforeReject, "rejected request must not mutate user credits");
  assert.equal(roundUsd(docs.get(`systemDailySpend/${utcDate}`)?.spentUsd as number), 0.0125);

  // Failure audit record recorded outside rolled-back transaction
  const audit4 = docs.get("systemAuditLogs/audit-4");
  assert.equal(audit4?.outcome, "failure");
  assert.equal(audit4?.event, "ai_ceiling_reached");
  assert.equal(audit4?.reason, "daily-spend-cap-reached");
});
