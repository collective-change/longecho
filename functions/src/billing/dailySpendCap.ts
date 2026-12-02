/**
 * Atomic Daily AI Spend Cap State Machine & Deterministic Reconciliation (todo562).
 *
 * Enforces a hard USD-denominated daily spend guardrail alongside monthly ceilings:
 *  - State machine for daily cap: `OPEN -> WARNING (>=80%) -> CAPPED (100%)`.
 *  - State machine for per-operation reservations: `reserved -> settled | refunded`.
 *  - Exact conservation invariant: `spentUsd === roundUsd(reservedUsd + settledUsd)`.
 *  - Idempotent reservation/settlement/refund keyed by `executionKey` (`auditKey`).
 *  - Monotonic cap tightening when FX cache degrades (`FRESH >= STALE >= FALLBACK > 0`).
 *  - Deterministic reconciliation from reservation entries (`reconcileDailySpendLedger`).
 */

import { Firestore, getFirestore } from "firebase-admin/firestore";
import { FlagContext, isFeatureEnabled } from "../utils/featureFlags";
import { getTraceId, logger } from "../utils/logger";
import {
  DEFAULT_FX_MARGIN_BUFFER_FRESH,
  getUtcDateKey,
  ResolvedExchangeRates
} from "./exchangeRateCache";

export const DAILY_SPEND_SCHEMA_VERSION = 1;
export const DAILY_SPEND_COLLECTION = "systemDailySpend";
export const DAILY_SPEND_RESERVATIONS_SUBCOLLECTION = "reservations";
export const DAILY_SPEND_CAP_FLAG = "dailySpendCap";

export const DEFAULT_DAILY_SPEND_CAP_FLOOR_USD = 5.0;
export const DEFAULT_DAILY_SPEND_CAP_MAX_USD = 50.0;
export const DEFAULT_DAILY_SPEND_WARNING_RATIO = 0.80;

export type DailySpendCapState = "OPEN" | "WARNING" | "CAPPED";
export type SpendReservationState = "reserved" | "settled" | "refunded";

export interface SpendReservationEntry {
  schemaVersion: number;
  executionKey: string;
  utcDate: string;
  orgId: string;
  uid: string;
  state: SpendReservationState;
  reservedUsd: number;
  settledUsd: number;
  currency: string;
  fxState: ResolvedExchangeRates["state"];
  fxMarginBufferPct: number;
  traceId: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  reason?: string;
}

export interface DailySpendLedger {
  schemaVersion: number;
  utcDate: string;
  state: DailySpendCapState;
  effectiveCapUsd: number;
  spentUsd: number;
  reservedUsd: number;
  settledUsd: number;
  refundedUsd: number;
  reservationCount: number;
  rejectedCount: number;
  fxState: ResolvedExchangeRates["state"];
  fxMarginBufferPct: number;
  updatedAtMs: number;
}

export interface DailySpendCapComputation {
  effectiveCapUsd: number;
  rawDailyBudgetUsd: number;
  hedgedMonthlyRevenueUsd: number;
  marginPct: number;
  floorUsd: number;
  effectiveFloorUsd: number;
  maxCapUsd: number;
  fxState: ResolvedExchangeRates["state"];
  fxMarginBufferPct: number;
  overridden: boolean;
}

/** Rounds USD amounts to micro-dollars (6 decimal places) for deterministic equality. */
export function roundUsd(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1e6) / 1e6;
}

/** Classifies a daily spend ledger into `OPEN`, `WARNING`, or `CAPPED`. */
export function classifyDailySpendState(
  spentUsd: number,
  effectiveCapUsd: number,
  warningRatio: number = DEFAULT_DAILY_SPEND_WARNING_RATIO
): DailySpendCapState {
  if (!Number.isFinite(effectiveCapUsd) || effectiveCapUsd <= 0 || spentUsd >= effectiveCapUsd) {
    return "CAPPED";
  }
  if (spentUsd >= effectiveCapUsd * warningRatio) {
    return "WARNING";
  }
  return "OPEN";
}

