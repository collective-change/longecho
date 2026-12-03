import { createMachine, isLeaseLive } from "../harness";

export const LAUNCH_SMOKE_SCHEMA_VERSION = 2;

export const LAUNCH_FUNNEL_REQUIRED_STEPS = Object.freeze([
  "step1_landing",
  "step2_auth",
  "step3_calculation",
  "step4_dossier"
]);

export const DEFAULT_ALERT_COOLDOWN_MS = 60 * 60 * 1000;
export const DEFAULT_RECOVERY_THRESHOLD = 1;

const VALID_STEP_STATUSES = new Set(["pending", "passed", "failed", "blocked"]);
const VALID_RUN_STATES = new Set(["pending", "running", "passed", "blocked", "failed", "aborted"]);

function normalizeStepStatus(step) {
  const s = step && typeof step.status === "string" ? step.status : "pending";
  return VALID_STEP_STATUSES.has(s) ? s : "pending";
}

function indexSteps(steps) {
  const list = Array.isArray(steps) ? steps : [];
  const byId = new Map();
  for (const item of list) {
    if (item && typeof item.step === "string" && item.step) {
      byId.set(item.step, {
        step: item.step,
        required: LAUNCH_FUNNEL_REQUIRED_STEPS.includes(item.step) || item.required === true,
        status: normalizeStepStatus(item)
      });
    }
  }
  return byId;
}

function getMissingRequiredSteps(steps) {
  const byId = indexSteps(steps);
  const missing = [];
  for (const reqId of LAUNCH_FUNNEL_REQUIRED_STEPS) {
    if (!byId.has(reqId)) {
      missing.push(reqId);
    }
  }
  return missing;
}

function hasAllRequiredPassed(steps) {
  const byId = indexSteps(steps);
  for (const reqId of LAUNCH_FUNNEL_REQUIRED_STEPS) {
    const entry = byId.get(reqId);
    if (!entry || entry.status !== "passed") return false;
  }
  for (const entry of byId.values()) {
    if (entry.required && entry.status !== "passed") return false;
  }
  return true;
}

function hasAnyStatus(steps, targetStatus) {
  const byId = indexSteps(steps);
  for (const entry of byId.values()) {
    if (entry.status === targetStatus) return true;
  }
  return false;
}

function hasBlockedRequiredStep(steps) {
  const byId = indexSteps(steps);
  for (const entry of byId.values()) {
    if (entry.required && entry.status === "blocked") return true;
  }
  return false;
}

export const launchSmokeRunMachine = createMachine({
  id: "launchSmokeRun",
  initial: "pending",
  states: {
    pending: {
      on: {
        START: "running",
        ABORT: "aborted"
      }
    },
    running: {
      lease: true,
      on: {
        HEARTBEAT: "running",
        PASS: {
          target: "passed",
          guard: (p) =>
            !(p && p.positiveControl) &&
            !(p && p.fatalError) &&
            hasAllRequiredPassed(p && p.steps) &&
            !hasAnyStatus(p && p.steps, "failed") &&
            !hasAnyStatus(p && p.steps, "blocked")
        },
        BLOCK: {
          target: "blocked",
          guard: (p) =>
            !(p && p.positiveControl) &&
            !(p && p.fatalError) &&
            hasAllRequiredPassed(p && p.steps) &&
            !hasAnyStatus(p && p.steps, "failed") &&
            hasAnyStatus(p && p.steps, "blocked")
        },
        FAIL: {
          target: "failed",
          guard: (p) =>
            Boolean(p && p.positiveControl) ||
            Boolean(p && p.fatalError) ||
            hasAnyStatus(p && p.steps, "failed") ||
            hasBlockedRequiredStep(p && p.steps)
        },
        ABORT: "aborted"
      }
    },
    passed: {},
    blocked: {},
    failed: {},
    aborted: {}
  }
});

