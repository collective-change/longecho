/**
 * Gross Margin & Resource Consumption Telemetry Projection (todo639).
 *
 * Aggregates organization credit consumption (from `orgs` wallets + `orgUsageBuckets`)
 * against live provider expenditures (LLM token cost from `aiUsage`, Firestore
 * read/write/delete operations, and storage footprint), computes overall gross margin
 * against the ~80% target, and detects organization-level high-consumption anomalies.
 *
 * Publishes a sanitized, versioned projection (`schemaVersion: 1`) into the private
 * `longecho-ops` Firestore project at `projections/marginTelemetry` so the Executive
 * Business Dashboard (`longecho-ops/dashboard/index.html`) never holds a `mipa-2`
 * credential and no internal telemetry is exposed on public/marketing surfaces.
 */

import { onSchedule } from "firebase-functions/v2/scheduler";
import { defineSecret } from "firebase-functions/params";
import { initializeApp, getApps, cert } from "firebase-admin/app";
import { Firestore, getFirestore } from "firebase-admin/firestore";
import { AI_USAGE_COLLECTION, computeUsageCostUsd } from "../ai/usageMetering";
import {
  ORG_WALLETS_COLLECTION,
  USAGE_BUCKETS_COLLECTION,
  roundCredits
} from "../billing/creditLedger";
import { withRetry, RetryOptions } from "../retry";
import { CircuitBreaker } from "../utils/circuitBreaker";
import { isFeatureEnabled } from "../utils/featureFlags";
import { getTraceId, logger, runWithContext } from "../utils/logger";
import {
  isOpsProjectionSecretEnabled,
  OPS_PROJECTION_COLLECTION,
  OPS_PROJECTION_SECRET_NAME
} from "./aiUsageProjection";

export const MARGIN_TELEMETRY_SCHEMA_VERSION = 1;
export const GROSS_MARGIN_TELEMETRY_FLAG = "grossMarginTelemetry";
export const MARGIN_TELEMETRY_PROJECTION_DOC = "marginTelemetry";

export const TARGET_GROSS_MARGIN_PERCENT = 80;
export const WARNING_GROSS_MARGIN_PERCENT = 65;
export const CREDIT_VALUE_USD = 0.01;

export const DEFAULT_TELEMETRY_QUERY_LIMITS = {
  maxOrgs: 500,
  maxAiUsageRows: 5000,
  maxUsageBuckets: 5000
} as const;

export interface ProviderUnitRates {
  readUsdPer100k: number;
  writeUsdPer100k: number;
  deleteUsdPer100k: number;
  storageUsdPerGbMonth: number;
  dailyFreeReads: number;
  dailyFreeWrites: number;
  dailyFreeDeletes: number;
  orgFreeStorageBytes: number;
}

export const GCP_PROVIDER_UNIT_RATES: Readonly<ProviderUnitRates> = {
  readUsdPer100k: 0.036,
  writeUsdPer100k: 0.108,
  deleteUsdPer100k: 0.012,
  storageUsdPerGbMonth: 0.18,
  dailyFreeReads: 50_000,
  dailyFreeWrites: 20_000,
  dailyFreeDeletes: 20_000,
  orgFreeStorageBytes: 50 * 1024 * 1024
};

export interface AnomalyDetectionThresholds {
  spikeMultiplierWarning: number;
  spikeMultiplierCritical: number;
  spikeMinRecentCredits: number;
  zScoreWarning: number;
  zScoreCritical: number;
  monthlyBurnCreditsWarning: number;
  monthlyBurnCreditsCritical: number;
  monthlyProviderCostWarningUsd: number;
  monthlyProviderCostCriticalUsd: number;
  orgMarginWarningPercent: number;
  orgMarginCriticalPercent: number;
  orgMarginMinProviderCostUsd: number;
  firestoreOpsWarning: number;
  firestoreOpsCritical: number;
  storageBytesWarning: number;
  storageBytesCritical: number;
}

export const DEFAULT_ANOMALY_THRESHOLDS: Readonly<AnomalyDetectionThresholds> = {
  spikeMultiplierWarning: 3.0,
  spikeMultiplierCritical: 5.0,
  spikeMinRecentCredits: 25,
  zScoreWarning: 2.5,
  zScoreCritical: 3.5,
  monthlyBurnCreditsWarning: 2_500,
  monthlyBurnCreditsCritical: 10_000,
  monthlyProviderCostWarningUsd: 5.0,
  monthlyProviderCostCriticalUsd: 20.0,
  orgMarginWarningPercent: 70,
  orgMarginCriticalPercent: 50,
  orgMarginMinProviderCostUsd: 0.25,
  firestoreOpsWarning: 100_000,
  firestoreOpsCritical: 500_000,
  storageBytesWarning: 250 * 1024 * 1024,
  storageBytesCritical: 1024 * 1024 * 1024
};

export type GrossMarginHealthStatus = "healthy" | "warning" | "critical" | "pre_launch";
export type AnomalySeverity = "warning" | "critical";
export type AnomalyTriggerCode =
  | "spike_multiplier"
  | "spike_zscore"
  | "high_monthly_burn"
  | "margin_erosion"
  | "firestore_ops_spike"
  | "storage_overage";

