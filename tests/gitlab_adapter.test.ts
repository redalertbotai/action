import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { GitLabProviderAdapter } from '../src/adapters/gitlab_adapter.js';
import type { FetchLike, Logger } from '../src/client/api_client.js';
import { ActionError, ActionErrorCode, ThreadReadError } from '../src/domain/errors.js';
import type {
  ExistingThread,
  InlineComment,
  PublishOutcome,
  ReviewPlan,
} from '../src/domain/models.js';
import type { PrRef } from '../src/adapters/git_provider.js';

function fixture(name: string): string {
  return readFileSync(resolve(process.cwd(), 'tests/fixtures/gitlab', name), 'utf8');
}

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

type TestLogger = Logger & {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
};

function makeLogger(): { logger: TestLogger; info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> } {
  const info = vi.fn();
  const warn = vi.fn();
  return { logger: { info, warn }, info, warn };
}

function response(status: number, body: string, headers: Record<string, string> = {}): Response {
  return {
    status,
    headers: new Headers(headers),
    text: () => Promise.resolve(body),
  } as unknown as Response;
}

/** Builds a FetchLike driven by a routing function. */
function routedFetch(
  router: (call: Call) => Response,
  calls: Call[] = [],
): { fetch: FetchLike; calls: Call[] } {
  const fetchImpl: FetchLike = (url, init) => {
    const call = { url, init };
    calls.push(call);
    return Promise.resolve(router(call));
  };
  return { fetch: fetchImpl, calls };
}

const pr: PrRef = { owner: 'group', repo: 'proj', number: 5 };

function makeAdapter(fetchImpl: FetchLike, env: { CI_COMMIT_SHA?: string; CI_MERGE_REQUEST_DIFF_BASE_SHA?: string } = {}): {
  adapter: GitLabProviderAdapter;
  logger: TestLogger;
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
} {
  const harness = makeLogger();
  const adapter = new GitLabProviderAdapter({
    baseUrl: 'https://gitlab.example.com/api/v4',
    token: 'secret-token',
    authHeader: 'PRIVATE-TOKEN',
    fetch: fetchImpl,
    logger: harness.logger,
    env,
  });
  return { adapter, logger: harness.logger, info: harness.info, warn: harness.warn };
}

function planWith(inlineComments: readonly InlineComment[]): ReviewPlan {
  return {
    inlineComments,
    outOfDiffFindings: [],
    toResolve: [],
    retainedThreads: [],
    duplicatesSkipped: [],
    overflowToSummary: [],
    decision: 'COMMENT',
    hasChanges: true,
  };
}

const inlineComment: InlineComment = {
  path: 'src/db.ts',
  line: 42,
  side: 'RIGHT',
  body: '**[HIGH] SQL injection**\n\n<!-- rca-finding: fp-sqli-1 -->',
  fingerprint: 'fp-sqli-1',
};

