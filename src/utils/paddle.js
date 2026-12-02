import { CircuitBreaker } from "@/utils/circuitBreaker";
import { logger } from "@/utils/logger";

export const PADDLE_V2_SCRIPT_URL = "https://cdn.paddle.com/paddle/v2/paddle.js";
export const PADDLE_SDK_LOAD_TIMEOUT_MS = 10000;
export const PADDLE_SDK_MAX_ATTEMPTS = 2;
export const PADDLE_SDK_BASE_DELAY_MS = 300;
export const PADDLE_CHECKOUT_FLAG = "paddleCheckoutOverlay";

export const paddleSdkCircuitBreaker = new CircuitBreaker({
  name: "paddle-js-sdk",
  failureThreshold: 3,
  cooldownMs: 30000,
  timeoutMs: 0,
  onStateChange: ({ name, from, to }) => {
    logger.warn("Paddle SDK circuit breaker state changed", {
      action: "paddle.sdk.circuit",
      circuitName: name,
      from,
      to
    });
  }
});

let scriptLoadPromise = null;
let initializedKey = null;
const eventListeners = new Set();

function readViteEnv() {
  try {
    return (typeof import.meta !== "undefined" && import.meta.env) || {};
  } catch {
    return {};
  }
}

/**
 * Maps an application i18n locale code to a Paddle Billing v2 checkout locale.
 *
 * @param {string} [locale]
 * @returns {string}
 */
export function mapAppLocaleToPaddleLocale(locale) {
  const normalized = String(locale || "").trim().toLowerCase();
  if (normalized === "zh-tw" || normalized === "zh_tw" || normalized === "zh-hant") {
    return "zh-Hant";
  }
  if (normalized === "zh-cn" || normalized === "zh_cn" || normalized === "zh-hans") {
    return "zh-Hans";
  }
  if (normalized.startsWith("es")) return "es";
  if (normalized.startsWith("ja")) return "ja";
  return "en";
}

/**
 * Resolves Paddle environment ("sandbox" | "production") from explicit overrides,
 * session flags, environment variables, or client token prefix.
 *
 * @param {object} [params]
 * @returns {"sandbox" | "production"}
 */
export function resolvePaddleEnvironment({ environment, sandbox, clientToken, env } = {}) {
  const explicit = typeof environment === "string" ? environment.trim().toLowerCase() : "";
  if (explicit === "sandbox" || explicit === "production") {
    return explicit;
  }
  if (sandbox === true) {
    return "sandbox";
  }
  const envObj = env || readViteEnv();
  const envMode = typeof envObj?.VITE_PADDLE_ENVIRONMENT === "string"
    ? envObj.VITE_PADDLE_ENVIRONMENT.trim().toLowerCase()
    : "";
  if (envMode === "sandbox" || envMode === "production") {
    return envMode;
  }
  if (typeof clientToken === "string" && clientToken.trim().startsWith("test_")) {
    return "sandbox";
  }
  return "production";
}

/**
 * Resolves the client-side Paddle configuration from component overrides,
 * Cloud Function session response, and Vite env variables.
 *
 * @param {object} [params]
 * @returns {{ token: string, environment: "sandbox" | "production", isSandbox: boolean }}
 */
export function resolvePaddleClientConfig({ clientToken, environment, session, env } = {}) {
  const envObj = env || readViteEnv();
  const rawToken =
    (typeof clientToken === "string" && clientToken) ||
    (typeof session?.clientToken === "string" && session.clientToken) ||
    (typeof envObj?.VITE_PADDLE_CLIENT_TOKEN === "string" && envObj.VITE_PADDLE_CLIENT_TOKEN) ||
    "";
  const token = rawToken.trim();
  const resolvedEnv = resolvePaddleEnvironment({
    environment,
    sandbox: session?.sandbox,
    clientToken: token,
    env: envObj
  });
  return {
    token,
    environment: resolvedEnv,
    isSandbox: resolvedEnv === "sandbox"
  };
}

/**
 * Registers a listener for Paddle.js checkout events. Returns an idempotent unsubscribe callback.
 *
 * @param {(event: Record<string, any>) => void} listener
 * @returns {() => void}
 */
export function subscribePaddleEvents(listener) {
  if (typeof listener !== "function") {
    return () => {};
  }
  eventListeners.add(listener);
  return () => {
    eventListeners.delete(listener);
  };
}

/**
 * Central event callback registered with Paddle.Initialize({ eventCallback }).
 * Logs structured observability metadata and notifies active UI subscribers.
 *
 * @param {Record<string, any>} event
 */