export interface OrgTelemetryInput {
  orgId: string;
  tier?: string;
  isPaying?: boolean;
  creditsConsumedMonth: number;
  creditsConsumedRecent24h?: number;
  rollingDailyBaselineCredits?: number;
  directAiCredits?: number;
  directBatchCredits?: number;
  bucketedDbCredits?: number;
  llmTokensUsd: number;
  llmCalls?: number;
  firestoreReads: number;
  firestoreWrites: number;
  firestoreDeletes: number;
  storageBytes: number;
  billedRevenueUsd?: number;
}

export interface MarginTelemetrySnapshotInput {
  yearMonth?: string;
  orgs: OrgTelemetryInput[];
  /** Optional platform-level billed revenue override (e.g. Paddle settled USD for the month). */
  billedRevenueUsd?: number;
  /** Optional platform-level unattributed LLM burn (e.g. internal/system calls). */
  unattributedLlmUsd?: number;
  /** Optional override for elapsed days in the current month (1..31) for monthly projection. */
  elapsedDaysInMonth?: number;
  /** Optional override for total days in the current month (28..31). */
  totalDaysInMonth?: number;
}

export interface GrossMarginSummary {
  grossMarginPercent: number | null;
  targetGrossMarginPercent: number;
  warningFloorPercent: number;
  deltaFromTargetPercent: number | null;
  status: GrossMarginHealthStatus;
  creditValueUsd: number;
  recognizedRevenueUsd: number;
  creditRevenueEquivalentUsd: number;
  totalProviderCostUsd: number;
  burnToCreditRatio: number | null;
}

export interface ProviderBurnBreakdown {
  llmTokensUsd: number;
  firestoreOpsUsd: number;
  storageUsd: number;
  totalProviderCostUsd: number;
  projectedMonthlyBurnUsd: number;
  projectedMonthlyCreditRevenueUsd: number;
  firestoreTotalReads: number;
  firestoreTotalWrites: number;
  firestoreTotalDeletes: number;
  totalStorageBytes: number;
  totalStorageGb: number;
}

export interface CustomerConsumptionSummary {
  totalCreditsConsumed: number;
  creditRevenueEquivalentUsd: number;
  billedRevenueUsd: number;
  directAiCredits: number;
  directBatchCredits: number;
  bucketedDbCredits: number;
  activeOrgsCount: number;
  payingOrgsCount: number;
}

export interface OrgConsumptionAlert {
  orgId: string;
  tier: string;
  severity: AnomalySeverity;
  triggers: AnomalyTriggerCode[];
  creditsConsumedMonth: number;
  creditsConsumedRecent24h: number;
  rollingDailyBaselineCredits: number;
  spikeMultiplier: number | null;
  zScore: number | null;
  providerCostUsd: number;
  llmTokensUsd: number;
  firestoreOpsUsd: number;
  storageUsd: number;
  firestoreTotalOps: number;
  storageBytes: number;
  orgGrossMarginPercent: number | null;
  recommendedAction: string;
}

export interface OrgAnomalyMonitorSummary {
  alertCount: number;
  criticalCount: number;
  warningCount: number;
  totalOrgsScanned: number;
  thresholds: AnomalyDetectionThresholds;
  alerts: OrgConsumptionAlert[];
}

export interface GrossMarginTelemetryProjection {
  schemaVersion: number;
  executionKey: string;
  yearMonth: string;
  updatedAt: string;
  source: "mipa-2";
  traceId: string | null;
  grossMargin: GrossMarginSummary;
  providerBurn: ProviderBurnBreakdown;
  customerConsumption: CustomerConsumptionSummary;
  anomalyMonitor: OrgAnomalyMonitorSummary;
}

// Keep conditional secret binding aligned with aiUsageProjection so deploy manifest
// omits OPS_PROJECTION_WRITER_KEY unless ENABLE_OPS_PROJECTION_SECRET=true.
const opsProjectionWriterKey = isOpsProjectionSecretEnabled()
  ? defineSecret("OPS_PROJECTION_WRITER_KEY")
  : null;

const OPS_WRITE_CIRCUIT_BREAKER = new CircuitBreaker({
  name: "longecho-ops-margin-telemetry-write",
  failureThreshold: 3,
  cooldownMs: 30_000,
  timeoutMs: 10_000
});

const DEFAULT_PUBLISH_RETRY: RetryOptions = {
  maxAttempts: 3,
  baseDelayMs: 150,
  maxDelayMs: 1500
};

function roundUsd(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1e4) / 1e4;
}

function roundPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

