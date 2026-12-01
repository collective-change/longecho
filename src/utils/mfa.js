import { createMachine } from "@/core/fsm/harness";
import { logger, startTrace } from "@/utils/logger";

export const TOTP_ISSUER = "Longecho";
export const TOTP_DIGITS = 6;
export const TOTP_PERIOD_SECONDS = 30;
export const BACKUP_CODE_COUNT = 8;

export const MFA_ENROLLMENT_STATES = Object.freeze({
  IDLE: "idle",
  GENERATING_SECRET: "generating_secret",
  AWAITING_VERIFICATION: "awaiting_verification",
  VERIFYING: "verifying",
  BACKUP_CODES_READY: "backup_codes_ready",
  COMPLETE: "complete",
  UNENROLLING: "unenrolling",
  ERROR: "error"
});

export const mfaEnrollmentMachine = createMachine({
  id: "mfaEnrollment",
  initial: MFA_ENROLLMENT_STATES.IDLE,
  states: {
    [MFA_ENROLLMENT_STATES.IDLE]: {
      on: {
        START_ENROLL: MFA_ENROLLMENT_STATES.GENERATING_SECRET,
        START_UNENROLL: MFA_ENROLLMENT_STATES.UNENROLLING,
        SHOW_BACKUP_CODES: MFA_ENROLLMENT_STATES.BACKUP_CODES_READY
      }
    },
    [MFA_ENROLLMENT_STATES.GENERATING_SECRET]: {
      on: {
        SECRET_READY: MFA_ENROLLMENT_STATES.AWAITING_VERIFICATION,
        ENROLL_FAILED: MFA_ENROLLMENT_STATES.ERROR,
        CANCEL: MFA_ENROLLMENT_STATES.IDLE
      }
    },
    [MFA_ENROLLMENT_STATES.AWAITING_VERIFICATION]: {
      on: {
        SUBMIT_CODE: MFA_ENROLLMENT_STATES.VERIFYING,
        CANCEL: MFA_ENROLLMENT_STATES.IDLE
      }
    },
    [MFA_ENROLLMENT_STATES.VERIFYING]: {
      on: {
        ENROLL_SUCCESS: MFA_ENROLLMENT_STATES.BACKUP_CODES_READY,
        VERIFY_FAILED: MFA_ENROLLMENT_STATES.AWAITING_VERIFICATION,
        ENROLL_FAILED: MFA_ENROLLMENT_STATES.ERROR,
        CANCEL: MFA_ENROLLMENT_STATES.IDLE
      }
    },
    [MFA_ENROLLMENT_STATES.BACKUP_CODES_READY]: {
      on: {
        ACKNOWLEDGE_CODES: MFA_ENROLLMENT_STATES.COMPLETE,
        RESET: MFA_ENROLLMENT_STATES.IDLE
      }
    },
    [MFA_ENROLLMENT_STATES.COMPLETE]: {
      on: {
        RESET: MFA_ENROLLMENT_STATES.IDLE,
        START_UNENROLL: MFA_ENROLLMENT_STATES.UNENROLLING,
        SHOW_BACKUP_CODES: MFA_ENROLLMENT_STATES.BACKUP_CODES_READY
      }
    },
    [MFA_ENROLLMENT_STATES.UNENROLLING]: {
      on: {
        UNENROLL_SUCCESS: MFA_ENROLLMENT_STATES.IDLE,
        UNENROLL_FAILED: MFA_ENROLLMENT_STATES.ERROR
      }
    },
    [MFA_ENROLLMENT_STATES.ERROR]: {
      on: {
        RETRY: MFA_ENROLLMENT_STATES.GENERATING_SECRET,
        RESET: MFA_ENROLLMENT_STATES.IDLE,
        CANCEL: MFA_ENROLLMENT_STATES.IDLE
      }
    }
  }
});