describe('GitLabProviderAdapter.readThreads', () => {
  it('paginates via X-Next-Page and maps resolved and developerReply', async () => {
    const { fetch } = routedFetch((call) => {
      if (call.url.endsWith('page=1')) {
        return response(200, fixture('discussions-page-1.json'), { 'X-Next-Page': '2' });
      }
      return response(200, fixture('discussions-page-2.json'), { 'X-Next-Page': '' });
    });
    const { adapter } = makeAdapter(fetch);

    const threads = await adapter.readThreads(pr);

    const sqli = threads.find((t) => t.fingerprint === 'fp-sqli-1');
    const nul = threads.find((t) => t.fingerprint === 'fp-null-1');
    expect(threads).toHaveLength(2);
    expect(sqli).toMatchObject({
      resolved: false,
      file: 'src/db.ts',
      line: 42,
      developerReply: 'Acknowledged, will fix.',
    });
    expect(sqli?.threadId).toBe('disc-bot-1');
    expect(sqli?.commentId).toBe(101);
    expect(nul).toMatchObject({ resolved: true, file: 'src/util.ts', line: 7 });
  });

  it('reads the optional ruleId persisted in a newer marker', async () => {
    const body = JSON.stringify([
      {
        id: 'disc-rule',
        resolved: false,
        notes: [
          {
            id: 201,
            resolvable: true,
            resolved: false,
            body: '[HIGH] SQL injection\n<!-- rca-finding: fp-rule ruleId=SEC-SQLI -->',
            position: { new_path: 'src/db.ts', new_line: 42 },
          },
        ],
      },
    ]);
    const { fetch } = routedFetch(() => response(200, body, { 'X-Next-Page': '' }));
    const { adapter } = makeAdapter(fetch);

    const threads = await adapter.readThreads(pr);

    expect(threads).toEqual([
      expect.objectContaining({ fingerprint: 'fp-rule', ruleId: 'SEC-SQLI' }),
    ]);
  });

  it('omits line when the bot note carries multiple finding markers', async () => {
    const body = JSON.stringify([
      {
        id: 'disc-multi',
        resolved: false,
        notes: [
          {
            id: 202,
            resolvable: true,
            resolved: false,
            body: [
              '[HIGH] Two findings',
              '<!-- rca-finding: fp-one ruleId=SEC-SQLI -->',
              '<!-- rca-finding: fp-two ruleId=SEC-XSS -->',
            ].join('\n'),
            position: { new_path: 'src/db.ts', new_line: 42 },
          },
        ],
      },
    ]);
    const { fetch } = routedFetch(() => response(200, body, { 'X-Next-Page': '' }));
    const { adapter } = makeAdapter(fetch);

    const threads = await adapter.readThreads(pr);

    expect(threads.map((thread) => thread.fingerprint)).toEqual(['fp-one', 'fp-two']);
    for (const thread of threads) {
      expect(thread).not.toHaveProperty('line');
    }
  });

  it('encodes owner/repo as a project id', async () => {
    const { fetch, calls } = routedFetch(() => response(200, '[]', { 'X-Next-Page': '' }));
    const { adapter } = makeAdapter(fetch);

    await adapter.readThreads(pr);

    expect(calls[0]?.url).toContain('/projects/group%2Fproj/merge_requests/5/discussions');
  });

  it('stops at the 10-page cap and logs an info line', async () => {
    const { fetch } = routedFetch((call) => {
      const page = Number(/[?&]page=(\d+)/.exec(call.url)?.[1] ?? "1");
      return response(200, '[]', { 'X-Next-Page': page < 50 ? String(page + 1) : '' });
    });
    const { adapter, logger } = makeAdapter(fetch);

    await adapter.readThreads(pr);

    const capLogged = logger.info.mock.calls.some((args) => String(args[0]).includes('page cap reached'));
    expect(capLogged).toBe(true);
  });

  it('returns an empty list when there are no discussions', async () => {
    const { fetch } = routedFetch(() => response(200, '[]', { 'X-Next-Page': '' }));
    const { adapter } = makeAdapter(fetch);

    await expect(adapter.readThreads(pr)).resolves.toEqual([]);
  });

  it.each([
    [401, false],
    [403, false],
    [404, false],
    [500, true],
    [503, true],
  ])('throws ThreadReadError for a %i discussions response (retryable=%s)', async (status, retryable) => {
    const { fetch } = routedFetch(() => response(status, 'token-and-body-secret'));
    const { adapter } = makeAdapter(fetch);

    const error: unknown = await adapter.readThreads(pr).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ThreadReadError);
    expect(error).toMatchObject({ status, retryable });
    expect((error as Error).message).toBe(`Thread read failed (status ${status}).`);
    expect((error as Error).message).not.toContain('secret');
  });

  it('keeps ActionError(VALIDATION) for an invalid discussions payload', async () => {
    const { fetch } = routedFetch(() => response(200, '{"not":"an array"}', { 'X-Next-Page': '' }));
    const { adapter } = makeAdapter(fetch);

    const promise = adapter.readThreads(pr);
    await expect(promise).rejects.toBeInstanceOf(ActionError);
    await expect(promise).rejects.not.toBeInstanceOf(ThreadReadError);
    await expect(promise).rejects.toMatchObject({ code: ActionErrorCode.VALIDATION });
    await expect(promise).rejects.not.toThrow(/not.*array/);
  });
});

