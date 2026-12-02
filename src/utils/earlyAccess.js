import { firebaseFunctions, firebaseAuth } from "@/boot/firebase";
import { httpsCallable } from "firebase/functions";
import { CircuitBreaker, CircuitOpenError, CircuitTimeoutError } from "@/utils/circuitBreaker";
import { logger } from "@/utils/logger";

const EMAIL_REGEX =
  /^(([^<>()[\]\\.,;:\s@"]+(\.[^<>()[\]\\.,;:\s@"]+)*)|(".+"))@((\[[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\])|(([a-zA-Z\-0-9]+\.)+[a-zA-Z]{2,}))$/;

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 200;
const DEFAULT_MAX_DELAY_MS = 2000;

const DETERMINISTIC_CALLABLE_CODES = new Set([
  "invalid-argument",
  "permission-denied",
  "not-found",
  "failed-precondition",
  "unauthenticated",
  "resource-exhausted"
]);

function normalizeCallableCode(err) {
  const raw = err && typeof err.code === "string" ? err.code : "";
  return raw.startsWith("functions/") ? raw.slice("functions/".length) : raw;
}

function isTransientCallableError(err) {
  if (!err) return true;
  if (err instanceof CircuitTimeoutError) return true;
  if (err instanceof CircuitOpenError) return false;
  const code = normalizeCallableCode(err);
  if (code && DETERMINISTIC_CALLABLE_CODES.has(code)) {
    return false;
  }
  return true;
}

const earlyAccessBreaker = new CircuitBreaker({
  name: "early-access-validation",
  failureThreshold: 3,
  cooldownMs: 30000,
  timeoutMs: 8000,
  isFailure: isTransientCallableError,
  onStateChange: ({ name, from, to }) => {
    logger.warn("Early-access circuit breaker transition", {
      action: "auth.earlyAccess.circuit",
      circuit: name,
      from,
      to
    });
  }
});

export function resetEarlyAccessCircuitBreaker() {
  earlyAccessBreaker.reset();
}

export function getEarlyAccessCircuitMetrics() {
  return earlyAccessBreaker.getMetrics();
}

export function isValidEmail(email) {
  if (!email || typeof email !== "string") return false;
  return EMAIL_REGEX.test(email.trim().toLowerCase());
}

function firstQueryScalar(value) {
  if (Array.isArray(value)) {
    return typeof value[0] === "string" ? value[0].trim() : "";
  }
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Extracts and normalizes invite query parameters from a route query object.
 */
export function extractInviteContextFromQuery(query) {
  const q = query && typeof query === "object" ? query : {};
  const email = firstQueryScalar(q.email).toLowerCase();
  const orgId = firstQueryScalar(q.orgId);
  const invitationId = firstQueryScalar(q.invitationId);
  const inviteToken = firstQueryScalar(q.inviteToken || q.token);
  return { email, orgId, invitationId, inviteToken };
}

function sanitizeInvitePayload(input = {}) {
  const payload = {};
  if (typeof input.email === "string" && input.email.trim()) {
    payload.email = input.email.trim().toLowerCase();
  }
  if (typeof input.orgId === "string" && input.orgId.trim()) {
    payload.orgId = input.orgId.trim();
  }
  if (typeof input.invitationId === "string" && input.invitationId.trim()) {
    payload.invitationId = input.invitationId.trim();
  }
  if (typeof input.inviteToken === "string" && input.inviteToken.trim()) {
    payload.inviteToken = input.inviteToken.trim();
  }
  return payload;
}

function defaultResult(overrides = {}) {
  return {
    allowed: false,
    hasInvite: false,
    isMember: false,
    reason: "not_invited",
    serviceUnavailable: false,
    rateLimited: false,
    orgId: null,
    invitationId: null,
    ...overrides
  };
}

function normalizeServerResult(data) {
  if (!data || typeof data !== "object" || typeof data.allowed !== "boolean") {
    return null;
  }
  return defaultResult({
    allowed: Boolean(data.allowed),
    hasInvite: Boolean(data.hasInvite),
    isMember: Boolean(data.isMember),
    reason: typeof data.reason === "string" ? data.reason : data.allowed ? "valid_email_invite" : "not_invited",
    serviceUnavailable: false,
    rateLimited: false,
    orgId: typeof data.orgId === "string" && data.orgId ? data.orgId : null,
    invitationId: typeof data.invitationId === "string" && data.invitationId ? data.invitationId : null
  });
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callWithResilience(callableName, payload, options = {}) {
  if (!firebaseFunctions || typeof httpsCallable !== "function") {
    throw new Error("Cloud Functions client is not initialized.");
  }

  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const breaker = options.breaker ?? earlyAccessBreaker;

  const fn = httpsCallable(firebaseFunctions, callableName);

  return breaker.exec(async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn(payload);
      } catch (err) {
        if (attempt + 1 >= maxAttempts || !isTransientCallableError(err)) {
          throw err;
        }
        const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
        const delayMs = Math.floor(random() * ceiling);
        logger.warn("Retrying invite validation callable after transient error", {
          action: `auth.${callableName}.retry`,
          attempt: attempt + 1,
          delayMs,
          errorCode: normalizeCallableCode(err) || "unknown"
        });
        await sleep(delayMs);
      }
    }
  });
}

