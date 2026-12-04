import { Firestore, FieldValue, getFirestore } from "firebase-admin/firestore";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import {
  ProviderSettings,
  DEFAULT_SYSTEM_ANTHROPIC_MODEL,
  DEFAULT_SYSTEM_OPENAI_MODEL
} from "./providers";
import { systemAiProviderKey } from "./keyBox";
import { FALLBACK_TIER_PRICES } from "../billing/lemonSqueezy";
import {
  TIER_AI_ALLOWANCES,
  STARTER_VERIFIED_ALLOWANCE,
  STARTER_UNVERIFIED_TEASER,
  DEFAULT_AI_MARGIN_PCT,
  DEFAULT_AI_UNIT_COST_USD,
  DEFAULT_AI_CEILING_FLOOR,
  DEFAULT_AI_CEILING_ABSOLUTE_CAP,
  isPooledTier,
  resolveAllowancePolicy,
  resolveMarginGuardPolicy
} from "./strategies";
import { AI_METER_TABLE, AiEntryPoint } from "./usageMetering";
import { IdentityDocData, resolveIdentityPool } from "../eligibility/identityPool";
import { getEligibilityConfig } from "../eligibility/config";
import { mayUseOwnKey, withinByoLimit, BYO_MONTHLY_CALL_LIMIT } from "./keyPolicy";
import { withCorrelation, logger, getTraceId } from "../utils/logger";
import { isFeatureEnabled } from "../utils/featureFlags";
import {
  convertCurrencyWithBuffer,
  EXCHANGE_RATES_COLLECTION,
  EXCHANGE_RATES_DOC_ID,
  getUtcDateKey,
  normalizeMinorUnits,
  ResolvedExchangeRates,
  resolveRatesFromCachedDoc
} from "../billing/exchangeRateCache";
import {
  computeDailySpendCap,
  DAILY_SPEND_CAP_FLAG,
  DAILY_SPEND_COLLECTION,
  DAILY_SPEND_RESERVATIONS_SUBCOLLECTION,
  parseDailySpendLedger,
  planDailySpendRefund,
  planDailySpendReservation,
  planDailySpendSettlement,
  roundUsd,
  SpendReservationEntry
} from "../billing/dailySpendCap";
import {
  CreditOperationType,
  firestoreOrgCreditStore,
  OrgCreditStore
} from "../billing/creditLedger";
import {
  DeductionHookOutcome,
  withDirectAiCreditDeduction
} from "../billing/creditHooks";

export interface AllowanceEvaluationParams {
  userCreditsUsed: number;
  orgCreditsUsed: number;
  isEmailVerified: boolean;
  subscriptionTier?: string;
  hasByoKey: boolean;
  verifiedStatus?: string;
  byoMonthlyUsed?: number;
  globalMonthlyUsed?: number;
  globalMonthlyCeiling?: number;
  orgMonthlyUsed?: number;
  orgMonthlyCeiling?: number;
}

export interface AllowanceResult {
  allowed: boolean;
  maxCredits: number;
  creditsUsed: number;
  creditsRemaining: number;
  source: "byo" | "tier_pooled" | "starter_verified" | "starter_teaser";
  reason?: string;
  auditKey?: string;
  yearMonth?: string;
  creditsCharged?: number;
  utcDate?: string;
  dailySpendUsd?: number;
}

export interface SystemProviderInfo {
  settings: ProviderSettings;
  apiKey: string;
}

// Tier allowances, starter teasers and margin-guard defaults now live in ./strategies (todo470) and are
// re-exported here so existing importers keep working.
export {
  TIER_AI_ALLOWANCES,
  STARTER_VERIFIED_ALLOWANCE,
  STARTER_UNVERIFIED_TEASER,
  DEFAULT_AI_MARGIN_PCT,
  DEFAULT_AI_UNIT_COST_USD,
  DEFAULT_AI_CEILING_FLOOR,
  DEFAULT_AI_CEILING_ABSOLUTE_CAP
};

// Margin guard AI spend ceiling configuration (MIPA-27, calibrated todo355)
// ceiling_ops = clamp(floor, revenue_basis * MARGIN_PCT / UNIT_COST_USD, absolute_cap)

export const UNIT_COST_USD = DEFAULT_AI_UNIT_COST_USD;
// No measurement has been taken. null, not a plausible-looking date: a date here reads as evidence.
export const DEFAULT_AI_MEASUREMENT_DATE = null;



// Per-operation weights live in ONE table: AI_METER_TABLE in usageMetering.ts (todo356). They used to be
// duplicated here and in usageMetering.ts; nothing read this copy. Import from there.

export const DEFAULT_GLOBAL_MONTHLY_AI_CEILING = DEFAULT_AI_CEILING_FLOOR;

// Note: DEFAULT_ORG_STARTER_MONTHLY_CEILING = 50 can never fire in normal practice
// because the user's lifetime 10 credits bind first. We retain this constant as an
// organizational backstop against potential abuse.
export const DEFAULT_ORG_STARTER_MONTHLY_CEILING = 50;

