/**
 * Shared resilience policy for transient API responses: HTTP 429 rate/concurrency limits
 * (`TENANT_RATE_LIMIT_EXCEEDED_EXCEPTION` or generic 429) and HTTP 503 queue-full/drain
 * responses. Quota exhaustion (`PR_ANALYSIS_QUOTA_EXCEEDED_EXCEPTION`) is terminal and is never
 * retried.
 *
 * Only allowlisted error codes, retry hints and trace ids are extracted from responses. Raw
 * response bodies, messages, headers and credentials are never retained or logged.
 */

/** Total attempts allowed for a single API operation (initial call plus up to 3 retries). */
export const MAX_API_ATTEMPTS = 4;

/** Maximum wait allowed for a single retry (also the fast-fail threshold for server hints). */
export const MAX_RETRY_WAIT_MS = 120_000;

/** Maximum cumulative wait allowed across retries of one operation. */
export const MAX_TOTAL_RETRY_WAIT_MS = 180_000;

/** Small jitter added to every wait to avoid synchronized retries. */
export const RETRY_JITTER_MIN_MS = 250;
export const RETRY_JITTER_MAX_MS = 1_000;

/** Fallback wait when a transient 429 carries no retry hint. */
export const RETRY_429_FALLBACK_MS = 1_000;

/** Fallback wait when a transient 503 carries no retry hint (2s base + jitter, within 2s–5s). */
export const RETRY_503_FALLBACK_MS = 2_000;

export const QUOTA_EXCEEDED_CODE = 'PR_ANALYSIS_QUOTA_EXCEEDED_EXCEPTION';
export const TENANT_RATE_LIMIT_CODE = 'TENANT_RATE_LIMIT_EXCEEDED_EXCEPTION';

/** Clear, fixed error message for exhausted workspace analysis quota. */
export const QUOTA_EXCEEDED_MESSAGE =
  'The workspace analysis quota has been reached; no retry was attempted.';

const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,128}$/;
const SAFE_TRACE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** Minimal header reader compatible with `Headers` and test doubles. */
export interface HeaderReader {
  get(name: string): string | null;
}

/** Safe classification of a non-2xx API response. */
export interface RetrySignal {
  readonly status: number;
  /** Allowlisted backend error code, when present and safe to log. */
  readonly code?: string;
  /** Server-suggested wait in milliseconds (`max(Retry-After, retryAfterSeconds)`). */
  readonly retryAfterMs?: number;
  /** Allowlisted trace id, when present and safe to log. */
  readonly traceId?: string;
}

/** Reason a retry could not be scheduled. */
export type RetryFailReason = 'attempts' | 'wait_too_long' | 'total_wait_exceeded';

/** Result of planning the next retry for a transient response. */
export interface RetryDecision {
  readonly retry: boolean;
  readonly waitMs?: number;
  readonly failReason?: RetryFailReason;
  readonly requestedWaitMs?: number;
}

/** Parses `Retry-After` (delta-seconds or HTTP-date) into a positive wait in milliseconds. */
export function parseRetryAfterHeaderMs(
  value: string | null | undefined,
  nowMs: number,
): number | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000 : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) {
    return undefined;
  }
  const delta = dateMs - nowMs;
  return delta > 0 ? delta : undefined;
}

function readHeader(headers: HeaderReader, name: string): string | null {
  return headers.get(name) ?? headers.get(name.toLowerCase()) ?? null;
}

/**
 * Extracts the safe HTTP error signal from a response body/header pair. Never throws and never
 * retains the raw body or message. The wait prefers the maximum of body `retryAfterSeconds` and
 * the `Retry-After` header, per the contract.
 */
export function parseRetrySignal(
  status: number,
  bodyText: string,
  headers: HeaderReader,
  nowMs: number,
): RetrySignal {
  let code: string | undefined;
  let traceId: string | undefined;
  let bodyRetryMs: number | undefined;
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const rawCode = record['code'];
      if (typeof rawCode === 'string' && SAFE_CODE.test(rawCode)) {
        code = rawCode;
      }
      const rawTrace = record['traceId'];
      if (typeof rawTrace === 'string' && SAFE_TRACE_ID.test(rawTrace)) {
        traceId = rawTrace;
      }
      const rawRetry = record['retryAfterSeconds'];
      if (typeof rawRetry === 'number' && Number.isSafeInteger(rawRetry) && rawRetry > 0) {
        bodyRetryMs = rawRetry * 1000;
      }
    }
  } catch {
    // Non-JSON or malformed bodies are ignored; status-based classification still applies.
  }

  const headerMs = parseRetryAfterHeaderMs(readHeader(headers, 'Retry-After'), nowMs);
  const retryAfterMs =
    bodyRetryMs !== undefined && headerMs !== undefined
      ? Math.max(bodyRetryMs, headerMs)
      : (bodyRetryMs ?? headerMs);

  return {
    status,
    ...(code !== undefined ? { code } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(traceId !== undefined ? { traceId } : {}),
  };
}