function mapCallableErrorToResult(callableName, err) {
  const code = normalizeCallableCode(err);
  if (code === "resource-exhausted") {
    logger.warn("Invite validation rate-limited", {
      action: `auth.${callableName}`,
      errorCode: code
    });
    return defaultResult({
      reason: "rate_limited",
      rateLimited: true,
      serviceUnavailable: false
    });
  }
  if (code === "unauthenticated") {
    logger.warn("Invite validation failed unauthenticated", {
      action: `auth.${callableName}`,
      errorCode: code
    });
    return defaultResult({
      reason: "unauthenticated",
      serviceUnavailable: false
    });
  }
  if (code === "invalid-argument") {
    return defaultResult({
      reason: "invalid_input",
      serviceUnavailable: false
    });
  }
  logger.warn("Invite validation service unavailable; failing closed", {
    action: `auth.${callableName}`,
    errorCode: code || err?.name || "unknown"
  });
  return defaultResult({
    reason: "service_unavailable",
    serviceUnavailable: true
  });
}

/**
 * Validates an invitation token, invitation reference, or email via the
 * server-side `validateInviteAccess` Cloud Function before creating an account.
 * Never performs unauthenticated or client-side Firestore queries.
 *
 * @param {Object} [params]
 * @param {string} [params.email]
 * @param {string} [params.orgId]
 * @param {string} [params.invitationId]
 * @param {string} [params.inviteToken]
 * @param {Object} [options]
 * @returns {Promise<{ allowed: boolean, hasInvite: boolean, isMember: boolean, reason: string, serviceUnavailable: boolean, rateLimited: boolean, orgId: string|null, invitationId: string|null }>}
 */
export async function validateInviteAccess(params = {}, options = {}) {
  const payload = sanitizeInvitePayload(params);

  if (payload.email && !isValidEmail(payload.email)) {
    return defaultResult({ reason: "invalid_input" });
  }
  const hasInviteRef = Boolean(payload.orgId && payload.invitationId);
  if (!payload.email && !payload.inviteToken && !hasInviteRef) {
    return defaultResult({ reason: "invalid_input" });
  }

  try {
    const res = await callWithResilience("validateInviteAccess", payload, options);
    const normalized = normalizeServerResult(res?.data);
    if (!normalized) {
      logger.warn("validateInviteAccess returned malformed payload", {
        action: "auth.validateInviteAccess"
      });
      return defaultResult({
        reason: "service_unavailable",
        serviceUnavailable: true
      });
    }
    return normalized;
  } catch (err) {
    return mapCallableErrorToResult("validateInviteAccess", err);
  }
}

/**
 * Verifies whether an authenticated user has access (has pending invite or belongs to an org)
 * strictly via the server-side `checkUserAccess` Cloud Function (no Firestore fallback).
 *
 * @param {Object} [user]
 * @param {Object} [inviteContext]
 * @param {Object} [options]
 * @returns {Promise<{ allowed: boolean, hasInvite: boolean, isMember: boolean, reason: string, serviceUnavailable: boolean, rateLimited: boolean, orgId: string|null, invitationId: string|null }>}
 */
export async function verifyUserAccess(user, inviteContext = {}, options = {}) {
  const currentUser = user || (firebaseAuth && firebaseAuth.currentUser);
  if (!currentUser) {
    return defaultResult({ reason: "unauthenticated" });
  }

  const payload = sanitizeInvitePayload({
    ...inviteContext,
    ...(typeof currentUser.email === "string" && currentUser.email ? { email: currentUser.email } : {})
  });

  try {
    const res = await callWithResilience("checkUserAccess", payload, options);
    const normalized = normalizeServerResult(res?.data);
    if (!normalized) {
      logger.warn("checkUserAccess returned malformed payload", {
        action: "auth.checkUserAccess"
      });
      return defaultResult({
        reason: "service_unavailable",
        serviceUnavailable: true
      });
    }
    return normalized;
  } catch (err) {
    return mapCallableErrorToResult("checkUserAccess", err);
  }
}

/**
 * Checks whether an email (and optional invite context) has a pending organization invitation
 * via the server-side `validateInviteAccess` Cloud Function.
 *
 * @param {string} email
 * @param {Object} [inviteContext]
 * @param {Object} [options]
 * @returns {Promise<boolean>}
 */
export async function checkEmailHasPendingInvitation(email, inviteContext = {}, options = {}) {
  if (!isValidEmail(email)) return false;
  const result = await validateInviteAccess({ ...inviteContext, email }, options);
  return Boolean(result.allowed && result.hasInvite);
}