export function dispatchPaddleEvent(event) {
  const eventName = event?.name || "unknown";
  const transactionId = event?.data?.transaction_id || event?.data?.id || null;
  logger.info("Paddle checkout event", {
    action: "paddle.event",
    eventName,
    transactionId
  });
  for (const listener of [...eventListeners]) {
    try {
      listener(event);
    } catch (err) {
      logger.warn("Paddle event listener threw", {
        action: "paddle.event.listener_error",
        eventName,
        error: err
      });
    }
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function removeScriptIfOwned(scriptEl) {
  try {
    if (scriptEl && scriptEl.parentNode) {
      scriptEl.parentNode.removeChild(scriptEl);
    }
  } catch {
    /* ignore cleanup failures */
  }
}

function attemptSingleScriptLoad({
  scriptUrl,
  timeoutMs,
  documentRef,
  windowRef
}) {
  if (windowRef?.Paddle?.Checkout?.open) {
    return Promise.resolve(windowRef.Paddle);
  }
  if (!documentRef) {
    return Promise.reject(new Error("Document is unavailable for loading Paddle.js"));
  }

  return new Promise((resolve, reject) => {
    const existing =
      typeof documentRef.querySelector === "function"
        ? documentRef.querySelector(`script[src="${scriptUrl}"]`)
        : null;
    const createdHere = !existing;
    const scriptEl = existing || documentRef.createElement("script");

    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (typeof scriptEl.removeEventListener === "function") {
        scriptEl.removeEventListener("load", onLoad);
        scriptEl.removeEventListener("error", onError);
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (createdHere) {
        removeScriptIfOwned(scriptEl);
      }
      reject(err);
    };

    const onLoad = () => {
      if (settled) return;
      if (windowRef?.Paddle?.Checkout?.open) {
        settled = true;
        cleanup();
        resolve(windowRef.Paddle);
      } else {
        fail(new Error("Paddle.js loaded without exposing window.Paddle.Checkout"));
      }
    };

    const onError = () => {
      fail(new Error(`Failed to load Paddle.js script from ${scriptUrl}`));
    };

    if (typeof scriptEl.addEventListener === "function") {
      scriptEl.addEventListener("load", onLoad);
      scriptEl.addEventListener("error", onError);
    } else {
      scriptEl.onload = onLoad;
      scriptEl.onerror = onError;
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        fail(new Error(`Timed out loading Paddle.js after ${timeoutMs}ms`));
      }, timeoutMs);
    }

    if (createdHere) {
      scriptEl.src = scriptUrl;
      scriptEl.async = true;
      if (typeof scriptEl.setAttribute === "function") {
        scriptEl.setAttribute("data-paddle-sdk", "v2");
      }
      const targetParent = documentRef.head || documentRef.body || documentRef.documentElement;
      if (!targetParent || typeof targetParent.appendChild !== "function") {
        fail(new Error("No DOM container available to append Paddle.js script"));
        return;
      }
      targetParent.appendChild(scriptEl);
    }
  });
}

/**
 * Loads Paddle.js v2 SDK with single-flight deduplication, timeout, retry with
 * full jitter, and circuit-breaker protection.
 *
 * @param {object} [options]
 * @returns {Promise<any>}
 */
export async function loadPaddleScript(options = {}) {
  const windowRef = options.windowRef ?? (typeof window !== "undefined" ? window : globalThis);
  const documentRef = options.documentRef ?? (typeof document !== "undefined" ? document : null);
  const scriptUrl = options.scriptUrl || PADDLE_V2_SCRIPT_URL;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : PADDLE_SDK_LOAD_TIMEOUT_MS;
  const maxAttempts = Number.isFinite(options.maxAttempts) && options.maxAttempts >= 1
    ? options.maxAttempts
    : PADDLE_SDK_MAX_ATTEMPTS;
  const baseDelayMs = Number.isFinite(options.baseDelayMs) ? options.baseDelayMs : PADDLE_SDK_BASE_DELAY_MS;
  const sleep = options.sleep || defaultSleep;
  const random = options.random || Math.random;

  if (windowRef?.Paddle?.Checkout?.open) {
    return windowRef.Paddle;
  }
  if (scriptLoadPromise) {
    return scriptLoadPromise;
  }

  const runLoad = async () => {
    return paddleSdkCircuitBreaker.exec(async () => {
      let lastError = null;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
          logger.debug("Loading Paddle.js v2 SDK", {
            action: "paddle.sdk.load",
            attempt: attempt + 1,
            maxAttempts
          });
          return await attemptSingleScriptLoad({
            scriptUrl,
            timeoutMs,
            documentRef,
            windowRef
          });
        } catch (err) {
          lastError = err;
          logger.warn("Paddle.js v2 SDK load attempt failed", {
            action: "paddle.sdk.load_failed",
            attempt: attempt + 1,
            maxAttempts,
            error: err
          });
          if (attempt < maxAttempts - 1) {
            const cap = baseDelayMs * Math.pow(2, attempt);
            const jitterDelay = Math.floor(random() * cap);
            if (jitterDelay > 0) {
              await sleep(jitterDelay);
            }
          }
        }
      }
      throw lastError || new Error("Unable to load Paddle.js SDK");
    });
  };

  scriptLoadPromise = runLoad().finally(() => {
    scriptLoadPromise = null;
  });

  return scriptLoadPromise;
}

