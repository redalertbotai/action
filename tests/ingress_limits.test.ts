import { describe, expect, it, vi } from 'vitest';
import {
  fetchIngressLimits,
  parseIngressLimits,
  INGRESS_LIMITS_PATH,
} from '../src/client/ingress_limits';
import {
  effectiveContextBudgetChars,
  PAYLOAD_ENVELOPE_SAFETY_MARGIN_CHARS,
  resolveIngressLimits,
  type ConfiguredIngressLimits,
  type IngressLimits,
} from '../src/domain/ingress_limits';
import type { FetchLike } from '../src/client/api_client';
import type { Clock } from '../src/util/clock';

function makeVirtualClock(): {
  clock: Clock;
  sleeps: number[];
  elapsed: () => number;
} {
  let time = 0;
  const sleeps: number[] = [];
  const clock: Clock = {
    now: () => time,
    sleep: (ms: number) => {
      sleeps.push(ms);
      time += ms;
      return Promise.resolve();
    },
  };
  return { clock, sleeps, elapsed: () => time };
}

const SERVER_LIMITS: IngressLimits = {
  maxDiffChars: 200_000,
  maxPayloadChars: 650_000,
  maxRelatedContextItems: 30,
  maxRelatedContextChars: 60_000,
};

const CONFIGURED: ConfiguredIngressLimits = {
  maxDiffChars: 200_000,
  maxContextChars: 100_000,
  maxContextItems: 100,
};

function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('parseIngressLimits', () => {
  it('accepts the documented response shape', () => {
    expect(parseIngressLimits(SERVER_LIMITS)).toEqual(SERVER_LIMITS);
  });

  it.each([
    [null],
    [[]],
    [{}],
    [{ ...SERVER_LIMITS, maxDiffChars: '200000' }],
    [{ ...SERVER_LIMITS, maxPayloadChars: -1 }],
    [{ ...SERVER_LIMITS, maxRelatedContextItems: 1.5 }],
    [{ ...SERVER_LIMITS, maxRelatedContextChars: Number.NaN }],
  ])('rejects malformed payload %j', (payload) => {
    expect(parseIngressLimits(payload)).toBeNull();
  });
});

describe('resolveIngressLimits', () => {
  it('uses configured limits when discovery is unavailable', () => {
    expect(resolveIngressLimits(CONFIGURED)).toEqual(CONFIGURED);
  });

  it('keeps configured values when the server limits are larger', () => {
    const effective = resolveIngressLimits(CONFIGURED, {
      maxDiffChars: 300_000,
      maxPayloadChars: 900_000,
      maxRelatedContextItems: 120,
      maxRelatedContextChars: 150_000,
    });
    expect(effective).toEqual(CONFIGURED);
  });

  it('applies raised backoffice related-context limits up to the configured ceiling', () => {
    const effective = resolveIngressLimits(CONFIGURED, {
      ...SERVER_LIMITS,
      maxRelatedContextItems: 45,
      maxRelatedContextChars: 100_000,
    });
    expect(effective.maxContextItems).toBe(45);
    expect(effective.maxContextChars).toBe(100_000);
  });

  it('clamps to smaller server limits', () => {
    const effective = resolveIngressLimits(CONFIGURED, {
      maxDiffChars: 120_000,
      maxPayloadChars: 650_000,
      maxRelatedContextItems: 12,
      maxRelatedContextChars: 20_000,
    });
    expect(effective).toEqual({
      maxDiffChars: 120_000,
      maxContextChars: 20_000,
      maxContextItems: 12,
    });
  });

  it('reserves envelope margin inside maxPayloadChars', () => {
    const effective = resolveIngressLimits(CONFIGURED, {
      maxDiffChars: 200_000,
      maxPayloadChars: 100_000,
      maxRelatedContextItems: 30,
      maxRelatedContextChars: 60_000,
    });
    expect(effective.maxDiffChars + effective.maxContextChars).toBeLessThanOrEqual(
      100_000 - PAYLOAD_ENVELOPE_SAFETY_MARGIN_CHARS,
    );
    expect(effective.maxDiffChars).toBeGreaterThan(0);
  });

  it('also clamps a configured maxTotalChars to the effective combined ceiling', () => {
    const effective = resolveIngressLimits(
      { ...CONFIGURED, maxTotalChars: 500_000 },
      { ...SERVER_LIMITS, maxDiffChars: 100_000, maxRelatedContextChars: 20_000 },
    );
    expect(effective.maxTotalChars).toBe(120_000);
  });
});

