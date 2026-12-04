import { test } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import {
  buildMarginTelemetryExecutionKey,
  computeGrossMarginSummary,
  computeGrossMarginTelemetryProjection,
  computeProviderResourceCosts,
  CREDIT_VALUE_USD,
  DEFAULT_ANOMALY_THRESHOLDS,
  detectOrgConsumptionAnomalies,
  GROSS_MARGIN_TELEMETRY_FLAG,
  MARGIN_TELEMETRY_PROJECTION_DOC,
  MARGIN_TELEMETRY_SCHEMA_VERSION,
  publishMarginTelemetryProjection,
  readMarginTelemetrySnapshot,
  runScheduledMarginTelemetryProjection,
  TARGET_GROSS_MARGIN_PERCENT
} from "./marginTelemetryProjection";
import { OPS_PROJECTION_COLLECTION } from "./aiUsageProjection";
import { CircuitBreaker } from "../utils/circuitBreaker";
import { FLAG_DEFINITIONS, initFeatureFlags, resetFeatureFlags } from "../utils/featureFlags";

const ts = (iso: string) => ({
  toDate: () => new Date(iso),
  toMillis: () => new Date(iso).getTime()
});

function loadMarginFunctionsManifest(flagValue?: string): {
  params: string[];
  publishMarginTelemetrySecrets: string[];
} {
  const functionsDir = path.resolve(__dirname, "../..");
  const env = { ...process.env };
  if (flagValue === undefined) {
    delete env.ENABLE_OPS_PROJECTION_SECRET;
  } else {
    env.ENABLE_OPS_PROJECTION_SECRET = flagValue;
  }
  const loaderPath = path.join(
    functionsDir,
    "node_modules",
    "firebase-functions",
    "lib",
    "runtime",
    "loader.js"
  );
  const script = [
    "const loader = require(process.argv[2]);",
    "loader.loadStack(process.argv[1]).then((stack) => {",
    "  const params = (stack.params || []).map((p) => p.name);",
    "  const ep = stack.endpoints.publishMarginTelemetry || {};",
    "  const secrets = (ep.secretEnvironmentVariables || []).map((s) => s.key);",
    "  process.stdout.write(JSON.stringify({ params, publishMarginTelemetrySecrets: secrets }));",
    "}).catch((err) => { console.error(err); process.exit(1); });"
  ].join(" ");
  const out = execFileSync(process.execPath, ["-e", script, functionsDir, loaderPath], {
    cwd: functionsDir,
    env,
    encoding: "utf8"
  });
  return JSON.parse(out) as { params: string[]; publishMarginTelemetrySecrets: string[] };
}

test("todo639: computeGrossMarginSummary classifies healthy, warning, critical, and pre_launch against 80% target", () => {
  // Pre-launch: zero revenue & zero credits
  const pre = computeGrossMarginSummary({
    totalCreditsConsumed: 0,
    billedRevenueUsd: 0,
    totalProviderCostUsd: 12.5
  });
  assert.equal(pre.status, "pre_launch");
  assert.equal(pre.grossMarginPercent, null);
  assert.equal(pre.targetGrossMarginPercent, TARGET_GROSS_MARGIN_PERCENT);
  assert.equal(pre.burnToCreditRatio, null);

  // Healthy: 10,000 credits ($100) vs $18 provider cost => 82% margin (+2pp vs 80%)
  const healthy = computeGrossMarginSummary({
    totalCreditsConsumed: 10_000,
    totalProviderCostUsd: 18
  });
  assert.equal(healthy.status, "healthy");
  assert.equal(healthy.grossMarginPercent, 82);
  assert.equal(healthy.deltaFromTargetPercent, 2);
  assert.equal(healthy.burnToCreditRatio, 0.18);
  assert.equal(healthy.creditRevenueEquivalentUsd, 100);

  // Warning: $100 rev vs $28 cost => 72% margin (-8pp vs 80%)
  const warning = computeGrossMarginSummary({
    totalCreditsConsumed: 10_000,
    totalProviderCostUsd: 28
  });
  assert.equal(warning.status, "warning");
  assert.equal(warning.grossMarginPercent, 72);
  assert.equal(warning.deltaFromTargetPercent, -8);

  // Critical: $100 rev vs $45 cost => 55% margin (-25pp vs 80%)
  const critical = computeGrossMarginSummary({
    totalCreditsConsumed: 10_000,
    totalProviderCostUsd: 45
  });
  assert.equal(critical.status, "critical");
  assert.equal(critical.grossMarginPercent, 55);
  assert.equal(critical.deltaFromTargetPercent, -25);
});

