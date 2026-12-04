#!/usr/bin/env node
/**
 * todo639: Gross Margin & Resource Consumption Telemetry Query Script
 *
 * Queries the private `longecho-ops` projection (`projections/marginTelemetry`)
 * or evaluates a local JSON telemetry snapshot, renders a formatted executive
 * report (Gross Margin vs 80% target, Monthly Provider Burn vs Customer Credits,
 * Organization-level high-consumption alerts), and optionally writes the state
 * snapshot JSON consumed by `longecho-ops/dashboard/cockpit-data.mjs`.
 *
 * Usage:
 *   node scripts/margin-telemetry-query.mjs
 *   node scripts/margin-telemetry-query.mjs --json
 *   node scripts/margin-telemetry-query.mjs --input snapshot.json
 *   node scripts/margin-telemetry-query.mjs --ops-firestore --write-state "%LOCALAPPDATA%/hermes/state/margin-telemetry.json"
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const SCHEMA_VERSION = 1;
export const TARGET_GROSS_MARGIN_PERCENT = 80;
export const WARNING_GROSS_MARGIN_PERCENT = 65;
export const CREDIT_VALUE_USD = 0.01;

export const GCP_RATES = Object.freeze({
  readUsdPer100k: 0.036,
  writeUsdPer100k: 0.108,
  deleteUsdPer100k: 0.012,
  storageUsdPerGbMonth: 0.18,
  dailyFreeReads: 50_000,
  dailyFreeWrites: 20_000,
  dailyFreeDeletes: 20_000,
  orgFreeStorageBytes: 50 * 1024 * 1024
});

export const DEFAULT_THRESHOLDS = Object.freeze({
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
});

function nonNeg(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function roundUsd(value) {
  return Number.isFinite(value) ? Math.round(value * 1e4) / 1e4 : 0;
}

function roundPct(value) {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
}

function roundCredits(value) {
  return Number.isFinite(value) ? Math.round(value * 1e4) / 1e4 : 0;
}

export function computeProviderCosts(
  {
    llmTokensUsd = 0,
    firestoreReads = 0,
    firestoreWrites = 0,
    firestoreDeletes = 0,
    storageBytes = 0,
    elapsedDaysInMonth = 1,
    applyFreeTier = false,
    orgCountForStorageAllowance = 0
  } = {},
  rates = GCP_RATES
) {
  const days = Math.max(1, Math.min(31, Math.floor(elapsedDaysInMonth)));
  const billableReads = applyFreeTier
    ? Math.max(0, nonNeg(firestoreReads) - rates.dailyFreeReads * days)
    : nonNeg(firestoreReads);
  const billableWrites = applyFreeTier
    ? Math.max(0, nonNeg(firestoreWrites) - rates.dailyFreeWrites * days)
    : nonNeg(firestoreWrites);
  const billableDeletes = applyFreeTier
    ? Math.max(0, nonNeg(firestoreDeletes) - rates.dailyFreeDeletes * days)
    : nonNeg(firestoreDeletes);

  const firestoreOpsUsd = roundUsd(
    (billableReads / 100_000) * rates.readUsdPer100k +
      (billableWrites / 100_000) * rates.writeUsdPer100k +
      (billableDeletes / 100_000) * rates.deleteUsdPer100k
  );

  const freeBytes = applyFreeTier ? Math.max(0, orgCountForStorageAllowance) * rates.orgFreeStorageBytes : 0;
  const billableBytes = Math.max(0, nonNeg(storageBytes) - freeBytes);
  const storageUsd = roundUsd((billableBytes / (1024 * 1024 * 1024)) * rates.storageUsdPerGbMonth);

  const llmUsd = roundUsd(nonNeg(llmTokensUsd));
  return {
    llmTokensUsd: llmUsd,
    firestoreOpsUsd,
    storageUsd,
    totalProviderCostUsd: roundUsd(llmUsd + firestoreOpsUsd + storageUsd)
  };
}

export function computeGrossMarginGauge({
  totalCreditsConsumed = 0,
  billedRevenueUsd = 0,
  totalProviderCostUsd = 0,
  targetGrossMarginPercent = TARGET_GROSS_MARGIN_PERCENT,
  warningFloorPercent = WARNING_GROSS_MARGIN_PERCENT,
  creditValueUsd = CREDIT_VALUE_USD
} = {}) {
  const creditRevenueEquivalentUsd = roundUsd(nonNeg(totalCreditsConsumed) * creditValueUsd);
  const recognizedRevenueUsd = roundUsd(Math.max(nonNeg(billedRevenueUsd), creditRevenueEquivalentUsd));
  const providerCost = roundUsd(nonNeg(totalProviderCostUsd));

  if (recognizedRevenueUsd <= 0) {
    return {
      grossMarginPercent: null,
      targetGrossMarginPercent,
      warningFloorPercent,
      deltaFromTargetPercent: null,
      status: "pre_launch",
      creditValueUsd,
      recognizedRevenueUsd: 0,
      creditRevenueEquivalentUsd,
      totalProviderCostUsd: providerCost,
      burnToCreditRatio: null
    };
  }

  const rawMargin = ((recognizedRevenueUsd - providerCost) / recognizedRevenueUsd) * 100;
  const grossMarginPercent = roundPct(Math.max(-100, Math.min(100, rawMargin)));
  const deltaFromTargetPercent = roundPct(grossMarginPercent - targetGrossMarginPercent);
  const burnToCreditRatio = roundUsd(providerCost / recognizedRevenueUsd);
  const status =
    grossMarginPercent >= targetGrossMarginPercent
      ? "healthy"
      : grossMarginPercent >= warningFloorPercent
        ? "warning"
        : "critical";

  return {
    grossMarginPercent,
    targetGrossMarginPercent,
    warningFloorPercent,
    deltaFromTargetPercent,
    status,
    creditValueUsd,
    recognizedRevenueUsd,
    creditRevenueEquivalentUsd,
    totalProviderCostUsd: providerCost,
    burnToCreditRatio
  };
}

function actionForTriggers(triggers, severity) {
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

export function detectHighConsumptionAnomalies(
  orgs = [],
  thresholds = DEFAULT_THRESHOLDS,
  rates = GCP_RATES
) {
  const safeOrgs = Array.isArray(orgs) ? orgs : [];
  const monthlyVals = safeOrgs.map((o) => nonNeg(o.creditsConsumedMonth));
  const mean = monthlyVals.length > 0 ? monthlyVals.reduce((s, v) => s + v, 0) / monthlyVals.length : 0;
  const variance =
    monthlyVals.length > 1
      ? monthlyVals.reduce((s, v) => s + (v - mean) ** 2, 0) / monthlyVals.length
      : 0;
  const stdDev = Math.sqrt(variance);

  const alerts = [];

  for (const org of safeOrgs) {
    const creditsMonth = roundCredits(nonNeg(org.creditsConsumedMonth));
    const credits24h = roundCredits(nonNeg(org.creditsConsumedRecent24h));
    const baselineDaily = roundCredits(nonNeg(org.rollingDailyBaselineCredits));

    const costs = computeProviderCosts(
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
    const orgRevUsd = roundUsd(Math.max(nonNeg(org.billedRevenueUsd), creditsMonth * CREDIT_VALUE_USD));
    const orgGrossMarginPercent =
      orgRevUsd > 0
        ? roundPct(Math.max(-100, Math.min(100, ((orgRevUsd - costs.totalProviderCostUsd) / orgRevUsd) * 100)))
        : costs.totalProviderCostUsd > 0
          ? -100
          : null;

    const spikeMultiplier = baselineDaily > 0 && credits24h > 0 ? roundPct(credits24h / baselineDaily) : null;
    const zScore =
      safeOrgs.length >= 3 && stdDev > 0 && creditsMonth > mean
        ? roundPct((creditsMonth - mean) / stdDev)
        : null;

    const triggers = [];
    let severity = null;
    const bump = (next) => {
      if (next === "critical" || severity === null) severity = next;
    };

    if (spikeMultiplier !== null && credits24h >= thresholds.spikeMinRecentCredits) {
      if (spikeMultiplier >= thresholds.spikeMultiplierCritical) {
        triggers.push("spike_multiplier");
        bump("critical");
      } else if (spikeMultiplier >= thresholds.spikeMultiplierWarning) {
        triggers.push("spike_multiplier");
        bump("warning");
      }
    }

    if (zScore !== null && creditsMonth >= thresholds.spikeMinRecentCredits) {
      if (zScore >= thresholds.zScoreCritical) {
        triggers.push("spike_zscore");
        bump("critical");
      } else if (zScore >= thresholds.zScoreWarning) {
        triggers.push("spike_zscore");
        bump("warning");
      }
    }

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

    if (orgGrossMarginPercent !== null && costs.totalProviderCostUsd >= thresholds.orgMarginMinProviderCostUsd) {
      if (orgGrossMarginPercent < thresholds.orgMarginCriticalPercent) {
        triggers.push("margin_erosion");
        bump("critical");
      } else if (orgGrossMarginPercent < thresholds.orgMarginWarningPercent) {
        triggers.push("margin_erosion");
        bump("warning");
      }
    }

    if (firestoreTotalOps >= thresholds.firestoreOpsCritical) {
      triggers.push("firestore_ops_spike");
      bump("critical");
    } else if (firestoreTotalOps >= thresholds.firestoreOpsWarning) {
      triggers.push("firestore_ops_spike");
      bump("warning");
    }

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
        orgGrossMarginPercent,
        recommendedAction: actionForTriggers(triggers, severity)
      });
    }
  }

  alerts.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === "critical" ? -1 : 1;
    if (b.providerCostUsd !== a.providerCostUsd) return b.providerCostUsd - a.providerCostUsd;
    return b.creditsConsumedMonth - a.creditsConsumedMonth;
  });

  return {
    alertCount: alerts.length,
    criticalCount: alerts.filter((a) => a.severity === "critical").length,
    warningCount: alerts.filter((a) => a.severity === "warning").length,
    totalOrgsScanned: safeOrgs.length,
    thresholds: { ...thresholds },
    alerts
  };
}

export function evaluateMarginTelemetrySnapshot(snapshot = {}, now = new Date(), options = {}) {
  const rates = options.rates || GCP_RATES;
  const thresholds = options.thresholds || DEFAULT_THRESHOLDS;
  const yearMonth = snapshot.yearMonth || now.toISOString().slice(0, 7);
  const totalDays = Math.max(
    28,
    Math.min(
      31,
      snapshot.totalDaysInMonth ||
        new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate()
    )
  );
  const elapsedDays = Math.max(1, Math.min(totalDays, snapshot.elapsedDaysInMonth || now.getUTCDate()));
  const orgs = Array.isArray(snapshot.orgs) ? snapshot.orgs : [];

  let totalCreditsConsumed = 0;
  let directAiCredits = 0;
  let directBatchCredits = 0;
  let bucketedDbCredits = 0;
  let activeOrgsCount = 0;
  let payingOrgsCount = 0;
  let orgBilledRevenueSum = 0;
  let totalLlmTokensUsd = nonNeg(snapshot.unattributedLlmUsd);
  let totalReads = 0;
  let totalWrites = 0;
  let totalDeletes = 0;
  let totalStorageBytes = 0;

  for (const org of orgs) {
    const credits = nonNeg(org.creditsConsumedMonth);
    totalCreditsConsumed += credits;
    directAiCredits += nonNeg(org.directAiCredits);
    directBatchCredits += nonNeg(org.directBatchCredits);
    bucketedDbCredits += nonNeg(org.bucketedDbCredits);
    orgBilledRevenueSum += nonNeg(org.billedRevenueUsd);
    totalLlmTokensUsd += nonNeg(org.llmTokensUsd);
    totalReads += nonNeg(org.firestoreReads);
    totalWrites += nonNeg(org.firestoreWrites);
    totalDeletes += nonNeg(org.firestoreDeletes);
    totalStorageBytes += nonNeg(org.storageBytes);

    if (credits > 0 || nonNeg(org.llmTokensUsd) > 0 || nonNeg(org.firestoreReads) + nonNeg(org.firestoreWrites) > 0) {
      activeOrgsCount++;
    }
    if (org.isPaying === true || nonNeg(org.billedRevenueUsd) > 0) {
      payingOrgsCount++;
    }
  }

  totalCreditsConsumed = roundCredits(totalCreditsConsumed);
  const billedRevenueUsd = roundUsd(
    snapshot.billedRevenueUsd !== undefined ? nonNeg(snapshot.billedRevenueUsd) : orgBilledRevenueSum
  );

  const costs = computeProviderCosts(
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
  const creditRevenueEquivalentUsd = roundUsd(totalCreditsConsumed * CREDIT_VALUE_USD);

  const grossMargin = computeGrossMarginGauge({
    totalCreditsConsumed,
    billedRevenueUsd,
    totalProviderCostUsd: costs.totalProviderCostUsd
  });

  const anomalyMonitor = detectHighConsumptionAnomalies(orgs, thresholds, rates);

  return {
    schemaVersion: SCHEMA_VERSION,
    executionKey: `margin-telemetry:${yearMonth}:${now.toISOString().slice(0, 13)}`,
    yearMonth,
    updatedAt: now.toISOString(),
    source: snapshot.source || "query-script",
    grossMargin,
    providerBurn: {
      llmTokensUsd: costs.llmTokensUsd,
      firestoreOpsUsd: costs.firestoreOpsUsd,
      storageUsd: costs.storageUsd,
      totalProviderCostUsd: costs.totalProviderCostUsd,
      projectedMonthlyBurnUsd: roundUsd(costs.totalProviderCostUsd * projectionFactor),
      projectedMonthlyCreditRevenueUsd: roundUsd(creditRevenueEquivalentUsd * projectionFactor),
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
      directAiCredits: roundCredits(directAiCredits),
      directBatchCredits: roundCredits(directBatchCredits),
      bucketedDbCredits: roundCredits(bucketedDbCredits),
      activeOrgsCount,
      payingOrgsCount
    },
    anomalyMonitor
  };
}

export const WORKED_TELEMETRY_SAMPLE = Object.freeze({
  yearMonth: "2026-12",
  elapsedDaysInMonth: 15,
  totalDaysInMonth: 31,
  orgs: [
    {
      orgId: "org-tzu-chi-pilot",
      tier: "team",
      isPaying: true,
      creditsConsumedMonth: 1850,
      creditsConsumedRecent24h: 120,
      rollingDailyBaselineCredits: 115,
      directAiCredits: 1650,
      bucketedDbCredits: 200,
      llmTokensUsd: 2.95,
      firestoreReads: 42_000,
      firestoreWrites: 8_500,
      firestoreDeletes: 400,
      storageBytes: 38 * 1024 * 1024,
      billedRevenueUsd: 50
    },
    {
      orgId: "org-civic-lab",
      tier: "starter",
      isPaying: true,
      creditsConsumedMonth: 620,
      creditsConsumedRecent24h: 45,
      rollingDailyBaselineCredits: 40,
      directAiCredits: 580,
      bucketedDbCredits: 40,
      llmTokensUsd: 1.02,
      firestoreReads: 14_000,
      firestoreWrites: 2_100,
      firestoreDeletes: 120,
      storageBytes: 12 * 1024 * 1024,
      billedRevenueUsd: 10
    }
  ]
});

export function formatMarginTelemetryReport(telemetry) {
  const gm = telemetry.grossMargin;
  const pb = telemetry.providerBurn;
  const cc = telemetry.customerConsumption;
  const am = telemetry.anomalyMonitor;

  const marginDisplay =
    gm.grossMarginPercent === null ? "N/A (Pre-launch)" : `${gm.grossMarginPercent.toFixed(2)}%`;
  const deltaDisplay =
    gm.deltaFromTargetPercent === null
      ? "n/a"
      : `${gm.deltaFromTargetPercent >= 0 ? "+" : ""}${gm.deltaFromTargetPercent.toFixed(2)}pp`;

  const lines = [
    `=== Longecho Gross Margin & Resource Consumption Telemetry (${telemetry.yearMonth}) ===`,
    `Status: ${String(gm.status).toUpperCase()} | Gross Margin: ${marginDisplay} (Target: ${gm.targetGrossMarginPercent}%, Delta: ${deltaDisplay})`,
    `Customer Credits Consumed: ${cc.totalCreditsConsumed.toLocaleString()} credits ($${cc.creditRevenueEquivalentUsd.toFixed(2)} equiv) | Recognized Rev: $${gm.recognizedRevenueUsd.toFixed(2)}`,
    `Provider Burn (MTD): $${pb.totalProviderCostUsd.toFixed(4)} [LLM: $${pb.llmTokensUsd.toFixed(4)}, Firestore: $${pb.firestoreOpsUsd.toFixed(4)}, Storage: $${pb.storageUsd.toFixed(4)}]`,
    `Projected Monthly Run Rate: Burn $${pb.projectedMonthlyBurnUsd.toFixed(2)} vs Credits $${pb.projectedMonthlyCreditRevenueUsd.toFixed(2)}`,
    `Org Anomaly Monitor: ${am.alertCount} alerts (${am.criticalCount} critical, ${am.warningCount} warning) across ${am.totalOrgsScanned} orgs`
  ];

  for (const alert of am.alerts) {
    lines.push(
      `  - [${alert.severity.toUpperCase()}] ${alert.orgId} (${alert.tier}): triggers=${alert.triggers.join(",")} | credits=${alert.creditsConsumedMonth} | cost=$${alert.providerCostUsd.toFixed(2)} | margin=${alert.orgGrossMarginPercent === null ? "n/a" : alert.orgGrossMarginPercent.toFixed(1) + "%"}`
    );
  }

  return lines.join("\n");
}

export function writeSnapshotAtomically(targetPath, payload) {
  const resolved = path.resolve(targetPath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${resolved}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
  fs.renameSync(tmpPath, resolved);
  return resolved;
}

async function readOpsProjectionFromFirestore() {
  const { initializeApp, getApps } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  const appName = "longecho-ops-telemetry-query";
  const existing = getApps().find((a) => a.name === appName);
  const app =
    existing || initializeApp({ projectId: process.env.LONGECHO_OPS_PROJECT || "longecho-ops" }, appName);
  const db = getFirestore(app);
  const doc = await db.collection("projections").doc("marginTelemetry").get();
  if (!doc.exists) return null;
  return doc.data();
}

async function main() {
  const args = process.argv.slice(2);
  const wantJson = args.includes("--json");
  const useOpsFirestore = args.includes("--ops-firestore");
  const inputIdx = args.indexOf("--input");
  const writeIdx = args.indexOf("--write-state");

  let telemetry = null;

  if (useOpsFirestore) {
    try {
      telemetry = await readOpsProjectionFromFirestore();
    } catch (err) {
      process.stderr.write(`[margin-telemetry-query] Ops Firestore read failed: ${err.message}\n`);
    }
  }

  if (!telemetry && inputIdx >= 0 && args[inputIdx + 1]) {
    const raw = JSON.parse(fs.readFileSync(args[inputIdx + 1], "utf8"));
    telemetry = raw.grossMargin ? raw : evaluateMarginTelemetrySnapshot(raw);
  }

  if (!telemetry) {
    telemetry = evaluateMarginTelemetrySnapshot(WORKED_TELEMETRY_SAMPLE);
  }

  if (writeIdx >= 0 && args[writeIdx + 1]) {
    writeSnapshotAtomically(args[writeIdx + 1], telemetry);
  }

  if (wantJson) {
    process.stdout.write(JSON.stringify(telemetry, null, 2) + "\n");
  } else {
    process.stdout.write(formatMarginTelemetryReport(telemetry) + "\n");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    process.stderr.write(`Failed to run margin telemetry query: ${err.message}\n`);
    process.exit(1);
  });
}