/**
 * Ensures Paddle.js v2 is loaded and initialized idempotently for the given
 * token and environment ("sandbox" | "production").
 *
 * @param {{ token: string, environment?: "sandbox" | "production" }} options
 * @returns {Promise<any>}
 */
export async function initializePaddleSdk(options = {}) {
  const { token, environment = "production", ...loadOptions } = options;
  const cleanToken = typeof token === "string" ? token.trim() : "";
  if (!cleanToken) {
    throw new Error("Paddle client token is required for overlay checkout");
  }

  const paddle = await loadPaddleScript(loadOptions);
  const key = `${environment}:${cleanToken}`;
  if (initializedKey === key) {
    return paddle;
  }

  if (environment === "sandbox" && typeof paddle.Environment?.set === "function") {
    paddle.Environment.set("sandbox");
  }

  if (typeof paddle.Initialize !== "function") {
    throw new Error("Paddle.js v2 Initialize method is unavailable");
  }

  paddle.Initialize({
    token: cleanToken,
    eventCallback: dispatchPaddleEvent
  });
  initializedKey = key;

  logger.info("Paddle.js v2 SDK initialized", {
    action: "paddle.sdk.init",
    environment
  });

  return paddle;
}

/**
 * Builds the options payload accepted by `Paddle.Checkout.open(...)`.
 * Prefers server-authenticated `transactionId` when available so `customData`
 * cannot be tampered with client-side; falls back to `items: [{ priceId }]`.
 *
 * @param {object} params
 * @returns {Record<string, any> | null}
 */
export function buildPaddleCheckoutOptions({
  transactionId,
  priceId,
  quantity = 1,
  orgId,
  userId,
  tier,
  billingCycle,
  customerEmail,
  locale,
  theme = "light",
  traceId
} = {}) {
  const settings = {
    displayMode: "overlay",
    theme,
    locale: mapAppLocaleToPaddleLocale(locale),
    allowLogout: false
  };

  if (typeof transactionId === "string" && transactionId.trim().length > 0) {
    return {
      transactionId: transactionId.trim(),
      settings
    };
  }

  if (typeof priceId === "string" && priceId.trim().length > 0) {
    const customData = {};
    if (orgId) customData.orgId = orgId;
    if (userId) customData.userId = userId;
    if (tier) customData.tier = tier;
    if (billingCycle) customData.billingCycle = billingCycle;
    if (traceId) customData.traceId = traceId;

    const options = {
      items: [{ priceId: priceId.trim(), quantity }],
      customData,
      settings
    };
    if (typeof customerEmail === "string" && customerEmail.trim().length > 0) {
      options.customer = { email: customerEmail.trim() };
    }
    return options;
  }

  return null;
}

/**
 * Initializes Paddle.js v2 and opens the checkout overlay.
 *
 * @param {{ token: string, environment?: "sandbox" | "production", checkoutOptions: Record<string, any>, shouldCancel?: () => boolean, onBeforeOpen?: () => void }} params
 * @returns {Promise<{ mode: "overlay" | "cancelled" }>}
 */
export async function openPaddleCheckoutOverlay({
  token,
  environment = "production",
  checkoutOptions,
  shouldCancel,
  onBeforeOpen,
  ...loadOptions
}) {
  if (!checkoutOptions || typeof checkoutOptions !== "object") {
    throw new Error("Paddle checkout options are required");
  }
  const paddle = await initializePaddleSdk({ token, environment, ...loadOptions });
  if (typeof shouldCancel === "function" && shouldCancel()) {
    logger.debug("Aborted Paddle checkout overlay open because caller cancelled", {
      action: "paddle.checkout.open_cancelled",
      environment
    });
    return { mode: "cancelled" };
  }
  if (typeof paddle.Checkout?.open !== "function") {
    throw new Error("Paddle.Checkout.open is unavailable");
  }

  logger.info("Opening Paddle checkout overlay", {
    action: "paddle.checkout.open",
    environment,
    hasTransactionId: Boolean(checkoutOptions.transactionId)
  });

  if (typeof onBeforeOpen === "function") {
    onBeforeOpen();
  }

  paddle.Checkout.open(checkoutOptions);
  return { mode: "overlay" };
}

/** Resets module-level SDK state (used in unit tests). */
export function resetPaddleSdkState() {
  scriptLoadPromise = null;
  initializedKey = null;
  eventListeners.clear();
  paddleSdkCircuitBreaker.reset();
}