describe('GitLabProviderAdapter.publishReview', () => {
  function refsOk(): Response {
    return response(200, fixture('merge-request.json'));
  }

  it('posts a positioned note with urlencoded position fields', async () => {
    const { fetch, calls } = routedFetch((call) => {
      if (call.init.method === 'GET') return refsOk();
      return response(201, '{}');
    });
    const { adapter } = makeAdapter(fetch);

    const outcome: PublishOutcome = await adapter.publishReview(pr, planWith([inlineComment]));

    expect(outcome).toMatchObject({ posted: true, degraded: false });
    const post = calls.find((c) => c.init.method === 'POST');
    expect((post?.init.headers as Record<string, string>)['Content-Type']).toBe(
      'application/x-www-form-urlencoded',
    );
    expect(post?.init.body).toContain('position%5Bbase_sha%5D=');
    expect(post?.init.body).toContain('position%5Bnew_line%5D=42');
  });

  it('falls back to a general note on 400/422 and reports position-rejected', async () => {
    const { fetch } = routedFetch((call) => {
      if (call.init.method === 'GET') return refsOk();
      return response(422, '{"message":"bad position"}');
    });
    const { adapter } = makeAdapter(fetch);

    const outcome = await adapter.publishReview(pr, planWith([inlineComment]));

    expect(outcome).toMatchObject({ posted: true, degraded: true, reason: 'position-rejected' });
  });

  it('disables writes and degrades on 403 without throwing', async () => {
    const { fetch } = routedFetch((call) => {
      if (call.init.method === 'GET') return refsOk();
      return response(403, 'forbidden');
    });
    const { adapter } = makeAdapter(fetch);

    const outcome = await adapter.publishReview(pr, planWith([inlineComment]));

    expect(outcome).toMatchObject({ posted: false, degraded: true, reason: 'forbidden' });
    expect(adapter.canWrite).toBe(false);
  });

  it('treats a missing base_sha as skipped (falls back to summary) without throwing', async () => {
    const { fetch } = routedFetch(() => response(200, '{"diff_refs":null}'));
    const { adapter, logger } = makeAdapter(fetch);

    const outcome = await adapter.publishReview(pr, planWith([inlineComment]));

    expect(outcome).toMatchObject({ posted: true, degraded: true, reason: 'position-rejected' });
    const incompleteLogged = logger.info.mock.calls.some((args) => String(args[0]).includes('diff_refs incomplete'));
    expect(incompleteLogged).toBe(true);
  });

  it('uses base_sha when start_sha is null', async () => {
    const { fetch, calls } = routedFetch((call) => {
      if (call.init.method === 'GET') return refsOk();
      return response(201, '{}');
    });
    const { adapter } = makeAdapter(fetch);

    await adapter.publishReview(pr, planWith([inlineComment]));

    const post = calls.find((c) => c.init.method === 'POST');
    const body = post?.init.body;
    expect(typeof body === 'string' ? body : '').toContain('position%5Bstart_sha%5D=bbbbbbbb');
  });
});

describe('GitLabProviderAdapter diff_refs env fallback', () => {
  it('uses env start/head shas but still skips positioning when base_sha is unavailable', async () => {
    const { fetch, calls } = routedFetch(() => response(500, ''));
    const { adapter, logger } = makeAdapter(fetch, {
      CI_COMMIT_SHA: 'dddddddddddddddddddddddddddddddddddddddd',
      CI_MERGE_REQUEST_DIFF_BASE_SHA: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
    });

    const outcome = await adapter.publishReview(pr, planWith([inlineComment]));

    expect(outcome).toMatchObject({ posted: true, degraded: true, reason: 'position-rejected' });
    const missingLogged = logger.info.mock.calls.some((args) => String(args[0]).includes('missing=base_sha'));
    expect(missingLogged).toBe(true);
    expect(calls.some((c) => c.init.method === 'POST')).toBe(false);
  });
});

