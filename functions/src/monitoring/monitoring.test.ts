import { test } from "node:test";
import * as assert from "node:assert/strict";
import { CallableRequest } from "firebase-functions/v2/https";
import {
  formatAlertMessage,
  dispatchProductionAlert,
  ALERT_THRESHOLDS
} from "./alerting";
import {
  evaluateSyntheticModelCalculation,
  executeSyntheticFunnelCheck,
  validateSpaHtmlShell,
  evaluateLaunchReadinessChecks,
  createTriggerSyntheticCheckHandler,
  validateBaseUrl,
  LAUNCH_SMOKE_FLAG,
  MonitorStateStore
} from "./syntheticCheck";
import {
  LAUNCH_SMOKE_SCHEMA_VERSION,
  LAUNCH_FUNNEL_REQUIRED_STEPS,
  PersistedMonitorState,
  deriveLaunchSmokeRunState,
  normalizeMonitorState,
  reconcileFunnelMonitor
} from "./launchSmokeStateMachine";
import { CircuitBreaker } from "../utils/circuitBreaker";
import { initFeatureFlags, resetFeatureFlags } from "../utils/featureFlags";
import { IdempotencyStore } from "../idempotency";

const VALID_SPA_HTML =
  "<!DOCTYPE html><html><head><title>Longecho</title></head><body><div id=\"q-app\"></div></body></html>";

function mockHtmlResponse(
  status: number,
  body = VALID_SPA_HTML,
  contentType = "text/html; charset=utf-8"
): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(contentType ? { "content-type": contentType } : {}),
    text: async () => body
  } as unknown as Response;
}

function createMemoryStateStore(initial: unknown = null): MonitorStateStore & { writes: PersistedMonitorState[] } {
  let current = initial;
  const writes: PersistedMonitorState[] = [];
  return {
    writes,
    async get() {
      return current;
    },
    async set(state: PersistedMonitorState) {
      current = state;
      writes.push(state);
    }
  };
}

function createMemoryIdempotencyStore(): IdempotencyStore {
  const records = new Map<string, { state: "in_progress" | "completed"; fingerprint: string; claimedAt: number; result?: string }>();
  return {
    async claim(id, fingerprint, now) {
      const existing = records.get(id);
      if (existing) {
        if (existing.fingerprint !== fingerprint) return { status: "mismatch" };
        if (existing.state === "completed") {
          return { status: "replay", result: existing.result ?? "null" };
        }
        return { status: "in_progress" };
      }
      records.set(id, { state: "in_progress", fingerprint, claimedAt: now });
      return { status: "claimed" };
    },
    async complete(id, result) {
      const existing = records.get(id);
      if (existing) {
        existing.state = "completed";
        existing.result = result;
      }
    },
    async release(id) {
      records.delete(id);
    }
  };
}

test("ALERT_THRESHOLDS declares strict production monitoring ceilings", () => {
  assert.equal(ALERT_THRESHOLDS.CRITICAL_FUNCTION_FAILURE_COUNT, 1);
  assert.equal(ALERT_THRESHOLDS.SYNTHETIC_FUNNEL_FAILURE_COUNT, 1);
  assert.equal(ALERT_THRESHOLDS.ERROR_RATE_WINDOW_MINUTES, 15);
  assert.equal(ALERT_THRESHOLDS.ERROR_RATE_BURST_THRESHOLD, 3);
  assert.equal(ALERT_THRESHOLDS.DEFAULT_HERMES_ALERT_CHANNEL, "telegram:8949762543:1471");
});

test("formatAlertMessage formats single-line and multi-line Hermes alerts", () => {
  const { singleLine, multiLine } = formatAlertMessage({
    severity: "CRITICAL",
    component: "scheduledFirestoreBackup",
    summary: "Bucket export failed",
    error: new Error("GCS permissions refused")
  });

  assert.ok(singleLine.includes("[MIPA-ALERT][CRITICAL] scheduledFirestoreBackup: Bucket export failed"));
  assert.ok(singleLine.includes("GCS permissions refused"));
  assert.ok(multiLine.includes("telegram:8949762543:1471"));
  assert.ok(multiLine.includes("GCS permissions refused"));
});

test("dispatchProductionAlert dispatches to specified channel with audit record", async () => {
  const result = await dispatchProductionAlert({
    severity: "ERROR",
    component: "billingWebhook",
    summary: "Lemon Squeezy signature verification failed",
    destination: "telegram:8949762543:1471",
    skipFirestore: true
  });

  assert.equal(result.dispatched, true);
  assert.equal(result.channel, "telegram:8949762543:1471");
  assert.ok(result.singleLineSummary.includes("billingWebhook"));
});

