/**
 * Synthetic Funnel Uptime Check (MIPA-36, C-5 / MIPA-5, todo586)
 *
 * Runs an end-to-end synthetic check on the critical launch funnel:
 * 1. Landing page reachability & SPA HTML shell integrity
 * 2. Sign-up / auth route (/auth?tab=register) reachability & SPA HTML shell integrity
 * 3. System dynamics model calculation & action leverage invariant verification
 * 4. Public dossier route (/m/sample) & MIPA-4 public projection security boundary
 * 5. Optional launch subsystem readiness audit (billing, transactional email, AI keys)
 *
 * "because a green host is not a working product."
 */

import { onSchedule } from "firebase-functions/v2/scheduler";
import { onCall, CallableRequest, HttpsError } from "firebase-functions/v2/https";
import { Firestore, getFirestore } from "firebase-admin/firestore";
import { dispatchProductionAlert, AlertResult } from "./alerting";
import { withCorrelation, logger, getTraceId } from "../utils/logger";
import { isFeatureEnabled } from "../utils/featureFlags";
import { CircuitBreaker, CircuitOpenError, CircuitTimeoutError } from "../utils/circuitBreaker";
import { defaultIsRetryableError, fetchWithRetry } from "../retry";
import { projectPublicActions } from "../publicDossier";
import { resolveProviderName } from "../billing/providerFactory";
import { BillingProviderName } from "../billing/types";
import { IdempotencyStore, runIdempotent, validateIdempotencyKey } from "../idempotency";
import {
  DEFAULT_ALERT_COOLDOWN_MS,
  DEFAULT_RECOVERY_THRESHOLD,
  LAUNCH_SMOKE_SCHEMA_VERSION,
  LaunchMonitorState,
  LaunchSmokeRunState,
  MonitorAlertAction,
  PersistedMonitorState,
  SmokeStepStatus,
  deriveLaunchSmokeRunState,
  normalizeMonitorState,
  reconcileFunnelMonitor
} from "./launchSmokeStateMachine";

export const LAUNCH_SMOKE_FLAG = "launchFunnelSmokeV2";
export const MONITOR_STATE_COLLECTION = "system_monitor";
export const MONITOR_STATE_DOC_ID = "launchFunnelSmoke";
export const DEFAULT_STEP_TIMEOUT_MS = 10_000;

export interface FunnelStepResult {
  step: string;
  name: string;
  required: boolean;
  status: SmokeStepStatus;
  success: boolean;
  latencyMs: number;
  details?: Record<string, unknown> | string;
  error?: string;
}

export interface LaunchReadinessCheck {
  subsystem: "billing" | "transactional_email" | "starter_ai";
  provider: string;
  configured: boolean;
  missingKeys: string[];
}

export interface LaunchReadinessSummary {
  status: "passed" | "blocked";
  billingProvider: BillingProviderName;
  checks: LaunchReadinessCheck[];
  blockedComponents: string[];
}

export interface SyntheticFunnelReport {
  schemaVersion: number;
  timestamp: string;
  success: boolean;
  runState: LaunchSmokeRunState;
  monitorState?: LaunchMonitorState;
  alertAction?: MonitorAlertAction;
  alertSuppressed?: boolean;
  traceId?: string | null;
  totalLatencyMs: number;
  steps: FunnelStepResult[];
  failedStep?: string;
  alertDispatched?: AlertResult;
  readiness?: LaunchReadinessSummary;
  isPositiveControl?: boolean;
}

export interface MonitorStateStore {
  get(): Promise<unknown>;
  set(state: PersistedMonitorState): Promise<void>;
}

export interface SyntheticCheckOptions {
  baseUrl?: string;
  positiveControl?: boolean; // Forces an intentional synthetic failure to test alert path
  includeReadinessChecks?: boolean;
  skipNetworkFetch?: boolean;
  skipAlertFirestore?: boolean;
  skipStateStore?: boolean;
  timeoutMs?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  alertCooldownMs?: number;
  recoveryThreshold?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
  circuitBreaker?: CircuitBreaker;
  stateStore?: MonitorStateStore;
  env?: NodeJS.ProcessEnv;
}

export type SpaShellValidationResult =
  | { ok: true; title: string }
  | { ok: false; reason: string };

class NonRetryableProbeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NonRetryableProbeError";
  }
}

class TransientProbeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransientProbeError";
  }
}

export function firestoreMonitorStateStore(db: () => Firestore = getFirestore): MonitorStateStore {
  const docRef = () => db().collection(MONITOR_STATE_COLLECTION).doc(MONITOR_STATE_DOC_ID);
  return {
    async get() {
      const snap = await docRef().get();
      return snap.exists ? snap.data() : null;
    },
    async set(state: PersistedMonitorState) {
      await docRef().set(state, { merge: false });
    }
  };
}

/**
 * Validates that an HTTP response body is a genuine Longecho/Quasar SPA HTML shell
 * and not a static 404, Firebase Hosting placeholder, or JSON/API error payload.
 */
export function validateSpaHtmlShell(
  html: string,
  contentType: string | null | undefined,
  routeLabel: string
): SpaShellValidationResult {
  if (typeof contentType === "string" && contentType.trim() !== "") {
    if (!contentType.toLowerCase().includes("text/html")) {
      return {
        ok: false,
        reason: `${routeLabel} returned unexpected content-type "${contentType}"`
      };
    }
  }

  const trimmed = typeof html === "string" ? html.trim() : "";
  if (trimmed.length < 64) {
    return {
      ok: false,
      reason: `${routeLabel} returned an empty or truncated HTML response (${trimmed.length} bytes)`
    };
  }

  if (trimmed.includes("Firebase Hosting Setup Complete")) {
    return {
      ok: false,
      reason: `${routeLabel} served the Firebase Hosting placeholder page`
    };
  }

  const titleMatch = trimmed.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].trim() : "";
  if (!title) {
    return {
      ok: false,
      reason: `${routeLabel} HTML response is missing a non-empty <title> element`
    };
  }
  if (/page not found|site not found/i.test(title)) {
    return {
      ok: false,
      reason: `${routeLabel} HTML response title indicates an error page ("${title}")`
    };
  }

  const hasAppRoot = /id=["']q-app["']/i.test(trimmed) || trimmed.includes("<!-- quasar:entry-point -->");
  if (!hasAppRoot) {
    return {
      ok: false,
      reason: `${routeLabel} HTML response is missing the Quasar app mount root`
    };
  }

  return { ok: true, title };
}

function hasEnvVar(env: NodeJS.ProcessEnv, key: string): boolean {
  const val = env[key];
  return typeof val === "string" && val.trim().length > 0;
}

/**
 * Audits non-secret presence of launch subsystem credentials (billing, email, starter AI).
 * Never returns or logs secret values.
 */
export function evaluateLaunchReadinessChecks(
  env: NodeJS.ProcessEnv = process.env
): LaunchReadinessSummary {
  const billingProvider = resolveProviderName(env);
  const billingMissing: string[] = [];
  if (billingProvider === "paddle") {
    if (!hasEnvVar(env, "PADDLE_API_KEY")) billingMissing.push("PADDLE_API_KEY");
    if (!hasEnvVar(env, "PADDLE_WEBHOOK_SECRET")) billingMissing.push("PADDLE_WEBHOOK_SECRET");
  } else if (billingProvider === "lemonSqueezy") {
    if (!hasEnvVar(env, "LEMON_SQUEEZY_API_KEY")) billingMissing.push("LEMON_SQUEEZY_API_KEY");
    if (!hasEnvVar(env, "LEMON_SQUEEZY_WEBHOOK_SECRET")) {
      billingMissing.push("LEMON_SQUEEZY_WEBHOOK_SECRET");
    }
  } else {
    if (!hasEnvVar(env, "STRIPE_SECRET_KEY")) billingMissing.push("STRIPE_SECRET_KEY");
    if (!hasEnvVar(env, "STRIPE_WEBHOOK_SECRET")) billingMissing.push("STRIPE_WEBHOOK_SECRET");
  }

  const hasEmailTransport =
    hasEnvVar(env, "RESEND_API_KEY") ||
    hasEnvVar(env, "SENDGRID_API_KEY") ||
    hasEnvVar(env, "EMAIL_WEBHOOK_URL");
  const emailMissing = hasEmailTransport
    ? []
    : ["RESEND_API_KEY|SENDGRID_API_KEY|EMAIL_WEBHOOK_URL"];

  const aiMissing: string[] = [];
  if (!hasEnvVar(env, "AI_KEY_ENCRYPTION_KEY")) aiMissing.push("AI_KEY_ENCRYPTION_KEY");
  if (!hasEnvVar(env, "SYSTEM_AI_PROVIDER_KEY")) aiMissing.push("SYSTEM_AI_PROVIDER_KEY");

  const checks: LaunchReadinessCheck[] = [
    {
      subsystem: "billing",
      provider: billingProvider,
      configured: billingMissing.length === 0,
      missingKeys: billingMissing
    },
    {
      subsystem: "transactional_email",
      provider: hasEnvVar(env, "RESEND_API_KEY")
        ? "resend"
        : hasEnvVar(env, "SENDGRID_API_KEY")
          ? "sendgrid"
          : hasEnvVar(env, "EMAIL_WEBHOOK_URL")
            ? "webhook"
            : "unconfigured",
      configured: emailMissing.length === 0,
      missingKeys: emailMissing
    },
    {
      subsystem: "starter_ai",
      provider: "system",
      configured: aiMissing.length === 0,
      missingKeys: aiMissing
    }
  ];

  const blockedComponents = checks.filter((c) => !c.configured).map((c) => c.subsystem);
  return {
    status: blockedComponents.length === 0 ? "passed" : "blocked",
    billingProvider,
    checks,
    blockedComponents
  };
}