describe('GitLabProviderAdapter.resolveThread', () => {
  const thread: ExistingThread = {
    fingerprint: 'fp-sqli-1',
    threadId: 'disc-bot-1',
    resolved: false,
    bodySummary: 'SQL injection',
  };

  it('resolves natively via PUT', async () => {
    const { fetch, calls } = routedFetch(() => response(200, '{}'));
    const { adapter } = makeAdapter(fetch);

    const outcome = await adapter.resolveThread(pr, thread);

    expect(outcome).toBe('resolved');
    expect(calls[0]?.url).toContain('/discussions/disc-bot-1?resolved=true');
    expect(calls[0]?.init.method).toBe('PUT');
  });

  it('leaves the discussion open when native resolve fails (404)', async () => {
    const { fetch, calls } = routedFetch((call) => {
      if (call.init.method === 'PUT') return response(404, '');
      return response(201, '{}');
    });
    const { adapter, warn } = makeAdapter(fetch);

    const outcome = await adapter.resolveThread(pr, thread);

    expect(outcome).toBe('skipped');
    expect(calls.some((c) => c.init.method === 'POST')).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      'Native thread resolution failed (status 404); leaving thread open.',
    );
  });

  it('leaves the discussion open on transient failure (5xx)', async () => {
    const { fetch, calls } = routedFetch(() => response(503, ''));
    const { adapter, warn } = makeAdapter(fetch);

    const outcome = await adapter.resolveThread(pr, thread);

    expect(outcome).toBe('skipped');
    expect(calls.some((c) => c.init.method === 'POST')).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      'Native thread resolution failed (status 503); leaving thread open.',
    );
  });

  it('disables writes and leaves the discussion open on 403', async () => {
    const { fetch, calls } = routedFetch(() => response(403, ''));
    const { adapter, warn } = makeAdapter(fetch);

    const outcome = await adapter.resolveThread(pr, thread);

    expect(outcome).toBe('skipped');
    expect(adapter.canWrite).toBe(false);
    expect(calls.some((c) => c.init.method === 'POST')).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      'Native thread resolution forbidden (status 403); leaving thread open.',
    );
  });

  it('skips when the thread has no threadId', async () => {
    const { fetch } = routedFetch(() => response(200, '{}'));
    const { adapter, warn } = makeAdapter(fetch);
    const { threadId, ...rest } = thread;
    void threadId;
    const orphan: ExistingThread = rest;

    expect(await adapter.resolveThread(pr, orphan)).toBe('skipped');
    expect(warn).toHaveBeenCalledWith(
      'Native thread resolution unavailable (missing discussion id); leaving thread open.',
    );
  });
});

describe('GitLabProviderAdapter.upsertSummary', () => {
  it('updates an existing summary note', async () => {
    const { fetch, calls } = routedFetch((call) => {
      if (call.init.method === 'GET') return response(200, fixture('notes.json'));
      return response(200, '{}');
    });
    const { adapter } = makeAdapter(fetch);

    await adapter.upsertSummary(pr, '### Red Alert Bot summary\n\n<!-- rca-summary -->');

    const put = calls.find((c) => c.init.method === 'PUT');
    expect(put?.url).toContain('/notes/901');
  });

  it('creates a note when no summary exists', async () => {
    const { fetch, calls } = routedFetch((call) => {
      if (call.init.method === 'GET') return response(200, '[{"id":1,"body":"plain"}]');
      return response(201, '{}');
    });
    const { adapter } = makeAdapter(fetch);

    await adapter.upsertSummary(pr, '### Red Alert Bot summary\n\n<!-- rca-summary -->');

    const post = calls.find((c) => c.init.method === 'POST');
    expect(post?.url).toContain('/merge_requests/5/notes');
  });

  it('throws VALIDATION on an unexpected payload without echoing it', async () => {
    const { fetch } = routedFetch(() => response(200, '{"not":"an array"}'));
    const { adapter } = makeAdapter(fetch);

    const promise = adapter.upsertSummary(pr, 'body');
    await expect(promise).rejects.toBeInstanceOf(ActionError);
    await expect(promise).rejects.toMatchObject({ code: ActionErrorCode.VALIDATION });
    await expect(promise).rejects.not.toThrow(/not.*array/);
  });
});