function nonNeg(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

export function formatYearMonth(date: Date): string {
  return date.toISOString().slice(0, 7);
}

export function getDaysInUtcMonth(date: Date): number {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
}

export function buildMarginTelemetryExecutionKey(now: Date = new Date()): string {
  const iso = now.toISOString();
  const ym = iso.slice(0, 7);
  const hourBucket = iso.slice(0, 13);
  return `margin-telemetry:${ym}:${hourBucket}`;
}

/**
 * Computes live provider infrastructure cost in USD from raw LLM spend,
 * Firestore read/write/delete operations, and storage footprint.
 */
export function computeProviderResourceCosts(
  input: {
    llmTokensUsd: number;
    firestoreReads: number;
    firestoreWrites: number;
    firestoreDeletes: number;
    storageBytes: number;
    elapsedDaysInMonth?: number;
    applyFreeTier?: boolean;
    orgCountForStorageAllowance?: number;
  },
  rates: ProviderUnitRates = GCP_PROVIDER_UNIT_RATES
): {
  llmTokensUsd: number;
  firestoreOpsUsd: number;
  storageUsd: number;
  totalProviderCostUsd: number;
} {
  const days = Math.max(1, Math.min(31, Math.floor(input.elapsedDaysInMonth ?? 1)));
  const applyFree = input.applyFreeTier === true;

  const billableReads = applyFree
    ? Math.max(0, nonNeg(input.firestoreReads) - rates.dailyFreeReads * days)
    : nonNeg(input.firestoreReads);
  const billableWrites = applyFree
    ? Math.max(0, nonNeg(input.firestoreWrites) - rates.dailyFreeWrites * days)
    : nonNeg(input.firestoreWrites);
  const billableDeletes = applyFree
    ? Math.max(0, nonNeg(input.firestoreDeletes) - rates.dailyFreeDeletes * days)
    : nonNeg(input.firestoreDeletes);

  const firestoreOpsUsd = roundUsd(
    (billableReads / 100_000) * rates.readUsdPer100k +
      (billableWrites / 100_000) * rates.writeUsdPer100k +
      (billableDeletes / 100_000) * rates.deleteUsdPer100k
  );

  const freeBytes = applyFree
    ? Math.max(0, input.orgCountForStorageAllowance ?? 0) * rates.orgFreeStorageBytes
    : 0;
  const billableBytes = Math.max(0, nonNeg(input.storageBytes) - freeBytes);
  const billableGb = billableBytes / (1024 * 1024 * 1024);
  const storageUsd = roundUsd(billableGb * rates.storageUsdPerGbMonth);

  const llmTokensUsd = roundUsd(nonNeg(input.llmTokensUsd));
  const totalProviderCostUsd = roundUsd(llmTokensUsd + firestoreOpsUsd + storageUsd);

  return {
    llmTokensUsd,
    firestoreOpsUsd,
    storageUsd,
    totalProviderCostUsd
  };
}

/**
 * Evaluates overall Gross Margin % against the 80% target.
 */
export function computeGrossMarginSummary(input: {
  totalCreditsConsumed: number;
  billedRevenueUsd?: number;
  totalProviderCostUsd: number;
  targetGrossMarginPercent?: number;
  warningFloorPercent?: number;
  creditValueUsd?: number;
}): GrossMarginSummary {
  const target = input.targetGrossMarginPercent ?? TARGET_GROSS_MARGIN_PERCENT;
  const warningFloor = input.warningFloorPercent ?? WARNING_GROSS_MARGIN_PERCENT;
  const creditVal = input.creditValueUsd ?? CREDIT_VALUE_USD;

  const credits = nonNeg(input.totalCreditsConsumed);
  const creditRevenueEquivalentUsd = roundUsd(credits * creditVal);
  const billedRevenue = nonNeg(input.billedRevenueUsd ?? 0);
  // Recognized revenue uses the greater of billed revenue or consumed credit value
  // so credit drawdowns are immediately reflected in unit-economics margin tracking.
  const recognizedRevenueUsd = roundUsd(Math.max(billedRevenue, creditRevenueEquivalentUsd));
  const providerCost = roundUsd(nonNeg(input.totalProviderCostUsd));

  if (recognizedRevenueUsd <= 0) {
    return {
      grossMarginPercent: null,
      targetGrossMarginPercent: target,
      warningFloorPercent: warningFloor,
      deltaFromTargetPercent: null,
      status: "pre_launch",
      creditValueUsd: creditVal,
      recognizedRevenueUsd: 0,
      creditRevenueEquivalentUsd,
      totalProviderCostUsd: providerCost,
      burnToCreditRatio: null
    };
  }

  const rawMargin = ((recognizedRevenueUsd - providerCost) / recognizedRevenueUsd) * 100;
  const grossMarginPercent = roundPct(Math.max(-100, Math.min(100, rawMargin)));
  const deltaFromTargetPercent = roundPct(grossMarginPercent - target);
  const burnToCreditRatio = roundUsd(providerCost / recognizedRevenueUsd);

  let status: GrossMarginHealthStatus;
  if (grossMarginPercent >= target) {
    status = "healthy";
  } else if (grossMarginPercent >= warningFloor) {
    status = "warning";
  } else {
    status = "critical";
  }

  return {
    grossMarginPercent,
    targetGrossMarginPercent: target,
    warningFloorPercent: warningFloor,
    deltaFromTargetPercent,
    status,
    creditValueUsd: creditVal,
    recognizedRevenueUsd,
    creditRevenueEquivalentUsd,
    totalProviderCostUsd: providerCost,
    burnToCreditRatio
  };
}

function recommendedActionForTriggers(triggers: AnomalyTriggerCode[], severity: AnomalySeverity): string {
  if (triggers.includes("spike_multiplier") || triggers.includes("spike_zscore")) {
    return severity === "critical"
      ? "Inspect AI/batch retry loops immediately; verify rate-limit & daily spend cap."
      : "Review recent 24h org activity for sudden burst or bulk import.";
  }
  if (triggers.includes("margin_erosion")) {
    return "Audit credit pricing weights vs. model token mix for this org.";
  }
  if (triggers.includes("firestore_ops_spike")) {
    return "Inspect query hot-spots and verify 60-minute usage bucket aggregation.";
  }
  if (triggers.includes("storage_overage")) {
    return "Verify storage overage metering (90 Credits/GB-mo) and archive stale revisions.";
  }
  return "Monitor monthly burn trajectory and confirm auto-reload / credit balance headroom.";
}

/**
 * Detects runaway consumption anomalies, sudden spikes, and margin erosion across organizations.
 */
export function detectOrgConsumptionAnomalies(
  orgs: OrgTelemetryInput[],
  thresholds: AnomalyDetectionThresholds = DEFAULT_ANOMALY_THRESHOLDS,
  rates: ProviderUnitRates = GCP_PROVIDER_UNIT_RATES
): OrgAnomalyMonitorSummary {
  const safeOrgs = Array.isArray(orgs) ? orgs : [];

  // Compute peer population mean & standard deviation over monthly credits consumed
  const monthlyValues = safeOrgs.map((o) => nonNeg(o.creditsConsumedMonth));
  const mean =
    monthlyValues.length > 0
      ? monthlyValues.reduce((sum, v) => sum + v, 0) / monthlyValues.length
      : 0;
  const variance =
    monthlyValues.length > 1
      ? monthlyValues.reduce((sum, v) => sum + (v - mean) ** 2, 0) / monthlyValues.length
      : 0;
  const stdDev = Math.sqrt(variance);

  const alerts: OrgConsumptionAlert[] = [];

  for (const org of safeOrgs) {
    const creditsMonth = roundCredits(nonNeg(org.creditsConsumedMonth));
    const credits24h = roundCredits(nonNeg(org.creditsConsumedRecent24h ?? 0));
    const baselineDaily = roundCredits(nonNeg(org.rollingDailyBaselineCredits ?? 0));

    const costs = computeProviderResourceCosts(
      {
        llmTokensUsd: nonNeg(org.llmTokensUsd),
        firestoreReads: nonNeg(org.firestoreReads),
        firestoreWrites: nonNeg(org.firestoreWrites),
        firestoreDeletes: nonNeg(org.firestoreDeletes),
        storageBytes: nonNeg(org.storageBytes),
        applyFreeTier: false
      },
      rates
    );

    const firestoreTotalOps = Math.round(
      nonNeg(org.firestoreReads) + nonNeg(org.firestoreWrites) + nonNeg(org.firestoreDeletes)
    );
    const storageBytes = Math.round(nonNeg(org.storageBytes));
    const orgRevUsd = roundUsd(Math.max(nonNeg(org.billedRevenueUsd ?? 0), creditsMonth * CREDIT_VALUE_USD));
    const orgMarginPct =
      orgRevUsd > 0
        ? roundPct(Math.max(-100, Math.min(100, ((orgRevUsd - costs.totalProviderCostUsd) / orgRevUsd) * 100)))
        : costs.totalProviderCostUsd > 0
          ? -100
          : null;

    const spikeMultiplier =
      baselineDaily > 0 && credits24h > 0 ? roundPct(credits24h / baselineDaily) : null;
    const zScore =
      safeOrgs.length >= 3 && stdDev > 0 && creditsMonth > mean
        ? roundPct((creditsMonth - mean) / stdDev)
        : null;

    const triggers: AnomalyTriggerCode[] = [];
    let severity: AnomalySeverity | null = null;

    const bump = (next: AnomalySeverity) => {
      if (next === "critical" || severity === null) {
        severity = next;
      }
    };

    // 1. Sudden 24h spike vs rolling baseline
    if (spikeMultiplier !== null && credits24h >= thresholds.spikeMinRecentCredits) {
      if (spikeMultiplier >= thresholds.spikeMultiplierCritical) {
        triggers.push("spike_multiplier");
        bump("critical");
      } else if (spikeMultiplier >= thresholds.spikeMultiplierWarning) {
        triggers.push("spike_multiplier");
        bump("warning");
      }
    }

    // 2. Peer-group statistical outlier (z-score)
    if (zScore !== null && creditsMonth >= thresholds.spikeMinRecentCredits) {
      if (zScore >= thresholds.zScoreCritical) {
        triggers.push("spike_zscore");
        bump("critical");
      } else if (zScore >= thresholds.zScoreWarning) {
        triggers.push("spike_zscore");
        bump("warning");
      }
    }

    // 3. High monthly burn (credits or raw provider cost)
    if (
      creditsMonth >= thresholds.monthlyBurnCreditsCritical ||
      costs.totalProviderCostUsd >= thresholds.monthlyProviderCostCriticalUsd
    ) {
      triggers.push("high_monthly_burn");
      bump("critical");
    } else if (
      creditsMonth >= thresholds.monthlyBurnCreditsWarning ||
      costs.totalProviderCostUsd >= thresholds.monthlyProviderCostWarningUsd
    ) {
      triggers.push("high_monthly_burn");
      bump("warning");
    }

    // 4. Org-level gross margin erosion
    if (
      orgMarginPct !== null &&
      costs.totalProviderCostUsd >= thresholds.orgMarginMinProviderCostUsd
    ) {
      if (orgMarginPct < thresholds.orgMarginCriticalPercent) {
        triggers.push("margin_erosion");
        bump("critical");
      } else if (orgMarginPct < thresholds.orgMarginWarningPercent) {
        triggers.push("margin_erosion");
        bump("warning");
      }
    }

    // 5. Runaway Firestore ops
    if (firestoreTotalOps >= thresholds.firestoreOpsCritical) {
      triggers.push("firestore_ops_spike");
      bump("critical");
    } else if (firestoreTotalOps >= thresholds.firestoreOpsWarning) {
      triggers.push("firestore_ops_spike");
      bump("warning");
    }

    // 6. Storage overage
    if (storageBytes >= thresholds.storageBytesCritical) {
      triggers.push("storage_overage");
      bump("critical");
    } else if (storageBytes >= thresholds.storageBytesWarning) {
      triggers.push("storage_overage");
      bump("warning");
    }

    if (triggers.length > 0 && severity !== null) {
      alerts.push({
        orgId: String(org.orgId || "unknown"),
        tier: String(org.tier || "community"),
        severity,
        triggers,
        creditsConsumedMonth: creditsMonth,
        creditsConsumedRecent24h: credits24h,
        rollingDailyBaselineCredits: baselineDaily,
        spikeMultiplier,
        zScore,
        providerCostUsd: costs.totalProviderCostUsd,
        llmTokensUsd: costs.llmTokensUsd,
        firestoreOpsUsd: costs.firestoreOpsUsd,
        storageUsd: costs.storageUsd,
        firestoreTotalOps,
        storageBytes,
        orgGrossMarginPercent: orgMarginPct,
        recommendedAction: recommendedActionForTriggers(triggers, severity)
      });
    }
  }

  // Sort: critical first, then highest provider cost, then highest monthly credits
  alerts.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === "critical" ? -1 : 1;
    if (b.providerCostUsd !== a.providerCostUsd) return b.providerCostUsd - a.providerCostUsd;
    return b.creditsConsumedMonth - a.creditsConsumedMonth;
  });

  const criticalCount = alerts.filter((a) => a.severity === "critical").length;
  const warningCount = alerts.filter((a) => a.severity === "warning").length;

  return {
    alertCount: alerts.length,
    criticalCount,
    warningCount,
    totalOrgsScanned: safeOrgs.length,
    thresholds: { ...thresholds },
    alerts
  };
}