function parsePositiveEnvFloat(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Computes the effective daily USD spend cap from FX-hedged monthly revenue,
 * clamped between the FX-adjusted floor and configured max cap.
 *
 * When FX data degrades (`STALE` / `FALLBACK`), the floor tightens monotonically
 * (`cap(FRESH) >= cap(STALE) >= cap(FALLBACK) > 0`).
 */
export function computeDailySpendCap(params: {
  hedgedMonthlyRevenueUsd: number;
  marginPct?: number;
  fxSnapshot?: ResolvedExchangeRates;
  floorUsd?: number;
  maxCapUsd?: number;
  overrideCapUsd?: number;
  env?: NodeJS.ProcessEnv;
}): DailySpendCapComputation {
  const env = params.env ?? process.env;
  const hedgedMonthlyRevenueUsd = Math.max(0, Number.isFinite(params.hedgedMonthlyRevenueUsd) ? params.hedgedMonthlyRevenueUsd : 0);
  const marginPct = params.marginPct ?? 0.10;
  const floorUsd = params.floorUsd ?? parsePositiveEnvFloat(env.DAILY_AI_SPEND_CAP_FLOOR_USD) ?? DEFAULT_DAILY_SPEND_CAP_FLOOR_USD;
  const maxCapUsd = Math.max(
    floorUsd,
    params.maxCapUsd ?? parsePositiveEnvFloat(env.DAILY_AI_SPEND_CAP_MAX_USD) ?? DEFAULT_DAILY_SPEND_CAP_MAX_USD
  );

  const fxState: ResolvedExchangeRates["state"] = params.fxSnapshot?.state ?? "FRESH";
  const fxMarginBufferPct = params.fxSnapshot?.marginBufferPct ?? DEFAULT_FX_MARGIN_BUFFER_FRESH;

  const explicitOverride =
    params.overrideCapUsd !== undefined && Number.isFinite(params.overrideCapUsd) && params.overrideCapUsd >= 0
      ? params.overrideCapUsd
      : parsePositiveEnvFloat(env.DAILY_AI_SPEND_CAP_USD);

  const degradationPenalty =
    fxState === "FRESH" ? 0 : Math.max(0, fxMarginBufferPct - DEFAULT_FX_MARGIN_BUFFER_FRESH);
  const effectiveFloorUsd = roundUsd(Math.max(0.01, floorUsd * Math.max(0.5, 1 - degradationPenalty)));
  const rawDailyBudgetUsd = roundUsd((hedgedMonthlyRevenueUsd * marginPct) / 30);

  if (explicitOverride !== undefined) {
    const cap = roundUsd(explicitOverride);
    return {
      effectiveCapUsd: cap,
      rawDailyBudgetUsd,
      hedgedMonthlyRevenueUsd,
      marginPct,
      floorUsd,
      effectiveFloorUsd,
      maxCapUsd,
      fxState,
      fxMarginBufferPct,
      overridden: true
    };
  }

  const effectiveCapUsd = roundUsd(Math.min(maxCapUsd, Math.max(effectiveFloorUsd, rawDailyBudgetUsd)));
  return {
    effectiveCapUsd,
    rawDailyBudgetUsd,
    hedgedMonthlyRevenueUsd,
    marginPct,
    floorUsd,
    effectiveFloorUsd,
    maxCapUsd,
    fxState,
    fxMarginBufferPct,
    overridden: false
  };
}

export function createEmptyDailySpendLedger(
  utcDate: string,
  effectiveCapUsd: number,
  fxSnapshot?: ResolvedExchangeRates,
  nowMs: number = Date.now()
): DailySpendLedger {
  const safeCap = roundUsd(Math.max(0, effectiveCapUsd));
  return {
    schemaVersion: DAILY_SPEND_SCHEMA_VERSION,
    utcDate,
    state: classifyDailySpendState(0, safeCap),
    effectiveCapUsd: safeCap,
    spentUsd: 0,
    reservedUsd: 0,
    settledUsd: 0,
    refundedUsd: 0,
    reservationCount: 0,
    rejectedCount: 0,
    fxState: fxSnapshot?.state ?? "FRESH",
    fxMarginBufferPct: fxSnapshot?.marginBufferPct ?? DEFAULT_FX_MARGIN_BUFFER_FRESH,
    updatedAtMs: nowMs
  };
}

/** Expand/contract parser for `systemDailySpend/{utcDate}` documents. */
export function parseDailySpendLedger(
  raw: Record<string, unknown> | null | undefined,
  utcDate: string,
  effectiveCapUsd?: number,
  fxSnapshot?: ResolvedExchangeRates,
  nowMs: number = Date.now()
): DailySpendLedger {
  if (!raw || typeof raw !== "object") {
    return createEmptyDailySpendLedger(
      utcDate,
      effectiveCapUsd ?? DEFAULT_DAILY_SPEND_CAP_FLOOR_USD,
      fxSnapshot,
      nowMs
    );
  }

  const num = (v: unknown, fallback = 0): number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? roundUsd(v) : fallback;

  const reservedUsd = num(raw.reservedUsd, 0);
  const settledUsd = num(raw.settledUsd, 0);
  const refundedUsd = num(raw.refundedUsd, 0);
  const spentUsd = roundUsd(reservedUsd + settledUsd);
  const cap =
    effectiveCapUsd !== undefined
      ? roundUsd(Math.max(0, effectiveCapUsd))
      : num(raw.effectiveCapUsd, DEFAULT_DAILY_SPEND_CAP_FLOOR_USD);

  const fxStateRaw = raw.fxState;
  const fxState: ResolvedExchangeRates["state"] =
    fxSnapshot?.state ??
    (fxStateRaw === "FRESH" || fxStateRaw === "STALE" || fxStateRaw === "FALLBACK" ? fxStateRaw : "FRESH");
  const fxMarginBufferPct =
    fxSnapshot?.marginBufferPct ?? num(raw.fxMarginBufferPct, DEFAULT_FX_MARGIN_BUFFER_FRESH);

  return {
    schemaVersion:
      typeof raw.schemaVersion === "number" && Number.isInteger(raw.schemaVersion) && raw.schemaVersion > 0
        ? raw.schemaVersion
        : DAILY_SPEND_SCHEMA_VERSION,
    utcDate: typeof raw.utcDate === "string" && raw.utcDate ? raw.utcDate : utcDate,
    state: classifyDailySpendState(spentUsd, cap),
    effectiveCapUsd: cap,
    spentUsd,
    reservedUsd,
    settledUsd,
    refundedUsd,
    reservationCount: Math.trunc(num(raw.reservationCount, 0)),
    rejectedCount: Math.trunc(num(raw.rejectedCount, 0)),
    fxState,
    fxMarginBufferPct,
    updatedAtMs: typeof raw.updatedAtMs === "number" && Number.isFinite(raw.updatedAtMs) ? raw.updatedAtMs : nowMs
  };
}

export interface PlanReserveParams {
  executionKey: string;
  utcDate: string;
  orgId: string;
  uid: string;
  requestedUsd: number;
  effectiveCapUsd: number;
  currency?: string;
  fxSnapshot?: ResolvedExchangeRates;
  traceId?: string | null;
  nowMs?: number;
}

export interface PlanReserveResult {
  allowed: boolean;
  idempotentReplay: boolean;
  mutated: boolean;
  reason?: string;
  ledger: DailySpendLedger;
  reservation?: SpendReservationEntry;
}

/**
 * Pure state-transition planner for reserving daily spend under an atomic cap.
 * Guarantees `spentUsd <= effectiveCapUsd` and idempotency per `executionKey`.
 */
export function planDailySpendReservation(
  ledger: DailySpendLedger,
  existingReservation: SpendReservationEntry | null | undefined,
  params: PlanReserveParams
): PlanReserveResult {
  const nowMs = params.nowMs ?? Date.now();
  const executionKey = (params.executionKey || "").trim();
  if (!executionKey) {
    throw new Error("executionKey is required for daily spend reservation");
  }
  if (typeof params.requestedUsd !== "number" || !Number.isFinite(params.requestedUsd) || params.requestedUsd < 0) {
    throw new Error(`Invalid requestedUsd: ${String(params.requestedUsd)}`);
  }

  const requestedUsd = roundUsd(params.requestedUsd);
  const effectiveCapUsd = roundUsd(Math.max(0, params.effectiveCapUsd));

  // Idempotent replay check
  if (existingReservation) {
    if (existingReservation.state === "reserved" || existingReservation.state === "settled") {
      return {
        allowed: true,
        idempotentReplay: true,
        mutated: false,
        ledger,
        reservation: existingReservation
      };
    }
    if (existingReservation.state === "refunded") {
      return {
        allowed: false,
        idempotentReplay: true,
        mutated: false,
        reason: "execution-key-already-refunded",
        ledger,
        reservation: existingReservation
      };
    }
  }

  const projectedSpent = roundUsd(ledger.spentUsd + requestedUsd);
  if (requestedUsd > 0 && projectedSpent > effectiveCapUsd) {
    const updatedLedger: DailySpendLedger = {
      ...ledger,
      effectiveCapUsd,
      state: "CAPPED",
      rejectedCount: ledger.rejectedCount + 1,
      updatedAtMs: nowMs
    };
    return {
      allowed: false,
      idempotentReplay: false,
      mutated: true,
      reason: "daily-spend-cap-reached",
      ledger: updatedLedger
    };
  }

  const nextReservedUsd = roundUsd(ledger.reservedUsd + requestedUsd);
  const nextSpentUsd = roundUsd(nextReservedUsd + ledger.settledUsd);
  const nextLedger: DailySpendLedger = {
    ...ledger,
    schemaVersion: DAILY_SPEND_SCHEMA_VERSION,
    utcDate: params.utcDate,
    effectiveCapUsd,
    reservedUsd: nextReservedUsd,
    spentUsd: nextSpentUsd,
    state: classifyDailySpendState(nextSpentUsd, effectiveCapUsd),
    reservationCount: ledger.reservationCount + 1,
    fxState: params.fxSnapshot?.state ?? ledger.fxState,
    fxMarginBufferPct: params.fxSnapshot?.marginBufferPct ?? ledger.fxMarginBufferPct,
    updatedAtMs: nowMs
  };

  const reservation: SpendReservationEntry = {
    schemaVersion: DAILY_SPEND_SCHEMA_VERSION,
    executionKey,
    utcDate: params.utcDate,
    orgId: params.orgId,
    uid: params.uid,
    state: "reserved",
    reservedUsd: requestedUsd,
    settledUsd: 0,
    currency: (params.currency || "USD").trim().toUpperCase() || "USD",
    fxState: params.fxSnapshot?.state ?? ledger.fxState,
    fxMarginBufferPct: params.fxSnapshot?.marginBufferPct ?? ledger.fxMarginBufferPct,
    traceId: params.traceId ?? getTraceId() ?? null,
    createdAtMs: nowMs,
    updatedAtMs: nowMs
  };

  return {
    allowed: true,
    idempotentReplay: false,
    mutated: true,
    ledger: nextLedger,
    reservation
  };
}

export interface PlanSettleResult {
  settled: boolean;
  idempotentReplay: boolean;
  mutated: boolean;
  deltaUsd: number;
  reason?: string;
  ledger: DailySpendLedger;
  reservation?: SpendReservationEntry;
}

/**
 * Pure state-transition planner settling a `reserved` entry to actual measured USD spend.
 */
export function planDailySpendSettlement(
  ledger: DailySpendLedger,
  existingReservation: SpendReservationEntry | null | undefined,
  params: { actualUsd: number; nowMs?: number }
): PlanSettleResult {
  const nowMs = params.nowMs ?? Date.now();
  if (!existingReservation) {
    return {
      settled: false,
      idempotentReplay: false,
      mutated: false,
      deltaUsd: 0,
      reason: "reservation-not-found",
      ledger
    };
  }
  if (existingReservation.state === "settled") {
    return {
      settled: false,
      idempotentReplay: true,
      mutated: false,
      deltaUsd: 0,
      reason: "already-settled",
      ledger,
      reservation: existingReservation
    };
  }
  if (existingReservation.state !== "reserved") {
    return {
      settled: false,
      idempotentReplay: false,
      mutated: false,
      deltaUsd: 0,
      reason: "invalid-transition",
      ledger,
      reservation: existingReservation
    };
  }

  const actualUsd = roundUsd(Math.max(0, Number.isFinite(params.actualUsd) ? params.actualUsd : 0));
  const releasedReserve = Math.min(ledger.reservedUsd, existingReservation.reservedUsd);
  const nextReservedUsd = roundUsd(Math.max(0, ledger.reservedUsd - releasedReserve));
  const nextSettledUsd = roundUsd(ledger.settledUsd + actualUsd);
  const nextSpentUsd = roundUsd(nextReservedUsd + nextSettledUsd);

  const nextLedger: DailySpendLedger = {
    ...ledger,
    reservedUsd: nextReservedUsd,
    settledUsd: nextSettledUsd,
    spentUsd: nextSpentUsd,
    state: classifyDailySpendState(nextSpentUsd, ledger.effectiveCapUsd),
    updatedAtMs: nowMs
  };

  const nextReservation: SpendReservationEntry = {
    ...existingReservation,
    state: "settled",
    settledUsd: actualUsd,
    updatedAtMs: nowMs
  };

  return {
    settled: true,
    idempotentReplay: false,
    mutated: true,
    deltaUsd: roundUsd(actualUsd - existingReservation.reservedUsd),
    ledger: nextLedger,
    reservation: nextReservation
  };
}

export interface PlanRefundResult {
  refunded: boolean;
  idempotentReplay: boolean;
  mutated: boolean;
  refundedUsd: number;
  reason?: string;
  ledger: DailySpendLedger;
  reservation?: SpendReservationEntry;
}

/**
 * Pure state-transition planner refunding a `reserved` entry back to the daily cap.
 */
export function planDailySpendRefund(
  ledger: DailySpendLedger,
  existingReservation: SpendReservationEntry | null | undefined,
  params: { reason?: string; nowMs?: number } = {}
): PlanRefundResult {
  const nowMs = params.nowMs ?? Date.now();
  if (!existingReservation) {
    return {
      refunded: false,
      idempotentReplay: false,
      mutated: false,
      refundedUsd: 0,
      reason: "reservation-not-found",
      ledger
    };
  }
  if (existingReservation.state === "refunded") {
    return {
      refunded: false,
      idempotentReplay: true,
      mutated: false,
      refundedUsd: 0,
      reason: "already-refunded",
      ledger,
      reservation: existingReservation
    };
  }
  if (existingReservation.state !== "reserved") {
    return {
      refunded: false,
      idempotentReplay: false,
      mutated: false,
      refundedUsd: 0,
      reason: "invalid-transition",
      ledger,
      reservation: existingReservation
    };
  }

  const releaseAmount = Math.min(ledger.reservedUsd, existingReservation.reservedUsd);
  const nextReservedUsd = roundUsd(Math.max(0, ledger.reservedUsd - releaseAmount));
  const nextRefundedUsd = roundUsd(ledger.refundedUsd + existingReservation.reservedUsd);
  const nextSpentUsd = roundUsd(nextReservedUsd + ledger.settledUsd);

  const nextLedger: DailySpendLedger = {
    ...ledger,
    reservedUsd: nextReservedUsd,
    refundedUsd: nextRefundedUsd,
    spentUsd: nextSpentUsd,
    state: classifyDailySpendState(nextSpentUsd, ledger.effectiveCapUsd),
    updatedAtMs: nowMs
  };

  const nextReservation: SpendReservationEntry = {
    ...existingReservation,
    state: "refunded",
    settledUsd: 0,
    reason: params.reason ? params.reason.slice(0, 500) : existingReservation.reason,
    updatedAtMs: nowMs
  };

  return {
    refunded: true,
    idempotentReplay: false,
    mutated: true,
    refundedUsd: existingReservation.reservedUsd,
    ledger: nextLedger,
    reservation: nextReservation
  };
}

/**
 * Deterministically recomputes ledger totals from reservation entries to detect
 * and repair any aggregate drift.
 */
export function reconcileDailySpendLedger(
  ledger: DailySpendLedger,
  reservations: SpendReservationEntry[],
  effectiveCapUsd: number = ledger.effectiveCapUsd,
  nowMs: number = Date.now()
): { reconciled: DailySpendLedger; driftUsd: number; hadDrift: boolean } {
  let reservedUsd = 0;
  let settledUsd = 0;
  let refundedUsd = 0;

  for (const entry of reservations) {
    if (entry.state === "reserved") {
      reservedUsd += Math.max(0, entry.reservedUsd || 0);
    } else if (entry.state === "settled") {
      settledUsd += Math.max(0, entry.settledUsd || 0);
    } else if (entry.state === "refunded") {
      refundedUsd += Math.max(0, entry.reservedUsd || 0);
    }
  }

  reservedUsd = roundUsd(reservedUsd);
  settledUsd = roundUsd(settledUsd);
  refundedUsd = roundUsd(refundedUsd);
  const spentUsd = roundUsd(reservedUsd + settledUsd);
  const cap = roundUsd(Math.max(0, effectiveCapUsd));
  const driftUsd = roundUsd(ledger.spentUsd - spentUsd);
  const hadDrift =
    Math.abs(driftUsd) > 1e-9 ||
    Math.abs(ledger.reservedUsd - reservedUsd) > 1e-9 ||
    Math.abs(ledger.settledUsd - settledUsd) > 1e-9 ||
    Math.abs(ledger.refundedUsd - refundedUsd) > 1e-9;

  return {
    reconciled: {
      ...ledger,
      effectiveCapUsd: cap,
      reservedUsd,
      settledUsd,
      refundedUsd,
      spentUsd,
      reservationCount: reservations.length,
      state: classifyDailySpendState(spentUsd, cap),
      updatedAtMs: nowMs
    },
    driftUsd,
    hadDrift
  };
}

/** Atomic transactional persistence port for daily spend ledgers and reservations. */
export interface DailySpendStore {
  reserve(params: PlanReserveParams): Promise<PlanReserveResult>;
  settle(params: { utcDate: string; executionKey: string; actualUsd: number; nowMs?: number }): Promise<PlanSettleResult>;
  refund(params: { utcDate: string; executionKey: string; reason?: string; nowMs?: number }): Promise<PlanRefundResult>;
  getLedger(utcDate: string): Promise<DailySpendLedger | null>;
  listReservations(utcDate: string): Promise<SpendReservationEntry[]>;
}

/** Firestore transactional implementation backed by `systemDailySpend/{utcDate}`. */
export function firestoreDailySpendStore(dbFactory: () => Firestore = getFirestore): DailySpendStore {
  return {
    async reserve(params) {
      const db = dbFactory();
      const ledgerRef = db.collection(DAILY_SPEND_COLLECTION).doc(params.utcDate);
      const resRef = ledgerRef.collection(DAILY_SPEND_RESERVATIONS_SUBCOLLECTION).doc(params.executionKey);

      return db.runTransaction(async (tx) => {
        const [ledgerSnap, resSnap] = await Promise.all([tx.get(ledgerRef), tx.get(resRef)]);
        const ledger = parseDailySpendLedger(
          ledgerSnap.exists ? (ledgerSnap.data() as Record<string, unknown>) : null,
          params.utcDate,
          params.effectiveCapUsd,
          params.fxSnapshot,
          params.nowMs
        );
        const existingRes = resSnap.exists ? (resSnap.data() as SpendReservationEntry) : null;
        const plan = planDailySpendReservation(ledger, existingRes, params);
        if (plan.mutated) {
          tx.set(ledgerRef, plan.ledger, { merge: true });
          if (plan.reservation && plan.allowed) {
            tx.set(resRef, plan.reservation);
          }
        }
        return plan;
      });
    },

    async settle(params) {
      const db = dbFactory();
      const ledgerRef = db.collection(DAILY_SPEND_COLLECTION).doc(params.utcDate);
      const resRef = ledgerRef.collection(DAILY_SPEND_RESERVATIONS_SUBCOLLECTION).doc(params.executionKey);

      return db.runTransaction(async (tx) => {
        const [ledgerSnap, resSnap] = await Promise.all([tx.get(ledgerRef), tx.get(resRef)]);
        const ledger = parseDailySpendLedger(
          ledgerSnap.exists ? (ledgerSnap.data() as Record<string, unknown>) : null,
          params.utcDate,
          undefined,
          undefined,
          params.nowMs
        );
        const existingRes = resSnap.exists ? (resSnap.data() as SpendReservationEntry) : null;
        const plan = planDailySpendSettlement(ledger, existingRes, params);
        if (plan.mutated) {
          tx.set(ledgerRef, plan.ledger, { merge: true });
          if (plan.reservation) {
            tx.set(resRef, plan.reservation);
          }
        }
        return plan;
      });
    },

    async refund(params) {
      const db = dbFactory();
      const ledgerRef = db.collection(DAILY_SPEND_COLLECTION).doc(params.utcDate);
      const resRef = ledgerRef.collection(DAILY_SPEND_RESERVATIONS_SUBCOLLECTION).doc(params.executionKey);

      return db.runTransaction(async (tx) => {
        const [ledgerSnap, resSnap] = await Promise.all([tx.get(ledgerRef), tx.get(resRef)]);
        const ledger = parseDailySpendLedger(
          ledgerSnap.exists ? (ledgerSnap.data() as Record<string, unknown>) : null,
          params.utcDate,
          undefined,
          undefined,
          params.nowMs
        );
        const existingRes = resSnap.exists ? (resSnap.data() as SpendReservationEntry) : null;
        const plan = planDailySpendRefund(ledger, existingRes, params);
        if (plan.mutated) {
          tx.set(ledgerRef, plan.ledger, { merge: true });
          if (plan.reservation) {
            tx.set(resRef, plan.reservation);
          }
        }
        return plan;
      });
    },

    async getLedger(utcDate) {
      const db = dbFactory();
      const snap = await db.collection(DAILY_SPEND_COLLECTION).doc(utcDate).get();
      if (!snap.exists) return null;
      return parseDailySpendLedger(snap.data() as Record<string, unknown>, utcDate);
    },

    async listReservations(utcDate) {
      const db = dbFactory();
      const snap = await db
        .collection(DAILY_SPEND_COLLECTION)
        .doc(utcDate)
        .collection(DAILY_SPEND_RESERVATIONS_SUBCOLLECTION)
        .get();
      return snap.docs.map((d) => d.data() as SpendReservationEntry);
    }
  };
}

/** Linearizable in-memory store for deterministic unit & concurrency tests. */
export function inMemoryDailySpendStore(): DailySpendStore {
  const ledgers = new Map<string, DailySpendLedger>();
  const reservations = new Map<string, Map<string, SpendReservationEntry>>();
  const dayLocks = new Map<string, Promise<unknown>>();

  const runExclusive = <T>(utcDate: string, fn: () => Promise<T> | T): Promise<T> => {
    const prev = dayLocks.get(utcDate) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    dayLocks.set(
      utcDate,
      next.catch(() => undefined)
    );
    return next;
  };

  const getResMap = (utcDate: string): Map<string, SpendReservationEntry> => {
    let m = reservations.get(utcDate);
    if (!m) {
      m = new Map();
      reservations.set(utcDate, m);
    }
    return m;
  };

  return {
    reserve(params) {
      return runExclusive(params.utcDate, () => {
        const resMap = getResMap(params.utcDate);
        const current =
          ledgers.get(params.utcDate) ??
          createEmptyDailySpendLedger(params.utcDate, params.effectiveCapUsd, params.fxSnapshot, params.nowMs);
        const parsed = parseDailySpendLedger(
          current as unknown as Record<string, unknown>,
          params.utcDate,
          params.effectiveCapUsd,
          params.fxSnapshot,
          params.nowMs
        );
        const existingRes = resMap.get(params.executionKey) ?? null;
        const plan = planDailySpendReservation(parsed, existingRes, params);
        if (plan.mutated) {
          ledgers.set(params.utcDate, plan.ledger);
          if (plan.reservation && plan.allowed) {
            resMap.set(params.executionKey, plan.reservation);
          }
        }
        return plan;
      });
    },

    settle(params) {
      return runExclusive(params.utcDate, () => {
        const resMap = getResMap(params.utcDate);
        const current =
          ledgers.get(params.utcDate) ?? createEmptyDailySpendLedger(params.utcDate, DEFAULT_DAILY_SPEND_CAP_FLOOR_USD);
        const existingRes = resMap.get(params.executionKey) ?? null;
        const plan = planDailySpendSettlement(current, existingRes, params);
        if (plan.mutated) {
          ledgers.set(params.utcDate, plan.ledger);
          if (plan.reservation) {
            resMap.set(params.executionKey, plan.reservation);
          }
        }
        return plan;
      });
    },

    refund(params) {
      return runExclusive(params.utcDate, () => {
        const resMap = getResMap(params.utcDate);
        const current =
          ledgers.get(params.utcDate) ?? createEmptyDailySpendLedger(params.utcDate, DEFAULT_DAILY_SPEND_CAP_FLOOR_USD);
        const existingRes = resMap.get(params.executionKey) ?? null;
        const plan = planDailySpendRefund(current, existingRes, params);
        if (plan.mutated) {
          ledgers.set(params.utcDate, plan.ledger);
          if (plan.reservation) {
            resMap.set(params.executionKey, plan.reservation);
          }
        }
        return plan;
      });
    },

    async getLedger(utcDate) {
      const l = ledgers.get(utcDate);
      return l ? { ...l } : null;
    },

    async listReservations(utcDate) {
      const m = reservations.get(utcDate);
      return m ? [...m.values()].map((r) => ({ ...r })) : [];
    }
  };
}

/** Reserves daily spend atomically, respecting the `dailySpendCap` feature flag. */
export async function reserveDailySpend(params: {
  store?: DailySpendStore;
  executionKey: string;
  orgId: string;
  uid: string;
  requestedUsd: number;
  effectiveCapUsd: number;
  utcDate?: string;
  currency?: string;
  fxSnapshot?: ResolvedExchangeRates;
  flagContext?: FlagContext;
  nowMs?: number;
}): Promise<PlanReserveResult> {
  const nowMs = params.nowMs ?? Date.now();
  const utcDate = params.utcDate || getUtcDateKey(nowMs);
  const enabled = isFeatureEnabled(
    DAILY_SPEND_CAP_FLAG,
    params.flagContext ?? { orgId: params.orgId, userId: params.uid },
    true
  );

  if (!enabled) {
    const ledger = createEmptyDailySpendLedger(utcDate, params.effectiveCapUsd, params.fxSnapshot, nowMs);
    return {
      allowed: true,
      idempotentReplay: false,
      mutated: false,
      reason: "feature-flag-disabled",
      ledger
    };
  }

  const store = params.store ?? firestoreDailySpendStore();
  const res = await store.reserve({
    executionKey: params.executionKey,
    utcDate,
    orgId: params.orgId,
    uid: params.uid,
    requestedUsd: params.requestedUsd,
    effectiveCapUsd: params.effectiveCapUsd,
    currency: params.currency,
    fxSnapshot: params.fxSnapshot,
    traceId: getTraceId() ?? null,
    nowMs
  });

  if (!res.allowed) {
    logger.warn("Daily AI spend cap rejected request", {
      action: "dailySpendCap",
      utcDate,
      orgId: params.orgId,
      userId: params.uid,
      executionKey: params.executionKey,
      requestedUsd: params.requestedUsd,
      spentUsd: res.ledger.spentUsd,
      effectiveCapUsd: res.ledger.effectiveCapUsd,
      reason: res.reason
    });
  } else if (res.mutated && res.ledger.state === "WARNING") {
    logger.warn("Daily AI spend cap entered WARNING threshold", {
      action: "dailySpendCap",
      utcDate,
      orgId: params.orgId,
      spentUsd: res.ledger.spentUsd,
      effectiveCapUsd: res.ledger.effectiveCapUsd
    });
  }

  return res;
}

/** Settles a reserved daily spend entry to actual measured USD cost. */
export async function settleDailySpend(params: {
  store?: DailySpendStore;
  utcDate: string;
  executionKey: string;
  actualUsd: number;
  nowMs?: number;
}): Promise<PlanSettleResult> {
  const store = params.store ?? firestoreDailySpendStore();
  const res = await store.settle(params);
  if (res.settled) {
    logger.info("Settled daily AI spend reservation", {
      action: "dailySpendCap",
      utcDate: params.utcDate,
      executionKey: params.executionKey,
      deltaUsd: res.deltaUsd,
      spentUsd: res.ledger.spentUsd,
      effectiveCapUsd: res.ledger.effectiveCapUsd
    });
  }
  return res;
}

/** Refunds a reserved daily spend entry back to the daily budget. */
export async function refundDailySpend(params: {
  store?: DailySpendStore;
  utcDate: string;
  executionKey: string;
  reason?: string;
  nowMs?: number;
}): Promise<PlanRefundResult> {
  const store = params.store ?? firestoreDailySpendStore();
  const res = await store.refund(params);
  if (res.refunded) {
    logger.info("Refunded daily AI spend reservation", {
      action: "dailySpendCap",
      utcDate: params.utcDate,
      executionKey: params.executionKey,
      refundedUsd: res.refundedUsd,
      spentUsd: res.ledger.spentUsd,
      effectiveCapUsd: res.ledger.effectiveCapUsd
    });
  }
  return res;
}
