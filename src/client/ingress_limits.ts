/**
 * Best-effort discovery of runtime ingress limits from `GET /v1/analysis/ingress-limits`.
 * Transient HTTP 429 (rate/concurrency) and 503 responses are retried with the shared bounded
 * rate-limit policy; quota exhaustion is reported explicitly. Failures are classified and returned
 * as data so callers can warn and keep configured defaults. Nothing here logs headers, tokens or
 * response bodies.
 */
import type { IngressLimits } from '../domain/ingress_limits';
import { realClock, type Clock } from '../util/clock';
import type { FetchLike, Logger } from './api_client';
import {
  MAX_API_ATTEMPTS,
  isQuotaExceededSignal,
  logRetry,
  parseRetrySignal,
  planRetry,
  type RetrySignal,
} from './retry_policy';

/** Timeout for each limits discovery request attempt. */
export const INGRESS_LIMITS_TIMEOUT_MS = 2_500;

/** Path of the generic ingress limits endpoint. */
export const INGRESS_LIMITS_PATH = '/v1/analysis/ingress-limits';

/** Outcome of the limits discovery. */
export type IngressLimitsDiscovery =
  | { readonly kind: 'ok'; readonly limits: IngressLimits }
  | { readonly kind: 'unavailable'; readonly reason: string }
  | { readonly kind: 'quota_exceeded' };

/** Options for one discovery request. */
export interface FetchIngressLimitsOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly fetch: FetchLike;
  readonly timeoutMs?: number;
  readonly clock?: Clock;
  readonly logger?: Logger;
}

interface AttemptOutcome {
  readonly kind: 'ok' | 'unavailable' | 'retry' | 'quota_exceeded';
  readonly limits?: IngressLimits;
  readonly reason?: string;
  readonly signal?: RetrySignal;
}

function isLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Validates the endpoint body. Returns `null` for malformed or incomplete payloads. */
export function parseIngressLimits(value: unknown): IngressLimits | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const maxDiffChars = record.maxDiffChars;
  const maxPayloadChars = record.maxPayloadChars;
  const maxRelatedContextItems = record.maxRelatedContextItems;
  const maxRelatedContextChars = record.maxRelatedContextChars;
  if (
    !isLimit(maxDiffChars)
    || !isLimit(maxPayloadChars)
    || !isLimit(maxRelatedContextItems)
    || !isLimit(maxRelatedContextChars)
  ) {
    return null;
  }
  return {
    maxDiffChars,
    maxPayloadChars,
    maxRelatedContextItems,
    maxRelatedContextChars,
  };
}

/** Runs one request and maps the response to a safe attempt outcome. */
async function requestLimits(
  fetchImpl: FetchLike,
  url: string,
  apiKey: string,
  signal: AbortSignal,
  nowMs: number,
): Promise<AttemptOutcome> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      redirect: 'manual',
      signal,
    });
  } catch {
    return { kind: 'unavailable', reason: 'network error' };
  }

  if (response.status >= 300 && response.status < 400) {
    return { kind: 'unavailable', reason: `redirect HTTP ${response.status}` };
  }
  if (response.status === 429 || response.status === 503) {
    let body = '';
    try {
      body = await response.text();
    } catch {
      // An unreadable error body still keeps the status-based classification.
    }
    const retrySignal = parseRetrySignal(response.status, body, response.headers, nowMs);
    if (isQuotaExceededSignal(retrySignal)) {
      return { kind: 'quota_exceeded' };
    }
    return { kind: 'retry', signal: retrySignal };
  }
  if (!response.ok) {
    return { kind: 'unavailable', reason: `HTTP ${response.status}` };
  }

  let text: string;
  try {
    text = await response.text();
  } catch {
    return { kind: 'unavailable', reason: 'network error' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'unavailable', reason: 'invalid response' };
  }
  const limits = parseIngressLimits(parsed);
  if (limits === null) {
    return { kind: 'unavailable', reason: 'invalid response' };
  }
  return { kind: 'ok', limits };
}

/** Races one request against the configured timeout and aborts the request on expiry. */
async function requestLimitsWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  apiKey: string,
  timeoutMs: number,
  nowMs: number,
): Promise<AttemptOutcome> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<AttemptOutcome>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ kind: 'unavailable', reason: 'timeout' });
    }, timeoutMs);
  });

  try {
    return await Promise.race([
      requestLimits(fetchImpl, url, apiKey, controller.signal, nowMs),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Fetches the effective ingress limits with a short per-attempt timeout. Transient 429/503
 * responses are retried with bounded waits; other failures (including exhausted retries) return
 * `unavailable` so callers keep configured defaults. Redirects are never followed. Quota
 * exhaustion (`PR_ANALYSIS_QUOTA_EXCEEDED_EXCEPTION`) is reported as terminal `quota_exceeded`.
 */
export async function fetchIngressLimits(
  options: FetchIngressLimitsOptions,
): Promise<IngressLimitsDiscovery> {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const url = `${baseUrl}${INGRESS_LIMITS_PATH}`;
  const timeoutMs = options.timeoutMs ?? INGRESS_LIMITS_TIMEOUT_MS;
  const clock = options.clock ?? realClock;
  let totalWaitedMs = 0;

  for (let attempt = 1; attempt <= MAX_API_ATTEMPTS; attempt += 1) {
    const outcome = await requestLimitsWithTimeout(
      options.fetch,
      url,
      options.apiKey,
      timeoutMs,
      clock.now(),
    );
    if (outcome.kind === 'ok' && outcome.limits !== undefined) {
      return { kind: 'ok', limits: outcome.limits };
    }
    if (outcome.kind === 'quota_exceeded') {
      return { kind: 'quota_exceeded' };
    }
    if (outcome.kind === 'unavailable') {
      return { kind: 'unavailable', reason: outcome.reason ?? 'network error' };
    }
    const retrySignal = outcome.signal;
    if (retrySignal === undefined) {
      return { kind: 'unavailable', reason: 'invalid response' };
    }
    const decision = planRetry(retrySignal, attempt, totalWaitedMs);
    if (decision.retry && decision.waitMs !== undefined) {
      if (options.logger !== undefined) {
        logRetry(
          options.logger,
          'ingress limits discovery',
          retrySignal,
          attempt + 1,
          MAX_API_ATTEMPTS,
          decision.waitMs,
        );
      }
      await clock.sleep(decision.waitMs);
      totalWaitedMs += decision.waitMs;
      continue;
    }
    return { kind: 'unavailable', reason: `HTTP ${String(retrySignal.status)}` };
  }

  return { kind: 'unavailable', reason: 'HTTP 503' };
}
