/**
 * Launch-Funnel Smoke Run & Monitor State Machines (C-5 / MIPA-5, todo586).
 *
 * Backend mirror of src/core/fsm/machines/launchSmoke.js (zero external deps).
 * Enforces deterministic run-state derivation, schema-v2 monitor state normalization,
 * alert deduplication/cooldown, positive-control isolation, and recovery transitions.
 */

export const LAUNCH_SMOKE_SCHEMA_VERSION = 2;

export const LAUNCH_FUNNEL_REQUIRED_STEPS = [
  "step1_landing",
  "step2_auth",
  "step3_calculation",
  "step4_dossier"
] as const;

export const DEFAULT_ALERT_COOLDOWN_MS = 60 * 60 * 1000;
export const DEFAULT_RECOVERY_THRESHOLD = 1;

export type SmokeStepStatus = "pending" | "passed" | "failed" | "blocked";
export type LaunchSmokeRunState = "pending" | "running" | "passed" | "blocked" | "failed" | "aborted";
export type LaunchMonitorState = "unknown" | "healthy" | "degraded" | "failing" | "recovering";
export type MonitorAlertAction = "none" | "dispatch_critical" | "dispatch_degraded" | "dispatch_recovery";

export interface SmokeStepArtifact {
  step: string;
  required?: boolean;
  status: SmokeStepStatus | string;
}

export interface SmokeLeaseArtifact {
  owner: string;
  heartbeatAt: number;
  ttlMs: number;
}

export interface LaunchSmokeRunArtifacts {
  steps?: SmokeStepArtifact[];
  lease?: SmokeLeaseArtifact | null;
  abortedAt?: number | null;
  positiveControl?: boolean;
  fatalError?: string | boolean | null;
}

export interface DerivedLaunchSmokeRunState {
  status: LaunchSmokeRunState;
  reason?: string;
  owner?: string;
  missingRequiredSteps: string[];
}

export interface PersistedMonitorState {
  schemaVersion: number;
  status: LaunchMonitorState;
  consecutiveFailures: number;
  consecutivePasses: number;
  lastFailedStep: string | null;
  lastAlertAtMs: number | null;
  lastRunAtMs: number | null;
  lastRunState: LaunchSmokeRunState | null;
}

export interface RunReconciliationInput {
  runState: LaunchSmokeRunState;
  failedStep?: string | null;
  isPositiveControl?: boolean;
}

export interface ReconcileMonitorOptions {
  now?: number;
  alertCooldownMs?: number;
  recoveryThreshold?: number;
}

export interface MonitorReconciliationResult {
  schemaVersion: number;
  previousStatus: LaunchMonitorState;
  nextStatus: LaunchMonitorState;
  nextState: PersistedMonitorState;
  persistState: boolean;
  alertAction: MonitorAlertAction;
  reason: string;
}

const VALID_STEP_STATUSES = new Set<string>(["pending", "passed", "failed", "blocked"]);
const VALID_RUN_STATES = new Set<string>(["pending", "running", "passed", "blocked", "failed", "aborted"]);
const VALID_MONITOR_STATES = new Set<string>(["unknown", "healthy", "degraded", "failing", "recovering"]);
const REQUIRED_STEP_SET = new Set<string>(LAUNCH_FUNNEL_REQUIRED_STEPS);

function isValidLease(lease: SmokeLeaseArtifact | null | undefined): lease is SmokeLeaseArtifact {
  return Boolean(
    lease &&
      typeof lease.owner === "string" &&
      lease.owner.length > 0 &&
      Number.isFinite(lease.heartbeatAt) &&
      Number.isFinite(lease.ttlMs) &&
      lease.ttlMs > 0
  );
}

function isLeaseLive(lease: SmokeLeaseArtifact | null | undefined, now: number): boolean {
  return isValidLease(lease) && now < lease.heartbeatAt + lease.ttlMs;
}