test("todo639: computeProviderResourceCosts computes LLM + Firestore ops + Storage with and without free tier", () => {
  // Raw (no free tier)
  const raw = computeProviderResourceCosts({
    llmTokensUsd: 4.5,
    firestoreReads: 200_000, // 2 * 0.036 = 0.072
    firestoreWrites: 100_000, // 1 * 0.108 = 0.108
    firestoreDeletes: 100_000, // 1 * 0.012 = 0.012
    storageBytes: 2 * 1024 * 1024 * 1024, // 2 GB * 0.18 = 0.36
    applyFreeTier: false
  });
  assert.equal(raw.llmTokensUsd, 4.5);
  assert.equal(raw.firestoreOpsUsd, 0.192);
  assert.equal(raw.storageUsd, 0.36);
  assert.equal(raw.totalProviderCostUsd, 5.052);

  // With free tier over 2 days & 2 orgs (100k reads free, 40k writes free, 40k deletes free, 100MB storage free)
  const withFree = computeProviderResourceCosts({
    llmTokensUsd: 4.5,
    firestoreReads: 200_000, // 100k billable => 0.036
    firestoreWrites: 100_000, // 60k billable => 0.0648
    firestoreDeletes: 30_000, // 0 billable
    storageBytes: 100 * 1024 * 1024, // 100MB covered by 2 * 50MB
    elapsedDaysInMonth: 2,
    applyFreeTier: true,
    orgCountForStorageAllowance: 2
  });
  assert.equal(withFree.firestoreOpsUsd, 0.1008);
  assert.equal(withFree.storageUsd, 0);
  assert.equal(withFree.totalProviderCostUsd, 4.6008);
});

test("todo639: detectOrgConsumptionAnomalies flags runaway spikes, z-score outliers, margin erosion, Firestore spikes, and storage overage", () => {
  const monitor = detectOrgConsumptionAnomalies([
    // Calm baseline orgs
    {
      orgId: "org-calm-1",
      tier: "starter",
      creditsConsumedMonth: 120,
      creditsConsumedRecent24h: 8,
      rollingDailyBaselineCredits: 8,
      llmTokensUsd: 0.2,
      firestoreReads: 5_000,
      firestoreWrites: 1_000,
      firestoreDeletes: 50,
      storageBytes: 10 * 1024 * 1024
    },
    {
      orgId: "org-calm-2",
      tier: "starter",
      creditsConsumedMonth: 140,
      creditsConsumedRecent24h: 10,
      rollingDailyBaselineCredits: 9,
      llmTokensUsd: 0.22,
      firestoreReads: 6_000,
      firestoreWrites: 1_100,
      firestoreDeletes: 50,
      storageBytes: 12 * 1024 * 1024
    },
    {
      orgId: "org-calm-3",
      tier: "team",
      creditsConsumedMonth: 160,
      creditsConsumedRecent24h: 12,
      rollingDailyBaselineCredits: 11,
      llmTokensUsd: 0.25,
      firestoreReads: 7_000,
      firestoreWrites: 1_200,
      firestoreDeletes: 60,
      storageBytes: 14 * 1024 * 1024
    },
    // Critical runaway org: 6x spike, high burn, eroded margin, massive Firestore ops, 1.5GB storage
    {
      orgId: "org-runaway",
      tier: "scale",
      creditsConsumedMonth: 12_000,
      creditsConsumedRecent24h: 1_800,
      rollingDailyBaselineCredits: 300,
      llmTokensUsd: 80.0,
      firestoreReads: 450_000,
      firestoreWrites: 120_000,
      firestoreDeletes: 10_000,
      storageBytes: 1.5 * 1024 * 1024 * 1024
    },
    // Warning-level org: margin erosion + 3.5x burst
    {
      orgId: "org-burst-warn",
      tier: "team",
      creditsConsumedMonth: 500,
      creditsConsumedRecent24h: 105,
      rollingDailyBaselineCredits: 30,
      llmTokensUsd: 1.8, // $5 revenue vs $1.80 cost => 64% margin (< 70% warning)
      firestoreReads: 20_000,
      firestoreWrites: 3_000,
      firestoreDeletes: 100,
      storageBytes: 30 * 1024 * 1024
    }
  ]);

  assert.equal(monitor.totalOrgsScanned, 5);
  assert.equal(monitor.alertCount, 2);
  assert.equal(monitor.criticalCount, 1);
  assert.equal(monitor.warningCount, 1);

  // Critical sorted first
  const top = monitor.alerts[0];
  assert.equal(top.orgId, "org-runaway");
  assert.equal(top.severity, "critical");
  assert.ok(top.triggers.includes("spike_multiplier"));
  assert.ok(top.triggers.includes("high_monthly_burn"));
  assert.ok(top.triggers.includes("margin_erosion"));
  assert.ok(top.triggers.includes("firestore_ops_spike"));
  assert.ok(top.triggers.includes("storage_overage"));
  assert.equal(top.spikeMultiplier, 6);

  const second = monitor.alerts[1];
  assert.equal(second.orgId, "org-burst-warn");
  assert.equal(second.severity, "warning");
  assert.ok(second.triggers.includes("spike_multiplier"));
  assert.ok(second.triggers.includes("margin_erosion"));
  assert.equal(second.spikeMultiplier, 3.5);
});