export const MFA_CHALLENGE_STATES = Object.freeze({
  IDLE: "idle",
  CHALLENGE_TOTP: "challenge_totp",
  CHALLENGE_BACKUP: "challenge_backup",
  SUBMITTING: "submitting",
  RESOLVED: "resolved",
  ERROR: "error"
});

export const mfaChallengeMachine = createMachine({
  id: "mfaChallenge",
  initial: MFA_CHALLENGE_STATES.IDLE,
  states: {
    [MFA_CHALLENGE_STATES.IDLE]: {
      on: {
        CHALLENGE_REQUIRED: MFA_CHALLENGE_STATES.CHALLENGE_TOTP
      }
    },
    [MFA_CHALLENGE_STATES.CHALLENGE_TOTP]: {
      on: {
        SWITCH_TO_BACKUP: MFA_CHALLENGE_STATES.CHALLENGE_BACKUP,
        SUBMIT: MFA_CHALLENGE_STATES.SUBMITTING,
        CANCEL: MFA_CHALLENGE_STATES.IDLE
      }
    },
    [MFA_CHALLENGE_STATES.CHALLENGE_BACKUP]: {
      on: {
        SWITCH_TO_TOTP: MFA_CHALLENGE_STATES.CHALLENGE_TOTP,
        SUBMIT: MFA_CHALLENGE_STATES.SUBMITTING,
        CANCEL: MFA_CHALLENGE_STATES.IDLE
      }
    },
    [MFA_CHALLENGE_STATES.SUBMITTING]: {
      on: {
        VERIFY_SUCCESS: MFA_CHALLENGE_STATES.RESOLVED,
        RETRY_TOTP: MFA_CHALLENGE_STATES.CHALLENGE_TOTP,
        RETRY_BACKUP: MFA_CHALLENGE_STATES.CHALLENGE_BACKUP,
        CHALLENGE_EXPIRED: MFA_CHALLENGE_STATES.ERROR,
        CANCEL: MFA_CHALLENGE_STATES.IDLE
      }
    },
    [MFA_CHALLENGE_STATES.ERROR]: {
      on: {
        CANCEL: MFA_CHALLENGE_STATES.IDLE,
        CHALLENGE_REQUIRED: MFA_CHALLENGE_STATES.CHALLENGE_TOTP
      }
    },
    [MFA_CHALLENGE_STATES.RESOLVED]: {
      on: {
        RESET: MFA_CHALLENGE_STATES.IDLE
      }
    }
  }
});

/** Strips whitespace/hyphens from a 6-digit TOTP input. */
export function normalizeTotpCode(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") return "";
  return String(raw).replace(/[\s-]+/g, "").trim();
}

/** Validates that a normalized TOTP token is exactly 6 ASCII digits. */
export function isValidTotpCode(raw) {
  return /^\d{6}$/.test(normalizeTotpCode(raw));
}

/** Strips whitespace/hyphens and uppercases a backup recovery code. */
export function normalizeBackupCode(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().toUpperCase().replace(/[\s-]+/g, "");
}

/** Formats a 10-character backup recovery code as XXXXX-XXXXX. */
export function formatBackupCode(raw) {
  const clean = normalizeBackupCode(raw);
  if (clean.length === 10) {
    return `${clean.slice(0, 5)}-${clean.slice(5, 10)}`;
  }
  return clean;
}

/** Validates a normalized backup recovery code (8-12 alphanumeric chars). */
export function isValidBackupCode(raw) {
  return /^[A-Z0-9]{8,12}$/.test(normalizeBackupCode(raw));
}

/** Formats a Base32 TOTP secret into readable groups of 4 uppercase characters. */
export function formatManualSecret(secret) {
  if (typeof secret !== "string") return "";
  const clean = secret.replace(/\s+/g, "").toUpperCase();
  return clean.replace(/(.{4})/g, "$1 ").trim();
}

