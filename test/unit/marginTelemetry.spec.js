// @vitest-environment node
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FLAG_DEFINITIONS as FRONTEND_FLAGS } from "@/utils/featureFlags";
import { FLAG_DEFINITIONS as BACKEND_FLAGS } from "../../functions/src/utils/featureFlags.ts";
import {
  TARGET_GROSS_MARGIN_PERCENT as BACKEND_TARGET_MARGIN,
  CREDIT_VALUE_USD as BACKEND_CREDIT_USD,
  computeGrossMarginTelemetryProjection
} from "../../functions/src/ops/marginTelemetryProjection.ts";
import {
  TARGET_GROSS_MARGIN_PERCENT,
  CREDIT_VALUE_USD,
  WORKED_TELEMETRY_SAMPLE,
  computeGrossMarginGauge,
  detectHighConsumptionAnomalies,
  evaluateMarginTelemetrySnapshot,
  formatMarginTelemetryReport,
  writeSnapshotAtomically
} from "../../scripts/margin-telemetry-query.mjs";

describe("todo639: Gross Margin & Resource Consumption Telemetry", () => {
  it("keeps grossMarginTelemetry feature flag enabled and in sync across frontend and backend", () => {
    expect(FRONTEND_FLAGS.grossMarginTelemetry).toEqual({ enabled: true, default: true });
    expect(BACKEND_FLAGS.grossMarginTelemetry).toEqual({ enabled: true, default: true });
  });

  it("keeps script telemetry constants and calculations in strict parity with backend projection", () => {
    expect(TARGET_GROSS_MARGIN_PERCENT).toBe(BACKEND_TARGET_MARGIN);
    expect(TARGET_GROSS_MARGIN_PERCENT).toBe(80);
    expect(CREDIT_VALUE_USD).toBe(BACKEND_CREDIT_USD);
    expect(CREDIT_VALUE_USD).toBe(0.01);

    const now = new Date("2026-12-15T10:00:00Z");
    const scriptOut = evaluateMarginTelemetrySnapshot(WORKED_TELEMETRY_SAMPLE, now);
    const backendOut = computeGrossMarginTelemetryProjection(WORKED_TELEMETRY_SAMPLE, now);

    expect(scriptOut.grossMargin).toEqual(backendOut.grossMargin);
    expect(scriptOut.providerBurn).toEqual(backendOut.providerBurn);
    expect(scriptOut.customerConsumption).toEqual(backendOut.customerConsumption);
    expect(scriptOut.anomalyMonitor).toEqual(backendOut.anomalyMonitor);
  });

  it("computes Gross Margin Gauge bands accurately against the 80% target", () => {
    const healthy = computeGrossMarginGauge({
      totalCreditsConsumed: 5000,
      totalProviderCostUsd: 8.5
    });
    expect(healthy.grossMarginPercent).toBe(83);
    expect(healthy.deltaFromTargetPercent).toBe(3);
    expect(healthy.status).toBe("healthy");
    expect(healthy.burnToCreditRatio).toBe(0.17);

    const warning = computeGrossMarginGauge({
      totalCreditsConsumed: 5000,
      totalProviderCostUsd: 13.0
    });
    expect(warning.grossMarginPercent).toBe(74);
    expect(warning.status).toBe("warning");

    const critical = computeGrossMarginGauge({
      totalCreditsConsumed: 5000,
      totalProviderCostUsd: 25.0
    });
    expect(critical.grossMarginPercent).toBe(50);
    expect(critical.status).toBe("critical");

    const preLaunch = computeGrossMarginGauge({
      totalCreditsConsumed: 0,
      billedRevenueUsd: 0,
      totalProviderCostUsd: 10
    });
    expect(preLaunch.grossMarginPercent).toBeNull();
    expect(preLaunch.status).toBe("pre_launch");
  });

  it("detects runaway org spikes, high monthly burn, margin erosion, Firestore spikes, and storage overages", () => {
    const anomalies = detectHighConsumptionAnomalies([
      {
        orgId: "org-steady",
        tier: "starter",
        creditsConsumedMonth: 300,
        creditsConsumedRecent24h: 15,
        rollingDailyBaselineCredits: 15,
        llmTokensUsd: 0.4,
        firestoreReads: 8_000,
        firestoreWrites: 1_500,
        firestoreDeletes: 50,
        storageBytes: 15 * 1024 * 1024
      },
      {
        orgId: "org-spike-critical",
        tier: "scale",
        creditsConsumedMonth: 11_000,
        creditsConsumedRecent24h: 1_500,
        rollingDailyBaselineCredits: 250,
        llmTokensUsd: 65,
        firestoreReads: 420_000,
        firestoreWrites: 110_000,
        firestoreDeletes: 5_000,
        storageBytes: 1.2 * 1024 * 1024 * 1024
      }
    ]);

    expect(anomalies.totalOrgsScanned).toBe(2);
    expect(anomalies.alertCount).toBe(1);
    expect(anomalies.criticalCount).toBe(1);
    expect(anomalies.alerts[0].orgId).toBe("org-spike-critical");
    expect(anomalies.alerts[0].severity).toBe("critical");
    expect(anomalies.alerts[0].triggers).toEqual(
      expect.arrayContaining([
        "spike_multiplier",
        "high_monthly_burn",
        "margin_erosion",
        "firestore_ops_spike",
        "storage_overage"
      ])
    );
  });

  it("formats executive telemetry report and writes snapshot atomically to disk", () => {
    const telemetry = evaluateMarginTelemetrySnapshot(
      WORKED_TELEMETRY_SAMPLE,
      new Date("2026-12-15T10:00:00Z")
    );
    const report = formatMarginTelemetryReport(telemetry);
    expect(report).toContain("Gross Margin");
    expect(report).toContain("Target: 80%");
    expect(report).toContain("Provider Burn (MTD)");
    expect(report).toContain("Org Anomaly Monitor");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "todo639-telemetry-"));
    try {
      const target = path.join(tmpDir, "margin-telemetry.json");
      const written = writeSnapshotAtomically(target, telemetry);
      expect(fs.existsSync(written)).toBe(true);
      const parsed = JSON.parse(fs.readFileSync(written, "utf8"));
      expect(parsed.schemaVersion).toBe(1);
      expect(parsed.grossMargin.targetGrossMarginPercent).toBe(80);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces privacy boundary: internal ops dashboard must never exist in public/ or src/pages/", () => {
    const publicDir = path.resolve(process.cwd(), "public");
    const pagesDir = path.resolve(process.cwd(), "src/pages");
    expect(fs.existsSync(path.join(publicDir, "dashboard/index.html"))).toBe(false);
    expect(fs.existsSync(path.join(pagesDir, "ExecutiveDashboard.vue"))).toBe(false);
  });

  it("verifies private longecho-ops Executive Dashboard widgets when longecho-ops directory is present", () => {
    const opsDashDir = "C:/Users/tedhw/longecho-ops/dashboard";
    if (!fs.existsSync(opsDashDir)) {
      // CI runners only checkout the public repo; skip host-local private dir assertion in CI
      return;
    }
    const html = fs.readFileSync(path.join(opsDashDir, "index.html"), "utf8");
    expect(html).toContain('id="gross-margin-panel"');
    expect(html).toContain('id="gm-gauge-arc"');
    expect(html).toContain('id="burn-vs-credits-panel"');
    expect(html).toContain('id="org-anomaly-panel"');
    expect(html).toContain("renderGrossMarginTelemetry");

    const cockpitSrc = fs.readFileSync(path.join(opsDashDir, "cockpit-data.mjs"), "utf8");
    expect(cockpitSrc).toContain("loadGrossMarginTelemetry");
    expect(cockpitSrc).toContain("grossMarginTelemetry");
  });
});
