// Structured browser logger + correlation ID propagation.
// Emits JSON { timestamp, level, traceId, action, message, ...fields }.
// installCorrelationFetch() adds an x-correlation-id header to outgoing requests to
// Cloud Functions (Firebase callables use fetch), so server logs, audits and alerts
// carry the same traceId as the client log line.

export const CORRELATION_HEADER = "x-correlation-id";
const REDACTED = "[REDACTED]";
const SENSITIVE_KEY = /(api[-_]?key|secret|token|password|authorization|cookie|credential|private[-_]?key|email|phone)/i;

export function newTraceId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

// One session-level trace id by default; callers can scope a new one per action.
let currentTraceId = newTraceId();
export const getTraceId = () => currentTraceId;
export function startTrace(id) {
  currentTraceId = id || newTraceId();
  return currentTraceId;
}

export function redact(value, depth = 0) {
  if (typeof value === "string") {
    return value
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`)
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]");
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= 5) return "[TRUNCATED]";
  if (value instanceof Error) return { name: value.name, message: redact(value.message) };
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEY.test(k) ? REDACTED : redact(v, depth + 1);
  }
  return out;
}

export function buildEntry(level, message, fields = {}) {
  const { action, traceId, ...rest } = fields;
  return {
    timestamp: new Date().toISOString(),
    level,
    traceId: traceId ?? currentTraceId,
    action: action ?? null,
    message: redact(String(message)),
    ...redact(rest)
  };
}

function emit(level, message, fields) {
  const line = JSON.stringify(buildEntry(level, message, fields));
  const fn = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
  fn(line);
}

export const logger = {
  debug: (message, fields) => emit("debug", message, fields),
  info: (message, fields) => emit("info", message, fields),
  warn: (message, fields) => emit("warn", message, fields),
  error: (message, fields) => emit("error", message, fields)
};

const isFunctionsUrl = (url) =>
  /cloudfunctions\.net|\.run\.app|:5001\//.test(url) || /\/(__\/)?functions?\//.test(url);

/** Wrap fetch so Cloud Functions requests carry x-correlation-id. Idempotent. */
export function installCorrelationFetch(target = globalThis) {
  const original = target.fetch;
  if (typeof original !== "function" || original.__correlation) return false;
  const wrapped = function (input, init = {}) {
    try {
      const url = typeof input === "string" ? input : input?.url || String(input);
      if (isFunctionsUrl(url)) {
        const headers = new Headers(init.headers || (typeof input !== "string" ? input.headers : undefined));
        if (!headers.has(CORRELATION_HEADER)) headers.set(CORRELATION_HEADER, currentTraceId);
        init = { ...init, headers };
      }
    } catch {
      /* never block a request on tracing */
    }
    return original.call(target, input, init);
  };
  wrapped.__correlation = true;
  target.fetch = wrapped;
  return true;
}