test("todo639: detectOrgConsumptionAnomalies suppresses noisy spikes below spikeMinRecentCredits floor", () => {
  const monitor = detectOrgConsumptionAnomalies([
    {
      orgId: "org-tiny-test",
      tier: "community",
      creditsConsumedMonth: 12,
      creditsConsumedRecent24h: 10, // < 25 credit floor even though 10x baseline
      rollingDailyBaselineCredits: 1,
      llmTokensUsd: 0.02,
      firestoreReads: 200,
      firestoreWrites: 50,
      firestoreDeletes: 0,
      storageBytes: 1024 * 1024
    }
  ]);
  assert.equal(monitor.alertCount, 0);
  assert.equal(DEFAULT_ANOMALY_THRESHOLDS.spikeMinRecentCredits, 25);
});

test("todo639: computeGrossMarginTelemetryProjection produces versioned projection with monthly burn extrapolation", () => {
  const now = new Date("2026-12-10T14:30:00Z");
  const proj = computeGrossMarginTelemetryProjection(
    {
      yearMonth: "2026-12",
      elapsedDaysInMonth: 10,
      totalDaysInMonth: 30,
      orgs: [
        {
          orgId: "org-a",
          tier: "team",
          isPaying: true,
          creditsConsumedMonth: 4_000,
          directAiCredits: 3_500,
          bucketedDbCredits: 500,
          llmTokensUsd: 6.0,
          firestoreReads: 200_000,
          firestoreWrites: 30_000,
          firestoreDeletes: 1_000,
          storageBytes: 40 * 1024 * 1024,
          billedRevenueUsd: 50
        }
      ]
    },
    now,
    { traceId: "trace-todo639-1" }
  );

  assert.equal(proj.schemaVersion, MARGIN_TELEMETRY_SCHEMA_VERSION);
  assert.equal(proj.executionKey, buildMarginTelemetryExecutionKey(now));
  assert.equal(proj.executionKey, "margin-telemetry:2026-12:2026-12-10T14");
  assert.equal(proj.traceId, "trace-todo639-1");
  assert.equal(proj.customerConsumption.totalCreditsConsumed, 4_000);
  assert.equal(proj.customerConsumption.creditRevenueEquivalentUsd, 4_000 * CREDIT_VALUE_USD);
  assert.equal(proj.customerConsumption.payingOrgsCount, 1);
  // 10 elapsed / 30 total => 3x projection factor
  assert.equal(proj.providerBurn.projectedMonthlyBurnUsd, proj.providerBurn.totalProviderCostUsd * 3);
  assert.equal(proj.providerBurn.projectedMonthlyCreditRevenueUsd, 120);
  // $50 recognized rev vs $6 provider cost => 88% healthy margin
  assert.equal(proj.grossMargin.status, "healthy");
  assert.equal(proj.grossMargin.grossMarginPercent, 88);
});