/** `true` when a 429 reports exhausted workspace quota (monthly or trial). */
export function isQuotaExceededSignal(signal: RetrySignal): boolean {
  return signal.status === 429 && signal.code === QUOTA_EXCEEDED_CODE;
}

/** `true` for transient 429 rate/concurrency limits and 503 unavailable/drain responses. */
export function isTransientRetryableSignal(signal: RetrySignal): boolean {
  if (signal.status === 429) {
    return !isQuotaExceededSignal(signal);
  }
  return signal.status === 503;
}

function jitterMs(random: () => number): number {
  const span = RETRY_JITTER_MAX_MS - RETRY_JITTER_MIN_MS + 1;
  const sample = Math.floor(random() * span);
  return RETRY_JITTER_MIN_MS + Math.min(Math.max(sample, 0), span - 1);
}

/**
 * Computes the wait for a retry: server hint when present (capped by the per-attempt ceiling),
 * otherwise the status fallback, always plus jitter. A server hint above the per-attempt ceiling
 * is reported as `tooLong` so callers fail fast without sleeping.
 */
export function computeRetryWaitMs(
  signal: RetrySignal,
  random: () => number = Math.random,
): { readonly waitMs: number; readonly tooLong: boolean } {
  const hint = signal.retryAfterMs;
  if (hint !== undefined && hint > MAX_RETRY_WAIT_MS) {
    return { waitMs: hint, tooLong: true };
  }
  const fallback =
    signal.status === 429 ? RETRY_429_FALLBACK_MS : RETRY_503_FALLBACK_MS;
  const base = hint ?? fallback;
  return { waitMs: Math.min(base + jitterMs(random), MAX_RETRY_WAIT_MS), tooLong: false };
}

/**
 * Plans the next retry for a transient response. `attemptsUsed` counts the failed attempt that
 * produced `signal` (1-based). Quota and non-retryable responses return `{ retry: false }` without
 * a `failReason`; the caller classifies them.
 */
export function planRetry(
  signal: RetrySignal,
  attemptsUsed: number,
  totalWaitedMs: number,
  maxAttempts: number = MAX_API_ATTEMPTS,
  random: () => number = Math.random,
): RetryDecision {
  if (!isTransientRetryableSignal(signal)) {
    return { retry: false };
  }
  if (attemptsUsed >= maxAttempts) {
    return { retry: false, failReason: 'attempts' };
  }
  const computed = computeRetryWaitMs(signal, random);
  if (computed.tooLong) {
    return { retry: false, failReason: 'wait_too_long', requestedWaitMs: computed.waitMs };
  }
  if (totalWaitedMs + computed.waitMs > MAX_TOTAL_RETRY_WAIT_MS) {
    return {
      retry: false,
      failReason: 'total_wait_exceeded',
      requestedWaitMs: computed.waitMs,
    };
  }
  return { retry: true, waitMs: computed.waitMs };
}

/** Logs a safe retry line: attempt, wait in seconds, status, code and traceId only. */
export function logRetry(
  logger: { warn(message: string): void },
  operation: string,
  signal: RetrySignal,
  nextAttempt: number,
  maxAttempts: number,
  waitMs: number,
): void {
  const seconds = (waitMs / 1000).toFixed(1);
  const details = [`status=${String(signal.status)}`];
  if (signal.code !== undefined) {
    details.push(`code=${signal.code}`);
  }
  if (signal.traceId !== undefined) {
    details.push(`traceId=${signal.traceId}`);
  }
  logger.warn(
    `retrying ${operation} (attempt ${String(nextAttempt)}/${String(maxAttempts)}) in ${seconds}s (${details.join(', ')})`,
  );
}

/** Builds a fixed, safe error message for exhausted/throttled retries. */
export function retryFailureMessage(
  operation: string,
  signal: RetrySignal,
  decision: RetryDecision,
  maxAttempts: number,
): string {
  if (decision.failReason === 'wait_too_long' || decision.failReason === 'total_wait_exceeded') {
    const seconds = Math.ceil((decision.requestedWaitMs ?? 0) / 1000);
    return `Retry wait of ${String(seconds)}s while ${operation} exceeds the allowed limit; no retry was attempted.`;
  }
  if (signal.status === 429) {
    return `Analysis service remained rate limited while ${operation} after ${String(maxAttempts)} attempts.`;
  }
  return `Analysis service remained unavailable while ${operation} after ${String(maxAttempts)} attempts.`;
}
