// Unified structured logger for Cloud Functions.
//
// Emits one JSON line per entry:
//   { timestamp, severity, level, traceId, userId, orgId, action, message, error, ...fields }
// `severity` is the field Google Cloud Logging reads. Secrets and PII are redacted
// before anything is serialised. The request context (traceId/userId/orgId/action)
// is carried by AsyncLocalStorage, so any code running inside `withCorrelation`
// (or `runWithContext`) logs and audits against the same trace without plumbing.

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { CallableRequest } from "firebase-functions/v2/https";

export const CORRELATION_HEADER = "x-correlation-id";
export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogContext {
  traceId: string;
  userId?: string;
  orgId?: string;
  action?: string;
}

const storage = new AsyncLocalStorage<LogContext>();
const REDACTED = "[REDACTED]";
const MAX_DEPTH = 6;
const MAX_ID_LENGTH = 128;

const SENSITIVE_KEY =
  /(api[-_]?key|secret|token|password|passwd|authorization|cookie|credential|private[-_]?key|encrypted|ciphertext|^key$|email|phone|displayname|ssn)/i;
const SENSITIVE_VALUE: Array<[RegExp, string]> = [
  [/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, REDACTED],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]"]
];

export function redactString(value: string): string {
  return SENSITIVE_VALUE.reduce((s, [re, rep]) => s.replace(re, rep), value);
}

export function redact(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return redactString(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[TRUNCATED]";
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
      stack: value.stack ? redactString(value.stack) : undefined
    };
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEY.test(k) ? REDACTED : redact(v, depth + 1, seen);
  }
  return out;
}

/** Accept a client-supplied ID only if it is a short, safe token; else make one. */
export function normalizeCorrelationId(raw: unknown): string {
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (typeof v === "string" && v.length > 0 && v.length <= MAX_ID_LENGTH && /^[A-Za-z0-9._-]+$/.test(v)) {
    return v;
  }
  return randomUUID();
}

export function getContext(): LogContext | undefined {
  return storage.getStore();
}

/** Trace ID of the current request, for stamping onto audit/error records. */
export function getTraceId(): string | undefined {
  return storage.getStore()?.traceId;
}

export function runWithContext<T>(ctx: Partial<LogContext>, fn: () => T): T {
  const parent = storage.getStore();
  const merged: LogContext = { ...parent, ...ctx, traceId: ctx.traceId || parent?.traceId || randomUUID() };
  return storage.run(merged, fn);
}

/** Fill in orgId/action once they are known mid-request. */
export function setContext(patch: Partial<Omit<LogContext, "traceId">>): void {
  const ctx = storage.getStore();
  if (ctx) Object.assign(ctx, patch);
}

export function buildEntry(
  level: LogLevel,
  message: string,
  fields: Record<string, unknown> = {},
  error?: unknown
): Record<string, unknown> {
  const ctx = storage.getStore();
  const { action, userId, orgId, traceId, ...rest } = fields as Record<string, string | undefined>;
  const entry: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    severity: level.toUpperCase(),
    level,
    traceId: traceId ?? ctx?.traceId ?? null,
    userId: userId ?? ctx?.userId ?? null,
    orgId: orgId ?? ctx?.orgId ?? null,
    action: action ?? ctx?.action ?? null,
    message: redactString(String(message)),
    error: error === undefined ? null : redact(error instanceof Error ? error : { message: String(error) })
  };
  const extra = redact(rest) as Record<string, unknown>;
  for (const [k, v] of Object.entries(extra)) if (!(k in entry)) entry[k] = v;
  return entry;
}

function emit(level: LogLevel, message: string, fields?: Record<string, unknown>, error?: unknown) {
  const line = JSON.stringify(buildEntry(level, message, fields, error));
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

export const logger = {
  debug: (message: string, fields?: Record<string, unknown>) => emit("debug", message, fields),
  info: (message: string, fields?: Record<string, unknown>) => emit("info", message, fields),
  warn: (message: string, fields?: Record<string, unknown>, error?: unknown) =>
    emit("warn", message, fields, error),
  error: (message: string, fields?: Record<string, unknown>, error?: unknown) =>
    emit("error", message, fields, error)
};

/**
 * Callable middleware: read/generate X-Correlation-ID, bind userId/orgId/action
 * into the log context, log start/finish/failure, and echo the trace ID on the
 * response so the client can report it.
 */
export function withCorrelation<Req extends CallableRequest, Res>(
  action: string,
  handler: (request: Req) => Promise<Res> | Res
): (request: Req) => Promise<Res> {
  return async (request: Req) => {
    const headers = (request.rawRequest as { headers?: Record<string, unknown> } | undefined)?.headers;
    const traceId = normalizeCorrelationId(headers?.[CORRELATION_HEADER]);
    const orgId = (request.data as { orgId?: unknown } | undefined)?.orgId;
    return runWithContext(
      {
        traceId,
        action,
        userId: request.auth?.uid,
        orgId: typeof orgId === "string" ? orgId : undefined
      },
      async () => {
        const res = (request.rawRequest as { res?: { setHeader?: (k: string, v: string) => void } } | undefined)?.res;
        try {
          res?.setHeader?.("X-Correlation-ID", traceId);
        } catch {
          /* header already sent or unsupported */
        }
        logger.info("callable started");
        try {
          const result = await handler(request);
          logger.info("callable finished");
          return result;
        } catch (err) {
          logger.error("callable failed", {}, err);
          throw err;
        }
      }
    );
  };
}