test("evaluateSyntheticModelCalculation calculates action leverage with 100% domain fidelity", () => {
  const leverage = evaluateSyntheticModelCalculation(220000, 4.4, 50000);
  assert.equal(Math.round(leverage * 100) / 100, 4.4);

  assert.equal(evaluateSyntheticModelCalculation(1000, 2.0, 0), 0);
  assert.equal(evaluateSyntheticModelCalculation(1000, 2.0, -100), 0);

  const negativeLeverage = evaluateSyntheticModelCalculation(-50000, -0.5, 100000);
  assert.equal(negativeLeverage, -0.5);
});

test("executeSyntheticFunnelCheck passes all 4 steps when services are normal", async () => {
  const report = await executeSyntheticFunnelCheck({
    skipNetworkFetch: true,
    skipAlertFirestore: true
  });

  assert.equal(report.schemaVersion, LAUNCH_SMOKE_SCHEMA_VERSION);
  assert.equal(report.success, true);
  assert.equal(report.runState, "passed");
  assert.equal(report.steps.length, 4);
  assert.equal(report.steps[0].step, "step1_landing");
  assert.equal(report.steps[1].step, "step2_auth");
  assert.equal(report.steps[2].step, "step3_calculation");
  assert.equal(report.steps[3].step, "step4_dossier");
  assert.equal(report.isPositiveControl, false);
});

test("MIPA-36 Positive Control: Intentional failure immediately triggers CRITICAL alert to Ted's channel", async () => {
  const report = await executeSyntheticFunnelCheck({
    positiveControl: true,
    skipNetworkFetch: true,
    skipAlertFirestore: true
  });

  assert.equal(report.success, false);
  assert.equal(report.runState, "failed");
  assert.equal(report.failedStep, "step3_calculation");
  assert.equal(report.isPositiveControl, true);

  assert.ok(report.alertDispatched);
  assert.equal(report.alertDispatched?.payload.severity, "CRITICAL");
  assert.equal(report.alertDispatched?.channel, "telegram:8949762543:1471");
  assert.ok(report.alertDispatched?.singleLineSummary.includes("Positive Control Alert Drill"));
});

test("validateSpaHtmlShell accepts genuine Quasar SPA shell and rejects 404/placeholder/non-HTML", () => {
  assert.deepEqual(validateSpaHtmlShell(VALID_SPA_HTML, "text/html; charset=utf-8", "Landing"), {
    ok: true,
    title: "Longecho"
  });

  const nonHtml = validateSpaHtmlShell('{"error":"not found"}', "application/json", "Landing");
  assert.equal(nonHtml.ok, false);

  const empty = validateSpaHtmlShell("<html></html>", "text/html", "Landing");
  assert.equal(empty.ok, false);

  const missingRoot = validateSpaHtmlShell(
    "<!DOCTYPE html><html><head><title>Longecho</title></head><body><p>Hello world without app mount root</p></body></html>",
    "text/html",
    "Landing"
  );
  assert.equal(missingRoot.ok, false);

  const notFoundTitle = validateSpaHtmlShell(
    "<!DOCTYPE html><html><head><title>Page Not Found</title></head><body><div id=\"q-app\"></div></body></html>",
    "text/html",
    "Auth"
  );
  assert.equal(notFoundTitle.ok, false);

  const placeholder = validateSpaHtmlShell(
    "<!DOCTYPE html><html><head><title>Firebase Hosting Setup Complete</title></head><body>Firebase Hosting Setup Complete <div id=\"q-app\"></div></body></html>",
    "text/html",
    "Landing"
  );
  assert.equal(placeholder.ok, false);
});

test("todo586 regression: step2_auth strictly rejects HTTP 404 (never treats 404 as pass)", async () => {
  const fetchImpl = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes("/auth")) {
      return mockHtmlResponse(404, "<html><head><title>Page Not Found</title></head></html>");
    }
    return mockHtmlResponse(200);
  }) as typeof fetch;

  const report = await executeSyntheticFunnelCheck({
    baseUrl: "https://collective-change.org",
    fetchImpl,
    maxAttempts: 1,
    skipAlertFirestore: true,
    skipStateStore: true
  });

  assert.equal(report.success, false);
  assert.equal(report.runState, "failed");
  assert.equal(report.failedStep, "step2_auth");
  assert.equal(report.steps[1].status, "failed");
  assert.ok(report.steps[1].error?.includes("404"));
});