/**
 * Pure aggregator producing the full `GrossMarginTelemetryProjection` document.
 */
export function computeGrossMarginTelemetryProjection(
  snapshot: MarginTelemetrySnapshotInput,
  now: Date = new Date(),
  options: {
    thresholds?: AnomalyDetectionThresholds;
    rates?: ProviderUnitRates;
    traceId?: string | null;
  } = {}
): GrossMarginTelemetryProjection {
  const rates = options.rates ?? GCP_PROVIDER_UNIT_RATES;
  const thresholds = options.thresholds ?? DEFAULT_ANOMALY_THRESHOLDS;
  const yearMonth = snapshot.yearMonth || formatYearMonth(now);
  const totalDays = Math.max(28, Math.min(31, snapshot.totalDaysInMonth ?? getDaysInUtcMonth(now)));
  const elapsedDays = Math.max(1, Math.min(totalDays, snapshot.elapsedDaysInMonth ?? now.getUTCDate()));

  const orgs = Array.isArray(snapshot.orgs) ? snapshot.orgs : [];

  let totalCreditsConsumed = 0;
  let directAiCredits = 0;
  let directBatchCredits = 0;
  let bucketedDbCredits = 0;
  let activeOrgsCount = 0;
  let payingOrgsCount = 0;
  let orgBilledRevenueSum = 0;

  let totalLlmTokensUsd = nonNeg(snapshot.unattributedLlmUsd ?? 0);
  let totalReads = 0;
  let totalWrites = 0;
  let totalDeletes = 0;
  let totalStorageBytes = 0;

  for (const org of orgs) {
    const credits = nonNeg(org.creditsConsumedMonth);
    totalCreditsConsumed += credits;
    directAiCredits += nonNeg(org.directAiCredits ?? 0);
    directBatchCredits += nonNeg(org.directBatchCredits ?? 0);
    bucketedDbCredits += nonNeg(org.bucketedDbCredits ?? 0);
    orgBilledRevenueSum += nonNeg(org.billedRevenueUsd ?? 0);

    const llmUsd = nonNeg(org.llmTokensUsd);
    const reads = nonNeg(org.firestoreReads);
    const writes = nonNeg(org.firestoreWrites);
    const deletes = nonNeg(org.firestoreDeletes);
    const storage = nonNeg(org.storageBytes);

    totalLlmTokensUsd += llmUsd;
    totalReads += reads;
    totalWrites += writes;
    totalDeletes += deletes;
    totalStorageBytes += storage;

    if (credits > 0 || llmUsd > 0 || reads + writes + deletes > 0) {
      activeOrgsCount++;
    }
    if (org.isPaying === true || nonNeg(org.billedRevenueUsd ?? 0) > 0) {
      payingOrgsCount++;
    }
  }

  totalCreditsConsumed = roundCredits(totalCreditsConsumed);
  directAiCredits = roundCredits(directAiCredits);
  directBatchCredits = roundCredits(directBatchCredits);
  bucketedDbCredits = roundCredits(bucketedDbCredits);

  const billedRevenueUsd = roundUsd(
    snapshot.billedRevenueUsd !== undefined ? nonNeg(snapshot.billedRevenueUsd) : orgBilledRevenueSum
  );

  const costs = computeProviderResourceCosts(
    {
      llmTokensUsd: totalLlmTokensUsd,
      firestoreReads: totalReads,
      firestoreWrites: totalWrites,
      firestoreDeletes: totalDeletes,
      storageBytes: totalStorageBytes,
      elapsedDaysInMonth: elapsedDays,
      applyFreeTier: true,
      orgCountForStorageAllowance: Math.max(1, orgs.length)
    },
    rates
  );

  const projectionFactor = totalDays / elapsedDays;
  const projectedMonthlyBurnUsd = roundUsd(costs.totalProviderCostUsd * projectionFactor);
  const creditRevenueEquivalentUsd = roundUsd(totalCreditsConsumed * CREDIT_VALUE_USD);
  const projectedMonthlyCreditRevenueUsd = roundUsd(creditRevenueEquivalentUsd * projectionFactor);

  const grossMargin = computeGrossMarginSummary({
    totalCreditsConsumed,
    billedRevenueUsd,
    totalProviderCostUsd: costs.totalProviderCostUsd
  });

  const anomalyMonitor = detectOrgConsumptionAnomalies(orgs, thresholds, rates);

  return {
    schemaVersion: MARGIN_TELEMETRY_SCHEMA_VERSION,
    executionKey: buildMarginTelemetryExecutionKey(now),
    yearMonth,
    updatedAt: now.toISOString(),
    source: "mipa-2",
    traceId: options.traceId ?? getTraceId() ?? null,
    grossMargin,
    providerBurn: {
      llmTokensUsd: costs.llmTokensUsd,
      firestoreOpsUsd: costs.firestoreOpsUsd,
      storageUsd: costs.storageUsd,
      totalProviderCostUsd: costs.totalProviderCostUsd,
      projectedMonthlyBurnUsd,
      projectedMonthlyCreditRevenueUsd,
      firestoreTotalReads: Math.round(totalReads),
      firestoreTotalWrites: Math.round(totalWrites),
      firestoreTotalDeletes: Math.round(totalDeletes),
      totalStorageBytes: Math.round(totalStorageBytes),
      totalStorageGb: roundUsd(totalStorageBytes / (1024 * 1024 * 1024))
    },
    customerConsumption: {
      totalCreditsConsumed,
      creditRevenueEquivalentUsd,
      billedRevenueUsd,
      directAiCredits,
      directBatchCredits,
      bucketedDbCredits,
      activeOrgsCount,
      payingOrgsCount
    },
    anomalyMonitor
  };
}

