// Client side of the server's idempotency guard (functions/src/idempotency.ts):
// one key per user action, so a double-click or a network retry of the SAME
// action replays the first result instead of running the mutation twice.
export function newIdempotencyKey() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function withIdempotencyKey(data) {
  return { ...(data || {}), idempotencyKey: newIdempotencyKey() };
}