function createProbeCircuitBreaker(timeoutMs: number, now: () => number): CircuitBreaker {
  return new CircuitBreaker({
    name: "synthetic-funnel-http",
    failureThreshold: 3,
    cooldownMs: 30_000,
    timeoutMs,
    now,
    isFailure: (err) => !(err instanceof NonRetryableProbeError)
  });
}

async function probeSpaRoute(
  url: string,
  routeLabel: string,
  deps: {
    breaker: CircuitBreaker;
    fetchImpl: typeof fetch;
    maxAttempts: number;
    baseDelayMs: number;
    sleep?: (ms: number) => Promise<void>;
    random?: () => number;
  }
): Promise<{ statusCode: number; title: string; snippet: string }> {
  return deps.breaker.exec(async (signal) => {
    const resp = await fetchWithRetry(
      url,
      {
        method: "GET",
        headers: { "User-Agent": "mipa-synthetic-monitor/2.0" },
        signal
      },
      {
        fetchImpl: deps.fetchImpl,
        maxAttempts: deps.maxAttempts,
        baseDelayMs: deps.baseDelayMs,
        maxDelayMs: Math.max(deps.baseDelayMs * 4, 1500),
        sleep: deps.sleep,
        random: deps.random,
        isRetryableError: (err) => !(err instanceof NonRetryableProbeError) && defaultIsRetryableError(err)
      }
    );

    if (resp.status !== 200) {
      const msg = `${routeLabel} returned HTTP status ${resp.status}`;
      if (resp.status >= 500 || resp.status === 408 || resp.status === 425 || resp.status === 429) {
        throw new TransientProbeError(msg);
      }
      throw new NonRetryableProbeError(msg);
    }

    const text = await resp.text();
    const contentType =
      resp.headers && typeof resp.headers.get === "function"
        ? resp.headers.get("content-type")
        : null;
    const shellCheck = validateSpaHtmlShell(text, contentType, routeLabel);
    if (!shellCheck.ok) {
      throw new NonRetryableProbeError(shellCheck.reason);
    }

    return {
      statusCode: resp.status,
      title: shellCheck.title,
      snippet: text.slice(0, 120)
    };
  });
}

/**
 * Calculates action leverage per Mipa core domain formula (signed square root, todo242):
 * actionLeverage = sign(net) * sqrt(abs(netBenefitNpv * totalRoi / outstandingDirectCosts))
 */
export function evaluateSyntheticModelCalculation(
  netBenefitNpv: number,
  totalRoi: number,
  outstandingDirectCosts: number
): number {
  if (outstandingDirectCosts <= 0) return 0;
  const rawLeverage = (netBenefitNpv * totalRoi / outstandingDirectCosts) * (netBenefitNpv >= 0 ? 1 : -1);
  return Math.sign(rawLeverage) * Math.sqrt(Math.abs(rawLeverage));
}