test("todo639: readMarginTelemetrySnapshot enforces bounded Firestore queries with limit() and aggregates wallets, aiUsage, and buckets", async () => {
  const now = new Date("2026-12-04T12:00:00Z");
  const limitsObserved: Record<string, number> = {};

  const mockSource = {
    collection: (name: string) => {
      if (name === "orgs") {
        return {
          select: () => ({
            limit: (n: number) => {
              limitsObserved.orgs = n;
              return {
                get: async () => ({
                  docs: [
                    {
                      id: "org-1",
                      data: () => ({
                        tier: "team",
                        wallet: { storageBytes: 40 * 1024 * 1024, monthlyDeductedCredits: 0 },
                        billing: { status: "active", monthlyRevenueUsd: 50 }
                      })
                    }
                  ]
                })
              };
            }
          })
        };
      }
      if (name === "aiUsage") {
        return {
          where: () => ({
            limit: (n: number) => {
              limitsObserved.aiUsage = n;
              return {
                get: async () => ({
                  docs: [
                    {
                      data: () => ({
                        orgId: "org-1",
                        month: "2026-12",
                        costUsd: 2.0,
                        creditsDeducted: 1000,
                        calls: 40,
                        createdAt: ts("2026-12-04T08:00:00Z")
                      })
                    }
                  ]
                })
              };
            }
          })
        };
      }
      if (name === "orgUsageBuckets") {
        return {
          where: () => ({
            limit: (n: number) => {
              limitsObserved.orgUsageBuckets = n;
              return {
                get: async () => ({
                  docs: [
                    {
                      data: () => ({
                        orgId: "org-1",
                        windowStartMs: new Date("2026-12-04T09:00:00Z").getTime(),
                        readCount: 15_000,
                        writeCount: 2_500,
                        deleteCount: 100,
                        flushedCredits: 5
                      })
                    }
                  ]
                })
              };
            }
          })
        };
      }
      throw new Error(`Unexpected collection: ${name}`);
    }
  };

  const snap = await readMarginTelemetrySnapshot(mockSource as never, now, {
    maxOrgs: 100,
    maxAiUsageRows: 500,
    maxUsageBuckets: 500
  });

  assert.deepEqual(limitsObserved, { orgs: 100, aiUsage: 500, orgUsageBuckets: 500 });
  assert.equal(snap.orgs.length, 1);
  assert.equal(snap.orgs[0].orgId, "org-1");
  assert.equal(snap.orgs[0].llmTokensUsd, 2.0);
  assert.equal(snap.orgs[0].creditsConsumedMonth, 1005);
  assert.equal(snap.orgs[0].firestoreReads, 15_000);
  assert.equal(snap.orgs[0].storageBytes, 40 * 1024 * 1024);
});

test("todo639: publishMarginTelemetryProjection writes to projections/marginTelemetry with retry and circuit breaker resilience", async () => {
  const now = new Date("2026-12-04T12:00:00Z");
  const mockSource = {
    collection: () => ({
      select: () => ({ limit: () => ({ get: async () => ({ docs: [] }) }) }),
      where: () => ({ limit: () => ({ get: async () => ({ docs: [] }) }) })
    })
  };

  let attempts = 0;
  const writes: unknown[] = [];
  const mockOpsDb = {
    collection: (col: string) => ({
      doc: (docId: string) => ({
        set: async (payload: unknown) => {
          attempts++;
          if (attempts === 1) {
            throw new Error("transient network failure");
          }
          writes.push([col, docId, payload]);
        }
      })
    })
  };

  const breaker = new CircuitBreaker({ name: "test-margin-write", failureThreshold: 3, timeoutMs: 5000 });
  const proj = await publishMarginTelemetryProjection(mockSource as never, mockOpsDb as never, {
    now,
    circuitBreaker: breaker,
    retryOptions: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5, sleep: async () => {} }
  });

  assert.equal(attempts, 2);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0], [OPS_PROJECTION_COLLECTION, MARGIN_TELEMETRY_PROJECTION_DOC, proj]);
  assert.equal(proj.schemaVersion, MARGIN_TELEMETRY_SCHEMA_VERSION);
});

test("todo639: runScheduledMarginTelemetryProjection honors feature flag and skips safely on missing/invalid secret", async () => {
  try {
    initFeatureFlags({
      flags: {
        ...FLAG_DEFINITIONS,
        [GROSS_MARGIN_TELEMETRY_FLAG]: { enabled: false, default: false }
      }
    });
    const disabled = await runScheduledMarginTelemetryProjection({
      resolveKey: () => JSON.stringify({ project_id: "longecho-ops" })
    });
    assert.deepEqual(disabled, { published: false, skipped: true, reason: "flag_disabled" });
  } finally {
    resetFeatureFlags();
  }

  const missing = await runScheduledMarginTelemetryProjection({ resolveKey: () => "   " });
  assert.deepEqual(missing, { published: false, skipped: true, reason: "missing_secret" });

  const invalid = await runScheduledMarginTelemetryProjection({ resolveKey: () => "{not-json" });
  assert.deepEqual(invalid, { published: false, skipped: true, reason: "invalid_secret_json" });
});

test("todo639: compiled functions manifest omits OPS_PROJECTION_WRITER_KEY by default for publishMarginTelemetry and binds when enabled", () => {
  const defaultManifest = loadMarginFunctionsManifest(undefined);
  assert.equal(defaultManifest.params.includes("OPS_PROJECTION_WRITER_KEY"), false);
  assert.deepEqual(defaultManifest.publishMarginTelemetrySecrets, []);

  const enabledManifest = loadMarginFunctionsManifest("true");
  assert.equal(enabledManifest.params.includes("OPS_PROJECTION_WRITER_KEY"), true);
  assert.deepEqual(enabledManifest.publishMarginTelemetrySecrets, ["OPS_PROJECTION_WRITER_KEY"]);
});
