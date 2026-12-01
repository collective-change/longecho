import { createMachine } from "@/core/fsm/harness";
import { logger, startTrace } from "@/utils/logger";

export const PASSWORD_RECOVERY_STATES = Object.freeze({
  VERIFYING: "verifying",
  READY: "ready",
  SUBMITTING: "submitting",
  CONFIRMED: "confirmed",
  INVALID_CODE: "invalid_code",
  ERROR: "error"
});

export const passwordRecoveryMachine = createMachine({
  id: "passwordRecovery",
  initial: PASSWORD_RECOVERY_STATES.VERIFYING,
  states: {
    [PASSWORD_RECOVERY_STATES.VERIFYING]: {
      on: {
        CODE_VALID: PASSWORD_RECOVERY_STATES.READY,
        CODE_INVALID: PASSWORD_RECOVERY_STATES.INVALID_CODE,
        VERIFY_FAILED: PASSWORD_RECOVERY_STATES.ERROR
      }
    },
    [PASSWORD_RECOVERY_STATES.READY]: {
      on: {
        SUBMIT: PASSWORD_RECOVERY_STATES.SUBMITTING,
        CODE_INVALID: PASSWORD_RECOVERY_STATES.INVALID_CODE
      }
    },
    [PASSWORD_RECOVERY_STATES.SUBMITTING]: {
      on: {
        CONFIRM_SUCCESS: PASSWORD_RECOVERY_STATES.CONFIRMED,
        CODE_INVALID: PASSWORD_RECOVERY_STATES.INVALID_CODE,
        CONFIRM_FAILED: PASSWORD_RECOVERY_STATES.ERROR
      }
    },
    [PASSWORD_RECOVERY_STATES.ERROR]: {
      on: {
        RETRY_VERIFY: PASSWORD_RECOVERY_STATES.VERIFYING,
        RETRY_INPUT: PASSWORD_RECOVERY_STATES.READY,
        SUBMIT: PASSWORD_RECOVERY_STATES.SUBMITTING,
        CODE_INVALID: PASSWORD_RECOVERY_STATES.INVALID_CODE
      }
    },
    [PASSWORD_RECOVERY_STATES.INVALID_CODE]: {
      on: {
        RETRY_VERIFY: PASSWORD_RECOVERY_STATES.VERIFYING
      }
    },
    [PASSWORD_RECOVERY_STATES.CONFIRMED]: {}
  }
});

/**
 * Parses and validates query parameters from `/auth/reset-password`.
 * Defaults `mode` to `"resetPassword"` when omitted or blank.
 */
export function parseResetQuery(query = {}) {
  const q = query && typeof query === "object" ? query : {};
  const rawCode = typeof q.oobCode === "string" ? q.oobCode.trim() : "";
  const rawMode = typeof q.mode === "string" ? q.mode.trim() : "";
  const mode = rawMode || "resetPassword";

  if (mode !== "resetPassword") {
    return { valid: false, oobCode: "", mode, reason: "unsupported_mode" };
  }
  if (!rawCode) {
    return { valid: false, oobCode: "", mode, reason: "missing_code" };
  }
  return { valid: true, oobCode: rawCode, mode, reason: null };
}

const STRENGTH_LEVELS = Object.freeze([
  { level: "empty", color: "grey-5", progress: 0 },
  { level: "weak", color: "negative", progress: 0.25 },
  { level: "fair", color: "warning", progress: 0.5 },
  { level: "good", color: "info", progress: 0.75 },
  { level: "strong", color: "positive", progress: 1 }
]);

/**
 * Pure password strength evaluator for the password reset form.
 * Minimum requirement: >= 8 chars, at least one letter, and at least one number.
 */