test("todo586 regression: step4_dossier probes /m/sample over HTTP and enforces MIPA-4 public projection", async () => {
  const requestedUrls: string[] = [];
  const fetchImpl = (async (input: string | URL) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.endsWith("/m/sample")) {
      return mockHtmlResponse(500, "Server error");
    }
    return mockHtmlResponse(200);
  }) as typeof fetch;

  const failReport = await executeSyntheticFunnelCheck({
    baseUrl: "https://collective-change.org",
    fetchImpl,
    maxAttempts: 1,
    skipAlertFirestore: true,
    skipStateStore: true
  });

  assert.ok(
    requestedUrls.some((rawUrl) => {
      const parsed = new URL(rawUrl);
      return parsed.origin === "https://collective-change.org" && parsed.pathname === "/m/sample";
    })
  );
  assert.equal(failReport.success, false);
  assert.equal(failReport.failedStep, "step4_dossier");

  const passReport = await executeSyntheticFunnelCheck({
    baseUrl: "https://collective-change.org",
    fetchImpl: (async () => mockHtmlResponse(200)) as typeof fetch,
    maxAttempts: 1,
    skipAlertFirestore: true,
    skipStateStore: true
  });

  assert.equal(passReport.success, true);
  assert.equal(passReport.steps[3].status, "passed");
  const details = passReport.steps[3].details as Record<string, unknown>;
  assert.equal(details.projectedCount, 3);
  const topAction = details.topAction as Record<string, unknown>;
  assert.deepEqual(Object.keys(topAction).sort(), ["actionLeverage", "id", "title"]);
});

test("resilience: transient 503 retries with jitter and succeeds; sustained failures trip circuit breaker", async () => {
  let calls = 0;
  const sleepCalls: number[] = [];
  const retryingFetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return mockHtmlResponse(503, "Service unavailable");
    }
    return mockHtmlResponse(200);
  }) as typeof fetch;

  const okReport = await executeSyntheticFunnelCheck({
    baseUrl: "https://collective-change.org",
    fetchImpl: retryingFetch,
    maxAttempts: 2,
    baseDelayMs: 50,
    random: () => 0.5,
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
    skipAlertFirestore: true,
    skipStateStore: true
  });

  assert.equal(okReport.success, true);
  assert.equal(calls, 4); // 2 attempts for step1 + 1 for step2 + 1 for step4
  assert.equal(sleepCalls.length, 1);

  // Circuit breaker trips to OPEN after failureThreshold (2) failures and short-circuits step4
  const breaker = new CircuitBreaker({
    name: "test-smoke",
    failureThreshold: 2,
    cooldownMs: 30_000,
    now: () => 1000
  });
  let failingCalls = 0;
  const always503 = (async () => {
    failingCalls += 1;
    return mockHtmlResponse(503, "Down");
  }) as typeof fetch;

  const breakerReport = await executeSyntheticFunnelCheck({
    baseUrl: "https://collective-change.org",
    fetchImpl: always503,
    circuitBreaker: breaker,
    maxAttempts: 1,
    now: () => 1000,
    skipAlertFirestore: true,
    skipStateStore: true
  });

  assert.equal(breakerReport.success, false);
  assert.equal(breaker.isOpen(), true);
  assert.equal(failingCalls, 2); // step1 + step2 tripped breaker; step4 short-circuited without calling fetch
  assert.ok(breakerReport.steps[3].error?.includes("is open"));

  // Timeout aborts hung fetch
  const hungFetch = ((_url: string | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const err = new Error("Aborted");
        err.name = "AbortError";
        reject(err);
      });
    })) as typeof fetch;

  const timeoutReport = await executeSyntheticFunnelCheck({
    baseUrl: "https://collective-change.org",
    fetchImpl: hungFetch,
    timeoutMs: 25,
    maxAttempts: 1,
    skipAlertFirestore: true,
    skipStateStore: true
  });

  assert.equal(timeoutReport.success, false);
  assert.ok(timeoutReport.steps[0].error?.includes("timed out"));
});

