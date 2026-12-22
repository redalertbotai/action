/**
 * Best-effort discovery of runtime ingress limits from `GET /v1/analysis/ingress-limits`.
 * Failures are classified and returned as data so callers can warn and keep configured defaults.
 * Nothing here logs headers, tokens or response bodies.
 */
import type { IngressLimits } from '../domain/ingress_limits';
import type { FetchLike } from './api_client';

/** Timeout for the limits discovery request. */
export const INGRESS_LIMITS_TIMEOUT_MS = 2_500;

/** Path of the generic ingress limits endpoint. */
export const INGRESS_LIMITS_PATH = '/v1/analysis/ingress-limits';

/** Outcome of one discovery attempt. */
export type IngressLimitsDiscovery =
  | { readonly kind: 'ok'; readonly limits: IngressLimits }
  | { readonly kind: 'unavailable'; readonly reason: string };

/** Options for one discovery request. */
export interface FetchIngressLimitsOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly fetch: FetchLike;
  readonly timeoutMs?: number;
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

/** Runs the request and maps every failure to a safe diagnostic reason. */
async function requestLimits(
  fetchImpl: FetchLike,
  url: string,
  apiKey: string,
  signal: AbortSignal,
): Promise<IngressLimitsDiscovery> {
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

/**
 * Fetches the effective ingress limits with a short timeout. Never throws; redirects are not
 * followed (`redirect: 'manual'`) so an insecure redirect cannot be traversed.
 */
export async function fetchIngressLimits(
  options: FetchIngressLimitsOptions,
): Promise<IngressLimitsDiscovery> {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const url = `${baseUrl}${INGRESS_LIMITS_PATH}`;
  const timeoutMs = options.timeoutMs ?? INGRESS_LIMITS_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<IngressLimitsDiscovery>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ kind: 'unavailable', reason: 'timeout' });
    }, timeoutMs);
  });

  try {
    return await Promise.race([
      requestLimits(options.fetch, url, options.apiKey, controller.signal),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