export const launchFunnelMonitorMachine = createMachine({
  id: "launchFunnelMonitor",
  initial: "unknown",
  states: {
    unknown: {
      on: {
        RECORD_PASS: "healthy",
        RECORD_BLOCKED: "degraded",
        RECORD_FAIL: "failing"
      }
    },
    healthy: {
      on: {
        RECORD_PASS: "healthy",
        RECORD_BLOCKED: "degraded",
        RECORD_FAIL: "failing"
      }
    },
    degraded: {
      on: {
        RECORD_PASS: "healthy",
        RECORD_BLOCKED: "degraded",
        RECORD_FAIL: "failing"
      }
    },
    failing: {
      on: {
        RECORD_PASS: "recovering",
        RECORD_BLOCKED: "degraded",
        RECORD_FAIL: "failing"
      }
    },
    recovering: {
      on: {
        CONFIRM_RECOVERY: {
          target: "healthy",
          guard: (p) =>
            (Number(p && p.consecutivePasses) || 0) >=
            Math.max(1, Number(p && p.recoveryThreshold) || DEFAULT_RECOVERY_THRESHOLD)
        },
        RECORD_PASS: "recovering",
        RECORD_BLOCKED: "degraded",
        RECORD_FAIL: "failing"
      }
    }
  }
});

/**
 * Deterministically derives the smoke run state from step results, lease, abort, and positiveControl.
 */