describe('effectiveContextBudgetChars', () => {
  it('returns maxContextChars when there is no combined cap', () => {
    expect(effectiveContextBudgetChars(100_000, undefined, 250_000)).toBe(100_000);
  });

  it('applies the combined cap reduced by the filtered diff size', () => {
    expect(effectiveContextBudgetChars(100_000, 150_000, 40_000)).toBe(100_000);
    expect(effectiveContextBudgetChars(100_000, 150_000, 100_000)).toBe(50_000);
  });

  it('clamps to 0 when the diff already exceeds the combined cap', () => {
    expect(effectiveContextBudgetChars(100_000, 120_000, 150_000)).toBe(0);
  });

  it('preserves maxContextChars when it is the smaller bound', () => {
    expect(effectiveContextBudgetChars(20_000, 500_000, 10_000)).toBe(20_000);
  });
});

describe('fetchIngressLimits', () => {
  it('sends a Bearer GET without following redirects and parses the limits', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetch: FetchLike = (url, init) => {
      calls.push({ url, init });
      return Promise.resolve(json(200, SERVER_LIMITS));
    };

    const result = await fetchIngressLimits({
      baseUrl: 'https://api.example.com/',
      apiKey: 'saas-key-SECRET',
      fetch,
    });

    expect(result).toEqual({ kind: 'ok', limits: SERVER_LIMITS });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`https://api.example.com${INGRESS_LIMITS_PATH}`);
    expect(calls[0]?.init.method).toBe('GET');
    expect(calls[0]?.init.redirect).toBe('manual');
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer saas-key-SECRET');
    expect(headers.Accept).toBe('application/json');
  });

  it('returns unavailable on 404 without throwing', async () => {
    const result = await fetchIngressLimits({
      baseUrl: 'https://api.example.com',
      apiKey: 'key',
      fetch: () => Promise.resolve(new Response('', { status: 404 })),
    });
    expect(result).toEqual({ kind: 'unavailable', reason: 'HTTP 404' });
  });

  it('returns unavailable on a 5xx response after bounded retries', async () => {
    const { clock, sleeps } = makeVirtualClock();
    let calls = 0;
    const result = await fetchIngressLimits({
      baseUrl: 'https://api.example.com',
      apiKey: 'key',
      clock,
      fetch: () => {
        calls += 1;
        return Promise.resolve(new Response('boom', { status: 503 }));
      },
    });
    expect(result).toEqual({ kind: 'unavailable', reason: 'HTTP 503' });
    expect(calls).toBe(4);
    expect(sleeps).toHaveLength(3);
  });

  it('retries a transient 429 using max(Retry-After, retryAfterSeconds) and returns the limits', async () => {
    const { clock, sleeps } = makeVirtualClock();
    const warn = vi.fn();
    let calls = 0;
    const result = await fetchIngressLimits({
      baseUrl: 'https://api.example.com',
      apiKey: 'saas-key-SECRET',
      clock,
      logger: { info: vi.fn(), warn },
      fetch: () => {
        calls += 1;
        if (calls === 1) {
          return Promise.resolve(
            json(
              429,
              {
                code: 'TENANT_RATE_LIMIT_EXCEEDED_EXCEPTION',
                retryAfterSeconds: 2,
                traceId: 'trace-ing',
                message: 'raw body secret',
              },
              { 'Retry-After': '3' },
            ),
          );
        }
        return Promise.resolve(json(200, SERVER_LIMITS));
      },
    });

    expect(result).toEqual({ kind: 'ok', limits: SERVER_LIMITS });
    expect(calls).toBe(2);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(3_250);
    expect(sleeps[0]).toBeLessThanOrEqual(4_000);
    const logged = warn.mock.calls.flat().join(' ');
    expect(logged).toContain('retrying ingress limits discovery');
    expect(logged).toContain('attempt 2/4');
    expect(logged).toContain('traceId=trace-ing');
    expect(logged).not.toContain('saas-key-SECRET');
    expect(logged).not.toContain('raw body secret');
  });

  it('reports quota_exceeded on a 429 quota response without retrying', async () => {
    const { clock, sleeps } = makeVirtualClock();
    let calls = 0;
    const result = await fetchIngressLimits({
      baseUrl: 'https://api.example.com',
      apiKey: 'key',
      clock,
      fetch: () => {
        calls += 1;
        return Promise.resolve(json(429, { code: 'PR_ANALYSIS_QUOTA_EXCEEDED_EXCEPTION' }));
      },
    });

    expect(result).toEqual({ kind: 'quota_exceeded' });
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it('retries a 503 with Retry-After and returns the limits', async () => {
    const { clock, sleeps } = makeVirtualClock();
    let calls = 0;
    const result = await fetchIngressLimits({
      baseUrl: 'https://api.example.com',
      apiKey: 'key',
      clock,
      fetch: () => {
        calls += 1;
        if (calls === 1) {
          return Promise.resolve(
            json(
              503,
              { code: 'PR_ANALYSIS_QUEUE_FULL_EXCEPTION' },
              { 'Retry-After': '4' },
            ),
          );
        }
        return Promise.resolve(json(200, SERVER_LIMITS));
      },
    });

    expect(result).toEqual({ kind: 'ok', limits: SERVER_LIMITS });
    expect(calls).toBe(2);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(4_250);
    expect(sleeps[0]).toBeLessThanOrEqual(5_000);
  });

  it('fails fast without sleeping when Retry-After exceeds the 120s ceiling', async () => {
    const { clock, sleeps } = makeVirtualClock();
    let calls = 0;
    const result = await fetchIngressLimits({
      baseUrl: 'https://api.example.com',
      apiKey: 'key',
      clock,
      fetch: () => {
        calls += 1;
        return Promise.resolve(
          json(
            503,
            { code: 'ANALYSIS_INGEST_PAUSED_EXCEPTION' },
            { 'Retry-After': '121' },
          ),
        );
      },
    });

    expect(result).toEqual({ kind: 'unavailable', reason: 'HTTP 503' });
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it('returns unavailable on a redirect instead of following it', async () => {
    const result = await fetchIngressLimits({
      baseUrl: 'https://api.example.com',
      apiKey: 'key',
      fetch: () => Promise.resolve(new Response('', { status: 302, headers: { Location: 'http://insecure' } })),
    });
    expect(result.kind).toBe('unavailable');
    expect(result.kind === 'unavailable' ? result.reason : '').toContain('redirect');
  });

  it('returns unavailable on network errors', async () => {
    const result = await fetchIngressLimits({
      baseUrl: 'https://api.example.com',
      apiKey: 'key',
      fetch: () => Promise.reject(new Error('offline')),
    });
    expect(result).toEqual({ kind: 'unavailable', reason: 'network error' });
  });

  it('returns unavailable on an invalid JSON body', async () => {
    const result = await fetchIngressLimits({
      baseUrl: 'https://api.example.com',
      apiKey: 'key',
      fetch: () => Promise.resolve(new Response('not-json', { status: 200 })),
    });
    expect(result).toEqual({ kind: 'unavailable', reason: 'invalid response' });
  });

  it('aborts and returns unavailable after the timeout', async () => {
    const fetch = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>(() => {
          void init;
        }),
    ) as unknown as FetchLike;
    const result = await fetchIngressLimits({
      baseUrl: 'https://api.example.com',
      apiKey: 'key',
      fetch,
      timeoutMs: 10,
    });
    expect(result).toEqual({ kind: 'unavailable', reason: 'timeout' });
  });
});