/**
 * Reads bounded organization wallet, AI usage, and bucketed DB usage snapshots from `mipa-2`.
 */
export async function readMarginTelemetrySnapshot(
  source: Firestore,
  now: Date = new Date(),
  limits: { maxOrgs?: number; maxAiUsageRows?: number; maxUsageBuckets?: number } = {}
): Promise<MarginTelemetrySnapshotInput> {
  const yearMonth = formatYearMonth(now);
  const monthStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0);
  const recent24hStartMs = now.getTime() - 24 * 60 * 60 * 1000;
  const elapsedDays = Math.max(1, now.getUTCDate());

  const maxOrgs = limits.maxOrgs ?? DEFAULT_TELEMETRY_QUERY_LIMITS.maxOrgs;
  const maxAiUsageRows = limits.maxAiUsageRows ?? DEFAULT_TELEMETRY_QUERY_LIMITS.maxAiUsageRows;
  const maxUsageBuckets = limits.maxUsageBuckets ?? DEFAULT_TELEMETRY_QUERY_LIMITS.maxUsageBuckets;

  const orgMap = new Map<string, OrgTelemetryInput>();

  const ensureOrg = (orgId: string): OrgTelemetryInput => {
    const id = orgId || "unknown";
    let entry = orgMap.get(id);
    if (!entry) {
      entry = {
        orgId: id,
        tier: "community",
        isPaying: false,
        creditsConsumedMonth: 0,
        creditsConsumedRecent24h: 0,
        rollingDailyBaselineCredits: 0,
        directAiCredits: 0,
        directBatchCredits: 0,
        bucketedDbCredits: 0,
        llmTokensUsd: 0,
        llmCalls: 0,
        firestoreReads: 0,
        firestoreWrites: 0,
        firestoreDeletes: 0,
        storageBytes: 0,
        billedRevenueUsd: 0
      };
      orgMap.set(id, entry);
    }
    return entry;
  };

  // 1. Bounded read of organization wallets
  const orgSnap = await source
    .collection(ORG_WALLETS_COLLECTION)
    .select("wallet", "balanceCredits", "storageBytes", "tier", "billing")
    .limit(maxOrgs)
    .get();

  for (const doc of orgSnap.docs) {
    const data = doc.data() as Record<string, unknown>;
    const wallet = (data.wallet && typeof data.wallet === "object" ? data.wallet : {}) as Record<
      string,
      unknown
    >;
    const billing = (data.billing && typeof data.billing === "object" ? data.billing : {}) as Record<
      string,
      unknown
    >;
    const org = ensureOrg(doc.id);
    org.tier = typeof data.tier === "string" ? data.tier : typeof billing.tier === "string" ? billing.tier : "community";
    org.isPaying = billing.status === "active" || billing.isPaying === true;
    org.storageBytes = nonNeg(wallet.storageBytes ?? data.storageBytes ?? 0);
    // Use monthlyDeducted if present on wallet; otherwise accumulate from buckets/AI below
    const walletMonthlyDeducted = nonNeg(wallet.monthlyDeductedCredits ?? 0);
    if (walletMonthlyDeducted > 0) {
      org.creditsConsumedMonth = roundCredits(walletMonthlyDeducted);
    }
    org.billedRevenueUsd = roundUsd(nonNeg(billing.monthlyRevenueUsd ?? 0));
  }

  // 2. Bounded read of current-month AI usage rows
  const aiSnap = await source
    .collection(AI_USAGE_COLLECTION)
    .where("month", "==", yearMonth)
    .limit(maxAiUsageRows)
    .get();

  let unattributedLlmUsd = 0;
  for (const doc of aiSnap.docs) {
    const row = doc.data() as Record<string, unknown>;
    const orgId = typeof row.orgId === "string" && row.orgId ? row.orgId : typeof row.organization === "string" ? row.organization : "";
    const rowCostUsd =
      typeof row.costUsd === "number" && Number.isFinite(row.costUsd)
        ? Math.max(0, row.costUsd)
        : computeUsageCostUsd({
            inputTokens: nonNeg(row.inputTokens),
            outputTokens: nonNeg(row.outputTokens),
            cacheReadTokens: nonNeg(row.cacheReadTokens),
            cacheWriteTokens: nonNeg(row.cacheWriteTokens)
          });

    if (!orgId) {
      unattributedLlmUsd = roundUsd(unattributedLlmUsd + rowCostUsd);
      continue;
    }

    const org = ensureOrg(orgId);
    org.llmTokensUsd = roundUsd(org.llmTokensUsd + rowCostUsd);
    org.llmCalls = (org.llmCalls ?? 0) + Math.max(1, Math.round(nonNeg(row.calls ?? 1)));
    // Estimate direct AI credits from recorded creditsDeducted if present, else 5x markup (80% target margin)
    const rowCredits =
      typeof row.creditsDeducted === "number" && Number.isFinite(row.creditsDeducted)
        ? Math.max(0, row.creditsDeducted)
        : roundCredits((rowCostUsd / CREDIT_VALUE_USD) * 5);
    org.directAiCredits = roundCredits((org.directAiCredits ?? 0) + rowCredits);

    const createdAtMs = extractTimestampMs(row.createdAt);
    if (createdAtMs !== null && createdAtMs >= recent24hStartMs) {
      org.creditsConsumedRecent24h = roundCredits((org.creditsConsumedRecent24h ?? 0) + rowCredits);
    }
  }

  // 3. Bounded read of current-month 60-minute usage buckets
  const bucketSnap = await source
    .collection(USAGE_BUCKETS_COLLECTION)
    .where("windowStartMs", ">=", monthStartMs)
    .limit(maxUsageBuckets)
    .get();

  for (const doc of bucketSnap.docs) {
    const bucket = doc.data() as Record<string, unknown>;
    const orgId = typeof bucket.orgId === "string" ? bucket.orgId : "";
    if (!orgId) continue;

    const org = ensureOrg(orgId);
    org.firestoreReads += Math.round(nonNeg(bucket.readCount));
    org.firestoreWrites += Math.round(nonNeg(bucket.writeCount));
    org.firestoreDeletes += Math.round(nonNeg(bucket.deleteCount));

    const flushedCredits = nonNeg(bucket.flushedCredits);
    org.bucketedDbCredits = roundCredits((org.bucketedDbCredits ?? 0) + flushedCredits);

    const windowStart = nonNeg(bucket.windowStartMs);
    if (windowStart >= recent24hStartMs) {
      org.creditsConsumedRecent24h = roundCredits(
        (org.creditsConsumedRecent24h ?? 0) + flushedCredits
      );
    }
  }

  // Finalize per-org monthly credit sum & rolling daily baseline
  for (const org of orgMap.values()) {
    const trackedCredits = roundCredits(
      (org.directAiCredits ?? 0) + (org.directBatchCredits ?? 0) + (org.bucketedDbCredits ?? 0)
    );
    if (org.creditsConsumedMonth < trackedCredits) {
      org.creditsConsumedMonth = trackedCredits;
    }
    const priorDays = Math.max(1, elapsedDays - 1);
    const priorCredits = Math.max(0, org.creditsConsumedMonth - (org.creditsConsumedRecent24h ?? 0));
    org.rollingDailyBaselineCredits = roundCredits(
      priorCredits > 0 ? priorCredits / priorDays : org.creditsConsumedMonth / elapsedDays
    );
  }

  return {
    yearMonth,
    orgs: [...orgMap.values()],
    unattributedLlmUsd,
    elapsedDaysInMonth: elapsedDays,
    totalDaysInMonth: getDaysInUtcMonth(now)
  };
}