export function getMarginPct(): number {
  const envVal = process.env.AI_MARGIN_PCT || process.env.MARGIN_PCT;
  if (envVal) {
    const parsed = parseFloat(envVal);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_AI_MARGIN_PCT;
}

export function getUnitCostUsd(): number {
  const envVal = process.env.AI_UNIT_COST_USD || process.env.UNIT_COST_USD;
  if (envVal) {
    const parsed = parseFloat(envVal);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_AI_UNIT_COST_USD;
}

export function getCeilingFloor(): number {
  const envVal = process.env.AI_CEILING_FLOOR || process.env.GLOBAL_AI_MONTHLY_CEILING_FLOOR || process.env.GLOBAL_AI_MONTHLY_CEILING;
  if (envVal) {
    const parsed = parseInt(envVal, 10);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_AI_CEILING_FLOOR;
}

export function getCeilingAbsoluteCap(): number {
  const envVal = process.env.AI_CEILING_ABSOLUTE_CAP || process.env.GLOBAL_AI_MONTHLY_CEILING_CAP;
  if (envVal) {
    const parsed = parseInt(envVal, 10);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_AI_CEILING_ABSOLUTE_CAP;
}

export function getOrgStarterMonthlyCeiling(): number {
  const envVal = process.env.ORG_STARTER_MONTHLY_CEILING;
  if (envVal) {
    const parsed = parseInt(envVal, 10);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_ORG_STARTER_MONTHLY_CEILING;
}

export function getGlobalMonthlyCeiling(): number {
  return getCeilingFloor();
}

export interface CeilingComputationResult {
  // Total monthly capacity the margin rule allows, from one revenue basis.
  capacityOps: number;
  // Same number as capacityOps; kept for existing readers.
  ceilingOps: number;
  // Free-tier headroom = max(floor, half of capacity). This is what the global (free) counter is held to.
  freeHeadroomOps: number;
  // Paid headroom = the remainder of capacity, or the operations sold, whichever is larger. Informational:
  // the paid pool is bounded by each tier's own allowance, not by this number.
  paidHeadroomOps: number;
  revenueBasis: number;
  marginPct: number;
  unitCostUsd: number;
  floor: number;
  absoluteCap: number;
}

/**
 * Computes dynamic margin guard AI ceiling:
 * ceiling_ops = clamp(floor, revenue_basis * MARGIN_PCT / UNIT_COST_USD, absolute_cap)
 */
export function computeMarginGuardCeiling(params: {
  revenueBasis: number;
  marginPct?: number;
  unitCostUsd?: number;
  floor?: number;
  absoluteCap?: number;
  paidSoldOps?: number;
}): CeilingComputationResult {
  const marginPct = params.marginPct ?? getMarginPct();
  const unitCostUsd = params.unitCostUsd ?? getUnitCostUsd();
  const floor = params.floor ?? getCeilingFloor();
  const absoluteCap = params.absoluteCap ?? getCeilingAbsoluteCap();
  const revenueBasis = Math.max(0, params.revenueBasis || 0);

  const ceilingOps = resolveMarginGuardPolicy().ceilingOps({ revenueBasis, marginPct, unitCostUsd, floor, absoluteCap });

  // One revenue basis feeds capacity, floor and both headrooms (A5).
  const freeHeadroomOps = Math.max(floor, Math.round(ceilingOps / 2));
  const paidHeadroomOps = Math.max(ceilingOps - freeHeadroomOps, Math.max(0, params.paidSoldOps || 0));

  return {
    capacityOps: ceilingOps,
    ceilingOps,
    freeHeadroomOps,
    paidHeadroomOps,
    revenueBasis,
    marginPct,
    unitCostUsd,
    floor,
    absoluteCap
  };
}

async function readFxSnapshotSafely(db: Firestore, nowMs?: number): Promise<ResolvedExchangeRates> {
  try {
    if (db && typeof db.doc === "function") {
      const snap = await db.doc(`${EXCHANGE_RATES_COLLECTION}/${EXCHANGE_RATES_DOC_ID}`).get();
      if (snap && snap.exists && typeof snap.data === "function") {
        return resolveRatesFromCachedDoc(snap.data() as Record<string, unknown>, nowMs);
      }
    } else if (db && typeof db.collection === "function") {
      const snap = await db.collection(EXCHANGE_RATES_COLLECTION).doc(EXCHANGE_RATES_DOC_ID).get();
      if (snap && snap.exists && typeof snap.data === "function") {
        return resolveRatesFromCachedDoc(snap.data() as Record<string, unknown>, nowMs);
      }
    }
  } catch (err) {
    logger.warn(
      "[AI Margin Guard] Failed to read cached exchange rates; using static fallback",
      { action: "aiMarginGuard" },
      err
    );
  }
  return resolveRatesFromCachedDoc(null, nowMs);
}

/**
 * Reads active subscriptions from Firestore to determine current MRR (revenue basis).
 * Converts non-USD subscriptions (e.g. TWD, EUR) to USD via the daily Fixer cache
 * with a conservative FX margin buffer, failing closed on unknown currencies or read errors.
 */
export async function computeCurrentMrr(
  db: Firestore,
  options: { fxSnapshot?: ResolvedExchangeRates; nowMs?: number } = {}
): Promise<number> {
  try {
    if (typeof db.collection !== "function") return 0;
    const orgsColl = db.collection("orgs");
    if (!("where" in orgsColl) || typeof orgsColl.where !== "function") return 0;

    const fxSnapshot = options.fxSnapshot ?? (await readFxSnapshotSafely(db, options.nowMs));
    const snapshot = await orgsColl.where("subscriptionStatus", "==", "active").get();
    let totalMrr = 0;

    for (const doc of snapshot.docs) {
      const data = typeof doc.data === "function" ? doc.data() : (doc as unknown as Record<string, unknown>);
      const tier = String(data.subscriptionTier || "community").toLowerCase();
      if (tier === "community") continue;

      const cycle: "monthly" | "annual" =
        String(data.billingCycle || "monthly").toLowerCase() === "annual" ? "annual" : "monthly";

      const rawAmount = data.paidAmount ?? data.subscriptionPaidAmount ?? data.total ?? data.subtotal;
      const currency =
        String(data.subscriptionCurrency || data.currency || "USD").trim().toUpperCase() || "USD";

      if (typeof rawAmount === "number" && rawAmount > 0) {
        const isMinorUnits =
          typeof data.billingSchemaVersion === "number" && data.billingSchemaVersion >= 2
            ? true
            : undefined;
        const majorAmount = normalizeMinorUnits(rawAmount, currency, { isMinorUnits });
        const orgMrrLocal = cycle === "annual" ? majorAmount / 12 : majorAmount;
        const conversion = convertCurrencyWithBuffer({
          amount: orgMrrLocal,
          fromCurrency: currency,
          toCurrency: "USD",
          snapshot: fxSnapshot,
          direction: "revenue_to_usd"
        });
        totalMrr += conversion.convertedAmount;
      } else {
        const fallbackTable = FALLBACK_TIER_PRICES[tier] || FALLBACK_TIER_PRICES.starter;
        const fallbackNominal = fallbackTable[cycle] ?? fallbackTable.monthly;
        const fallbackMrr = cycle === "annual" ? fallbackNominal / 12 : fallbackNominal;
        logger.info(`[AI Margin Guard] Using fallback price for org ${doc.id}: tier=${tier}, billingCycle=${cycle}, fallbackMRR=$${fallbackMrr.toFixed(2)}`, { action: "aiMarginGuard" });
        totalMrr += fallbackMrr;
      }
    }

    return Math.round(totalMrr * 100) / 100;
  } catch (err) {
    logger.error("[AI Margin Guard] Failed to read subscription revenue from Firestore, failing closed to 0 MRR", { action: "aiMarginGuard" }, err);
    return 0;
  }
}

/**
 * Resolves the dynamic global monthly ceiling in operations.
 * Logs computed revenue_basis, percentage, unit cost, and resulting ceiling without secrets.
 */
export async function resolveGlobalMonthlyCeiling(
  db?: Firestore,
  options?: { revenueBasis?: number; globalMonthlyCeiling?: number }
): Promise<number> {
  if (options?.globalMonthlyCeiling !== undefined) {
    return options.globalMonthlyCeiling;
  }

  let revenueBasis = options?.revenueBasis;
  if (revenueBasis === undefined) {
    revenueBasis = db ? await computeCurrentMrr(db) : 0;
  }

  const guard = computeMarginGuardCeiling({ revenueBasis });

  logger.info(
    `[AI Margin Guard] Evaluated dynamic ceiling: revenue_basis=$${guard.revenueBasis.toFixed(2)}, margin_pct=${(guard.marginPct * 100).toFixed(1)}%, unit_cost=$${guard.unitCostUsd}, capacity=${guard.capacityOps} ops, free_headroom=${guard.freeHeadroomOps}, paid_headroom=${guard.paidHeadroomOps} (floor=${guard.floor}, cap=${guard.absoluteCap})`,
    { action: "aiMarginGuard" }
  );

  // The global counter now counts free-tier use only, so it is held to the free headroom (A5).
  return guard.freeHeadroomOps;
}

export function getCurrentYearMonth(d: Date = new Date(), timeZone = "Asia/Taipei"): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit"
  }).format(d);
}

/**
 * Pure evaluation function for AI credit allowance.
 */
export function evaluateAiAllowance(params: AllowanceEvaluationParams): AllowanceResult {
  // 1. A key counts only on the tiers that hold the key right (verified or paid), and only
  // within the per-organization monthly call limit. A free-tier key is ignored.
  if (params.hasByoKey && mayUseOwnKey({ subscriptionTier: params.subscriptionTier, verifiedStatus: params.verifiedStatus })) {
    const used = params.byoMonthlyUsed ?? 0;
    const allowed = withinByoLimit(used);
    return {
      allowed,
      maxCredits: BYO_MONTHLY_CALL_LIMIT,
      creditsUsed: used,
      creditsRemaining: Math.max(0, BYO_MONTHLY_CALL_LIMIT - used),
      source: "byo",
      ...(allowed ? {} : { reason: `This organization has reached its limit of ${BYO_MONTHLY_CALL_LIMIT} AI calls this month on its own key.` })
    };
  }

  // 2. Paid tier pool, checked BEFORE the global ceiling (A5). The ceiling guards the free tiers only.
  const tier = (params.subscriptionTier || "community").toLowerCase();
  if (isPooledTier(tier)) {
    const tierLimit = resolveAllowancePolicy(tier).limitFor({ tier, isEmailVerified: params.isEmailVerified });
    // The pool is monthly (A4): read this month's counter; fall back to the lifetime one only for callers that
    // do not supply a monthly figure.
    const used = params.orgMonthlyUsed ?? params.orgCreditsUsed ?? 0;
    const allowed = used < tierLimit;
    return {
      allowed,
      maxCredits: tierLimit,
      creditsUsed: used,
      creditsRemaining: Math.max(0, tierLimit - used),
      source: "tier_pooled",
      reason: allowed
        ? undefined
        : `Organizational AI quota (${tierLimit} operations/month) reached for the ${tier} tier. Please connect a custom API key in AI Settings or upgrade.`
    };
  }

  // 3. Global hard monthly ceiling (free tiers only; paid organizations returned above)
  if (
    params.globalMonthlyUsed !== undefined &&
    params.globalMonthlyCeiling !== undefined &&
    params.globalMonthlyUsed >= params.globalMonthlyCeiling
  ) {
    return {
      allowed: false,
      maxCredits: params.globalMonthlyCeiling,
      creditsUsed: params.globalMonthlyUsed,
      creditsRemaining: 0,
      source: "tier_pooled",
      reason:
        "System AI monthly capacity ceiling reached for this month. To continue immediately, please connect your organization's own Anthropic or OpenAI API key in AI Settings."
    };
  }

  // 4. Per-Organization Monthly Ceiling for community/free tier (if provided in params)
  if (
    params.orgMonthlyUsed !== undefined &&
    params.orgMonthlyCeiling !== undefined &&
    params.orgMonthlyUsed >= params.orgMonthlyCeiling
  ) {
    return {
      allowed: false,
      maxCredits: params.orgMonthlyCeiling,
      creditsUsed: params.orgMonthlyUsed,
      creditsRemaining: 0,
      source: "starter_verified",
      reason: `Organization monthly starter AI quota reached (${params.orgMonthlyCeiling} operations/month). Please add headroom (a top-up) or upgrade.`
    };
  }

  // 5. Community / Free tier: User Starter Allowance
  const userUsed = params.userCreditsUsed || 0;

  const starterLimit = resolveAllowancePolicy(tier).limitFor({ tier, isEmailVerified: params.isEmailVerified });
  if (params.isEmailVerified) {
    const allowed = userUsed < starterLimit;
    return {
      allowed,
      maxCredits: starterLimit,
      creditsUsed: userUsed,
      creditsRemaining: Math.max(0, starterLimit - userUsed),
      source: "starter_verified",
      reason: allowed
        ? undefined
        : `You have used all ${STARTER_VERIFIED_ALLOWANCE} starter AI credits. To continue drafting models, please add headroom (a top-up) or upgrade your plan.`
    };
  }

  // Unverified email / teaser mode (max 2 calls)
  const teaserAllowed = userUsed < starterLimit;
  return {
    allowed: teaserAllowed,
    maxCredits: starterLimit,
    creditsUsed: userUsed,
    creditsRemaining: Math.max(0, starterLimit - userUsed),
    source: "starter_teaser",
    reason: teaserAllowed
      ? undefined
      : "Please verify your email address to unlock your full 10 complimentary starter AI credits."
  };
}

/**
 * Safely reads the system AI provider key from Secret Manager at runtime,
 * falling back to environment or emulator mock key.
 */
export function readSystemApiKey(): string {
  if (process.env.SYSTEM_AI_PROVIDER_KEY) {
    return process.env.SYSTEM_AI_PROVIDER_KEY;
  }
  if (process.env.SYSTEM_AI_API_KEY) {
    return process.env.SYSTEM_AI_API_KEY;
  }
  if (process.env.ANTHROPIC_API_KEY) {
    return process.env.ANTHROPIC_API_KEY;
  }
  if (process.env.OPENAI_API_KEY) {
    return process.env.OPENAI_API_KEY;
  }

  try {
    if (systemAiProviderKey && typeof systemAiProviderKey.value === "function") {
      const val = systemAiProviderKey.value();
      if (val) return val;
    }
  } catch {
    // Secret not available in environment
  }

  return process.env.FUNCTIONS_EMULATOR ? "emulator-mock-key" : "";
}

/**
 * Resolves system backend AI provider for starter credits when BYO key is not configured.
 */
export function getSystemAiProvider(): SystemProviderInfo | null {
  const apiKey = readSystemApiKey();

  if (!apiKey) {
    return null;
  }

  // Explicit, env-driven configuration (functions/.env): AI_MODEL_PROVIDER, AI_MODEL_NAME, AI_MODEL_BASE_URL.
  const envProvider = (process.env.AI_MODEL_PROVIDER || "").trim();
  const envModel = (process.env.AI_MODEL_NAME || "").trim();
  const envBaseUrl = (process.env.AI_MODEL_BASE_URL || "").trim();
  if (envProvider === "anthropic") {
    return {
      settings: { provider: "anthropic", model: envModel || DEFAULT_SYSTEM_ANTHROPIC_MODEL },
      apiKey
    };
  }
  if (envProvider === "openai-compatible") {
    return {
      settings: {
        provider: "openai-compatible",
        model: envModel || DEFAULT_SYSTEM_OPENAI_MODEL,
        baseUrl: envBaseUrl || "https://api.openai.com/v1"
      },
      apiKey
    };
  }

  if (process.env.OPENAI_API_KEY && !process.env.ANTHROPIC_API_KEY && !process.env.SYSTEM_AI_PROVIDER_KEY) {
    return {
      settings: {
        provider: "openai-compatible",
        model: envModel || DEFAULT_SYSTEM_OPENAI_MODEL,
        baseUrl: envBaseUrl || "https://api.openai.com/v1"
      },
      apiKey
    };
  }

  return {
    settings: {
      provider: "anthropic",
      model: envModel || DEFAULT_SYSTEM_ANTHROPIC_MODEL
    },
    apiKey
  };
}
export type AuditOutcome = "success" | "failure" | "unknown" | "refunded";

export interface SystemAuditLogData {
  auditKey: string;
  event: string;
  outcome: AuditOutcome;
  yearMonth: string;
  orgId: string;
  uid: string;
  type?: "global" | "org" | "user" | "system";
  creditsUsed?: number;
  creditsCharged?: number;
  pool?: "paid" | "free";
  ceiling?: number;
  reason?: string;
  refunded?: boolean;
  refundReason?: string;
  refundedAt?: unknown;
  utcDate?: string;
  dailySpendUsd?: number;
  traceId?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

function cleanUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result as Partial<T>;
}

/**
 * Creates an audit record outside of the transaction boundary with initial outcome 'unknown'.
 * The resulting record carries an auditKey that can be back-filled once the transaction outcome is known.
 */
export async function createAuditRecord(
  db: Firestore,
  params: {
    auditKey?: string;
    event?: string;
    outcome?: AuditOutcome;
    yearMonth: string;
    orgId: string;
    uid: string;
    type?: "global" | "org" | "user" | "system";
    creditsUsed?: number;
    ceiling?: number;
    reason?: string;
    traceId?: string;
  }
): Promise<{ ref: import("firebase-admin/firestore").DocumentReference; auditKey: string }> {
  const docRef = params.auditKey
    ? db.collection("systemAuditLogs").doc(params.auditKey)
    : db.collection("systemAuditLogs").doc();
  const auditKey = docRef.id;

  await docRef.set(
    cleanUndefined({
      auditKey,
      event: params.event || "ai_credit_evaluation",
      outcome: params.outcome || "unknown",
      yearMonth: params.yearMonth,
      orgId: params.orgId,
      uid: params.uid,
      type: params.type,
      creditsUsed: params.creditsUsed,
      ceiling: params.ceiling,
      reason: params.reason,
      traceId: params.traceId ?? getTraceId(),
      createdAt: FieldValue.serverTimestamp()
    })
  );

  return { ref: docRef, auditKey };
}

/**
 * Back-fills an existing audit record with its final verdict outcome ('success' or 'failure').
 */
export async function backfillAuditRecord(
  auditRef: import("firebase-admin/firestore").DocumentReference,
  updates: Partial<SystemAuditLogData>
): Promise<void> {
  await auditRef.set(
    cleanUndefined({
      ...updates,
      updatedAt: FieldValue.serverTimestamp()
    }),
    { merge: true }
  );
}

export interface ConsumeAiCreditOptions {
  yearMonth?: string;
  globalMonthlyCeiling?: number;
  orgMonthlyCeiling?: number;
  auditKey?: string;
  revenueBasis?: number;
  // Credits to reserve up front. Defaults to 1. withAiCreditProtection settles it to the measured weight
  // once the provider has replied.
  weight?: number;
  utcDate?: string;
  dailySpendCapUsd?: number;
  fxSnapshot?: ResolvedExchangeRates;
}

function isPaidTier(tier: string): boolean {
  return isPooledTier(tier);
}

/**
 * Verifies and atomically consumes AI credit in Firestore for user, org, and the global counters.
 * The paid pool is month-keyed and checked before the global ceiling; the global ceiling and the paid
 * counter are separate documents fields (systemUsage.creditsUsed = free tiers, paidCreditsUsed = paid).
 * Audit logging is handled outside the transaction boundary to ensure audit records survive transaction rollback.
 */
export async function verifyAndConsumeAiCredit(
  db: Firestore,
  uid: string,
  orgId: string,
  auth: { token?: { email_verified?: boolean } },
  options: ConsumeAiCreditOptions = {}
): Promise<AllowanceResult> {
  const yearMonth = options.yearMonth || getCurrentYearMonth();
  const utcDate = options.utcDate || getUtcDateKey();
  const weight = options.weight !== undefined && options.weight >= 0 ? options.weight : 1;
  const fxSnapshot = options.fxSnapshot ?? (await readFxSnapshotSafely(db));
  const resolvedRevenueBasis =
    options.revenueBasis ??
    (options.globalMonthlyCeiling === undefined ? await computeCurrentMrr(db, { fxSnapshot }) : 0);
  const globalCeiling =
    options.globalMonthlyCeiling ??
    (await resolveGlobalMonthlyCeiling(db, { revenueBasis: resolvedRevenueBasis }));
  const orgStarterCeiling = options.orgMonthlyCeiling ?? getOrgStarterMonthlyCeiling();
  const dailyCapInfo = computeDailySpendCap({
    hedgedMonthlyRevenueUsd: resolvedRevenueBasis,
    marginPct: getMarginPct(),
    fxSnapshot,
    overrideCapUsd: options.dailySpendCapUsd
  });
  const estimatedCostUsd = roundUsd(weight * getUnitCostUsd());
  const dailySpendCapEnabled = isFeatureEnabled(DAILY_SPEND_CAP_FLAG, { orgId, userId: uid }, true);

  // 1. Create audit record OUTSIDE transaction blast radius with outcome: 'unknown'
  const { ref: auditRef, auditKey } = await createAuditRecord(db, {
    auditKey: options.auditKey,
    event: "ai_credit_evaluation",
    outcome: "unknown",
    yearMonth,
    orgId,
    uid
  });

  const userRef = db.doc(`users/${uid}`);
  const orgRef = db.doc(`orgs/${orgId}`);
  const globalUsageRef = db.doc(`systemUsage/${yearMonth}`);
  const dailySpendRef = dailySpendCapEnabled ? db.doc(`${DAILY_SPEND_COLLECTION}/${utcDate}`) : null;
  const dailyReservationRef = dailySpendCapEnabled
    ? db.doc(`${DAILY_SPEND_COLLECTION}/${utcDate}/${DAILY_SPEND_RESERVATIONS_SUBCOLLECTION}/${auditKey}`)
    : null;

  try {
    const { evaluation, pool } = await db.runTransaction(async (tx) => {
      const [userDoc, orgDoc, globalDoc, dailySpendDoc, dailyResDoc] = await Promise.all([
        tx.get(userRef),
        tx.get(orgRef),
        tx.get(globalUsageRef),
        dailySpendRef ? tx.get(dailySpendRef) : Promise.resolve(null),
        dailyReservationRef ? tx.get(dailyReservationRef) : Promise.resolve(null)
      ]);

      const userCreditsUsed = (userDoc.get("aiCreditsUsed") as number) || 0;
      const orgCreditsUsed = (orgDoc.get("aiCreditsUsed") as number) || 0;
      const subscriptionTier = (orgDoc.get("subscriptionTier") as string) || "community";
      const isEmailVerified = Boolean(auth.token?.email_verified);

      // Monthly usage counters. creditsUsed is the FREE counter the ceiling guards; paid use is counted apart.
      const globalMonthlyUsed = (globalDoc.get("creditsUsed") as number) || 0;
      const monthlyUsageMap = (orgDoc.get("monthlyAiUsage") as Record<string, number>) || {};
      let orgMonthlyUsed = monthlyUsageMap[yearMonth] || 0;

      // A verified non-profit's free pool follows its legal identity (統編 / EIN), not the org
      // document, so N chapters share one pool (todo337). An unverified, revoked or overdue identity
      // is metered per org as before.
      const identityKey = orgDoc.get("verifiedIdentityKey") as string | undefined;
      let identityRef: FirebaseFirestore.DocumentReference | null = null;
      if (identityKey) {
        const ref = db.doc(`identities/${identityKey}`);
        const identityDoc = await tx.get(ref);
        const pool = resolveIdentityPool(
          identityDoc.exists ? (identityDoc.data() as IdentityDocData) : undefined,
          yearMonth,
          new Date(),
          getEligibilityConfig()
        );
        if (pool.active) {
          identityRef = ref;
          orgMonthlyUsed = pool.used;
        }
      }

      const paid = isPaidTier(subscriptionTier);

      // 1. Paid pool first: a paying organization is never refused by the free tier's ceiling (A5).
      // 2. Global ceiling and the per-organization starter ceiling guard the free tiers only.
      if (!paid) {
        if (globalMonthlyUsed >= globalCeiling) {
          logger.warn(`[AI Spend Ceiling] Global ceiling reached: ${globalMonthlyUsed}/${globalCeiling} in ${yearMonth}`);
          throw new HttpsError(
            "resource-exhausted",
            `System AI monthly capacity ceiling reached for this month. To continue drafting models immediately, please connect your organization's own Anthropic or OpenAI API key in AI Settings.`,
            { reason: "global-ceiling-reached", degraded: true, yearMonth, globalMonthlyUsed, globalCeiling }
          );
        }

        if (orgMonthlyUsed >= orgStarterCeiling) {
          logger.warn(`[AI Spend Ceiling] Org ceiling reached: ${orgMonthlyUsed}/${orgStarterCeiling} in ${yearMonth}`, { orgId });
          throw new HttpsError(
            "resource-exhausted",
            `Organization monthly starter AI quota reached (${orgStarterCeiling} operations for ${yearMonth}). Please add headroom (a top-up) or upgrade.`,
            { reason: "org-ceiling-reached", degraded: true, yearMonth, orgMonthlyUsed, orgStarterCeiling }
          );
        }
      }

      // 3. User & paid tier allowance check
      const evalResult = evaluateAiAllowance({
        userCreditsUsed,
        orgCreditsUsed,
        isEmailVerified,
        subscriptionTier,
        hasByoKey: false,
        globalMonthlyUsed,
        globalMonthlyCeiling: globalCeiling,
        orgMonthlyUsed,
        orgMonthlyCeiling: orgStarterCeiling
      });

      if (!evalResult.allowed) {
        throw new HttpsError("failed-precondition", evalResult.reason || "AI credit limit reached.", {
          reason: isEmailVerified ? "quota-exceeded" : "verify-email",
          creditsUsed: evalResult.creditsUsed,
          maxCredits: evalResult.maxCredits
        });
      }

      // 3b. Atomic daily USD spend cap check & reservation
      if (dailySpendCapEnabled && dailySpendRef && dailyReservationRef) {
        const dailyLedgerData =
          dailySpendDoc &&
          "exists" in dailySpendDoc &&
          dailySpendDoc.exists &&
          typeof dailySpendDoc.data === "function"
            ? (dailySpendDoc.data() as Record<string, unknown>)
            : null;
        const dailyResData =
          dailyResDoc &&
          "exists" in dailyResDoc &&
          dailyResDoc.exists &&
          typeof dailyResDoc.data === "function"
            ? (dailyResDoc.data() as SpendReservationEntry)
            : null;
        const dailyLedger = parseDailySpendLedger(
          dailyLedgerData,
          utcDate,
          dailyCapInfo.effectiveCapUsd,
          fxSnapshot
        );
        const spendPlan = planDailySpendReservation(dailyLedger, dailyResData, {
          executionKey: auditKey,
          utcDate,
          orgId,
          uid,
          requestedUsd: estimatedCostUsd,
          effectiveCapUsd: dailyCapInfo.effectiveCapUsd,
          currency: "USD",
          fxSnapshot,
          traceId: getTraceId() ?? null
        });
        if (!spendPlan.allowed) {
          logger.warn("[AI Daily Spend Cap] Daily USD spend cap reached", {
            action: "dailySpendCap",
            utcDate,
            orgId,
            userId: uid,
            spentUsd: spendPlan.ledger.spentUsd,
            effectiveCapUsd: dailyCapInfo.effectiveCapUsd,
            requestedUsd: estimatedCostUsd
          });
          throw new HttpsError(
            "resource-exhausted",
            `System AI daily spend cap reached for ${utcDate}. Please connect your organization's own API key in AI Settings or try again tomorrow.`,
            {
              reason: "daily-spend-cap-reached",
              degraded: true,
              utcDate,
              spentUsd: spendPlan.ledger.spentUsd,
              effectiveCapUsd: dailyCapInfo.effectiveCapUsd,
              requestedUsd: estimatedCostUsd
            }
          );
        }
        if (spendPlan.mutated) {
          tx.set(dailySpendRef, spendPlan.ledger, { merge: true });
          if (spendPlan.reservation) {
            tx.set(dailyReservationRef, spendPlan.reservation);
          }
        }
      }

      // 4. Atomically increment all counters by the weight
      tx.set(
        userRef,
        {
          aiCreditsUsed: FieldValue.increment(weight),
          lastAiUsedAt: FieldValue.serverTimestamp()
        },
        { merge: true }
      );

      tx.set(
        orgRef,
        {
          aiCreditsUsed: FieldValue.increment(weight),
          [`monthlyAiUsage.${yearMonth}`]: FieldValue.increment(weight),
          lastAiUsedAt: FieldValue.serverTimestamp()
        },
        { merge: true }
      );

      if (identityRef) {
        tx.set(identityRef, { [`monthlyAiUsage.${yearMonth}`]: FieldValue.increment(weight) }, { merge: true });
      }

      tx.set(
        globalUsageRef,
        {
          yearMonth,
          [paid ? "paidCreditsUsed" : "creditsUsed"]: FieldValue.increment(weight),
          lastUsedAt: FieldValue.serverTimestamp()
        },
        { merge: true }
      );

      return { evaluation: evalResult, pool: (paid ? "paid" : "free") as "paid" | "free" };
    });

    // 2. Transaction succeeded: backfill outcome = 'success'
    await backfillAuditRecord(auditRef, {
      outcome: "success",
      creditsUsed: evaluation.creditsUsed,
      creditsCharged: weight,
      pool,
      utcDate,
      dailySpendUsd: estimatedCostUsd
    });

    return {
      ...evaluation,
      auditKey,
      yearMonth,
      creditsCharged: weight,
      utcDate,
      dailySpendUsd: estimatedCostUsd
    };
  } catch (error) {
    // 3. Transaction failed or threw: backfill outcome = 'failure'
    const details = (error instanceof HttpsError ? error.details : {}) as Record<string, unknown> | undefined;
    const isCeiling =
      details?.reason === "global-ceiling-reached" ||
      details?.reason === "org-ceiling-reached" ||
      details?.reason === "daily-spend-cap-reached";
    const ceilingType =
      details?.reason === "global-ceiling-reached"
        ? "global"
        : details?.reason === "daily-spend-cap-reached"
          ? "system"
          : "org";

    await backfillAuditRecord(auditRef, {
      outcome: "failure",
      event: isCeiling ? "ai_ceiling_reached" : "ai_credit_evaluation",
      type: isCeiling ? ceilingType : "user",
      utcDate,
      creditsUsed: typeof details?.globalMonthlyUsed === "number" ? details.globalMonthlyUsed
        : typeof details?.orgMonthlyUsed === "number" ? details.orgMonthlyUsed
        : typeof details?.spentUsd === "number" ? details.spentUsd
        : typeof details?.creditsUsed === "number" ? details.creditsUsed : undefined,
      ceiling: typeof details?.globalCeiling === "number" ? details.globalCeiling
        : typeof details?.orgStarterCeiling === "number" ? details.orgStarterCeiling
        : typeof details?.effectiveCapUsd === "number" ? details.effectiveCapUsd : undefined,
      reason: (details?.reason as string) || (error instanceof Error ? error.message : "transaction_failed")
    });

    throw error;
  }
}

export interface RefundAiCreditResult {
  refunded: boolean;
  auditKey?: string;
  reason?: string;
}

// Applies a signed credit delta to the user, org, monthly and pool counters. Negative deltas never push a
// counter below zero.
function applyCreditDelta(
  tx: { set: (ref: never, data: Record<string, unknown>, opts: { merge: boolean }) => unknown },
  refs: { userRef: unknown; orgRef: unknown; globalUsageRef: unknown },
  current: { user: number; org: number; monthly: number; pool: number },
  delta: number,
  yearMonth: string,
  pool: "paid" | "free"
): void {
  const clamp = (have: number) => (delta < 0 ? -Math.min(have, -delta) : delta);
  const set = (ref: unknown, data: Record<string, unknown>) => tx.set(ref as never, data, { merge: true });
  const du = clamp(current.user);
  const dorg = clamp(current.org);
  const dm = clamp(current.monthly);
  const dp = clamp(current.pool);
  if (du) set(refs.userRef, { aiCreditsUsed: FieldValue.increment(du) });
  if (dorg || dm) {
    const orgUpdate: Record<string, unknown> = {};
    if (dorg) orgUpdate.aiCreditsUsed = FieldValue.increment(dorg);
    if (dm) orgUpdate[`monthlyAiUsage.${yearMonth}`] = FieldValue.increment(dm);
    set(refs.orgRef, orgUpdate);
  }
  if (dp) {
    set(refs.globalUsageRef, {
      yearMonth,
      [pool === "paid" ? "paidCreditsUsed" : "creditsUsed"]: FieldValue.increment(dp)
    });
  }
}

/**
 * Atomically refunds the credit previously reserved/charged on provider failure.
 *
 * Uses `systemAuditLogs/{auditKey}` inside the Firestore transaction as an
 * idempotency lock: only an audit record with `outcome === "success"` and
 * `refunded !== true` can transition to `outcome: "refunded"`, preventing
 * double-refunds even under concurrent retries, and counter decrements are
 * guarded above zero to prevent underflow. The refund returns exactly the weight
 * that was charged (audit `creditsCharged`, 1 for records written before weights).
 */
export async function refundAiCredit(
  db: Firestore,
  uid: string,
  orgId: string,
  allowance: Pick<AllowanceResult, "auditKey" | "yearMonth"> | null | undefined,
  reason = "provider-failure"
): Promise<RefundAiCreditResult> {
  const auditKey = allowance?.auditKey;
  if (!auditKey) {
    return { refunded: false, reason: "no-audit-key" };
  }

  const auditRef = db.doc(`systemAuditLogs/${auditKey}`);
  const userRef = db.doc(`users/${uid}`);
  const orgRef = db.doc(`orgs/${orgId}`);

  return db.runTransaction(async (tx) => {
    const auditDoc = await tx.get(auditRef);
    const outcome = auditDoc.get("outcome") as string | undefined;
    const alreadyRefunded = Boolean(auditDoc.get("refunded"));
    if (alreadyRefunded || outcome === "refunded") {
      return { refunded: false, auditKey, reason: "already-refunded" };
    }
    if (outcome !== "success") {
      return {
        refunded: false,
        auditKey,
        reason: outcome ? `outcome-${outcome}` : "audit-not-found"
      };
    }

    const auditUid = auditDoc.get("uid") as string | undefined;
    const auditOrgId = auditDoc.get("orgId") as string | undefined;
    if ((auditUid && auditUid !== uid) || (auditOrgId && auditOrgId !== orgId)) {
      return { refunded: false, auditKey, reason: "audit-mismatch" };
    }

    const resolvedYearMonth =
      (auditDoc.get("yearMonth") as string | undefined) ||
      allowance.yearMonth ||
      getCurrentYearMonth();
    const globalUsageRef = db.doc(`systemUsage/${resolvedYearMonth}`);
    const resolvedUtcDate = (auditDoc.get("utcDate") as string | undefined) || getUtcDateKey();
    const dailySpendRef = db.doc(`${DAILY_SPEND_COLLECTION}/${resolvedUtcDate}`);
    const dailyReservationRef = db.doc(
      `${DAILY_SPEND_COLLECTION}/${resolvedUtcDate}/${DAILY_SPEND_RESERVATIONS_SUBCOLLECTION}/${auditKey}`
    );
    const pool: "paid" | "free" = auditDoc.get("pool") === "paid" ? "paid" : "free";
    const charged = auditDoc.get("creditsCharged");
    const amount = typeof charged === "number" && charged >= 0 ? charged : 1;

    const [userDoc, orgDoc, globalDoc, dailySpendDoc, dailyResDoc] = await Promise.all([
      tx.get(userRef),
      tx.get(orgRef),
      tx.get(globalUsageRef),
      tx.get(dailySpendRef),
      tx.get(dailyReservationRef)
    ]);

    const monthlyUsageMap = (orgDoc.get("monthlyAiUsage") as Record<string, number> | undefined) || {};
    const orgMonthlyDirect = orgDoc.get(`monthlyAiUsage.${resolvedYearMonth}`) as number | undefined;
    // A verified non-profit's free pool lives on its identity document (todo337); refund it too.
    const refundIdentityKey = orgDoc.get("verifiedIdentityKey") as string | undefined;
    const refundIdentityRef = refundIdentityKey ? db.doc(`identities/${refundIdentityKey}`) : null;
    const refundIdentityDoc = refundIdentityRef ? await tx.get(refundIdentityRef) : null;
    const identityUsed = (refundIdentityDoc?.get(`monthlyAiUsage.${resolvedYearMonth}`) as number | undefined) ?? 0;
    if (refundIdentityRef && pool === "free" && identityUsed > 0 && amount > 0) {
      tx.set(refundIdentityRef, { [`monthlyAiUsage.${resolvedYearMonth}`]: FieldValue.increment(-Math.min(identityUsed, amount)) }, { merge: true });
    }
    applyCreditDelta(
      tx as never,
      { userRef, orgRef, globalUsageRef },
      {
        user: (userDoc.get("aiCreditsUsed") as number) || 0,
        org: (orgDoc.get("aiCreditsUsed") as number) || 0,
        monthly: monthlyUsageMap[resolvedYearMonth] ?? orgMonthlyDirect ?? 0,
        pool: (globalDoc.get(pool === "paid" ? "paidCreditsUsed" : "creditsUsed") as number) || 0
      },
      -amount,
      resolvedYearMonth,
      pool
    );

    const dailyResData =
      dailyResDoc && "exists" in dailyResDoc && dailyResDoc.exists && typeof dailyResDoc.data === "function"
        ? (dailyResDoc.data() as SpendReservationEntry)
        : null;
    if (dailyResData && dailyResData.state === "reserved") {
      const dailyLedgerData =
        dailySpendDoc &&
        "exists" in dailySpendDoc &&
        dailySpendDoc.exists &&
        typeof dailySpendDoc.data === "function"
          ? (dailySpendDoc.data() as Record<string, unknown>)
          : null;
      const dailyLedger = parseDailySpendLedger(dailyLedgerData, resolvedUtcDate);
      const refundPlan = planDailySpendRefund(dailyLedger, dailyResData, { reason });
      if (refundPlan.mutated) {
        tx.set(dailySpendRef, refundPlan.ledger, { merge: true });
        if (refundPlan.reservation) {
          tx.set(dailyReservationRef, refundPlan.reservation);
        }
      }
    }

    tx.set(
      auditRef,
      cleanUndefined({
        outcome: "refunded" as AuditOutcome,
        refunded: true,
        refundReason: reason.slice(0, 500),
        refundedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      }),
      { merge: true }
    );

    return { refunded: true, auditKey };
  });
}

/**
 * Settles a reserved charge to the weight the request actually measured. Moves every counter by the
 * difference (up or down) and records the final weight in the audit record. A zero weight leaves the
 * balance exactly where it was before the request. Idempotent per audit record: it always moves from the
 * recorded `creditsCharged` to the new value, so repeating the same settlement changes nothing.
 */
export async function settleAiCredit(
  db: Firestore,
  uid: string,
  orgId: string,
  allowance: Pick<AllowanceResult, "auditKey" | "yearMonth"> | null | undefined,
  finalWeight: number
): Promise<{ settled: boolean; delta: number }> {
  const auditKey = allowance?.auditKey;
  if (!auditKey) return { settled: false, delta: 0 };
  const weight = Math.max(0, finalWeight);

  const auditRef = db.doc(`systemAuditLogs/${auditKey}`);
  const userRef = db.doc(`users/${uid}`);
  const orgRef = db.doc(`orgs/${orgId}`);

  return db.runTransaction(async (tx) => {
    const auditDoc = await tx.get(auditRef);
    if (auditDoc.get("outcome") !== "success") return { settled: false, delta: 0 };
    const yearMonth =
      (auditDoc.get("yearMonth") as string | undefined) || allowance.yearMonth || getCurrentYearMonth();
    const pool: "paid" | "free" = auditDoc.get("pool") === "paid" ? "paid" : "free";
    const charged = auditDoc.get("creditsCharged");
    const reserved = typeof charged === "number" ? charged : 1;
    const delta = Math.round((weight - reserved) * 1e6) / 1e6;
    const utcDate = (auditDoc.get("utcDate") as string | undefined) || getUtcDateKey();
    const dailySpendRef = db.doc(`${DAILY_SPEND_COLLECTION}/${utcDate}`);
    const dailyReservationRef = db.doc(
      `${DAILY_SPEND_COLLECTION}/${utcDate}/${DAILY_SPEND_RESERVATIONS_SUBCOLLECTION}/${auditKey}`
    );

    const globalUsageRef = db.doc(`systemUsage/${yearMonth}`);
    const [userDoc, orgDoc, globalDoc, dailySpendDoc, dailyResDoc] = await Promise.all([
      delta !== 0 ? tx.get(userRef) : Promise.resolve(null),
      delta !== 0 ? tx.get(orgRef) : Promise.resolve(null),
      delta !== 0 ? tx.get(globalUsageRef) : Promise.resolve(null),
      tx.get(dailySpendRef),
      tx.get(dailyReservationRef)
    ]);

    const dailyResData =
      dailyResDoc && "exists" in dailyResDoc && dailyResDoc.exists && typeof dailyResDoc.data === "function"
        ? (dailyResDoc.data() as SpendReservationEntry)
        : null;
    const actualUsd = roundUsd(weight * getUnitCostUsd());

    if (dailyResData && dailyResData.state === "reserved") {
      const dailyLedgerData =
        dailySpendDoc &&
        "exists" in dailySpendDoc &&
        dailySpendDoc.exists &&
        typeof dailySpendDoc.data === "function"
          ? (dailySpendDoc.data() as Record<string, unknown>)
          : null;
      const dailyLedger = parseDailySpendLedger(dailyLedgerData, utcDate);
      const settlePlan = planDailySpendSettlement(dailyLedger, dailyResData, { actualUsd });
      if (settlePlan.mutated) {
        tx.set(dailySpendRef, settlePlan.ledger, { merge: true });
        if (settlePlan.reservation) {
          tx.set(dailyReservationRef, settlePlan.reservation);
        }
      }
    }

    if (delta === 0) return { settled: true, delta: 0 };

    const monthlyUsageMap = (orgDoc?.get("monthlyAiUsage") as Record<string, number> | undefined) || {};
    applyCreditDelta(
      tx as never,
      { userRef, orgRef, globalUsageRef },
      {
        user: (userDoc?.get("aiCreditsUsed") as number) || 0,
        org: (orgDoc?.get("aiCreditsUsed") as number) || 0,
        monthly: monthlyUsageMap[yearMonth] ?? 0,
        pool: (globalDoc?.get(pool === "paid" ? "paidCreditsUsed" : "creditsUsed") as number) || 0
      },
      delta,
      yearMonth,
      pool
    );
    tx.set(
      auditRef,
      {
        creditsCharged: weight,
        dailySpendUsd: actualUsd,
        settledAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      },
      { merge: true }
    );
    return { settled: true, delta };
  });
}

export interface CreditProtectionResult<T> {
  result: T;
  allowance: AllowanceResult | null;
  walletDeduction?: DeductionHookOutcome;
}

function inferCreditOperationType(entryPoint?: AiEntryPoint): CreditOperationType {
  switch (entryPoint) {
    case "parser repair":
      return "parserRepair";
    case "action draft":
      return "draftAction";
    case "question round":
      return "refineTension";
    case "review":
      return "modelReview";
    case "model draft":
    default:
      return "draftModel";
  }
}

/**
 * Guards an AI provider operation with atomic credit reservation + compensating refund.
 *
 * Chosen over consume-after-reply because consuming atomically before calling the provider
 * prevents concurrent requests near the ration boundary (e.g. 9/10 starter credits) from
 * double-spending past the limit, while the transactional `refundAiCredit` rollback on
 * any thrown error ensures failed calls never cost a credit.
 *
 * The reservation is `reserveEntryPoint`'s weight from AI_METER_TABLE (or options.reserveWeight). When
 * `settle` is given, it returns the weight the finished request measured, and the charge is moved to it.
 */
export async function withAiCreditProtection<T>(
  db: Firestore,
  uid: string,
  orgId: string,
  auth: { token?: { email_verified?: boolean } },
  useSystemFallback: boolean,
  work: (allowance: AllowanceResult | null) => Promise<T>,
  options: {
    creditOptions?: ConsumeAiCreditOptions;
    onRefundError?: (error: unknown) => void;
    reserveEntryPoint?: AiEntryPoint;
    reserveWeight?: number;
    settle?: (result: T) => number;
    operationType?: CreditOperationType;
    creditStore?: OrgCreditStore;
    walletReserveCredits?: number;
    walletSettleCredits?: (result: T) => number;
    requireInitializedWallet?: boolean;
    executionKey?: string;
  } = {}
): Promise<CreditProtectionResult<T>> {
  const reserve =
    options.reserveWeight ??
    (options.reserveEntryPoint ? AI_METER_TABLE.reserveWeights[options.reserveEntryPoint] : undefined) ??
    options.creditOptions?.weight;

  const runAllowanceProtectedWork = async (): Promise<{ result: T; allowance: AllowanceResult | null }> => {
    const allowance = useSystemFallback
      ? await verifyAndConsumeAiCredit(db, uid, orgId, auth, {
          ...options.creditOptions,
          ...(reserve !== undefined ? { weight: reserve } : {})
        })
      : null;

    try {
      const result = await work(allowance);
      if (allowance && options.settle) {
        try {
          const finalWeight = options.settle(result);
          const settled = await settleAiCredit(db, uid, orgId, allowance, finalWeight);
          if (settled.settled) allowance.creditsCharged = Math.max(0, finalWeight);
        } catch (settleError) {
          // The reservation stands (it is never lower than a failed settlement's intent by more than one op).
          logger.error("[AI Credit Settle] Failed to settle credit to measured weight", {}, settleError);
          options.onRefundError?.(settleError);
        }
      }
      return { result, allowance };
    } catch (error) {
      if (allowance) {
        try {
          const reason = error instanceof Error ? error.message : String(error);
          await refundAiCredit(db, uid, orgId, allowance, reason);
        } catch (refundError) {
          logger.error("[AI Credit Refund] Failed to refund credit after provider error", {}, refundError);
          options.onRefundError?.(refundError);
        }
      }
      throw error;
    }
  };

  const shouldCheckOrgWallet =
    useSystemFallback || Boolean(options.requireInitializedWallet) || Boolean(options.creditStore);

  if (!shouldCheckOrgWallet) {
    return runAllowanceProtectedWork();
  }

  const operationType = options.operationType ?? inferCreditOperationType(options.reserveEntryPoint);
  const settleFn = options.walletSettleCredits ?? options.settle;
  const walletProtected = await withDirectAiCreditDeduction(
    {
      orgId,
      uid,
      operationType,
      executionKey: options.executionKey,
      reserveCredits: options.walletReserveCredits ?? reserve,
      ...(settleFn ? { settleCredits: (inner: { result: T; allowance: AllowanceResult | null }) => settleFn(inner.result) } : {}),
      store: options.creditStore ?? firestoreOrgCreditStore(() => db),
      requireInitializedWallet: options.requireInitializedWallet,
      onRollbackError: options.onRefundError
    },
    runAllowanceProtectedWork
  );

  return {
    result: walletProtected.result.result,
    allowance: walletProtected.result.allowance,
    walletDeduction: walletProtected.deduction
  };
}
/**
 * Callable endpoint to inspect the current AI allowance status for a user/org.
 */
export const getAiAllowanceStatus = onCall(withCorrelation("getAiAllowanceStatus", async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Please sign in.");
  const uid = request.auth.uid;
  const { orgId } = request.data || {};
  if (typeof orgId !== "string" || !orgId) {
    throw new HttpsError("invalid-argument", "orgId is required.");
  }
  const db = getFirestore();
  const yearMonth = getCurrentYearMonth();
  const [userDoc, orgDoc, settingsDoc, globalDoc] = await Promise.all([
    db.doc(`users/${uid}`).get(),
    db.doc(`orgs/${orgId}`).get(),
    db.doc(`orgAiSettings/${orgId}`).get(),
    db.doc(`systemUsage/${yearMonth}`).get()
  ]);

  const hasByoKey = Boolean(settingsDoc.exists && settingsDoc.get("provider"));
  const verifiedStatus = (orgDoc.get("verifiedStatus") as string) || undefined;
  const byoUsageDoc = await db.doc(`orgByoUsage/${orgId}`).get();
  const byoMonthlyUsed = (byoUsageDoc.get(`calls.${yearMonth}`) as number) || 0;
  const userCreditsUsed = (userDoc.get("aiCreditsUsed") as number) || 0;
  const orgCreditsUsed = (orgDoc.get("aiCreditsUsed") as number) || 0;
  const subscriptionTier = (orgDoc.get("subscriptionTier") as string) || "community";
  const isEmailVerified = Boolean(request.auth.token?.email_verified);

  const globalMonthlyUsed = (globalDoc.get("creditsUsed") as number) || 0;
  const monthlyUsageMap = (orgDoc.get("monthlyAiUsage") as Record<string, number>) || {};
  const orgMonthlyUsed = monthlyUsageMap[yearMonth] || 0;
  let poolMonthlyUsed = orgMonthlyUsed;
  const statusIdentityKey = orgDoc.get("verifiedIdentityKey") as string | undefined;
  if (statusIdentityKey) {
    const idDoc = await db.doc(`identities/${statusIdentityKey}`).get();
    const pool = resolveIdentityPool(idDoc.exists ? (idDoc.data() as IdentityDocData) : undefined, yearMonth, new Date(), getEligibilityConfig());
    if (pool.active) poolMonthlyUsed = pool.used;
  }
  const dynamicGlobalCeiling = await resolveGlobalMonthlyCeiling(db);

  return evaluateAiAllowance({
    userCreditsUsed,
    orgCreditsUsed,
    isEmailVerified,
    subscriptionTier,
    hasByoKey,
    verifiedStatus,
    byoMonthlyUsed,
    globalMonthlyUsed,
    globalMonthlyCeiling: dynamicGlobalCeiling,
    orgMonthlyUsed: poolMonthlyUsed,
    orgMonthlyCeiling: getOrgStarterMonthlyCeiling()
  });
}));