function formatProbeError(err: unknown): string {
  if (err instanceof CircuitOpenError || err instanceof CircuitTimeoutError) {
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Executes the launch-funnel synthetic check and reconciles state/alerting deterministically.
 */
export async function executeSyntheticFunnelCheck(
  options: SyntheticCheckOptions = {}
): Promise<SyntheticFunnelReport> {
  const now = options.now ?? Date.now;
  const startTime = now();
  const steps: FunnelStepResult[] = [];
  const baseUrl = (options.baseUrl || process.env.BASE_URL || "https://collective-change.org").replace(/\/+$/, "");
  const timeoutMs = typeof options.timeoutMs === "number" && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_STEP_TIMEOUT_MS;
  const maxAttempts = typeof options.maxAttempts === "number" && options.maxAttempts >= 1
    ? options.maxAttempts
    : 2;
  const baseDelayMs = typeof options.baseDelayMs === "number" && options.baseDelayMs >= 0
    ? options.baseDelayMs
    : 150;
  const fetchImpl = options.fetchImpl ?? fetch;
  const breaker = options.circuitBreaker ?? createProbeCircuitBreaker(timeoutMs, now);
  const traceId = getTraceId() ?? null;

  // -------------------------------------------------------------
  // Step 1: Landing Page Reachability & SPA HTML Integrity
  // -------------------------------------------------------------
  const t1 = now();
  try {
    let details: Record<string, unknown> = {
      url: baseUrl,
      statusCode: 200,
      title: "Longecho",
      skippedNetworkFetch: true
    };

    if (!options.skipNetworkFetch) {
      const probe = await probeSpaRoute(baseUrl, "Landing page", {
        breaker,
        fetchImpl,
        maxAttempts,
        baseDelayMs,
        sleep: options.sleep,
        random: options.random
      });
      details = {
        url: baseUrl,
        statusCode: probe.statusCode,
        title: probe.title,
        snippet: probe.snippet
      };
    }

    steps.push({
      step: "step1_landing",
      name: "Landing Page Reachability",
      required: true,
      status: "passed",
      success: true,
      latencyMs: Math.max(0, now() - t1),
      details
    });
  } catch (err: unknown) {
    steps.push({
      step: "step1_landing",
      name: "Landing Page Reachability",
      required: true,
      status: "failed",
      success: false,
      latencyMs: Math.max(0, now() - t1),
      error: formatProbeError(err)
    });
  }

  // -------------------------------------------------------------
  // Step 2: Sign-up / Auth Entry Point (strict HTTP 200 + SPA shell)
  // -------------------------------------------------------------
  const t2 = now();
  try {
    const authUrl = `${baseUrl}/auth?tab=register`;
    let details: Record<string, unknown> = {
      authUrl,
      authStatus: 200,
      title: "Longecho",
      skippedNetworkFetch: true
    };

    if (!options.skipNetworkFetch) {
      const probe = await probeSpaRoute(authUrl, "Auth registration entry point", {
        breaker,
        fetchImpl,
        maxAttempts,
        baseDelayMs,
        sleep: options.sleep,
        random: options.random
      });
      details = {
        authUrl,
        authStatus: probe.statusCode,
        title: probe.title
      };
    }

    steps.push({
      step: "step2_auth",
      name: "Sign-up & Auth Entry Point",
      required: true,
      status: "passed",
      success: true,
      latencyMs: Math.max(0, now() - t2),
      details
    });
  } catch (err: unknown) {
    steps.push({
      step: "step2_auth",
      name: "Sign-up & Auth Entry Point",
      required: true,
      status: "failed",
      success: false,
      latencyMs: Math.max(0, now() - t2),
      error: formatProbeError(err)
    });
  }

  // -------------------------------------------------------------
  // Step 3: Model Calculation & Action Leverage Engine
  // -------------------------------------------------------------
  const t3 = now();
  try {
    if (options.positiveControl) {
      throw new Error("Positive Control Alert Drill: Intentional calculation engine failure");
    }

    // Benchmark calculation: Solar Fleet Transition (positive net benefit)
    // directCost: $50,000, netBenefitNpv: $220,000, totalRoi: 4.4 => signedSqrt = 4.4
    const leverage = evaluateSyntheticModelCalculation(220000, 4.4, 50000);
    const lowerLeverage = evaluateSyntheticModelCalculation(50000, 1.0, 50000);
    const negativeLeverage = evaluateSyntheticModelCalculation(-50000, -0.5, 100000);
    const zeroCostLeverage = evaluateSyntheticModelCalculation(1000, 2.0, 0);
    const negativeCostLeverage = evaluateSyntheticModelCalculation(1000, 2.0, -100);

    if (!Number.isFinite(leverage) || Math.abs(leverage - 4.4) > 1e-9) {
      throw new Error(`Invalid positive leverage calculation result: leverage=${leverage}`);
    }
    if (!Number.isFinite(negativeLeverage) || Math.abs(negativeLeverage - (-0.5)) > 1e-9) {
      throw new Error(`Invalid negative leverage calculation result: negativeLeverage=${negativeLeverage}`);
    }
    if (zeroCostLeverage !== 0 || negativeCostLeverage !== 0) {
      throw new Error(`Non-positive direct cost must return 0 leverage`);
    }
    if (!(leverage > lowerLeverage && lowerLeverage > negativeLeverage)) {
      throw new Error("Action leverage failed monotonicity invariant");
    }

    steps.push({
      step: "step3_calculation",
      name: "System Dynamics Model Calculation & Leverage",
      required: true,
      status: "passed",
      success: true,
      latencyMs: Math.max(0, now() - t3),
      details: {
        netBenefitNpv: 220000,
        totalRoi: 4.4,
        outstandingDirectCosts: 50000,
        evaluatedLeverage: leverage,
        negativeBenchmarkLeverage: negativeLeverage
      }
    });
  } catch (err: unknown) {
    steps.push({
      step: "step3_calculation",
      name: "System Dynamics Model Calculation & Leverage",
      required: true,
      status: "failed",
      success: false,
      latencyMs: Math.max(0, now() - t3),
      error: err instanceof Error ? err.message : String(err)
    });
  }

  // -------------------------------------------------------------
  // Step 4: Public Dossier Route & MIPA-4 Projection Boundary
  // -------------------------------------------------------------
  const t4 = now();
  try {
    const dossierUrl = `${baseUrl}/m/sample`;
    let dossierStatus = 200;

    if (!options.skipNetworkFetch) {
      const probe = await probeSpaRoute(dossierUrl, "Public dossier route (/m/sample)", {
        breaker,
        fetchImpl,
        maxAttempts,
        baseDelayMs,
        sleep: options.sleep,
        random: options.random
      });
      dossierStatus = probe.statusCode;
    }

    // Exercise real MIPA-4 pure projection boundary: must drop sensitive fields,
    // discard empty titles, sanitize non-finite leverage, and sort descending.
    const fixtureActions: Record<string, unknown>[] = [
      {
        id: "synthetic-action-1",
        title: "Clean Energy Transition",
        actionLeverage: 4.4,
        ownDirectCost: 50000,
        notes: "internal-confidential-note",
        orgId: "synthetic-org",
        responsiblePerson: "uid-secret"
      },
      {
        id: "synthetic-action-2",
        title: "Cold Chain Efficiency",
        actionLeverage: 2.1,
        ownDirectCost: 25000,
        orgId: "synthetic-org"
      },
      {
        id: "synthetic-action-blank",
        title: "   ",
        actionLeverage: 99
      },
      {
        id: "synthetic-action-nan",
        title: "Baseline Monitoring",
        actionLeverage: Number.NaN
      }
    ];

    const projected = projectPublicActions(fixtureActions);
    if (projected.length !== 3) {
      throw new Error(`Dossier projection expected 3 actions, got ${projected.length}`);
    }
    if (projected[0].id !== "synthetic-action-1" || projected[0].actionLeverage !== 4.4) {
      throw new Error("Dossier projection failed descending leverage ordering");
    }
    if (projected[2].id !== "synthetic-action-nan" || projected[2].actionLeverage !== 0) {
      throw new Error("Dossier projection failed non-finite leverage sanitization");
    }
    for (const item of projected) {
      const keys = Object.keys(item).sort().join(",");
      if (keys !== "actionLeverage,id,title") {
        throw new Error(`Dossier action projection schema violation: unexpected keys [${keys}]`);
      }
    }

    steps.push({
      step: "step4_dossier",
      name: "Dossier Rendering & Register Resolution",
      required: true,
      status: "passed",
      success: true,
      latencyMs: Math.max(0, now() - t4),
      details: {
        dossierUrl,
        dossierStatus,
        projectedCount: projected.length,
        topAction: projected[0]
      }
    });
  } catch (err: unknown) {
    steps.push({
      step: "step4_dossier",
      name: "Dossier Rendering & Register Resolution",
      required: true,
      status: "failed",
      success: false,
      latencyMs: Math.max(0, now() - t4),
      error: formatProbeError(err)
    });
  }

  // -------------------------------------------------------------
  // Optional Step 5: Launch Subsystem Configuration Readiness
  // -------------------------------------------------------------
  let readiness: LaunchReadinessSummary | undefined;
  if (options.includeReadinessChecks) {
    const t5 = now();
    readiness = evaluateLaunchReadinessChecks(options.env);
    const stepStatus: SmokeStepStatus = readiness.status === "passed" ? "passed" : "blocked";
    steps.push({
      step: "step5_launch_readiness",
      name: "Launch Subsystem Configuration Readiness",
      required: false,
      status: stepStatus,
      success: stepStatus === "passed",
      latencyMs: Math.max(0, now() - t5),
      details: {
        billingProvider: readiness.billingProvider,
        blockedComponents: readiness.blockedComponents,
        checks: readiness.checks
      },
      ...(readiness.blockedComponents.length > 0
        ? { error: `Blocked subsystems: ${readiness.blockedComponents.join(", ")}` }
        : {})
    });
  }

  const derived = deriveLaunchSmokeRunState(
    {
      steps: steps.map((s) => ({ step: s.step, required: s.required, status: s.status })),
      positiveControl: Boolean(options.positiveControl)
    },
    now()
  );
  const runState = derived.status;
  const failedInfo = steps.find((s) => s.status === "failed");
  const failedStep = failedInfo?.step;
  const allPassed = runState === "passed";

  const useStateMachineV2 = isFeatureEnabled(LAUNCH_SMOKE_FLAG, undefined, true);
  let alertDispatched: AlertResult | undefined;
  let monitorState: LaunchMonitorState | undefined;
  let alertAction: MonitorAlertAction = "none";
  let alertSuppressed = false;

  if (useStateMachineV2) {
    const store =
      options.stateStore ??
      (!options.skipStateStore && !options.skipAlertFirestore ? firestoreMonitorStateStore() : null);

    let prevState: unknown = null;
    if (store) {
      try {
        prevState = await store.get();
      } catch (err: unknown) {
        logger.warn("[Synthetic Monitor] Failed to read previous monitor state", { action: "syntheticCheck" }, err);
      }
    }

    const reconciliation = reconcileFunnelMonitor(
      normalizeMonitorState(prevState),
      {
        runState,
        failedStep: failedStep ?? null,
        isPositiveControl: Boolean(options.positiveControl)
      },
      {
        now: now(),
        alertCooldownMs: options.alertCooldownMs ?? DEFAULT_ALERT_COOLDOWN_MS,
        recoveryThreshold: options.recoveryThreshold ?? DEFAULT_RECOVERY_THRESHOLD
      }
    );

    monitorState = reconciliation.nextStatus;
    alertAction = reconciliation.alertAction;
    alertSuppressed = runState === "failed" && reconciliation.alertAction === "none";

    if (reconciliation.alertAction === "dispatch_critical") {
      alertDispatched = await dispatchProductionAlert({
        severity: "CRITICAL",
        component: "synthetic-funnel-check",
        summary: `Funnel check failed at ${failedInfo?.name || failedStep || "unknown"}`,
        details: {
          schemaVersion: LAUNCH_SMOKE_SCHEMA_VERSION,
          runState,
          monitorState,
          failedStep,
          stepError: failedInfo?.error,
          allSteps: steps,
          isPositiveControl: Boolean(options.positiveControl)
        },
        error: failedInfo?.error,
        skipFirestore: options.skipAlertFirestore
      });
    } else if (reconciliation.alertAction === "dispatch_recovery") {
      alertDispatched = await dispatchProductionAlert({
        severity: "INFO",
        component: "synthetic-funnel-check",
        summary: "Launch funnel recovered — all required steps healthy",
        details: {
          schemaVersion: LAUNCH_SMOKE_SCHEMA_VERSION,
          previousStatus: reconciliation.previousStatus,
          monitorState,
          allSteps: steps
        },
        skipFirestore: options.skipAlertFirestore
      });
    } else if (reconciliation.alertAction === "dispatch_degraded") {
      const blockedInfo = steps.find((s) => s.status === "blocked");
      alertDispatched = await dispatchProductionAlert({
        severity: "WARNING",
        component: "synthetic-funnel-check",
        summary: `Launch funnel degraded — optional subsystem blocked (${blockedInfo?.step || "readiness"})`,
        details: {
          schemaVersion: LAUNCH_SMOKE_SCHEMA_VERSION,
          monitorState,
          blockedComponents: readiness?.blockedComponents || [],
          allSteps: steps
        },
        skipFirestore: options.skipAlertFirestore
      });
    }

    if (store && reconciliation.persistState) {
      try {
        await store.set(reconciliation.nextState);
      } catch (err: unknown) {
        logger.warn("[Synthetic Monitor] Failed to persist monitor state", { action: "syntheticCheck" }, err);
      }
    }
  } else if (!allPassed) {
    alertAction = "dispatch_critical";
    alertDispatched = await dispatchProductionAlert({
      severity: "CRITICAL",
      component: "synthetic-funnel-check",
      summary: `Funnel check failed at ${failedInfo?.name || failedStep}`,
      details: {
        failedStep,
        stepError: failedInfo?.error,
        allSteps: steps,
        isPositiveControl: Boolean(options.positiveControl)
      },
      error: failedInfo?.error,
      skipFirestore: options.skipAlertFirestore
    });
  }

  return {
    schemaVersion: LAUNCH_SMOKE_SCHEMA_VERSION,
    timestamp: new Date(now()).toISOString(),
    success: allPassed,
    runState,
    monitorState,
    alertAction,
    alertSuppressed,
    traceId,
    totalLatencyMs: Math.max(0, now() - startTime),
    steps,
    failedStep,
    alertDispatched,
    ...(readiness ? { readiness } : {}),
    isPositiveControl: Boolean(options.positiveControl)
  };
}

function isDisallowedHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "0.0.0.0" ||
    lower === "::1" ||
    lower === "[::1]" ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal")
  ) {
    return true;
  }
  if (/^169\.254\./.test(lower) || /^10\./.test(lower) || /^192\.168\./.test(lower)) {
    return true;
  }
  const m172 = lower.match(/^172\.(\d+)\./);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

/**
 * Validates and normalizes an optional target baseUrl to prevent SSRF.
 */
export function validateBaseUrl(rawUrl: unknown, allowLocalHttp = false): string {
  if (rawUrl === undefined || rawUrl === null || rawUrl === "") {
    return (process.env.BASE_URL || "https://collective-change.org").replace(/\/+$/, "");
  }
  if (typeof rawUrl !== "string") {
    throw new HttpsError("invalid-argument", "baseUrl must be a string.");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new HttpsError("invalid-argument", "Invalid baseUrl.");
  }

  if (parsed.username || parsed.password) {
    throw new HttpsError("invalid-argument", "baseUrl must not include credentials.");
  }

  const isLocal = parsed.hostname === "127.0.0.1" || parsed.hostname.toLowerCase() === "localhost";
  if (allowLocalHttp && isLocal && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
    return parsed.origin;
  }

  if (parsed.protocol !== "https:") {
    throw new HttpsError("invalid-argument", "baseUrl must use https.");
  }

  if (isDisallowedHostname(parsed.hostname)) {
    throw new HttpsError("invalid-argument", "baseUrl hostname is not allowed.");
  }

  return parsed.origin;
}

/**
 * Scheduled Cloud Function (Cloud Functions v2):
 * Runs synthetic funnel check every 15 minutes.
 */
export const scheduledSyntheticFunnelCheck = onSchedule(
  {
    schedule: "*/15 * * * *",
    timeZone: "Asia/Taipei",
    region: "asia-east1"
  },
  async () => {
    logger.info("[Synthetic Monitor] Starting 15-minute synthetic funnel check...", {
      action: "syntheticCheck"
    });
    const report = await executeSyntheticFunnelCheck();
    if (report.success) {
      logger.info(
        `[Synthetic Monitor] Funnel healthy (all steps passed in ${report.totalLatencyMs}ms)`,
        { action: "syntheticCheck", runState: report.runState, monitorState: report.monitorState }
      );
    } else {
      logger.error(`[Synthetic Monitor] Funnel issue detected on ${report.failedStep || report.runState}`, {
        action: "syntheticCheck",
        runState: report.runState,
        monitorState: report.monitorState,
        alertAction: report.alertAction
      });
    }
  }
);

export interface TriggerSyntheticCheckDeps {
  db?: () => Firestore;
  idempotencyStore?: IdempotencyStore;
  executeCheck?: (options: SyntheticCheckOptions) => Promise<SyntheticFunnelReport>;
  fetchImpl?: typeof fetch;
  stateStore?: MonitorStateStore;
  skipAdminCheck?: boolean;
  allowLocalHttp?: boolean;
  skipAlertFirestore?: boolean;
}

/**
 * Creates the authenticated, superAdmin-gated, SSRF-validated, idempotent handler
 * for `triggerSyntheticCheck`.
 */
export function createTriggerSyntheticCheckHandler(
  deps: TriggerSyntheticCheckDeps = {}
): (request: CallableRequest) => Promise<SyntheticFunnelReport> {
  return withCorrelation("triggerSyntheticCheck", async (request: CallableRequest) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Please sign in.");
    }

    const db = (deps.db ?? getFirestore)();
    const inEmulator = process.env.FUNCTIONS_EMULATOR === "true";
    if (!inEmulator && !deps.skipAdminCheck) {
      const userDoc = await db.doc(`users/${request.auth.uid}`).get();
      const userData = typeof userDoc.data === "function" ? userDoc.data() : undefined;
      const isSuperAdmin = Boolean(
        typeof userDoc.get === "function" ? userDoc.get("isSuperAdmin") : userData?.isSuperAdmin
      );
      if (!isSuperAdmin) {
        throw new HttpsError(
          "permission-denied",
          "Only system administrators can manually trigger synthetic funnel checks."
        );
      }
    }

    const data = (request.data && typeof request.data === "object" ? request.data : {}) as Record<
      string,
      unknown
    >;
    const allowLocalHttp = Boolean(deps.allowLocalHttp || inEmulator);
    const baseUrl = validateBaseUrl(data.baseUrl, allowLocalHttp);
    const positiveControl = Boolean(data.positiveControl);
    const includeReadinessChecks = Boolean(data.includeReadinessChecks);
    const skipNetworkFetch = data.skipNetworkFetch === true;

    const runCheck = () =>
      (deps.executeCheck ?? executeSyntheticFunnelCheck)({
        baseUrl,
        positiveControl,
        includeReadinessChecks,
        skipNetworkFetch,
        fetchImpl: deps.fetchImpl,
        stateStore: deps.stateStore,
        skipAlertFirestore: deps.skipAlertFirestore
      });

    const rawKey = data.idempotencyKey;
    if (rawKey !== undefined && rawKey !== null && rawKey !== "") {
      const key = validateIdempotencyKey(rawKey);
      const { idempotencyKey: _ignored, ...payload } = data;
      void _ignored;
      return runIdempotent(
        `triggerSyntheticCheck:${request.auth.uid}`,
        key,
        payload,
        runCheck,
        deps.idempotencyStore ? { store: deps.idempotencyStore } : {}
      );
    }

    return runCheck();
  });
}

/**
 * Callable Function: Run synthetic check on demand (superAdmin-gated, probes production by default).
 */
export const triggerSyntheticCheck = onCall(createTriggerSyntheticCheckHandler());