function extractTimestampMs(value: unknown): number | null {
  if (!value) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  const ts = value as { toDate?: () => Date; toMillis?: () => number };
  if (typeof ts.toMillis === "function") return ts.toMillis();
  if (typeof ts.toDate === "function") return ts.toDate().getTime();
  return null;
}

function getOpsDb(keyJson: string): Firestore {
  const existing = getApps().find((a) => a.name === "longecho-ops");
  const app =
    existing ||
    initializeApp(
      { credential: cert(JSON.parse(keyJson)), projectId: "longecho-ops" },
      "longecho-ops"
    );
  return getFirestore(app);
}

export async function publishMarginTelemetryProjection(
  source: Firestore,
  opsDb: Firestore,
  options: {
    now?: Date;
    circuitBreaker?: CircuitBreaker;
    retryOptions?: RetryOptions;
    limits?: { maxOrgs?: number; maxAiUsageRows?: number; maxUsageBuckets?: number };
  } = {}
): Promise<GrossMarginTelemetryProjection> {
  const now = options.now ?? new Date();
  const snapshot = await readMarginTelemetrySnapshot(source, now, options.limits);
  const projection = computeGrossMarginTelemetryProjection(snapshot, now, {
    traceId: getTraceId() ?? null
  });

  const breaker = options.circuitBreaker ?? OPS_WRITE_CIRCUIT_BREAKER;
  const retryOpts = options.retryOptions ?? DEFAULT_PUBLISH_RETRY;

  await withRetry(
    () =>
      breaker.exec(async () => {
        await opsDb
          .collection(OPS_PROJECTION_COLLECTION)
          .doc(MARGIN_TELEMETRY_PROJECTION_DOC)
          .set(projection, { merge: false });
      }),
    retryOpts
  );

  return projection;
}