export function evaluatePasswordStrength(password) {
  const pwd = typeof password === "string" ? password : "";
  const checks = {
    minLength: pwd.length >= 8,
    hasLower: /[a-z]/.test(pwd),
    hasUpper: /[A-Z]/.test(pwd),
    hasNumber: /[0-9]/.test(pwd),
    hasSymbol: /[^A-Za-z0-9]/.test(pwd),
    longEnough: pwd.length >= 12
  };
  const meetsMinimum = checks.minLength && (checks.hasLower || checks.hasUpper) && checks.hasNumber;

  let score = 0;
  if (pwd.length > 0) {
    const rawScore =
      (checks.minLength ? 1 : 0) +
      (checks.hasLower && checks.hasUpper ? 1 : 0) +
      (checks.hasNumber ? 1 : 0) +
      (checks.hasSymbol || checks.longEnough ? 1 : 0);
    score = checks.minLength ? Math.max(1, rawScore) : 1;
  }

  const meta = STRENGTH_LEVELS[score] || STRENGTH_LEVELS[0];
  return {
    score,
    level: meta.level,
    color: meta.color,
    progress: meta.progress,
    checks,
    meetsMinimum
  };
}

function classifyResetError(error, recoverableEvent) {
  const code = error && typeof error.code === "string" ? error.code : "";
  switch (code) {
    case "auth/expired-action-code":
      return {
        kind: "expired",
        event: "CODE_INVALID",
        messageKey: "resetErrorExpiredCode",
        recoverable: false
      };
    case "auth/invalid-action-code":
    case "auth/user-not-found":
      return {
        kind: "invalid",
        event: "CODE_INVALID",
        messageKey: "resetErrorInvalidCode",
        recoverable: false
      };
    case "auth/user-disabled":
      return {
        kind: "disabled",
        event: "CODE_INVALID",
        messageKey: "resetErrorUserDisabled",
        recoverable: false
      };
    case "auth/weak-password":
      return {
        kind: "weak_password",
        event: recoverableEvent,
        messageKey: "resetErrorWeakPassword",
        recoverable: true
      };
    case "auth/too-many-requests":
      return {
        kind: "rate_limited",
        event: recoverableEvent,
        messageKey: "resetErrorTooManyRequests",
        recoverable: true
      };
    case "auth/network-request-failed":
    case "auth/timeout":
      return {
        kind: "network",
        event: recoverableEvent,
        messageKey: "resetErrorNetwork",
        recoverable: true
      };
    default:
      return {
        kind: "unknown",
        event: recoverableEvent,
        messageKey: "resetErrorGeneric",
        recoverable: true
      };
  }
}

/**
 * Classifies Firebase Auth errors during `confirmPasswordReset`.
 */
export function classifyAuthResetError(error) {
  return classifyResetError(error, "CONFIRM_FAILED");
}

/**
 * Classifies Firebase Auth errors during `verifyPasswordResetCode`.
 */
export function classifyVerifyError(error) {
  return classifyResetError(error, "VERIFY_FAILED");
}

/**
 * Races an async operation against a timeout, rejecting with `code = "auth/timeout"`.
 */
export function withTimeout(promise, timeoutMs = 15000) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.resolve(promise);
  }
  let timerId = null;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      const err = new Error("Request timed out");
      err.code = "auth/timeout";
      reject(err);
    }, timeoutMs);
  });
  return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
    clearTimeout(timerId);
  });
}

/**
 * Creates a pure, testable controller driving `passwordRecoveryMachine`
 * for `ResetPassword.vue`. Never logs raw `oobCode`, `email`, or `newPassword`.
 */
