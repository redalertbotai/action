import { describe, expect, it, vi } from 'vitest';
import { ActionError, ActionErrorCode } from '../src/domain/errors';
import type { AnalysisRequest } from '../src/domain/models';
import {
  ApiClient,
  classifyResponse,
  POLLING_DEADLINE_MS,
  type FetchLike,
  type Logger,
} from '../src/client/api_client';
import type { Clock } from '../src/util/clock';

/** Virtual clock: `sleep` advances time instantly and records each requested delay. */
function makeVirtualClock() {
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

/** Fetch fake that replays queued responses and records every call. */
function makeFetch(responses: Array<Response | Error>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const queue = [...responses];
  const fetch: FetchLike = (url, init) => {
    calls.push({ url, init });
    const next = queue.shift();
    if (next === undefined) {
      return Promise.reject(new Error('unexpected extra fetch call'));
    }
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  };
  return { fetch, calls };
}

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

const silentLogger: Logger = { info: vi.fn(), warn: vi.fn() };

const request: AnalysisRequest = {
  provider: 'GITHUB',
  repoSlug: 'acme/app',
  prNumber: 7,
  commitSha: 'b'.repeat(40),
  filteredDiff: 'diff --git a/x b/x\n',
  language: 'auto',
  relatedContext: [],
  existingThreads: [],
};

function makeClient(
  fetch: FetchLike,
  clock: Clock,
  overrides: { requestId?: string } = {},
) {
  return new ApiClient({
    baseUrl: 'https://api.redalertbot.ai/',
    apiKey: 'test-saas-key',
    fetch,
    clock,
    logger: silentLogger,
    maxDiffChars: 400_000,
    maxContextChars: 100_000,
    ...overrides,
  });
}

async function expectActionError(promise: Promise<unknown>, code: ActionErrorCode): Promise<void> {
  const error = await promise.then(
    () => {
      throw new Error('expected rejection');
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ActionError);
  expect((error as ActionError).code).toBe(code);
}

describe('classifyResponse', () => {
  it.each([
    [400, ActionErrorCode.VALIDATION, false],
    [413, ActionErrorCode.PAYLOAD_TOO_LARGE, false],
    [401, ActionErrorCode.AUTH_FORBIDDEN, false],
    [403, ActionErrorCode.AUTH_FORBIDDEN, false],
    [422, ActionErrorCode.LLM_OVERRIDE_REJECTED, false],
    [429, ActionErrorCode.QUOTA_EXCEEDED, false],
    [502, ActionErrorCode.API_TRANSIENT_EXHAUSTED, true],
    [503, ActionErrorCode.API_TRANSIENT_EXHAUSTED, true],
    [504, ActionErrorCode.API_TRANSIENT_EXHAUSTED, true],
  ])('maps HTTP %i to %s (retryable=%s)', (status, code, retryable) => {
    expect(classifyResponse(status)).toEqual({ code, retryable });
  });
});

describe('ApiClient.analyze', () => {
  it('posts with Bearer auth and a stable X-Request-Id, and returns a completed result', async () => {
    const { clock } = makeVirtualClock();
    const { fetch, calls } = makeFetch([
      json(202, { analysisUuid: 'uuid-1', status: 'QUEUED' }),
      json(200, {
        analysisUuid: 'uuid-1',
        status: 'COMPLETED',
        findings: [
          { fingerprint: 'f1', severity: 'HIGH', title: 't', active: true },
          { fingerprint: 'f2', severity: 'CRITICAL', title: 't', active: false },
        ],
      }),
    ]);
    const client = makeClient(fetch, clock, { requestId: 'req-123' });

    const result = await client.analyze(request);

    expect(result.status).toBe('COMPLETED');
    expect(result.highestSeverity).toBe('HIGH');
    expect(calls[0]?.url).toBe('https://api.redalertbot.ai/v1/analyses/pr');
    expect(calls[0]?.init.method).toBe('POST');
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer test-saas-key');
    expect(headers['X-Request-Id']).toBe('req-123');
    expect(calls[1]?.url).toBe('https://api.redalertbot.ai/v1/analyses/uuid-1');
    expect((calls[1]?.init.headers as Record<string, string>)['X-Request-Id']).toBe('req-123');
  });

  it('appends forceReanalyze=true to the submission URL only when requested', async () => {
    const { clock } = makeVirtualClock();
    const { fetch, calls } = makeFetch([
      json(200, { analysisUuid: 'uuid-force', status: 'COMPLETED', findings: [] }),
    ]);
    const client = makeClient(fetch, clock);

    await client.analyze(request, { forceReanalyze: true });

    expect(calls[0]?.url).toBe('https://api.redalertbot.ai/v1/analyses/pr?forceReanalyze=true');
  });

  it('maps current API items[] and treats only OPEN findings as active', async () => {
    const { clock } = makeVirtualClock();
    const { fetch } = makeFetch([
      json(202, { analysisUuid: 'uuid-items', status: 'QUEUED' }),
      json(200, {
        analysisUuid: 'uuid-items',
        status: 'COMPLETED',
        findings: { critical: 1, high: 1, medium: 0, low: 0, suppressed: 1, acknowledged: 1 },
        resultAvailable: true,
        items: [
          {
            fingerprint: 'open-1',
            severity: 'HIGH',
            filePath: 'src/a.ts',
            startLine: 10,
            endLine: 12,
            ruleId: 'SEC-SQLI',
            title: 'SQL injection',
            description: 'Unsanitized input',
            recommendation: 'Use a prepared statement',
            status: 'OPEN',
          },
          {
            fingerprint: 'suppressed-1',
            severity: 'CRITICAL',
            filePath: 'src/b.ts',
            startLine: 20,
            ruleId: 'SEC-XSS',
            title: 'XSS',
            status: 'SUPPRESSED',
          },
          {
            fingerprint: 'ack-1',
            severity: 'LOW',
            filePath: 'src/c.ts',
            startLine: 30,
            ruleId: 'SEC-OTHER',
            title: 'Acknowledged',
            status: 'ACKNOWLEDGED',
          },
        ],
      }),
    ]);
    const client = makeClient(fetch, clock);

    const result = await client.analyze(request);

    expect(result.findings).toEqual([
      {
        fingerprint: 'open-1',
        severity: 'HIGH',
        title: 'SQL injection',
        active: true,
        file: 'src/a.ts',
        line: 10,
        ruleId: 'SEC-SQLI',
        description: 'Unsanitized input',
        recommendation: 'Use a prepared statement',
      },
      {
        fingerprint: 'suppressed-1',
        severity: 'CRITICAL',
        title: 'XSS',
        active: false,
        file: 'src/b.ts',
        line: 20,
        ruleId: 'SEC-XSS',
      },
      {
        fingerprint: 'ack-1',
        severity: 'LOW',
        title: 'Acknowledged',
        active: false,
        file: 'src/c.ts',
        line: 30,
        ruleId: 'SEC-OTHER',
      },
    ]);
    expect(result.highestSeverity).toBe('HIGH');
  });

  it('extracts the Web blocking policy from policy/top-level fields and blocking counts', async () => {
    const { clock } = makeVirtualClock();
    const { fetch } = makeFetch([
      json(200, {
        analysisUuid: 'uuid-policy',
        status: 'COMPLETED',
        resultAvailable: true,
        items: [],
        policy: { minSeverityToBlock: 'HIGH' },
      }),
    ]);
    const client = makeClient(fetch, clock);
    const withPolicy = await client.analyze(request);
    expect(withPolicy.minSeverityToBlock).toBe('high');
    expect(withPolicy).not.toHaveProperty('blockingFindingsCount');

    const topLevelClock = makeVirtualClock();
    const topLevelFetch = makeFetch([
      json(200, {
        analysisUuid: 'uuid-policy-top',
        status: 'COMPLETED',
        resultAvailable: true,
        items: [],
        minSeverityToBlock: 'MEDIUM',
        blockingFindingsCount: 0,
      }),
    ]);
    const topLevel = await makeClient(topLevelFetch.fetch, topLevelClock.clock).analyze(request);
    expect(topLevel.minSeverityToBlock).toBe('medium');
    expect(topLevel.blockingFindingsCount).toBe(0);

    const countClock = makeVirtualClock();
    const countFetch = makeFetch([
      json(200, {
        analysisUuid: 'uuid-policy-count',
        status: 'COMPLETED',
        resultAvailable: true,
        items: [],
        findings: {
          critical: 0,
          high: 1,
          medium: 0,
          low: 0,
          suppressed: 0,
          acknowledged: 0,
          blocking: 2,
        },
      }),
    ]);
    const withCount = await makeClient(countFetch.fetch, countClock.clock).analyze(request);
    expect(withCount).not.toHaveProperty('minSeverityToBlock');
    expect(withCount.blockingFindingsCount).toBe(2);
  });

  it('rejects a COMPLETED response whose detailed result is no longer available', async () => {
    const { clock } = makeVirtualClock();
    const { fetch } = makeFetch([
      json(202, { analysisUuid: 'uuid-expired', status: 'QUEUED' }),
      json(200, {
        analysisUuid: 'uuid-expired',
        status: 'COMPLETED',
        findings: { critical: 1, high: 0, medium: 0, low: 0, suppressed: 0, acknowledged: 0 },
        resultAvailable: false,
        items: null,
      }),
    ]);
    const client = makeClient(fetch, clock);

    await expectActionError(client.analyze(request), ActionErrorCode.ANALYSIS_RESULT_UNAVAILABLE);
  });

  it('rejects a COMPLETED response that claims a result but omits items[]', async () => {
    const { clock } = makeVirtualClock();
    const { fetch } = makeFetch([
      json(202, { analysisUuid: 'uuid-missing', status: 'QUEUED' }),
      json(200, {
        analysisUuid: 'uuid-missing',
        status: 'COMPLETED',
        resultAvailable: true,
      }),
    ]);
    const client = makeClient(fetch, clock);

    await expectActionError(client.analyze(request), ActionErrorCode.VALIDATION);
  });

  it('generates a UUID v4 request id when none is provided', async () => {
    const { clock } = makeVirtualClock();
    const { fetch, calls } = makeFetch([json(200, { analysisUuid: 'u', status: 'COMPLETED' })]);
    await makeClient(fetch, clock).analyze(request);
    const id = (calls[0]?.init.headers as Record<string, string>)['X-Request-Id'];
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('polls with backoff 2s, 4s, 8s, then caps at 10s', async () => {
    const { clock, sleeps } = makeVirtualClock();
    const running = () => json(200, { analysisUuid: 'u', status: 'PROCESSING' });
    const { fetch } = makeFetch([
      json(202, { analysisUuid: 'u', status: 'QUEUED' }),
      running(),
      running(),
      running(),
      running(),
      json(200, { analysisUuid: 'u', status: 'COMPLETED' }),
    ]);

    await makeClient(fetch, clock).analyze(request);

    expect(sleeps.slice(0, 5)).toEqual([2_000, 4_000, 8_000, 10_000, 10_000]);
  });

  it('does not retry the POST on a 502 response', async () => {
    const { clock } = makeVirtualClock();
    const { fetch, calls } = makeFetch([json(502, {})]);
    await expectActionError(makeClient(fetch, clock).analyze(request), ActionErrorCode.API_TRANSIENT_EXHAUSTED);
    expect(calls).toHaveLength(1);
  });

  it('does not retry the POST on a network error', async () => {
    const { clock } = makeVirtualClock();
    const { fetch, calls } = makeFetch([new Error('ECONNRESET')]);
    await expectActionError(makeClient(fetch, clock).analyze(request), ActionErrorCode.API_TRANSIENT_EXHAUSTED);
    expect(calls).toHaveLength(1);
  });

  it.each([
    [400, ActionErrorCode.VALIDATION],
    [413, ActionErrorCode.PAYLOAD_TOO_LARGE],
    [401, ActionErrorCode.AUTH_FORBIDDEN],
    [403, ActionErrorCode.AUTH_FORBIDDEN],
    [422, ActionErrorCode.LLM_OVERRIDE_REJECTED],
  ])('fails fast on HTTP %i without polling', async (status, code) => {
    const { clock } = makeVirtualClock();
    const { fetch, calls } = makeFetch([json(status, { secret: 'should-not-leak' })]);
    await expectActionError(makeClient(fetch, clock).analyze(request), code);
    expect(calls).toHaveLength(1);
  });

  it('retries transient polling failures up to 2 times then fails', async () => {
    const { clock } = makeVirtualClock();
    const { fetch, calls } = makeFetch([
      json(202, { analysisUuid: 'u', status: 'QUEUED' }),
      json(503, {}),
      new Error('socket hang up'),
      json(504, {}),
    ]);
    await expectActionError(makeClient(fetch, clock).analyze(request), ActionErrorCode.API_TRANSIENT_EXHAUSTED);
    expect(calls).toHaveLength(4);
  });

  it('recovers when a transient polling failure is followed by success', async () => {
    const { clock } = makeVirtualClock();
    const { fetch } = makeFetch([
      json(202, { analysisUuid: 'u', status: 'QUEUED' }),
      json(502, {}),
      json(200, { analysisUuid: 'u', status: 'COMPLETED' }),
    ]);
    const result = await makeClient(fetch, clock).analyze(request);
    expect(result.status).toBe('COMPLETED');
  });

  it('fails with LLM_OVERRIDE_REJECTED when polling reports that terminal status', async () => {
    const { clock } = makeVirtualClock();
    const { fetch } = makeFetch([
      json(202, { analysisUuid: 'u', status: 'QUEUED' }),
      json(200, { analysisUuid: 'u', status: 'LLM_OVERRIDE_REJECTED' }),
    ]);
    await expectActionError(makeClient(fetch, clock).analyze(request), ActionErrorCode.LLM_OVERRIDE_REJECTED);
  });

  it('fails with POLLING_DEADLINE once 305s of virtual time elapse', async () => {
    const { clock, elapsed } = makeVirtualClock();
    const running = () => json(200, { analysisUuid: 'u', status: 'PROCESSING' });
    const responses = [json(202, { analysisUuid: 'u', status: 'QUEUED' }), ...Array.from({ length: 200 }, running)];
    const { fetch } = makeFetch(responses);

    await expectActionError(makeClient(fetch, clock).analyze(request), ActionErrorCode.POLLING_DEADLINE);
    expect(elapsed()).toBe(POLLING_DEADLINE_MS);
  });

  it('rejects oversized payloads before any network call', async () => {
    const { clock } = makeVirtualClock();
    const { fetch, calls } = makeFetch([]);
    const client = makeClient(fetch, clock);
    const oversized: AnalysisRequest = { ...request, filteredDiff: 'x'.repeat(500_000) };
    await expectActionError(client.analyze(oversized), ActionErrorCode.PAYLOAD_BUDGET_EXCEEDED);
    expect(calls).toHaveLength(0);
  });

  it('accepts a configured budget above 500000 and lets the API enforce the runtime ceiling', async () => {
    const { clock } = makeVirtualClock();
    const { fetch, calls } = makeFetch([
      json(202, { analysisUuid: 'u', status: 'QUEUED' }),
      json(200, { analysisUuid: 'u', status: 'COMPLETED', findings: [] }),
    ]);
    const client = new ApiClient({
      baseUrl: 'https://api.redalertbot.ai',
      apiKey: 'k',
      fetch,
      clock,
      logger: silentLogger,
      maxDiffChars: 400_000,
      maxContextChars: 200_000,
    });
    await expect(client.analyze(request)).resolves.toMatchObject({ analysisUuid: 'u' });
    expect(calls).toHaveLength(2);
  });

  it('never logs the raw error body or the API key', async () => {
    const { clock } = makeVirtualClock();
    const info = vi.fn();
    const warn = vi.fn();
    const logger: Logger = { info, warn };
    const { fetch } = makeFetch([json(403, { echoed: 'test-saas-key and diff content' })]);
    const client = new ApiClient({
      baseUrl: 'https://api.redalertbot.ai',
      apiKey: 'test-saas-key',
      fetch,
      clock,
      logger,
      maxDiffChars: 400_000,
      maxContextChars: 100_000,
    });
    await expect(client.analyze(request)).rejects.toThrow(ActionError);
    const logged = [...info.mock.calls, ...warn.mock.calls].flat().join(' ');
    expect(logged).not.toContain('test-saas-key');
    expect(logged).not.toContain('diff content');
  });
});

describe('ApiClient.analyze — rate limit and 503 resilience', () => {
  const completed = (uuid = 'u') =>
    json(200, { analysisUuid: uuid, status: 'COMPLETED', findings: [] });
  const tenantLimit = {
    code: 'TENANT_RATE_LIMIT_EXCEEDED_EXCEPTION',
    retryAfterSeconds: 4,
    traceId: 'trace-abc',
    message: 'raw body secret',
  };

  it('retries a 429 tenant rate limit using max(Retry-After, retryAfterSeconds) plus jitter', async () => {
    const { clock, sleeps } = makeVirtualClock();
    const warn = vi.fn();
    const logger: Logger = { info: vi.fn(), warn };
    const { fetch, calls } = makeFetch([
      json(429, tenantLimit, { 'Retry-After': '6' }),
      completed('u-rate'),
    ]);
    const client = new ApiClient({
      baseUrl: 'https://api.redalertbot.ai',
      apiKey: 'test-saas-key',
      fetch,
      clock,
      logger,
      requestId: 'req-rate',
      maxDiffChars: 400_000,
      maxContextChars: 100_000,
    });

    const result = await client.analyze(request);

    expect(result.status).toBe('COMPLETED');
    expect(calls).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(6_250);
    expect(sleeps[0]).toBeLessThanOrEqual(7_000);
    expect((calls[1]?.init.headers as Record<string, string>)['X-Request-Id']).toBe('req-rate');
    const logged = warn.mock.calls.flat().join(' ');
    expect(logged).toContain('retrying analysis submission');
    expect(logged).toContain('attempt 2/4');
    expect(logged).toContain('status=429');
    expect(logged).toContain('code=TENANT_RATE_LIMIT_EXCEEDED_EXCEPTION');
    expect(logged).toContain('traceId=trace-abc');
    expect(logged).not.toContain('test-saas-key');
    expect(logged).not.toContain('raw body secret');
  });

  it.each([
    [
      'body retryAfterSeconds',
      { body: { code: 'TENANT_RATE_LIMIT_EXCEEDED_EXCEPTION', retryAfterSeconds: 4 }, headers: {} },
      4_000,
    ],
    [
      'Retry-After header',
      { body: { code: 'TENANT_RATE_LIMIT_EXCEEDED_EXCEPTION' }, headers: { 'Retry-After': '5' } },
      5_000,
    ],
    ['generic 429 fallback', { body: {}, headers: {} }, 1_000],
  ])('retries a transient 429 from %s and succeeds', async (_label, fixture, baseMs) => {
    const { clock, sleeps } = makeVirtualClock();
    const { fetch, calls } = makeFetch([
      json(429, fixture.body, fixture.headers),
      completed('u-retry'),
    ]);

    const result = await makeClient(fetch, clock).analyze(request);

    expect(result.status).toBe('COMPLETED');
    expect(calls).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(baseMs + 250);
    expect(sleeps[0]).toBeLessThanOrEqual(baseMs + 1_000);
  });

  it('fails immediately without retry when 429 reports PR_ANALYSIS_QUOTA_EXCEEDED_EXCEPTION', async () => {
    const { clock, sleeps } = makeVirtualClock();
    const warn = vi.fn();
    const { fetch, calls } = makeFetch([
      json(
        429,
        {
          code: 'PR_ANALYSIS_QUOTA_EXCEEDED_EXCEPTION',
          retryAfterSeconds: 1,
          message: 'raw quota body secret',
        },
        { 'Retry-After': '1' },
      ),
    ]);
    const client = new ApiClient({
      baseUrl: 'https://api.redalertbot.ai',
      apiKey: 'test-saas-key',
      fetch,
      clock,
      logger: { info: vi.fn(), warn },
      maxDiffChars: 400_000,
      maxContextChars: 100_000,
    });

    const error = await client.analyze(request).then(
      () => {
        throw new Error('expected rejection');
      },
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(ActionError);
    expect((error as ActionError).code).toBe(ActionErrorCode.QUOTA_EXCEEDED);
    expect((error as ActionError).message.toLowerCase()).toContain('workspace analysis quota');
    expect((error as ActionError).message).not.toContain('raw quota body secret');
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['PR_ANALYSIS_QUEUE_FULL_EXCEPTION', { 'Retry-After': '3' }, 3_000],
    ['ANALYSIS_INGEST_PAUSED_EXCEPTION', {}, 2_000],
  ])('retries a 503 %s and succeeds', async (code, headers, baseMs) => {
    const { clock, sleeps } = makeVirtualClock();
    const { fetch, calls } = makeFetch([json(503, { code }, headers), completed('u-503')]);

    const result = await makeClient(fetch, clock).analyze(request);

    expect(result.status).toBe('COMPLETED');
    expect(calls).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(baseMs + 250);
    expect(sleeps[0]).toBeLessThanOrEqual(baseMs + 1_000);
  });

  it.each([
    [
      429,
      { code: 'TENANT_RATE_LIMIT_EXCEEDED_EXCEPTION', retryAfterSeconds: 121 },
      {},
    ],
    [503, { code: 'PR_ANALYSIS_QUEUE_FULL_EXCEPTION' }, { 'Retry-After': '121' }],
  ])(
    'fails fast without sleeping when HTTP %i asks for a wait above the 120s ceiling',
    async (status, body, headers) => {
      const { clock, sleeps } = makeVirtualClock();
      const { fetch, calls } = makeFetch([json(status, body, headers)]);

      const error = await makeClient(fetch, clock).analyze(request).then(
        () => {
          throw new Error('expected rejection');
        },
        (e: unknown) => e,
      );

      expect(error).toBeInstanceOf(ActionError);
      expect((error as ActionError).code).toBe(ActionErrorCode.API_TRANSIENT_EXHAUSTED);
      expect((error as ActionError).message).toContain('121s');
      expect(calls).toHaveLength(1);
      expect(sleeps).toEqual([]);
    },
  );

  it('bounds POST rate-limit retries to four attempts', async () => {
    const { clock, sleeps } = makeVirtualClock();
    const body = { code: 'TENANT_RATE_LIMIT_EXCEEDED_EXCEPTION', retryAfterSeconds: 1 };
    const { fetch, calls } = makeFetch([
      json(429, body),
      json(429, body),
      json(429, body),
      json(429, body),
    ]);

    await expectActionError(
      makeClient(fetch, clock).analyze(request),
      ActionErrorCode.API_TRANSIENT_EXHAUSTED,
    );
    expect(calls).toHaveLength(4);
    expect(sleeps).toHaveLength(3);
  });

  it('aborts when the cumulative retry wait would exceed 180s', async () => {
    const { clock, sleeps } = makeVirtualClock();
    const body = { code: 'TENANT_RATE_LIMIT_EXCEEDED_EXCEPTION', retryAfterSeconds: 100 };
    const { fetch, calls } = makeFetch([json(429, body), json(429, body)]);

    await expectActionError(
      makeClient(fetch, clock).analyze(request),
      ActionErrorCode.API_TRANSIENT_EXHAUSTED,
    );
    expect(calls).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(100_250);
    expect(sleeps[0]).toBeLessThanOrEqual(101_000);
  });

  it('retries polling 429 rate limits with Retry-After and succeeds', async () => {
    const { clock, sleeps } = makeVirtualClock();
    const { fetch, calls } = makeFetch([
      json(202, { analysisUuid: 'u-poll', status: 'QUEUED' }),
      json(
        429,
        { code: 'TENANT_RATE_LIMIT_EXCEEDED_EXCEPTION', retryAfterSeconds: 3 },
        { 'Retry-After': '4' },
      ),
      json(200, { analysisUuid: 'u-poll', status: 'COMPLETED', findings: [] }),
    ]);

    const result = await makeClient(fetch, clock).analyze(request);

    expect(result.status).toBe('COMPLETED');
    expect(calls).toHaveLength(3);
    expect(sleeps[0]).toBe(2_000);
    expect(sleeps[1]).toBeGreaterThanOrEqual(4_250);
    expect(sleeps[1]).toBeLessThanOrEqual(5_000);
  });

  it('fails immediately on a polling 429 quota response without retrying', async () => {
    const { clock, sleeps } = makeVirtualClock();
    const { fetch, calls } = makeFetch([
      json(202, { analysisUuid: 'u-quota', status: 'QUEUED' }),
      json(429, { code: 'PR_ANALYSIS_QUOTA_EXCEEDED_EXCEPTION' }),
    ]);

    await expectActionError(
      makeClient(fetch, clock).analyze(request),
      ActionErrorCode.QUOTA_EXCEEDED,
    );
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([2_000]);
  });

  it('retries polling 503 with Retry-After and succeeds', async () => {
    const { clock, sleeps } = makeVirtualClock();
    const { fetch, calls } = makeFetch([
      json(202, { analysisUuid: 'u-503', status: 'QUEUED' }),
      json(503, { code: 'PR_ANALYSIS_QUEUE_FULL_EXCEPTION' }, { 'Retry-After': '4' }),
      json(200, { analysisUuid: 'u-503', status: 'COMPLETED', findings: [] }),
    ]);

    const result = await makeClient(fetch, clock).analyze(request);

    expect(result.status).toBe('COMPLETED');
    expect(calls).toHaveLength(3);
    expect(sleeps[1]).toBeGreaterThanOrEqual(4_250);
    expect(sleeps[1]).toBeLessThanOrEqual(5_000);
  });

  it('fails fast when polling receives a 503 Retry-After above the ceiling', async () => {
    const { clock, sleeps } = makeVirtualClock();
    const { fetch, calls } = makeFetch([
      json(202, { analysisUuid: 'u-long', status: 'QUEUED' }),
      json(503, { code: 'ANALYSIS_INGEST_PAUSED_EXCEPTION' }, { 'Retry-After': '121' }),
    ]);

    await expectActionError(
      makeClient(fetch, clock).analyze(request),
      ActionErrorCode.API_TRANSIENT_EXHAUSTED,
    );
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([2_000]);
  });
});

/** Runs an analysis against a fixed terminal body and returns the rejection reason. */
async function analyzeTerminal(body: Record<string, unknown>): Promise<unknown> {
  const { clock } = makeVirtualClock();
  const { fetch } = makeFetch([json(200, { analysisUuid: 'uuid-t', status: 'COMPLETED', ...body })]);
  return makeClient(fetch, clock).analyze(request).then(
    (value) => value,
    (error: unknown) => error,
  );
}

/** Captures every log line produced while running one analysis fixture. */
async function loggedFor(body: Record<string, unknown>): Promise<string> {
  const info = vi.fn();
  const warn = vi.fn();
  const { clock } = makeVirtualClock();
  const { fetch } = makeFetch([json(200, { analysisUuid: 'uuid-log', status: 'COMPLETED', ...body })]);
  const client = new ApiClient({
    baseUrl: 'https://api.redalertbot.ai',
    apiKey: 'test-saas-key',
    fetch,
    clock,
    logger: { info, warn },
    maxDiffChars: 400_000,
    maxContextChars: 100_000,
  });
  await client.analyze(request).catch(() => undefined);
  return [...info.mock.calls, ...warn.mock.calls].flat().join(' ');
}

describe('ApiClient.analyze: impact', () => {
  it('maps a non-empty items[].impact into Finding.impact', async () => {
    const result = await analyzeTerminal({
      resultAvailable: true,
      items: [
        {
          fingerprint: 'f-impact',
          severity: 'HIGH',
          title: 't',
          status: 'OPEN',
          impact: '  Data exfiltration risk  ',
        },
      ],
    });
    expect(result).toMatchObject({ findings: [{ fingerprint: 'f-impact', impact: '  Data exfiltration risk  ' }] });
  });

  it.each([
    ['absent', {}],
    ['null', { impact: null }],
    ['empty', { impact: '' }],
    ['whitespace', { impact: '   ' }],
  ])('omits the impact property when %s (legacy shape preserved)', async (_label, extra) => {
    const result = await analyzeTerminal({
      resultAvailable: true,
      items: [{ fingerprint: 'f-legacy', severity: 'LOW', title: 't', status: 'OPEN', ...extra }],
    });
    const finding = result && typeof result === 'object' ? (result as { findings?: unknown[] }).findings?.[0] : undefined;
    expect(finding).toEqual({
      fingerprint: 'f-legacy',
      severity: 'LOW',
      title: 't',
      active: true,
    });
    expect(finding).not.toHaveProperty('impact');
  });
});

describe('ApiClient.analyze: analysisCoverage', () => {
  it('parses a complete coverage block into result.coverage', async () => {
    const result = await analyzeTerminal({
      resultAvailable: true,
      items: [],
      analysisCoverage: {
        knowledge: {
          enabled: true,
          degraded: false,
          queries: 3,
          chunks: 12,
          surfaceCategories: ['auth', 'http'],
          checklists: { contexts: 2, stackItems: 5, stackIds: ['spring', 'react'] },
        },
        sca: {
          status: 'ok',
          manifests: 2,
          dependenciesExtracted: 40,
          dependenciesQueried: 38,
          advisoryDbIngestedAt: '2026-01-01T00:00:00Z'.slice(0, 20),
          coveredEcosystems: ['npm'],
          observedEcosystems: ['npm'],
          uncoveredEcosystems: [],
        },
        diagnostics: { candidatesParsed: 10, candidatesDropped: 1, lineRangesAdjusted: 2 },
      },
    });
    expect(result).toMatchObject({
      coverage: {
        knowledge: {
          enabled: true,
          degraded: false,
          queries: 3,
          chunks: 12,
          surfaceCategories: ['auth', 'http'],
        },
        sca: { status: 'ok', manifests: 2, dependenciesExtracted: 40, dependenciesQueried: 38 },
        diagnostics: { candidatesParsed: 10, candidatesDropped: 1, lineRangesAdjusted: 2 },
      },
    });
  });

  it.each([['absent', {}], ['null', { analysisCoverage: null }]])(
    'omits coverage and emits no warning when %s (legacy response)',
    async (_label, extra) => {
      const result = await analyzeTerminal({ resultAvailable: true, items: [], ...extra });
      expect(result).not.toHaveProperty('coverage');
      const logged = await loggedFor({ resultAvailable: true, items: [], ...extra });
      expect(logged).not.toContain('analysis coverage ignored');
    },
  );

  it('ignores a malformed coverage block with a safe warning without failing the analysis', async () => {
    const result = await analyzeTerminal({
      resultAvailable: true,
      items: [],
      analysisCoverage: 'not-an-object-leak',
    });
    expect(result).toMatchObject({ findings: [] });
    expect(result).not.toHaveProperty('coverage');
    const logged = await loggedFor({
      resultAvailable: true,
      items: [],
      analysisCoverage: 'not-an-object-leak',
    });
    expect(logged).toContain('analysis coverage ignored: malformed block');
    expect(logged).not.toContain('not-an-object-leak');
  });
});

describe('ApiClient.analyze: terminal errorCode', () => {
  it.each([
    ['MCP_RESPONSE_TRUNCATED', ActionErrorCode.ANALYSIS_RESPONSE_TRUNCATED],
    ['MCP_TIMEOUT', ActionErrorCode.ANALYSIS_FAILED],
    ['JOB_TIMEOUT', ActionErrorCode.ANALYSIS_FAILED],
    ['MCP_UNAVAILABLE', ActionErrorCode.ANALYSIS_FAILED],
    ['MCP_INVALID_RESPONSE', ActionErrorCode.ANALYSIS_FAILED],
    ['MCP_REJECTED', ActionErrorCode.ANALYSIS_FAILED],
    ['JOB_LOST', ActionErrorCode.ANALYSIS_FAILED],
    ['JOB_INTERRUPTED', ActionErrorCode.ANALYSIS_FAILED],
    ['INTERNAL_ERROR', ActionErrorCode.ANALYSIS_FAILED],
  ])('maps FAILED + %s to %s without echoing the API message', async (errorCode, code) => {
    const leaked = 'raw-api-message test-saas-key body-content';
    const result = await analyzeTerminal({ status: 'FAILED', errorCode, message: leaked, items: [] });
    expect(result).toBeInstanceOf(ActionError);
    const error = result as ActionError;
    expect(error.code).toBe(code);
    expect(error.message).not.toContain('raw-api-message');
    expect(error.message).not.toContain('test-saas-key');
    expect(error.message).not.toContain('body-content');

    const logged = await loggedFor({ status: 'FAILED', errorCode, message: leaked, items: [] });
    expect(logged).not.toContain('raw-api-message');
    expect(logged).not.toContain('body-content');
    expect(logged).not.toContain('test-saas-key');
  });

  it('uses the fixed truncation message for MCP_RESPONSE_TRUNCATED', async () => {
    const result = await analyzeTerminal({ status: 'FAILED', errorCode: 'MCP_RESPONSE_TRUNCATED' });
    expect((result as ActionError).message).toBe(
      'Analysis response was truncated. Reduce the diff/context scope and try again.',
    );
  });

  it.each([
    ['unknown', { status: 'FAILED', errorCode: 'SOMETHING_NEW' }],
    ['absent', { status: 'FAILED' }],
    ['null', { status: 'FAILED', errorCode: null }],
  ])('returns the result without throwing for a %s errorCode', async (_label, body) => {
    const result = await analyzeTerminal({ ...body, resultAvailable: true, items: [] });
    expect(result).not.toBeInstanceOf(ActionError);
    expect(result).toMatchObject({ status: 'FAILED', findings: [] });
  });

  it('preserves LLM_OVERRIDE_REJECTED even when an errorCode is present', async () => {
    const result = await analyzeTerminal({
      status: 'LLM_OVERRIDE_REJECTED',
      errorCode: 'MCP_RESPONSE_TRUNCATED',
    });
    expect((result as ActionError).code).toBe(ActionErrorCode.LLM_OVERRIDE_REJECTED);
  });

  it('leaves COMPLETED unchanged when no coverage/errorCode is present', async () => {
    const result = await analyzeTerminal({ resultAvailable: true, items: [] });
    expect(result).toEqual({
      analysisUuid: 'uuid-t',
      status: 'COMPLETED',
      findings: [],
      highestSeverity: 'NONE',
    });
  });
});

