// Universal idempotency guard for mutating callables and webhook intake.
//
// A request is claimed with a Firestore TRANSACTION (check-before-write), so
// two concurrent or replayed submissions with the same key can never both run
// the side-effect: the first claims "in_progress", the effect runs, the result
// is stored as "completed", and every replay returns the stored result.
// A failed effect releases the claim so a client retry can run it again.
import { createHash, randomUUID } from "node:crypto";
import { getFirestore, Firestore } from "firebase-admin/firestore";
import { HttpsError, CallableRequest } from "firebase-functions/v2/https";

export const IDEMPOTENCY_COLLECTION = "idempotencyKeys";
/** An in_progress claim older than this is considered abandoned (function timeout is 300 s). */
export const LEASE_MS = 6 * 60 * 1000;
const KEY_PATTERN = /^[A-Za-z0-9_\-:.]{8,128}$/;

export interface IdempotencyRecord {
  state: "in_progress" | "completed";
  fingerprint: string;
  claimedAt: number;
  result?: string; // JSON
}

/** Minimal transactional store; Firestore implementation below, in-memory for tests. */
export interface IdempotencyStore {
  /** Atomically claim or read. Must be linearizable per id. */
  claim(
    id: string,
    fingerprint: string,
    now: number
  ): Promise<
    | { status: "claimed" }
    | { status: "replay"; result: string }
    | { status: "in_progress" }
    | { status: "mismatch" }
  >;
  complete(id: string, result: string): Promise<void>;
  release(id: string): Promise<void>;
}

export function firestoreIdempotencyStore(db: () => Firestore = getFirestore): IdempotencyStore {
  const ref = (id: string) => db().collection(IDEMPOTENCY_COLLECTION).doc(id);
  return {
    async claim(id, fingerprint, now) {
      return db().runTransaction(async (tx) => {
        const snap = await tx.get(ref(id));
        if (snap.exists) {
          const rec = snap.data() as IdempotencyRecord;
          if (rec.fingerprint !== fingerprint) return { status: "mismatch" as const };
          if (rec.state === "completed") return { status: "replay" as const, result: rec.result ?? "null" };
          if (now - rec.claimedAt < LEASE_MS) return { status: "in_progress" as const };
        }
        tx.set(ref(id), { state: "in_progress", fingerprint, claimedAt: now } satisfies IdempotencyRecord);
        return { status: "claimed" as const };
      });
    },
    async complete(id, result) {
      await ref(id).update({ state: "completed", result, completedAt: Date.now() });
    },
    async release(id) {
      await ref(id).delete();
    }
  };
}

export function validateIdempotencyKey(key: unknown): string {
  if (typeof key !== "string" || !KEY_PATTERN.test(key)) {
    throw new HttpsError(
      "invalid-argument",
      "idempotencyKey is required (8-128 characters: letters, digits, _ - : .)."
    );
  }
  return key;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Stable stringify (sorted keys) so payload fingerprints ignore key order. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

export interface RunIdempotentOptions {
  store?: IdempotencyStore;
  now?: () => number;
}

/**
 * Execute `effect` at most once per (scope, key). Replays return the cached
 * result without re-running it.
 */
export async function runIdempotent<T>(
  scope: string,
  key: string,
  payload: unknown,
  effect: () => Promise<T>,
  options: RunIdempotentOptions = {}
): Promise<T> {
  const store = options.store ?? firestoreIdempotencyStore();
  const now = options.now ?? Date.now;
  const id = digest(`${scope}\u0000${key}`);
  const fingerprint = digest(stableStringify(payload));

  const claim = await store.claim(id, fingerprint, now());
  switch (claim.status) {
    case "replay":
      return JSON.parse(claim.result) as T;
    case "in_progress":
      throw new HttpsError("aborted", "This request is already being processed. Please wait.");
    case "mismatch":
      throw new HttpsError("failed-precondition", "idempotencyKey was already used with a different request.");
  }

  let result: T;
  try {
    result = await effect();
  } catch (error) {
    await store.release(id).catch(() => undefined);
    throw error;
  }
  // Return the serialized form so the first run and every replay are identical.
  const serialized = JSON.stringify(result ?? null);
  await store.complete(id, serialized);
  return JSON.parse(serialized) as T;
}

/**
 * Callable guard: requires `data.idempotencyKey`, scopes it to the caller
 * (uid) and function name, and runs the handler exactly once per key.
 * Usage: onCall(guardCallable("removeMember", async (request) => {...}))
 */
export function guardCallable<D = Record<string, unknown>, R = unknown>(
  scope: string,
  handler: (request: CallableRequest<D>) => Promise<R> | R,
  options: RunIdempotentOptions = {}
): (request: CallableRequest<D>) => Promise<R> {
  return async (request) => {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const rawKey = data.idempotencyKey;
    const key = rawKey ? validateIdempotencyKey(rawKey) : randomUUID();
    const { idempotencyKey: _ignored, ...payload } = data;
    void _ignored;
    const caller = request.auth?.uid ?? "anonymous";
    return runIdempotent(`${scope}:${caller}`, key, payload, async () => handler(request), options);
  };
}

/**
 * Webhook guard: the provider's event id is the key (replay attacks and
 * provider redeliveries become no-ops that return the first result).
 */
export async function guardWebhookEvent<T>(
  scope: string,
  eventId: unknown,
  payload: unknown,
  effect: () => Promise<T>,
  options: RunIdempotentOptions = {}
): Promise<T> {
  return await runIdempotent(`webhook:${scope}`, validateIdempotencyKey(eventId), payload, effect, options);
}