test("state machine invariants: run derivation, v1->v2 normalization, alert deduplication, positive control isolation, and recovery", async () => {
  // Missing required step blocks passing
  const missingStep = deriveLaunchSmokeRunState({
    steps: [
      { step: "step1_landing", required: true, status: "passed" },
      { step: "step2_auth", required: true, status: "passed" }
    ]
  });
  assert.equal(missingStep.status, "pending");
  assert.deepEqual(missingStep.missingRequiredSteps, ["step3_calculation", "step4_dossier"]);

  // Failed dominates blocked; optional blocked -> blocked
  const allReqPassed = LAUNCH_FUNNEL_REQUIRED_STEPS.map((step) => ({
    step,
    required: true,
    status: "passed" as const
  }));
  assert.equal(
    deriveLaunchSmokeRunState({
      steps: [...allReqPassed, { step: "step5_launch_readiness", required: false, status: "blocked" }]
    }).status,
    "blocked"
  );
  assert.equal(
    deriveLaunchSmokeRunState({
      steps: [
        { step: "step1_landing", required: true, status: "failed" },
        { step: "step2_auth", required: true, status: "passed" },
        { step: "step3_calculation", required: true, status: "passed" },
        { step: "step4_dossier", required: true, status: "passed" },
        { step: "step5_launch_readiness", required: false, status: "blocked" }
      ]
    }).status,
    "failed"
  );

  // Legacy v1 state migrates cleanly
  const migratedFail = normalizeMonitorState({
    last_status: "fail",
    last_err: "step2_auth",
    timestamp: 1700000000
  });
  assert.equal(migratedFail.schemaVersion, LAUNCH_SMOKE_SCHEMA_VERSION);
  assert.equal(migratedFail.status, "failing");
  assert.equal(migratedFail.lastFailedStep, "step2_auth");
  assert.equal(migratedFail.lastAlertAtMs, 1700000000 * 1000);

  // Cooldown deduplication, positive control isolation, and recovery alert via executeSyntheticFunnelCheck
  const store = createMemoryStateStore(null);
  let clock = 1_000_000;
  const failFetch = (async (input: string | URL) => {
    if (String(input).includes("/auth")) return mockHtmlResponse(404);
    return mockHtmlResponse(200);
  }) as typeof fetch;

  // 1st failure -> enters failing, dispatches CRITICAL alert, persists state
  const r1 = await executeSyntheticFunnelCheck({
    fetchImpl: failFetch,
    maxAttempts: 1,
    stateStore: store,
    skipAlertFirestore: true,
    now: () => clock,
    alertCooldownMs: 60_000
  });
  assert.equal(r1.monitorState, "failing");
  assert.equal(r1.alertAction, "dispatch_critical");
  assert.equal(r1.alertSuppressed, false);
  assert.ok(r1.alertDispatched);
  assert.equal(store.writes.length, 1);

  // 2nd failure within cooldown on same step -> stays failing, deduplicates alert
  clock += 10_000;
  const r2 = await executeSyntheticFunnelCheck({
    fetchImpl: failFetch,
    maxAttempts: 1,
    stateStore: store,
    skipAlertFirestore: true,
    now: () => clock,
    alertCooldownMs: 60_000
  });
  assert.equal(r2.monitorState, "failing");
  assert.equal(r2.alertAction, "none");
  assert.equal(r2.alertSuppressed, true);
  assert.equal(r2.alertDispatched, undefined);
  assert.equal(store.writes.length, 2);

  // Positive control while healthy -> fires CRITICAL alert but does NOT pollute persisted state
  const healthyStore = createMemoryStateStore({
    schemaVersion: 2,
    status: "healthy",
    consecutiveFailures: 0,
    consecutivePasses: 3,
    lastFailedStep: null,
    lastAlertAtMs: null,
    lastRunAtMs: 500_000,
    lastRunState: "passed"
  });
  const pcReport = await executeSyntheticFunnelCheck({
    positiveControl: true,
    skipNetworkFetch: true,
    stateStore: healthyStore,
    skipAlertFirestore: true,
    now: () => clock
  });
  assert.equal(pcReport.monitorState, "healthy");
  assert.equal(pcReport.alertAction, "dispatch_critical");
  assert.equal(healthyStore.writes.length, 0);

  // Recovery from failing -> healthy emits INFO recovery alert
  clock += 10_000;
  const r3 = await executeSyntheticFunnelCheck({
    fetchImpl: (async () => mockHtmlResponse(200)) as typeof fetch,
    maxAttempts: 1,
    stateStore: store,
    skipAlertFirestore: true,
    now: () => clock
  });
  assert.equal(r3.runState, "passed");
  assert.equal(r3.monitorState, "healthy");
  assert.equal(r3.alertAction, "dispatch_recovery");
  assert.equal(r3.alertDispatched?.payload.severity, "INFO");

  // Reconcile recovery threshold > 1 moves through "recovering"
  const rec1 = reconcileFunnelMonitor(
    { status: "failing", consecutiveFailures: 2, consecutivePasses: 0, lastFailedStep: "step1_landing", lastAlertAtMs: 1000 },
    { runState: "passed" },
    { now: 2000, recoveryThreshold: 2 }
  );
  assert.equal(rec1.nextStatus, "recovering");
  assert.equal(rec1.alertAction, "none");
  const rec2 = reconcileFunnelMonitor(rec1.nextState, { runState: "passed" }, { now: 3000, recoveryThreshold: 2 });
  assert.equal(rec2.nextStatus, "healthy");
  assert.equal(rec2.alertAction, "dispatch_recovery");
});