export interface RunScheduledMarginTelemetryDeps {
  getSourceDb?: () => Firestore;
  getOpsDbFn?: (keyJson: string) => Firestore;
  resolveKey?: () => string | undefined;
  now?: Date;
  circuitBreaker?: CircuitBreaker;
  retryOptions?: RetryOptions;
}

export type ScheduledMarginTelemetryResult =
  | { published: true; projection: GrossMarginTelemetryProjection }
  | {
      published: false;
      skipped: true;
      reason: "flag_disabled" | "missing_secret" | "invalid_secret_json";
    };

export async function runScheduledMarginTelemetryProjection(
  deps: RunScheduledMarginTelemetryDeps = {}
): Promise<ScheduledMarginTelemetryResult> {
  if (!isFeatureEnabled(GROSS_MARGIN_TELEMETRY_FLAG)) {
    logger.info("Skipping margin telemetry projection: grossMarginTelemetry flag disabled", {
      action: "publishMarginTelemetry",
      reason: "flag_disabled"
    });
    return { published: false, skipped: true, reason: "flag_disabled" };
  }

  const resolveKey =
    deps.resolveKey ??
    (() => (opsProjectionWriterKey ? opsProjectionWriterKey.value() : process.env[OPS_PROJECTION_SECRET_NAME]));
  const rawKey = resolveKey();
  const trimmedKey = typeof rawKey === "string" ? rawKey.trim() : "";

  if (!trimmedKey) {
    logger.warn("Skipping margin telemetry projection: OPS_PROJECTION_WRITER_KEY is not configured", {
      action: "publishMarginTelemetry",
      reason: "missing_secret"
    });
    return { published: false, skipped: true, reason: "missing_secret" };
  }

  try {
    const parsed: unknown = JSON.parse(trimmedKey);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Expected JSON object");
    }
  } catch {
    logger.error("Skipping margin telemetry projection: OPS_PROJECTION_WRITER_KEY is not valid JSON", {
      action: "publishMarginTelemetry",
      reason: "invalid_secret_json"
    });
    return { published: false, skipped: true, reason: "invalid_secret_json" };
  }

  const getSourceDb = deps.getSourceDb ?? (() => getFirestore());
  const getOpsDbFn = deps.getOpsDbFn ?? getOpsDb;
  const projection = await publishMarginTelemetryProjection(getSourceDb(), getOpsDbFn(trimmedKey), {
    now: deps.now,
    circuitBreaker: deps.circuitBreaker,
    retryOptions: deps.retryOptions
  });

  logger.info("Published gross margin telemetry projection", {
    action: "publishMarginTelemetry",
    executionKey: projection.executionKey,
    yearMonth: projection.yearMonth,
    grossMarginPercent: projection.grossMargin.grossMarginPercent,
    status: projection.grossMargin.status,
    totalProviderCostUsd: projection.providerBurn.totalProviderCostUsd,
    totalCreditsConsumed: projection.customerConsumption.totalCreditsConsumed,
    alertCount: projection.anomalyMonitor.alertCount
  });

  return { published: true, projection };
}

export const publishMarginTelemetry = onSchedule(
  {
    schedule: process.env.PUBLISH_MARGIN_TELEMETRY_SCHEDULE ?? "every 1 hours",
    timeZone: "Etc/UTC",
    region: process.env.PUBLISH_MARGIN_TELEMETRY_REGION ?? "us-central1",
    ...(opsProjectionWriterKey ? { secrets: [opsProjectionWriterKey] } : {})
  },
  async () => {
    await runWithContext({ action: "publishMarginTelemetry" }, async () => {
      await runScheduledMarginTelemetryProjection();
    });
  }
);