export function deriveLaunchSmokeRunState(artifacts = {}, now = Date.now()) {
  const safe = artifacts && typeof artifacts === "object" ? artifacts : {};
  const steps = Array.isArray(safe.steps) ? safe.steps : [];
  const byId = indexSteps(steps);
  const missingRequiredSteps = getMissingRequiredSteps(steps);

  if (safe.positiveControl === true) {
    return { status: "failed", reason: "positive_control", missingRequiredSteps };
  }
  if (safe.fatalError) {
    return { status: "failed", reason: "fatal_error", missingRequiredSteps };
  }
  if (hasAnyStatus(steps, "failed")) {
    return { status: "failed", reason: "step_failed", missingRequiredSteps };
  }
  if (hasBlockedRequiredStep(steps)) {
    return { status: "failed", reason: "required_step_blocked", missingRequiredSteps };
  }

  if (Number.isFinite(safe.abortedAt)) {
    return { status: "aborted", reason: "aborted", missingRequiredSteps };
  }

  let hasPendingRequiredOrStep = missingRequiredSteps.length > 0;
  if (!hasPendingRequiredOrStep) {
    for (const entry of byId.values()) {
      if (entry.status === "pending") {
        hasPendingRequiredOrStep = true;
        break;
      }
    }
  }

  if (hasPendingRequiredOrStep) {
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

  if (hasAnyStatus(steps, "blocked")) {
    return { status: "blocked", missingRequiredSteps: [] };
  }

  return { status: "passed", missingRequiredSteps: [] };
}

function toFiniteNumberOrNull(val) {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim() !== "") {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Normalizes null, legacy v1 ({ last_status, last_err, timestamp }), or v2 monitor state into schema v2.
 */
export function normalizeMonitorState(raw) {
  const base = {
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

  // Legacy v1 shape from scripts/production-watch.py
  if (typeof raw.last_status === "string" && typeof raw.status !== "string") {
    const tsRaw = toFiniteNumberOrNull(raw.timestamp);
    // Python time.time() is in seconds if < 1e11; convert to ms safely.
    const tsMs = tsRaw !== null ? (tsRaw < 1e11 ? Math.round(tsRaw * 1000) : tsRaw) : null;
    if (raw.last_status === "ok") {
      return {
        ...base,
        status: "healthy",
        consecutivePasses: 1,
        lastRunAtMs: tsMs,
        lastRunState: "passed"
      };
    }
    if (raw.last_status === "fail") {
      return {
        ...base,
        status: "failing",
        consecutiveFailures: 1,
        lastFailedStep: typeof raw.last_err === "string" && raw.last_err ? raw.last_err : null,
        lastAlertAtMs: tsMs,
        lastRunAtMs: tsMs,
        lastRunState: "failed"
      };
    }
    return base;
  }

  const status = launchFunnelMonitorMachine.isState(raw.status) ? raw.status : "unknown";
  const consecutiveFailures = Number.isFinite(raw.consecutiveFailures) && raw.consecutiveFailures >= 0
    ? Math.floor(raw.consecutiveFailures)
    : 0;
  const consecutivePasses = Number.isFinite(raw.consecutivePasses) && raw.consecutivePasses >= 0
    ? Math.floor(raw.consecutivePasses)
    : 0;
  const lastFailedStep = typeof raw.lastFailedStep === "string" && raw.lastFailedStep
    ? raw.lastFailedStep
    : null;
  const lastAlertAtMs = toFiniteNumberOrNull(raw.lastAlertAtMs);
  const lastRunAtMs = toFiniteNumberOrNull(raw.lastRunAtMs);
  const lastRunState = typeof raw.lastRunState === "string" && VALID_RUN_STATES.has(raw.lastRunState)
    ? raw.lastRunState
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
export function reconcileFunnelMonitor(prevRaw, runResult = {}, options = {}) {
  const prev = normalizeMonitorState(prevRaw);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const alertCooldownMs =
    Number.isFinite(options.alertCooldownMs) && options.alertCooldownMs >= 0
      ? options.alertCooldownMs
      : DEFAULT_ALERT_COOLDOWN_MS;
  const recoveryThreshold =
    Number.isFinite(options.recoveryThreshold) && options.recoveryThreshold >= 1
      ? Math.floor(options.recoveryThreshold)
      : DEFAULT_RECOVERY_THRESHOLD;

  const isPositiveControl = Boolean(runResult && runResult.isPositiveControl);
  const runState = runResult && typeof runResult.runState === "string" ? runResult.runState : "aborted";
  const failedStep = runResult && typeof runResult.failedStep === "string" && runResult.failedStep
    ? runResult.failedStep
    : null;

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
    const nextStatus = launchFunnelMonitorMachine.assertTransition(prev.status, "RECORD_FAIL");
    const stepChanged = failedStep !== prev.lastFailedStep;
    const cooldownElapsed =
      prev.lastAlertAtMs === null || now - prev.lastAlertAtMs >= alertCooldownMs;
    const shouldAlert = prev.status !== "failing" || stepChanged || cooldownElapsed;

    const alertAction = shouldAlert ? "dispatch_critical" : "none";
    const reason = shouldAlert
      ? prev.status !== "failing"
        ? "entered_failing"
        : stepChanged
          ? "failed_step_changed"
          : "alert_cooldown_elapsed"
      : "alert_deduplicated_within_cooldown";

    const nextState = {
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
    const nextStatus = launchFunnelMonitorMachine.assertTransition(prev.status, "RECORD_BLOCKED");
    const cooldownElapsed =
      prev.lastAlertAtMs === null || now - prev.lastAlertAtMs >= alertCooldownMs;
    const shouldAlert = prev.status !== "degraded" || cooldownElapsed;
    const alertAction = shouldAlert ? "dispatch_degraded" : "none";
    const reason = shouldAlert ? "entered_or_remained_degraded" : "degraded_alert_deduplicated";

    const nextState = {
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
  let nextStatus = launchFunnelMonitorMachine.assertTransition(prev.status, "RECORD_PASS");
  let alertAction = "none";
  let reason = "healthy";

  if (nextStatus === "recovering") {
    if (
      launchFunnelMonitorMachine.can("recovering", "CONFIRM_RECOVERY", {
        consecutivePasses: nextPasses,
        recoveryThreshold
      })
    ) {
      nextStatus = launchFunnelMonitorMachine.assertTransition("recovering", "CONFIRM_RECOVERY", {
        consecutivePasses: nextPasses,
        recoveryThreshold
      });
      alertAction = "dispatch_recovery";
      reason = "recovered_to_healthy";
    } else {
      reason = "recovering_awaiting_threshold";
    }
  }

  const nextState = {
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