test("evaluateLaunchReadinessChecks distinguishes blocked missing credentials from configured environment without leaking secrets", () => {
  const blocked = evaluateLaunchReadinessChecks({ BILLING_PROVIDER: "paddle" });
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.billingProvider, "paddle");
  assert.deepEqual(blocked.blockedComponents, ["billing", "transactional_email", "starter_ai"]);

  const secretBilling = "secret-paddle-value";
  const secretEmail = "secret-resend-value";
  const configured = evaluateLaunchReadinessChecks({
    BILLING_PROVIDER: "paddle",
    PADDLE_API_KEY: secretBilling,
    PADDLE_WEBHOOK_SECRET: "whsec_test",
    RESEND_API_KEY: secretEmail,
    AI_KEY_ENCRYPTION_KEY: "enc-key",
    SYSTEM_AI_PROVIDER_KEY: "sys-ai-key"
  });
  assert.equal(configured.status, "passed");
  assert.deepEqual(configured.blockedComponents, []);
  const serialized = JSON.stringify(configured);
  assert.equal(serialized.includes(secretBilling), false);
  assert.equal(serialized.includes(secretEmail), false);
});

test("createTriggerSyntheticCheckHandler enforces auth, superAdmin, SSRF validation, live network probing, and idempotency", async () => {
  const fakeDb = (isAdmin: boolean) =>
    ({
      doc: () => ({
        get: async () => ({
          exists: true,
          get: (field: string) => (field === "isSuperAdmin" ? isAdmin : undefined),
          data: () => ({ isSuperAdmin: isAdmin })
        })
      })
    }) as never;

  const unauthHandler = createTriggerSyntheticCheckHandler({ db: () => fakeDb(true) });
  await assert.rejects(
    () => unauthHandler({ data: {} } as CallableRequest),
    (err: { code?: string }) => err.code === "unauthenticated"
  );

  const nonAdminHandler = createTriggerSyntheticCheckHandler({ db: () => fakeDb(false) });
  await assert.rejects(
    () => nonAdminHandler({ auth: { uid: "u-regular" }, data: {} } as CallableRequest),
    (err: { code?: string }) => err.code === "permission-denied"
  );

  // SSRF validation
  assert.throws(() => validateBaseUrl("http://169.254.169.254/latest/meta-data"), /https/);
  assert.throws(() => validateBaseUrl("https://127.0.0.1:9000"), /not allowed/);
  assert.equal(validateBaseUrl("https://collective-change.org/foo"), "https://collective-change.org");

  const idempotencyStore = createMemoryIdempotencyStore();
  let execCount = 0;
  let capturedSkipNetwork: boolean | undefined;
  const adminHandler = createTriggerSyntheticCheckHandler({
    db: () => fakeDb(true),
    idempotencyStore,
    executeCheck: async (opts) => {
      execCount += 1;
      capturedSkipNetwork = opts.skipNetworkFetch;
      return executeSyntheticFunnelCheck({
        ...opts,
        skipNetworkFetch: true,
        skipAlertFirestore: true,
        skipStateStore: true
      });
    }
  });

  const req = {
    auth: { uid: "u-admin" },
    data: { idempotencyKey: "smoke-replay-key-001" }
  } as CallableRequest;

  const first = await adminHandler(req);
  const replay = await adminHandler(req);
  assert.equal(capturedSkipNetwork, false);
  assert.equal(execCount, 1);
  assert.equal(replay.timestamp, first.timestamp);
  assert.equal(replay.runState, "passed");
});

test("feature flag launchFunnelSmokeV2 gates v2 state machine reconciliation safely", async () => {
  initFeatureFlags({
    flags: { [LAUNCH_SMOKE_FLAG]: { enabled: false, default: false } }
  });
  try {
    const store = createMemoryStateStore(null);
    const report = await executeSyntheticFunnelCheck({
      skipNetworkFetch: true,
      skipAlertFirestore: true,
      stateStore: store
    });
    assert.equal(report.success, true);
    assert.equal(report.monitorState, undefined);
    assert.equal(store.writes.length, 0);
  } finally {
    resetFeatureFlags();
  }
});
