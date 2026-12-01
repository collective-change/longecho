// Adaptive retry client: exponential backoff with FULL jitter
// (delay = random(0, min(cap, base * 2^attempt))) for every third-party call
// (AI providers, Lemon Squeezy, Fixer exchange rates, WeChat).
//
// Time and randomness are injectable so the retry logic is deterministic in tests.

export interface RetryOptions {
  /** Total attempts including the first. Default 4. */
  maxAttempts?: number;
  /** Base delay in ms. Default 250. */
  baseDelayMs?: number;
  /** Maximum single delay in ms. Default 8000. */
  maxDelayMs?: number;
  /** Decide whether an error (thrown) is worth retrying. Default: network-style errors. */
  isRetryableError?: (error: unknown) => boolean;
  /** Called before each wait. */
  onRetry?: (info: { attempt: number; delayMs: number; error?: unknown; status?: number }) => void;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUS.has(status);
}

/** Full jitter: uniform in [0, min(cap, base * 2^attempt)). attempt is 0-based. */
export function computeBackoffMs(
  attempt: number,
  baseDelayMs = 250,
  maxDelayMs = 8000,
  random: () => number = Math.random
): number {
  const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  return Math.floor(random() * ceiling);
}

/** Parse a Retry-After header (seconds or HTTP date) into ms, or undefined. */
export function parseRetryAfterMs(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export function defaultIsRetryableError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const e = error as { status?: unknown; name?: string; code?: unknown };
    if (typeof e.status === "number") return isRetryableStatus(e.status);
    if (e.name === "AbortError" || e.name === "TimeoutError") return false;
  }
  // fetch() rejects with TypeError on network failure; SDKs wrap other transport errors.
  return true;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Retry an arbitrary async operation (SDK calls). */
export async function withRetry<T>(op: (attempt: number) => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const {
    maxAttempts = 4,
    baseDelayMs = 250,
    maxDelayMs = 8000,
    isRetryableError = defaultIsRetryableError,
    onRetry,
    sleep = realSleep,
    random = Math.random
  } = options;
  if (maxAttempts < 1) throw new Error("maxAttempts must be >= 1");

  for (let attempt = 0; ; attempt++) {
    try {
      return await op(attempt);
    } catch (error) {
      if (attempt + 1 >= maxAttempts || !isRetryableError(error)) throw error;
      const delayMs = computeBackoffMs(attempt, baseDelayMs, maxDelayMs, random);
      onRetry?.({ attempt: attempt + 1, delayMs, error });
      await sleep(delayMs);
    }
  }
}

export interface FetchRetryOptions extends RetryOptions {
  fetchImpl?: typeof fetch;
}

/**
 * fetch() with retry on network errors and 408/425/429/5xx. Honors Retry-After
 * (never less than the jittered delay, capped at maxDelayMs). After the final
 * attempt the last response is returned so callers keep their own status handling.
 */
export async function fetchWithRetry(
  input: string | URL,
  init?: RequestInit,
  options: FetchRetryOptions = {}
): Promise<Response> {
  const {
    maxAttempts = 4,
    baseDelayMs = 250,
    maxDelayMs = 8000,
    onRetry,
    sleep = realSleep,
    random = Math.random,
    fetchImpl = fetch
  } = options;
  if (maxAttempts < 1) throw new Error("maxAttempts must be >= 1");

  for (let attempt = 0; ; attempt++) {
    const last = attempt + 1 >= maxAttempts;
    let response: Response;
    try {
      response = await fetchImpl(input, init);
    } catch (error) {
      if (last || (options.isRetryableError ?? defaultIsRetryableError)(error) === false) throw error;
      const delayMs = computeBackoffMs(attempt, baseDelayMs, maxDelayMs, random);
      onRetry?.({ attempt: attempt + 1, delayMs, error });
      await sleep(delayMs);
      continue;
    }
    if (last || !isRetryableStatus(response.status)) return response;
    const retryAfter = parseRetryAfterMs(response.headers.get("retry-after"));
    const jittered = computeBackoffMs(attempt, baseDelayMs, maxDelayMs, random);
    const delayMs = retryAfter === undefined ? jittered : Math.min(maxDelayMs, Math.max(jittered, retryAfter));
    onRetry?.({ attempt: attempt + 1, delayMs, status: response.status });
    await sleep(delayMs);
  }
}