export function createPasswordRecoveryController({
  verifyCode,
  confirmReset,
  timeoutMs = 15000,
  log = logger
} = {}) {
  let state = passwordRecoveryMachine.initial;
  let email = "";
  let oobCode = "";
  let errorKind = null;
  let errorMessageKey = null;
  let errorPhase = null;

  function snapshot() {
    return {
      state,
      email,
      hasCode: Boolean(oobCode),
      errorKind,
      errorMessageKey,
      errorPhase
    };
  }

  function applyTransition(event) {
    const res = passwordRecoveryMachine.transition(state, event);
    if (res.ok) {
      state = res.state;
    }
    return res;
  }

  async function verify(query) {
    startTrace();
    const parsed = parseResetQuery(query);

    if (
      state === PASSWORD_RECOVERY_STATES.INVALID_CODE ||
      state === PASSWORD_RECOVERY_STATES.ERROR
    ) {
      applyTransition("RETRY_VERIFY");
    }

    email = "";
    oobCode = "";
    errorKind = null;
    errorMessageKey = null;
    errorPhase = null;

    if (!parsed.valid) {
      applyTransition("CODE_INVALID");
      errorKind = parsed.reason;
      errorMessageKey =
        parsed.reason === "unsupported_mode"
          ? "resetErrorUnsupportedMode"
          : "resetErrorMissingCode";
      errorPhase = "verify";
      if (log && typeof log.warn === "function") {
        log.warn("Password reset link invalid on parse", {
          action: "auth.password_reset.verify",
          reason: parsed.reason
        });
      }
      return snapshot();
    }

    oobCode = parsed.oobCode;
    try {
      const verifiedEmail = await withTimeout(verifyCode(parsed.oobCode), timeoutMs);
      email = typeof verifiedEmail === "string" ? verifiedEmail : "";
      applyTransition("CODE_VALID");
      errorKind = null;
      errorMessageKey = null;
      errorPhase = null;
      if (log && typeof log.info === "function") {
        log.info("Password reset code verified", {
          action: "auth.password_reset.verify"
        });
      }
      return snapshot();
    } catch (error) {
      const classified = classifyVerifyError(error);
      applyTransition(classified.event);
      oobCode = classified.recoverable ? parsed.oobCode : "";
      errorKind = classified.kind;
      errorMessageKey = classified.messageKey;
      errorPhase = "verify";
      if (log && typeof log.warn === "function") {
        log.warn("Password reset code verification failed", {
          action: "auth.password_reset.verify",
          errorCode: error?.code || "unknown",
          kind: classified.kind
        });
      }
      return snapshot();
    }
  }

  async function submit(newPassword, confirmPassword) {
    if (
      state === PASSWORD_RECOVERY_STATES.SUBMITTING ||
      state === PASSWORD_RECOVERY_STATES.CONFIRMED
    ) {
      return {
        ok: state === PASSWORD_RECOVERY_STATES.CONFIRMED,
        duplicate: true,
        snapshot: snapshot()
      };
    }

    const strength = evaluatePasswordStrength(newPassword);
    if (!strength.meetsMinimum) {
      return {
        ok: false,
        validationError: "weak_password",
        snapshot: snapshot()
      };
    }
    if (newPassword !== confirmPassword) {
      return {
        ok: false,
        validationError: "password_mismatch",
        snapshot: snapshot()
      };
    }

    const submitTransition = applyTransition("SUBMIT");
    if (!submitTransition.ok) {
      return {
        ok: false,
        reason: submitTransition.reason,
        snapshot: snapshot()
      };
    }

    errorKind = null;
    errorMessageKey = null;
    errorPhase = null;

    try {
      await withTimeout(confirmReset({ oobCode, newPassword }), timeoutMs);
      applyTransition("CONFIRM_SUCCESS");
      oobCode = "";
      if (log && typeof log.info === "function") {
        log.info("Password reset confirmed", {
          action: "auth.password_reset.confirm"
        });
      }
      return { ok: true, snapshot: snapshot() };
    } catch (error) {
      const classified = classifyAuthResetError(error);
      applyTransition(classified.event);
      if (!classified.recoverable) {
        oobCode = "";
      }
      errorKind = classified.kind;
      errorMessageKey = classified.messageKey;
      errorPhase = "submit";
      if (log && typeof log.warn === "function") {
        log.warn("Password reset confirmation failed", {
          action: "auth.password_reset.confirm",
          errorCode: error?.code || "unknown",
          kind: classified.kind
        });
      }
      return {
        ok: false,
        errorKind: classified.kind,
        errorMessageKey: classified.messageKey,
        snapshot: snapshot()
      };
    }
  }

  return {
    getState: snapshot,
    verify,
    submit
  };
}