function normalizeStepStatus(status: unknown): SmokeStepStatus {
  return typeof status === "string" && VALID_STEP_STATUSES.has(status)
    ? (status as SmokeStepStatus)
    : "pending";
}

interface NormalizedStep {
  step: string;
  required: boolean;
  status: SmokeStepStatus;
}

function indexSteps(steps: SmokeStepArtifact[] | undefined): Map<string, NormalizedStep> {
  const byId = new Map<string, NormalizedStep>();
  if (!Array.isArray(steps)) return byId;
  for (const item of steps) {
    if (item && typeof item.step === "string" && item.step) {
      byId.set(item.step, {
        step: item.step,
        required: REQUIRED_STEP_SET.has(item.step) || item.required === true,
        status: normalizeStepStatus(item.status)
      });
    }
  }
  return byId;
}

function getMissingRequiredSteps(byId: Map<string, NormalizedStep>): string[] {
  const missing: string[] = [];
  for (const reqId of LAUNCH_FUNNEL_REQUIRED_STEPS) {
    if (!byId.has(reqId)) {
      missing.push(reqId);
    }
  }
  return missing;
}

function toFiniteNumberOrNull(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim() !== "") {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Deterministically derives the smoke run state from step results, lease, abort, and positiveControl.
 */
export function deriveLaunchSmokeRunState(
  artifacts: LaunchSmokeRunArtifacts = {},
  now = Date.now()
): DerivedLaunchSmokeRunState {
  const safe = artifacts && typeof artifacts === "object" ? artifacts : {};
  const byId = indexSteps(safe.steps);
  const missingRequiredSteps = getMissingRequiredSteps(byId);

  if (safe.positiveControl === true) {
    return { status: "failed", reason: "positive_control", missingRequiredSteps };
  }
  if (safe.fatalError) {
    return { status: "failed", reason: "fatal_error", missingRequiredSteps };
  }

  let hasFailed = false;
  let hasBlockedRequired = false;
  let hasBlocked = false;
  let hasPending = false;

  for (const entry of byId.values()) {
    if (entry.status === "failed") hasFailed = true;
    if (entry.status === "blocked") {
      hasBlocked = true;
      if (entry.required) hasBlockedRequired = true;
    }
    if (entry.status === "pending") hasPending = true;
  }

  if (hasFailed) {
    return { status: "failed", reason: "step_failed", missingRequiredSteps };
  }
  if (hasBlockedRequired) {
    return { status: "failed", reason: "required_step_blocked", missingRequiredSteps };
  }

  if (typeof safe.abortedAt === "number" && Number.isFinite(safe.abortedAt)) {
    return { status: "aborted", reason: "aborted", missingRequiredSteps };
  }

  if (missingRequiredSteps.length > 0 || hasPending) {
    if (safe.lease) {
      if (isLeaseLive(safe.lease, now)) {
        return {
          status: "running",
          owner: safe.lease.owner,
          missingRequiredSteps
        };
      }
      return {
        status: "aborted",
        reason: "lease_expired",
        missingRequiredSteps
      };
    }
    return { status: "pending", missingRequiredSteps };
  }

  if (hasBlocked) {
    return { status: "blocked", missingRequiredSteps: [] };
  }

  return { status: "passed", missingRequiredSteps: [] };
}

/**
 * Normalizes null, legacy v1 ({ last_status, last_err, timestamp }), or v2 monitor state into schema v2.
 */
export function normalizeMonitorState(raw: unknown): PersistedMonitorState {
  const base: PersistedMonitorState = {
    schemaVersion: LAUNCH_SMOKE_SCHEMA_VERSION,
    status: "unknown",
    consecutiveFailures: 0,
    consecutivePasses: 0,
    lastFailedStep: null,
    lastAlertAtMs: null,
    lastRunAtMs: null,
    lastRunState: null
  };

  if (!raw || typeof raw !== "object") {
    return base;
  }

  const obj = raw as Record<string, unknown>;

  if (typeof obj.last_status === "string" && typeof obj.status !== "string") {
    const tsRaw = toFiniteNumberOrNull(obj.timestamp);
    const tsMs = tsRaw !== null ? (tsRaw < 1e11 ? Math.round(tsRaw * 1000) : tsRaw) : null;
    if (obj.last_status === "ok") {
      return {
        ...base,
        status: "healthy",
        consecutivePasses: 1,
        lastRunAtMs: tsMs,
        lastRunState: "passed"
      };
    }
    if (obj.last_status === "fail") {
      return {
        ...base,
        status: "failing",
        consecutiveFailures: 1,
        lastFailedStep: typeof obj.last_err === "string" && obj.last_err ? obj.last_err : null,
        lastAlertAtMs: tsMs,
        lastRunAtMs: tsMs,
        lastRunState: "failed"
      };
    }
    return base;
  }

  const status =
    typeof obj.status === "string" && VALID_MONITOR_STATES.has(obj.status)
      ? (obj.status as LaunchMonitorState)
      : "unknown";
  const consecutiveFailures =
    typeof obj.consecutiveFailures === "number" &&
    Number.isFinite(obj.consecutiveFailures) &&
    obj.consecutiveFailures >= 0
      ? Math.floor(obj.consecutiveFailures)
      : 0;
  const consecutivePasses =
    typeof obj.consecutivePasses === "number" &&
    Number.isFinite(obj.consecutivePasses) &&
    obj.consecutivePasses >= 0
      ? Math.floor(obj.consecutivePasses)
      : 0;
  const lastFailedStep =
    typeof obj.lastFailedStep === "string" && obj.lastFailedStep ? obj.lastFailedStep : null;
  const lastAlertAtMs = toFiniteNumberOrNull(obj.lastAlertAtMs);
  const lastRunAtMs = toFiniteNumberOrNull(obj.lastRunAtMs);
  const lastRunState =
    typeof obj.lastRunState === "string" && VALID_RUN_STATES.has(obj.lastRunState)
      ? (obj.lastRunState as LaunchSmokeRunState)
      : null;

  return {
    schemaVersion: LAUNCH_SMOKE_SCHEMA_VERSION,
    status,
    consecutiveFailures,
    consecutivePasses,
    lastFailedStep,
    lastAlertAtMs,
    lastRunAtMs,
    lastRunState
  };
}

/**
 * Reconciles monitor FSM state and deterministic alert action for a completed smoke run.
 */
export function reconcileFunnelMonitor(
  prevRaw: unknown,
  runResult: RunReconciliationInput,
  options: ReconcileMonitorOptions = {}
): MonitorReconciliationResult {
  const prev = normalizeMonitorState(prevRaw);
  const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const alertCooldownMs =
    typeof options.alertCooldownMs === "number" &&
    Number.isFinite(options.alertCooldownMs) &&
    options.alertCooldownMs >= 0
      ? options.alertCooldownMs
      : DEFAULT_ALERT_COOLDOWN_MS;
  const recoveryThreshold =
    typeof options.recoveryThreshold === "number" &&
    Number.isFinite(options.recoveryThreshold) &&
    options.recoveryThreshold >= 1
      ? Math.floor(options.recoveryThreshold)
      : DEFAULT_RECOVERY_THRESHOLD;

  const isPositiveControl = Boolean(runResult?.isPositiveControl);
  const runState = runResult?.runState ?? "aborted";
  const failedStep =
    typeof runResult?.failedStep === "string" && runResult.failedStep ? runResult.failedStep : null;

  if (isPositiveControl) {
    return {
      schemaVersion: LAUNCH_SMOKE_SCHEMA_VERSION,
      previousStatus: prev.status,
      nextStatus: prev.status,
      nextState: prev,
      persistState: false,
      alertAction: "dispatch_critical",
      reason: "positive_control_drill"
    };
  }

  if (runState === "aborted" || runState === "pending" || runState === "running") {
    return {
      schemaVersion: LAUNCH_SMOKE_SCHEMA_VERSION,
      previousStatus: prev.status,
      nextStatus: prev.status,
      nextState: prev,
      persistState: false,
      alertAction: "none",
      reason: "incomplete_run"
    };
  }

  if (runState === "failed") {
    const nextStatus: LaunchMonitorState = "failing";
    const stepChanged = failedStep !== prev.lastFailedStep;
    const cooldownElapsed =
      prev.lastAlertAtMs === null || now - prev.lastAlertAtMs >= alertCooldownMs;
    const shouldAlert = prev.status !== "failing" || stepChanged || cooldownElapsed;

    const alertAction: MonitorAlertAction = shouldAlert ? "dispatch_critical" : "none";
    const reason = shouldAlert
      ? prev.status !== "failing"
        ? "entered_failing"
        : stepChanged
          ? "failed_step_changed"
          : "alert_cooldown_elapsed"
      : "alert_deduplicated_within_cooldown";

    const nextState: PersistedMonitorState = {
      schemaVersion: LAUNCH_SMOKE_SCHEMA_VERSION,
      status: nextStatus,
      consecutiveFailures: prev.consecutiveFailures + 1,
      consecutivePasses: 0,
      lastFailedStep: failedStep,
      lastAlertAtMs: shouldAlert ? now : prev.lastAlertAtMs,
      lastRunAtMs: now,
      lastRunState: "failed"
    };

    return {
      schemaVersion: LAUNCH_SMOKE_SCHEMA_VERSION,
      previousStatus: prev.status,
      nextStatus,
      nextState,
      persistState: true,
      alertAction,
      reason
    };
  }

  if (runState === "blocked") {
    const nextStatus: LaunchMonitorState = "degraded";
    const cooldownElapsed =
      prev.lastAlertAtMs === null || now - prev.lastAlertAtMs >= alertCooldownMs;
    const shouldAlert = prev.status !== "degraded" || cooldownElapsed;
    const alertAction: MonitorAlertAction = shouldAlert ? "dispatch_degraded" : "none";
    const reason = shouldAlert ? "entered_or_remained_degraded" : "degraded_alert_deduplicated";

    const nextState: PersistedMonitorState = {
      schemaVersion: LAUNCH_SMOKE_SCHEMA_VERSION,
      status: nextStatus,
      consecutiveFailures: 0,
      consecutivePasses: 0,
      lastFailedStep: null,
      lastAlertAtMs: shouldAlert ? now : prev.lastAlertAtMs,
      lastRunAtMs: now,
      lastRunState: "blocked"
    };

    return {
      schemaVersion: LAUNCH_SMOKE_SCHEMA_VERSION,
      previousStatus: prev.status,
      nextStatus,
      nextState,
      persistState: true,
      alertAction,
      reason
    };
  }

  // runState === "passed"
  const nextPasses = prev.consecutivePasses + 1;
  let nextStatus: LaunchMonitorState;
  let alertAction: MonitorAlertAction = "none";
  let reason = "healthy";

  if (prev.status === "failing" || prev.status === "recovering") {
    if (nextPasses >= recoveryThreshold) {
      nextStatus = "healthy";
      alertAction = "dispatch_recovery";
      reason = "recovered_to_healthy";
    } else {
      nextStatus = "recovering";
      reason = "recovering_awaiting_threshold";
    }
  } else {
    nextStatus = "healthy";
  }

  const nextState: PersistedMonitorState = {
    schemaVersion: LAUNCH_SMOKE_SCHEMA_VERSION,
    status: nextStatus,
    consecutiveFailures: 0,
    consecutivePasses: nextPasses,
    lastFailedStep: null,
    lastAlertAtMs: alertAction === "dispatch_recovery" ? now : prev.lastAlertAtMs,
    lastRunAtMs: now,
    lastRunState: "passed"
  };

  return {
    schemaVersion: LAUNCH_SMOKE_SCHEMA_VERSION,
    previousStatus: prev.status,
    nextStatus,
    nextState,
    persistState: true,
    alertAction,
    reason
  };
}