/** Builds a standard `otpauth://totp/...` URI for authenticator apps. */
export function buildOtpAuthUri({
  secret,
  accountName,
  issuer = TOTP_ISSUER,
  algorithm = "SHA1",
  digits = TOTP_DIGITS,
  period = TOTP_PERIOD_SECONDS
}) {
  const cleanSecret = String(secret || "").replace(/\s+/g, "").toUpperCase();
  const safeIssuer = String(issuer || TOTP_ISSUER).trim() || TOTP_ISSUER;
  const safeAccount = String(accountName || "user").trim() || "user";
  const label = `${encodeURIComponent(safeIssuer)}:${encodeURIComponent(safeAccount)}`;
  const params = new URLSearchParams({
    secret: cleanSecret,
    issuer: safeIssuer,
    algorithm,
    digits: String(digits),
    period: String(period)
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/** Races a promise against a timeout, rejecting with `code = "auth/timeout"`. */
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

/** Maps Firebase Auth & Cloud Functions error codes to safe i18n keys and recovery flags. */
export function classifyMfaError(error) {
  const code = error && typeof error.code === "string" ? error.code : "";
  switch (code) {
    case "auth/multi-factor-auth-required":
      return {
        kind: "mfa_required",
        messageKey: "mfaChallengeSubtitle",
        recoverable: true,
        requiresReauth: false
      };
    case "auth/invalid-verification-code":
    case "auth/invalid-totp-code":
    case "auth/totp-challenge-failed":
      return {
        kind: "invalid_code",
        messageKey: "mfaErrorInvalidCode",
        recoverable: true,
        requiresReauth: false
      };
    case "auth/code-expired":
    case "auth/session-expired":
      return {
        kind: "session_expired",
        messageKey: "mfaErrorSessionExpired",
        recoverable: false,
        requiresReauth: true
      };
    case "auth/requires-recent-login":
      return {
        kind: "requires_recent_login",
        messageKey: "mfaErrorRecentLoginRequired",
        recoverable: false,
        requiresReauth: true
      };
    case "auth/unverified-email":
      return {
        kind: "unverified_email",
        messageKey: "mfaErrorUnverifiedEmail",
        recoverable: false,
        requiresReauth: false
      };
    case "auth/operation-not-allowed":
    case "auth/unsupported-first-factor":
      return {
        kind: "unsupported",
        messageKey: "mfaErrorUnsupported",
        recoverable: false,
        requiresReauth: false
      };
    case "auth/too-many-requests":
    case "functions/resource-exhausted":
    case "resource-exhausted":
      return {
        kind: "rate_limited",
        messageKey: "mfaErrorRateLimited",
        recoverable: true,
        requiresReauth: false
      };
    case "functions/permission-denied":
    case "permission-denied":
      return {
        kind: "invalid_backup_code",
        messageKey: "mfaErrorInvalidBackupCode",
        recoverable: true,
        requiresReauth: false
      };
    case "functions/invalid-argument":
    case "invalid-argument":
      return {
        kind: "invalid_argument",
        messageKey: "mfaErrorInvalidInput",
        recoverable: true,
        requiresReauth: false
      };
    case "functions/failed-precondition":
    case "failed-precondition":
      return {
        kind: "feature_disabled",
        messageKey: "mfaFeatureDisabledDesc",
        recoverable: false,
        requiresReauth: false
      };
    case "auth/network-request-failed":
    case "auth/timeout":
    case "functions/unavailable":
    case "unavailable":
      return {
        kind: "network",
        messageKey: "mfaErrorNetwork",
        recoverable: true,
        requiresReauth: false
      };
    default:
      return {
        kind: "unknown",
        messageKey: "mfaErrorGeneric",
        recoverable: true,
        requiresReauth: false
      };
  }
}

/**
 * Pure, testable controller driving `mfaEnrollmentMachine` for `MfaSecurityCard.vue`.
 * Never logs raw `secretKey`, `totpSecret`, verification codes, or backup codes.
 */
export function createMfaEnrollmentController({
  startEnrollment,
  finishEnrollment,
  generateBackupCodes,
  unenrollFactor,
  timeoutMs = 15000,
  log = logger
} = {}) {
  let state = mfaEnrollmentMachine.initial;
  let totpSecret = null;
  let secretKey = "";
  let qrCodeUri = "";
  let accountName = "";
  let enrollmentId = null;
  let backupCodes = [];
  let backupCodesWarning = false;
  let errorKind = null;
  let errorMessageKey = null;

  function wipeSensitiveMaterials() {
    totpSecret = null;
    secretKey = "";
    qrCodeUri = "";
    backupCodes = [];
  }

  function snapshot() {
    return {
      state,
      hasSecret: Boolean(secretKey && qrCodeUri),
      secretKey,
      formattedSecret: formatManualSecret(secretKey),
      qrCodeUri,
      accountName,
      enrollmentId,
      backupCodes: [...backupCodes],
      backupCodesWarning,
      errorKind,
      errorMessageKey
    };
  }

  function applyTransition(event) {
    const res = mfaEnrollmentMachine.transition(state, event);
    if (res.ok) {
      state = res.state;
    }
    return res;
  }

  async function begin() {
    startTrace();
    if (
      state === MFA_ENROLLMENT_STATES.GENERATING_SECRET ||
      state === MFA_ENROLLMENT_STATES.VERIFYING ||
      state === MFA_ENROLLMENT_STATES.UNENROLLING
    ) {
      return { ok: false, duplicate: true, snapshot: snapshot() };
    }

    if (state === MFA_ENROLLMENT_STATES.ERROR) {
      applyTransition("RETRY");
    } else {
      if (state !== MFA_ENROLLMENT_STATES.IDLE) {
        applyTransition("RESET");
      }
      applyTransition("START_ENROLL");
    }

    errorKind = null;
    errorMessageKey = null;
    backupCodesWarning = false;

    try {
      const secretRes = await withTimeout(startEnrollment(), timeoutMs);
      totpSecret = secretRes.totpSecret || null;
      secretKey = String(secretRes.secretKey || "");
      accountName = String(secretRes.accountName || "");
      qrCodeUri =
        secretRes.qrCodeUri ||
        buildOtpAuthUri({
          secret: secretKey,
          accountName,
          issuer: secretRes.issuer || TOTP_ISSUER
        });
      applyTransition("SECRET_READY");
      if (log && typeof log.info === "function") {
        log.info("MFA TOTP enrollment secret generated", {
          action: "mfa.enroll.start"
        });
      }
      return { ok: true, snapshot: snapshot() };
    } catch (error) {
      wipeSensitiveMaterials();
      const classified = classifyMfaError(error);
      errorKind = classified.kind;
      errorMessageKey = classified.messageKey;
      applyTransition("ENROLL_FAILED");
      if (log && typeof log.warn === "function") {
        log.warn("MFA TOTP enrollment start failed", {
          action: "mfa.enroll.start",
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

  async function verifyAndEnroll({ code, displayName = "Authenticator App" } = {}) {
    if (state === MFA_ENROLLMENT_STATES.VERIFYING) {
      return { ok: false, duplicate: true, snapshot: snapshot() };
    }
    const cleanCode = normalizeTotpCode(code);
    if (!isValidTotpCode(cleanCode)) {
      errorKind = "invalid_code_format";
      errorMessageKey = "mfaErrorEnterSixDigits";
      return {
        ok: false,
        validationError: "invalid_code_format",
        errorMessageKey,
        snapshot: snapshot()
      };
    }

    const submitRes = applyTransition("SUBMIT_CODE");
    if (!submitRes.ok) {
      return { ok: false, reason: submitRes.reason, snapshot: snapshot() };
    }

    errorKind = null;
    errorMessageKey = null;

    let enrolledResult;
    try {
      enrolledResult = await withTimeout(
        finishEnrollment({ totpSecret, code: cleanCode, displayName }),
        timeoutMs
      );
      enrollmentId = enrolledResult?.enrollmentId || null;
    } catch (error) {
      const classified = classifyMfaError(error);
      errorKind = classified.kind;
      errorMessageKey = classified.messageKey;
      if (classified.recoverable && classified.kind !== "feature_disabled") {
        applyTransition("VERIFY_FAILED");
      } else {
        wipeSensitiveMaterials();
        applyTransition("ENROLL_FAILED");
      }
      if (log && typeof log.warn === "function") {
        log.warn("MFA TOTP enrollment verification failed", {
          action: "mfa.enroll.verify",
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

    // Clear enrollment secret now that TOTP factor is enrolled.
    totpSecret = null;
    secretKey = "";
    qrCodeUri = "";

    // Generate 8 backup recovery codes; degrade gracefully if backend call fails after enrollment.
    try {
      const backupRes = await withTimeout(
        generateBackupCodes({ enrollmentId, regenerate: false }),
        timeoutMs
      );
      backupCodes = Array.isArray(backupRes?.codes) ? [...backupRes.codes] : [];
      backupCodesWarning = backupCodes.length === 0;
    } catch (backupErr) {
      backupCodes = [];
      backupCodesWarning = true;
      if (log && typeof log.warn === "function") {
        log.warn("TOTP enrolled, but backup code generation failed", {
          action: "mfa.enroll.backupCodes",
          errorCode: backupErr?.code || "unknown"
        });
      }
    }

    applyTransition("ENROLL_SUCCESS");
    if (log && typeof log.info === "function") {
      log.info("MFA TOTP enrollment completed", {
        action: "mfa.enroll.complete",
        backupCodesIssued: backupCodes.length
      });
    }
    return { ok: true, snapshot: snapshot() };
  }

  async function regenerateBackupCodes({ enrollmentId: targetEnrollmentId } = {}) {
    startTrace();
    const idToUse = targetEnrollmentId ?? enrollmentId;
    errorKind = null;
    errorMessageKey = null;
    backupCodesWarning = false;

    try {
      const res = await withTimeout(
        generateBackupCodes({ enrollmentId: idToUse, regenerate: true }),
        timeoutMs
      );
      backupCodes = Array.isArray(res?.codes) ? [...res.codes] : [];
      enrollmentId = idToUse;
      applyTransition("SHOW_BACKUP_CODES");
      if (log && typeof log.info === "function") {
        log.info("MFA backup codes regenerated", {
          action: "mfa.backupCodes.regenerate",
          count: backupCodes.length
        });
      }
      return { ok: true, snapshot: snapshot() };
    } catch (error) {
      const classified = classifyMfaError(error);
      errorKind = classified.kind;
      errorMessageKey = classified.messageKey;
      if (log && typeof log.warn === "function") {
        log.warn("MFA backup code regeneration failed", {
          action: "mfa.backupCodes.regenerate",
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

  function acknowledgeBackupCodes() {
    backupCodes = [];
    backupCodesWarning = false;
    applyTransition("ACKNOWLEDGE_CODES");
    return snapshot();
  }

  async function unenroll(factorInfoOrUid) {
    startTrace();
    if (state === MFA_ENROLLMENT_STATES.UNENROLLING) {
      return { ok: false, duplicate: true, snapshot: snapshot() };
    }
    if (state !== MFA_ENROLLMENT_STATES.IDLE && state !== MFA_ENROLLMENT_STATES.COMPLETE) {
      applyTransition("RESET");
    }
    const startRes = applyTransition("START_UNENROLL");
    if (!startRes.ok) {
      return { ok: false, reason: startRes.reason, snapshot: snapshot() };
    }

    errorKind = null;
    errorMessageKey = null;

    try {
      await withTimeout(unenrollFactor(factorInfoOrUid), timeoutMs);
      wipeSensitiveMaterials();
      enrollmentId = null;
      backupCodesWarning = false;
      applyTransition("UNENROLL_SUCCESS");
      if (log && typeof log.info === "function") {
        log.info("MFA TOTP factor unenrolled", {
          action: "mfa.unenroll"
        });
      }
      return { ok: true, snapshot: snapshot() };
    } catch (error) {
      const classified = classifyMfaError(error);
      errorKind = classified.kind;
      errorMessageKey = classified.messageKey;
      applyTransition("UNENROLL_FAILED");
      if (log && typeof log.warn === "function") {
        log.warn("MFA TOTP unenroll failed", {
          action: "mfa.unenroll",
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

  function cancel() {
    wipeSensitiveMaterials();
    backupCodesWarning = false;
    errorKind = null;
    errorMessageKey = null;
    if (!applyTransition("CANCEL").ok) {
      applyTransition("RESET");
    }
    return snapshot();
  }

  function reset() {
    wipeSensitiveMaterials();
    enrollmentId = null;
    backupCodesWarning = false;
    errorKind = null;
    errorMessageKey = null;
    if (!applyTransition("RESET").ok) {
      applyTransition("CANCEL");
    }
    return snapshot();
  }

  return {
    getState: snapshot,
    begin,
    verifyAndEnroll,
    regenerateBackupCodes,
    acknowledgeBackupCodes,
    unenroll,
    cancel,
    reset
  };
}

/**
 * Pure, testable controller driving `mfaChallengeMachine` for `MfaChallengeGate.vue`.
 * Never logs TOTP codes, backup codes, or raw email addresses.
 */
export function createMfaChallengeController({
  resolveTotp,
  resolveBackupCode,
  timeoutMs = 15000,
  log = logger
} = {}) {
  let state = mfaChallengeMachine.initial;
  let hints = [];
  let selectedEnrollmentId = "";
  let email = "";
  let provider = "password";
  let mode = "totp";
  let errorKind = null;
  let errorMessageKey = null;
  let remainingBackupCodes = null;

  function snapshot() {
    return {
      state,
      mode,
      hints: [...hints],
      selectedEnrollmentId,
      email,
      provider,
      errorKind,
      errorMessageKey,
      remainingBackupCodes
    };
  }

  function applyTransition(event) {
    const res = mfaChallengeMachine.transition(state, event);
    if (res.ok) {
      state = res.state;
    }
    return res;
  }

  function startChallenge({ hints: rawHints = [], email: rawEmail = "", provider: rawProvider = "password" } = {}) {
    startTrace();
    if (state !== MFA_CHALLENGE_STATES.IDLE) {
      applyTransition("CANCEL");
      applyTransition("RESET");
    }
    hints = Array.isArray(rawHints) ? [...rawHints] : [];
    const totpHint = hints.find((h) => h && h.factorId === "totp") || hints[0] || null;
    selectedEnrollmentId = totpHint?.uid || "";
    email = typeof rawEmail === "string" ? rawEmail.trim() : "";
    provider = rawProvider || "password";
    mode = "totp";
    errorKind = null;
    errorMessageKey = null;
    remainingBackupCodes = null;
    applyTransition("CHALLENGE_REQUIRED");
    if (log && typeof log.info === "function") {
      log.info("MFA login challenge started", {
        action: "mfa.challenge.start",
        provider,
        hintCount: hints.length
      });
    }
    return snapshot();
  }

  function selectHint(uid) {
    if (typeof uid === "string" && uid.trim()) {
      selectedEnrollmentId = uid.trim();
    }
    return snapshot();
  }

  function switchToBackup() {
    errorKind = null;
    errorMessageKey = null;
    if (applyTransition("SWITCH_TO_BACKUP").ok) {
      mode = "backup";
    }
    return snapshot();
  }

  function switchToTotp() {
    errorKind = null;
    errorMessageKey = null;
    if (applyTransition("SWITCH_TO_TOTP").ok) {
      mode = "totp";
    }
    return snapshot();
  }

  async function submitCode(rawCode, { emailOverride } = {}) {
    if (state === MFA_CHALLENGE_STATES.SUBMITTING || state === MFA_CHALLENGE_STATES.RESOLVED) {
      return {
        ok: state === MFA_CHALLENGE_STATES.RESOLVED,
        duplicate: true,
        snapshot: snapshot()
      };
    }

    const activeMode = state === MFA_CHALLENGE_STATES.CHALLENGE_BACKUP ? "backup" : "totp";
    if (activeMode === "totp") {
      if (!isValidTotpCode(rawCode)) {
        errorKind = "invalid_code_format";
        errorMessageKey = "mfaErrorEnterSixDigits";
        return {
          ok: false,
          validationError: "invalid_code_format",
          errorMessageKey,
          snapshot: snapshot()
        };
      }
    } else {
      if (!isValidBackupCode(rawCode)) {
        errorKind = "invalid_backup_format";
        errorMessageKey = "mfaErrorInvalidBackupFormat";
        return {
          ok: false,
          validationError: "invalid_backup_format",
          errorMessageKey,
          snapshot: snapshot()
        };
      }
      const targetEmail = (typeof emailOverride === "string" ? emailOverride.trim() : "") || email;
      if (!targetEmail) {
        errorKind = "missing_email";
        errorMessageKey = "mfaErrorEmailRequiredForBackup";
        return {
          ok: false,
          validationError: "missing_email",
          errorMessageKey,
          snapshot: snapshot()
        };
      }
      email = targetEmail;
    }

    const submitRes = applyTransition("SUBMIT");
    if (!submitRes.ok) {
      return { ok: false, reason: submitRes.reason, snapshot: snapshot() };
    }

    errorKind = null;
    errorMessageKey = null;

    try {
      let result;
      if (activeMode === "totp") {
        result = await withTimeout(
          resolveTotp({
            code: normalizeTotpCode(rawCode),
            enrollmentId: selectedEnrollmentId
          }),
          timeoutMs
        );
      } else {
        result = await withTimeout(
          resolveBackupCode({
            backupCode: normalizeBackupCode(rawCode),
            email,
            enrollmentId: selectedEnrollmentId
          }),
          timeoutMs
        );
        if (result && typeof result.remainingCodes === "number") {
          remainingBackupCodes = result.remainingCodes;
        }
      }
      applyTransition("VERIFY_SUCCESS");
      if (log && typeof log.info === "function") {
        log.info("MFA login challenge resolved", {
          action: "mfa.challenge.verify",
          mode: activeMode
        });
      }
      return {
        ok: true,
        mode: activeMode,
        remainingCodes: remainingBackupCodes,
        result,
        snapshot: snapshot()
      };
    } catch (error) {
      const classified = classifyMfaError(error);
      errorKind = classified.kind;
      errorMessageKey = classified.messageKey;
      if (classified.kind === "session_expired" || classified.kind === "feature_disabled") {
        applyTransition("CHALLENGE_EXPIRED");
      } else {
        applyTransition(activeMode === "backup" ? "RETRY_BACKUP" : "RETRY_TOTP");
      }
      if (log && typeof log.warn === "function") {
        log.warn("MFA login challenge verification failed", {
          action: "mfa.challenge.verify",
          mode: activeMode,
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

  function cancel() {
    hints = [];
    selectedEnrollmentId = "";
    email = "";
    mode = "totp";
    errorKind = null;
    errorMessageKey = null;
    remainingBackupCodes = null;
    if (!applyTransition("CANCEL").ok) {
      applyTransition("RESET");
    }
    return snapshot();
  }

  function reset() {
    return cancel();
  }

  return {
    getState: snapshot,
    startChallenge,
    selectHint,
    switchToBackup,
    switchToTotp,
    submitCode,
    cancel,
    reset
  };
}
