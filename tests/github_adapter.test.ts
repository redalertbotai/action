import { describe, expect, it, vi, type Mock, type MockInstance } from 'vitest';
import type { Logger } from '../src/client/api_client';
import {
  GitHubProviderAdapter,
  type GitHubClient,
} from '../src/adapters/github_adapter';
import type { PrRef } from '../src/adapters/git_provider';
import { ThreadReadError } from '../src/domain/errors';
import type { ExistingThread, ReviewPlan } from '../src/domain/models';

const PR: PrRef = { owner: 'acme', repo: 'app', number: 7 };
const BOT_LOGIN = 'red-alert-bot[bot]';

const BOT_BODY = '**High** SQL injection\n<!-- rca-finding: fp-abc123 -->';
const SUMMARY_BODY = 'Summary\n<!-- rca-summary -->';

/** Untyped spy that records arbitrary call arguments for assertion. */
type AnyMock = Mock<(...args: unknown[]) => Promise<unknown>>;

interface ClientMocks {
  readonly client: GitHubClient;
  readonly createReview: AnyMock;
  readonly dismissReview: AnyMock;
  readonly updateReview: AnyMock;
  readonly createReviewComment: AnyMock;
  readonly createReply: AnyMock;
  readonly createComment: AnyMock;
  readonly updateComment: AnyMock;
  readonly graphql: AnyMock;
  readonly paginate: AnyMock;
}

function makeClient(): ClientMocks {
  const createReview = vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue({});
  const dismissReview = vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue({});
  const updateReview = vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue({});
  const createReviewComment = vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue({});
  const createReply = vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue({});
  const createComment = vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue({});
  const updateComment = vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue({});
  const graphql = vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue({});
  const paginate = vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue([]);
  const client: GitHubClient = {
    rest: {
      pulls: { createReview, dismissReview, updateReview, createReviewComment, createReplyForReviewComment: createReply },
      issues: { createComment, updateComment },
    },
    graphql: graphql as unknown as GitHubClient['graphql'],
    paginate: paginate as unknown as GitHubClient['paginate'],
  };
  return { client, createReview, dismissReview, updateReview, createReviewComment, createReply, createComment, updateComment, graphql, paginate };
}

/** Captures the spies and the logger, so assertions never read a method off the interface object. */
interface LoggerHarness {
  readonly logger: Logger;
  readonly info: MockInstance<(message: string) => void>;
  readonly warn: MockInstance<(message: string) => void>;
}

function makeLogger(): LoggerHarness {
  const info = vi.fn<(message: string) => void>();
  const warn = vi.fn<(message: string) => void>();
  return { logger: { info, warn }, info, warn };
}

function graphqlPage(
  nodes: readonly unknown[],
  hasNextPage = false,
  endCursor: string | null = null,
): unknown {
  return {
    repository: {
      pullRequest: { reviewThreads: { pageInfo: { hasNextPage, endCursor }, nodes } },
    },
  };
}

function emptyPlan(overrides: Partial<ReviewPlan> = {}): ReviewPlan {
  return {
    inlineComments: [],
    outOfDiffFindings: [],
    toResolve: [],
    retainedThreads: [],
    duplicatesSkipped: [],
    overflowToSummary: [],
    decision: 'COMMENT',
    hasChanges: true,
    ...overrides,
  };
}

const SAMPLE_PLAN = emptyPlan({
  inlineComments: [
    { path: 'src/a.ts', line: 10, side: 'RIGHT', body: BOT_BODY, fingerprint: 'fp-abc123' },
  ],
  decision: 'REQUEST_CHANGES',
});

describe('GitHubProviderAdapter.readThreads (GraphQL)', () => {
  it('maps a bot thread to ExistingThread with thread id, file, line and last human reply', async () => {
    const m = makeClient();
    m.graphql.mockResolvedValueOnce(
      graphqlPage([
        {
          id: 'T1',
          isResolved: false,
          path: 'src/a.ts',
          line: 10,
          originalLine: 10,
          comments: {
            nodes: [
              { databaseId: 501, body: BOT_BODY, author: { login: BOT_LOGIN } },
              { databaseId: 502, body: 'False positive, sanitized input', author: { login: 'dev' } },
            ],
          },
        },
      ]),
    );
    const adapter = new GitHubProviderAdapter({
      client: m.client,
      logger: makeLogger().logger,
      botLogin: BOT_LOGIN,
    });

    const threads = await adapter.readThreads(PR);

    expect(threads).toEqual([
      {
        fingerprint: 'fp-abc123',
        threadId: 'T1',
        commentId: 501,
        file: 'src/a.ts',
        line: 10,
        resolved: false,
        bodySummary: '**High** SQL injection',
        developerReply: 'False positive, sanitized input',
      },
    ]);
  });

  it('reads the optional ruleId persisted in a newer marker', async () => {
    const m = makeClient();
    m.graphql.mockResolvedValueOnce(
      graphqlPage([
        {
          id: 'T-rule',
          isResolved: false,
          path: 'src/a.ts',
          line: 10,
          originalLine: 10,
          comments: {
            nodes: [
              {
                databaseId: 601,
                body: '**High**\n<!-- rca-finding: fp-rule ruleId=SEC-SQLI -->',
                author: { login: BOT_LOGIN },
              },
            ],
          },
        },
      ]),
    );
    const adapter = new GitHubProviderAdapter({
      client: m.client,
      logger: makeLogger().logger,
      botLogin: BOT_LOGIN,
    });

    const threads = await adapter.readThreads(PR);

    expect(threads).toEqual([
      expect.objectContaining({ fingerprint: 'fp-rule', ruleId: 'SEC-SQLI' }),
    ]);
  });

  it('falls back to originalLine when GitHub returns line:null', async () => {
    const m = makeClient();
    m.graphql.mockResolvedValueOnce(
      graphqlPage([
        {
          id: 'T2',
          isResolved: true,
          path: 'src/b.ts',
          line: null,
          originalLine: 42,
          comments: {
            nodes: [{ databaseId: 9, body: BOT_BODY, author: { login: BOT_LOGIN } }],
          },
        },
      ]),
    );
    const adapter = new GitHubProviderAdapter({
      client: m.client,
      logger: makeLogger().logger,
      botLogin: BOT_LOGIN,
    });

    const [thread] = await adapter.readThreads(PR);

    expect(thread?.line).toBe(42);
    expect(thread?.resolved).toBe(true);
  });

  it('omits line when a bot root carries multiple finding markers', async () => {
    const m = makeClient();
    m.graphql.mockResolvedValueOnce(
      graphqlPage([
        {
          id: 'T-multi',
          isResolved: false,
          path: 'src/a.ts',
          line: 10,
          originalLine: 10,
          comments: {
            nodes: [
              {
                databaseId: 11,
                body: [
                  '**High** Two findings',
                  '<!-- rca-finding: fp-one ruleId=SEC-SQLI -->',
                  '<!-- rca-finding: fp-two ruleId=SEC-XSS -->',
                ].join('\n'),
                author: { login: BOT_LOGIN },
              },
            ],
          },
        },
      ]),
    );
    const adapter = new GitHubProviderAdapter({
      client: m.client,
      logger: makeLogger().logger,
      botLogin: BOT_LOGIN,
    });

    const threads = await adapter.readThreads(PR);

    expect(threads.map((thread) => thread.fingerprint)).toEqual(['fp-one', 'fp-two']);
    for (const thread of threads) {
      expect(thread).not.toHaveProperty('line');
    }
  });

  it('omits line and threadId-dependent keys when the anchor is absent', async () => {
    const m = makeClient();
    m.graphql.mockResolvedValueOnce(
      graphqlPage([
        {
          id: 'T3',
          isResolved: false,
          path: null,
          line: null,
          originalLine: null,
          comments: {
            nodes: [{ databaseId: null, body: BOT_BODY, author: { login: BOT_LOGIN } }],
          },
        },
      ]),
    );
    const adapter = new GitHubProviderAdapter({
      client: m.client,
      logger: makeLogger().logger,
      botLogin: BOT_LOGIN,
    });

    const [thread] = await adapter.readThreads(PR);

    expect(thread).not.toHaveProperty('line');
    expect(thread).not.toHaveProperty('file');
    expect(thread).not.toHaveProperty('commentId');
    expect(thread?.threadId).toBe('T3');
  });

  it('identifies bot threads by bot-authored root marker and ignores spoofed roots', async () => {
    const m = makeClient();
    m.graphql.mockResolvedValueOnce(
      graphqlPage([
        {
          id: 'T4',
          isResolved: false,
          path: 'src/c.ts',
          line: 1,
          originalLine: 1,
          comments: {
            nodes: [
              // Bot author but no marker: not a bot finding thread.
              { databaseId: 1, body: 'Please check this', author: { login: BOT_LOGIN } },
            ],
          },
        },
        {
          id: 'T5',
          isResolved: false,
          path: 'src/d.ts',
          line: 2,
          originalLine: 2,
          comments: {
            nodes: [
              // Marker present, author is a human login: spoofed root ignored.
              { databaseId: 2, body: BOT_BODY, author: { login: 'developer' } },
            ],
          },
        },
        {
          id: 'T6',
          isResolved: false,
          path: 'src/e.ts',
          line: 3,
          originalLine: 3,
          comments: {
            nodes: [
              // Bot without the [bot] suffix still matches after login normalization.
              { databaseId: 3, body: BOT_BODY, author: { login: 'Red-Alert-Bot' } },
            ],
          },
        },
      ]),
    );
    const adapter = new GitHubProviderAdapter({
      client: m.client,
      logger: makeLogger().logger,
      botLogin: BOT_LOGIN,
    });

    const threads = await adapter.readThreads(PR);

    expect(threads.map((t) => t.threadId)).toEqual(['T6']);
  });

  it('records RESOLVED status and sanitizes/truncates the latest developer reply to 4000 chars', async () => {
    const m = makeClient();
    const longReply = `<!-- hidden --> ${'x'.repeat(5_000)}`;
    m.graphql.mockResolvedValueOnce(
      graphqlPage([
        {
          id: 'T-resolved',
          isResolved: true,
          path: 'src/a.ts',
          line: 10,
          originalLine: 10,
          comments: {
            nodes: [
              { databaseId: 701, body: BOT_BODY, author: { login: BOT_LOGIN } },
              { databaseId: 702, body: 'First reply', author: { login: 'dev' } },
              { databaseId: 703, body: longReply, author: { login: 'dev' } },
            ],
          },
        },
      ]),
    );
    const adapter = new GitHubProviderAdapter({
      client: m.client,
      logger: makeLogger().logger,
      botLogin: BOT_LOGIN,
    });

    const [thread] = await adapter.readThreads(PR);

    expect(thread?.resolved).toBe(true);
    expect(thread?.developerReply).toHaveLength(4_000);
    expect(thread?.developerReply?.startsWith('x')).toBe(true);
  });

  it('extracts developerReply when the human reply includes a spoofed finding marker', async () => {
    const m = makeClient();
    m.graphql.mockResolvedValueOnce(
      graphqlPage([
        {
          id: 'T-spoof-reply',
          isResolved: false,
          path: 'src/a.ts',
          line: 10,
          originalLine: 10,
          comments: {
            nodes: [
              { databaseId: 751, body: BOT_BODY, author: { login: BOT_LOGIN } },
              {
                databaseId: 752,
                body: 'We addressed this\n<!-- rca-finding: fake-fp ruleId=SEC-FAKE -->',
                author: { login: 'developer' },
              },
            ],
          },
        },
      ]),
    );
    const adapter = new GitHubProviderAdapter({
      client: m.client,
      logger: makeLogger().logger,
      botLogin: BOT_LOGIN,
    });

    const [thread] = await adapter.readThreads(PR);

    expect(thread?.fingerprint).toBe('fp-abc123');
    expect(thread?.resolved).toBe(false);
    expect(thread?.developerReply).toBe('We addressed this');
    expect(thread?.developerReply).not.toContain('rca-finding');
  });

  it('follows pageInfo cursors until hasNextPage is false', async () => {
    const m = makeClient();
    m.graphql
      .mockResolvedValueOnce(graphqlPage([], true, 'CUR1'))
      .mockResolvedValueOnce(
        graphqlPage(
          [{ id: 'T7', isResolved: false, path: 'x.ts', line: 3, originalLine: 3, comments: { nodes: [{ databaseId: 3, body: BOT_BODY, author: { login: BOT_LOGIN } }] } }],
          false,
          null,
        ),
      );
    const adapter = new GitHubProviderAdapter({
      client: m.client,
      logger: makeLogger().logger,
      botLogin: BOT_LOGIN,
    });

    const threads = await adapter.readThreads(PR);

    expect(m.graphql).toHaveBeenCalledTimes(2);
    expect(m.graphql.mock.calls[1]?.[1]).toMatchObject({ cursor: 'CUR1', owner: 'acme', repo: 'app', number: 7 });
    expect(threads).toHaveLength(1);
  });

  it('falls back to REST when GraphQL fails, with resolved=false and no threadId', async () => {
    const m = makeClient();
    m.graphql.mockRejectedValueOnce(Object.assign(new Error('Resource not accessible'), { status: 403 }));
    m.paginate.mockImplementation((route: unknown) => {
      if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}/comments') {
        return Promise.resolve([
          {
            id: 800,
            body: BOT_BODY,
            user: { login: BOT_LOGIN },
            path: 'src/a.ts',
            line: 10,
            original_line: 10,
            in_reply_to_id: null,
          },
          {
            id: 801,
            body: 'Looks fine to me',
            user: { login: 'dev' },
            path: 'src/a.ts',
            line: 10,
            original_line: 10,
            in_reply_to_id: 800,
          },
        ]);
      }
      return Promise.resolve([]);
    });
    const { logger, warn } = makeLogger();
    const adapter = new GitHubProviderAdapter({ client: m.client, logger, botLogin: BOT_LOGIN });

    const threads = await adapter.readThreads(PR);

    expect(threads).toEqual([
      {
        fingerprint: 'fp-abc123',
        commentId: 800,
        file: 'src/a.ts',
        line: 10,
        resolved: false,
        bodySummary: '**High** SQL injection',
        developerReply: 'Looks fine to me',
      },
    ]);
    expect(threads[0]).not.toHaveProperty('threadId');
    expect(warn).toHaveBeenCalledTimes(1);
    // The warning must not leak the raw comment body.
    const firstWarning = warn.mock.calls.at(0)?.[0];
    expect(String(firstWarning)).not.toContain('SQL injection');
  });

  it('uses original_line in the REST fallback when line is null', async () => {
    const m = makeClient();
    m.graphql.mockRejectedValueOnce(
      Object.assign(new Error('Resource not accessible'), { status: 403 }),
    );
    m.paginate.mockResolvedValueOnce([
      {
        id: 810,
        body: BOT_BODY,
        user: { login: BOT_LOGIN },
        path: 'src/a.ts',
        line: null,
        original_line: 42,
        in_reply_to_id: null,
      },
    ]);
    const adapter = new GitHubProviderAdapter({
      client: m.client,
      logger: makeLogger().logger,
      botLogin: BOT_LOGIN,
    });

    const [thread] = await adapter.readThreads(PR);

    expect(thread?.line).toBe(42);
  });

  it('rejects with a retryable ThreadReadError when both GraphQL and REST fail with 503', async () => {
    const m = makeClient();
    m.graphql.mockRejectedValueOnce(Object.assign(new Error('Service unavailable TOKEN-secret'), { status: 503 }));
    m.paginate.mockRejectedValueOnce(
      Object.assign(new Error('REST 503 body leaked sql-injection'), { status: 503 }),
    );
    const { logger, warn } = makeLogger();
    const adapter = new GitHubProviderAdapter({ client: m.client, logger, botLogin: BOT_LOGIN });

    const error: unknown = await adapter.readThreads(PR).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ThreadReadError);
    expect(error).toMatchObject({ status: 503, retryable: true });
    expect((error as Error).message).toBe('Thread read failed (status 503).');
    // No body, login or token may leak into the error or warnings.
    expect((error as Error).message).not.toContain('sql-injection');
    expect((error as Error).message).not.toContain('TOKEN-secret');
    for (const [message] of warn.mock.calls) {
      expect(String(message)).not.toContain('sql-injection');
      expect(String(message)).not.toContain('TOKEN-secret');
    }
  });

  it.each([401, 403, 404])(
    'rejects with a non-retryable ThreadReadError when both read paths fail with %i',
    async (status) => {
      const m = makeClient();
      m.graphql.mockRejectedValueOnce(Object.assign(new Error('nope'), { status }));
      m.paginate.mockRejectedValueOnce(Object.assign(new Error('nope'), { status }));
      const adapter = new GitHubProviderAdapter({ client: m.client, logger: makeLogger().logger });

      const error: unknown = await adapter.readThreads(PR).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ThreadReadError);
      expect(error).toMatchObject({ status, retryable: false });
      expect((error as Error).message).toBe(`Thread read failed (status ${status}).`);
    },
  );

  it('propagates the REST status (not the GraphQL one) when only REST fails', async () => {
    const m = makeClient();
    m.graphql.mockRejectedValueOnce(Object.assign(new Error('graphql'), { status: 403 }));
    m.paginate.mockRejectedValueOnce(Object.assign(new Error('rest'), { status: 500 }));
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: makeLogger().logger });

    const error: unknown = await adapter.readThreads(PR).catch((e: unknown) => e);

    expect(error).toMatchObject({ status: 500, retryable: true });
  });

  it('still resolves when GraphQL fails but the REST fallback succeeds', async () => {
    const m = makeClient();
    m.graphql.mockRejectedValueOnce(Object.assign(new Error('down'), { status: 503 }));
    m.paginate.mockResolvedValueOnce([]);
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: makeLogger().logger });

    await expect(adapter.readThreads(PR)).resolves.toEqual([]);
  });
});

describe('GitHubProviderAdapter.publishReview', () => {
  it('submits exactly one review with mapped inline comments', async () => {
    const m = makeClient();
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: makeLogger().logger });

    const outcome = await adapter.publishReview(PR, SAMPLE_PLAN);

    expect(outcome).toEqual({ posted: true, degraded: false });
    expect(m.createReview).toHaveBeenCalledTimes(1);
    const firstCall = m.createReview.mock.calls[0]?.[0];
    expect(firstCall).toMatchObject({
      owner: 'acme',
      repo: 'app',
      pull_number: 7,
      event: 'REQUEST_CHANGES',
      comments: [{ path: 'src/a.ts', line: 10, side: 'RIGHT', body: BOT_BODY }],
    });
    expect(typeof (firstCall as { body?: unknown } | undefined)?.body).toBe('string');
  });

  it('updates the previous bot review instead of creating a duplicate', async () => {
    const m = makeClient();
    m.paginate.mockResolvedValueOnce([
      { id: 10, body: 'human review', state: 'COMMENTED' },
      { id: 99, body: SUMMARY_BODY, state: 'CHANGES_REQUESTED' },
    ]);
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: makeLogger().logger });

    const outcome = await adapter.publishReview(
      PR,
      emptyPlan({ decision: 'REQUEST_CHANGES', hasChanges: true }),
    );

    expect(outcome).toEqual({ posted: true, degraded: false });
    expect(m.updateReview).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'app',
      pull_number: 7,
      review_id: 99,
      body: expect.stringContaining('<!-- red-alert-bot-summary -->') as unknown,
    });
    expect(m.createReview).not.toHaveBeenCalled();
  });

  it('updates the review and posts new inline comments without creating a second review', async () => {
    const m = makeClient();
    m.paginate.mockResolvedValueOnce([
      { id: 77, body: SUMMARY_BODY, state: 'CHANGES_REQUESTED' },
    ]);
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: makeLogger().logger });

    const outcome = await adapter.publishReview(PR, SAMPLE_PLAN, { commitId: 'f'.repeat(40) });

    expect(outcome).toEqual({ posted: true, degraded: false });
    expect(m.updateReview).toHaveBeenCalledWith(
      expect.objectContaining({ review_id: 77 }),
    );
    expect(m.createReviewComment).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'app',
      pull_number: 7,
      commit_id: 'f'.repeat(40),
      path: 'src/a.ts',
      line: 10,
      side: 'RIGHT',
      body: BOT_BODY,
    });
    expect(m.createReview).not.toHaveBeenCalled();
  });

  it('updates a legacy bot review identified by its header', async () => {
    const m = makeClient();
    m.paginate.mockResolvedValueOnce([
      { id: 88, body: '### Red Alert Bot review\n\nold body', state: 'COMMENTED' },
    ]);
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: makeLogger().logger });

    await adapter.publishReview(PR, emptyPlan({ decision: 'COMMENT', hasChanges: true }));

    expect(m.updateReview).toHaveBeenCalledWith(
      expect.objectContaining({ review_id: 88 }),
    );
    expect(m.createReview).not.toHaveBeenCalled();
  });

  it('creates a single clean review when post-clean-review is enabled', async () => {
    const m = makeClient();
    m.paginate.mockResolvedValueOnce([]);
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: makeLogger().logger });
    const clean = emptyPlan({ decision: 'APPROVE', hasChanges: false });

    const outcome = await adapter.publishReview(PR, clean, { cleanReview: true });

    expect(outcome).toEqual({ posted: true, degraded: false });
    expect(m.createReview).toHaveBeenCalledTimes(1);
    expect(m.createReview.mock.calls[0]?.[0]).toMatchObject({ event: 'APPROVE' });
  });

  it('does not create a clean review when post-clean-review is disabled', async () => {
    const m = makeClient();
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: makeLogger().logger });

    const outcome = await adapter.publishReview(PR, emptyPlan({ hasChanges: false }));

    expect(outcome).toEqual({ posted: false, degraded: false });
    expect(m.createReview).not.toHaveBeenCalled();
  });

  it('does nothing when the plan has no changes', async () => {
    const m = makeClient();
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: makeLogger().logger });

    const outcome = await adapter.publishReview(PR, emptyPlan({ hasChanges: false }));

    expect(outcome).toEqual({ posted: false, degraded: false });
    expect(m.createReview).not.toHaveBeenCalled();
  });

  it('retries APPROVE as COMMENT when the token is not allowed to approve', async () => {
    const m = makeClient();
    m.createReview
      .mockRejectedValueOnce(Object.assign(new Error('Unprocessable'), { status: 422 }))
      .mockResolvedValueOnce({});
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: makeLogger().logger });

    const outcome = await adapter.publishReview(PR, emptyPlan({ decision: 'APPROVE', inlineComments: [] }));

    expect(outcome).toEqual({ posted: true, degraded: true, reason: 'not-allowed-approve' });
    expect(m.createReview).toHaveBeenCalledTimes(2);
    expect(m.createReview.mock.calls[0]?.[0]).toMatchObject({ event: 'APPROVE' });
    expect(m.createReview.mock.calls[1]?.[0]).toMatchObject({ event: 'COMMENT' });
    expect(m.createReview.mock.invocationCallOrder[1]).toBeLessThan(
      m.dismissReview.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER,
    );
    expect(adapter.canWrite).toBe(true);
  });

  it('publishes COMMENT but keeps blocking reviews when unlock was not authorized', async () => {
    const m = makeClient();
    m.paginate.mockResolvedValue([
      {
        id: 77,
        body: SUMMARY_BODY,
        state: 'CHANGES_REQUESTED',
        user: { login: BOT_LOGIN },
      },
    ]);
    m.createReview
      .mockRejectedValueOnce(
        Object.assign(new Error('cannot approve its own pull request'), { status: 422 }),
      )
      .mockResolvedValueOnce({});
    const adapter = new GitHubProviderAdapter({
      client: m.client,
      logger: makeLogger().logger,
      botLogin: BOT_LOGIN,
    });

    const outcome = await adapter.publishReview(
      PR,
      emptyPlan({ decision: 'APPROVE', hasChanges: true }),
      { cleanReview: true },
    );

    expect(outcome).toEqual({ posted: true, degraded: true, reason: 'not-allowed-approve' });
    expect(m.dismissReview).not.toHaveBeenCalled();
    expect(m.createReview).toHaveBeenCalledTimes(2);
    expect(m.createReview.mock.calls[1]?.[0]).toMatchObject({ event: 'COMMENT' });
  });

  it('does not dismiss blocking reviews when the fallback COMMENT publication fails', async () => {
    const m = makeClient();
    m.paginate.mockResolvedValue([
      {
        id: 77,
        body: SUMMARY_BODY,
        state: 'CHANGES_REQUESTED',
        user: { login: BOT_LOGIN },
      },
    ]);
    m.createReview
      .mockRejectedValueOnce(
        Object.assign(new Error('cannot approve its own pull request'), { status: 422 }),
      )
      .mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }));
    const adapter = new GitHubProviderAdapter({
      client: m.client,
      logger: makeLogger().logger,
      botLogin: BOT_LOGIN,
    });

    const outcome = await adapter.publishReview(
      PR,
      emptyPlan({ decision: 'APPROVE', hasChanges: true }),
      { cleanReview: true },
    );

    expect(outcome).toEqual({ posted: false, degraded: true, reason: 'forbidden' });
    expect(m.dismissReview).not.toHaveBeenCalled();
    expect(adapter.canWrite).toBe(false);
  });

  it('does not dismiss or retry when APPROVE fails with 403 (write permission missing)', async () => {
    const m = makeClient();
    m.createReview.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }));
    const adapter = new GitHubProviderAdapter({
      client: m.client,
      logger: makeLogger().logger,
      botLogin: BOT_LOGIN,
    });

    const outcome = await adapter.publishReview(
      PR,
      emptyPlan({ decision: 'APPROVE', hasChanges: true }),
      { cleanReview: true },
    );

    expect(outcome).toEqual({ posted: false, degraded: true, reason: 'forbidden' });
    expect(m.dismissReview).not.toHaveBeenCalled();
    expect(m.createReview).toHaveBeenCalledTimes(1);
    expect(adapter.canWrite).toBe(false);
  });

  it('dismisses all active bot CHANGES_REQUESTED reviews and posts COMMENT when APPROVE fails with 422', async () => {
    const m = makeClient();
    m.paginate.mockResolvedValue([
      {
        id: 77,
        body: SUMMARY_BODY,
        state: 'CHANGES_REQUESTED',
        user: { login: BOT_LOGIN },
      },
      {
        id: 78,
        body: SUMMARY_BODY,
        state: 'CHANGES_REQUESTED',
        user: { login: BOT_LOGIN },
      },
      {
        id: 79,
        body: SUMMARY_BODY,
        state: 'CHANGES_REQUESTED',
        user: { login: 'human-reviewer' },
      },
      {
        id: 80,
        body: SUMMARY_BODY,
        state: 'DISMISSED',
        user: { login: BOT_LOGIN },
      },
    ]);
    m.createReview
      .mockRejectedValueOnce(
        Object.assign(new Error('cannot approve its own pull request'), { status: 422 }),
      )
      .mockResolvedValueOnce({});
    const adapter = new GitHubProviderAdapter({
      client: m.client,
      logger: makeLogger().logger,
      botLogin: BOT_LOGIN,
    });

    const outcome = await adapter.publishReview(
      PR,
      emptyPlan({ decision: 'APPROVE', hasChanges: true }),
      { cleanReview: true, unlockAuthorized: true },
    );

    expect(outcome).toEqual({
      posted: true,
      degraded: true,
      reason: 'not-allowed-approve',
      dismissedReviews: 2,
    });
    expect(m.dismissReview).toHaveBeenCalledTimes(2);
    const dismissedPayloads = m.dismissReview.mock.calls.map((call) => call[0]);
    expect(dismissedPayloads).toContainEqual(expect.objectContaining({ review_id: 77 }));
    expect(dismissedPayloads).toContainEqual(expect.objectContaining({ review_id: 78 }));
    const firstDismiss = dismissedPayloads[0] as { message?: unknown } | undefined;
    expect(String(firstDismiss?.message)).toContain('resolved');
    expect(m.dismissReview).not.toHaveBeenCalledWith(
      expect.objectContaining({ review_id: 79 }),
    );
    expect(m.dismissReview).not.toHaveBeenCalledWith(
      expect.objectContaining({ review_id: 80 }),
    );
    expect(m.createReview).toHaveBeenCalledTimes(2);
    expect(m.createReview.mock.calls[0]?.[0]).toMatchObject({ event: 'APPROVE' });
    expect(m.createReview.mock.calls[1]?.[0]).toMatchObject({ event: 'COMMENT' });
    expect(m.createReview.mock.invocationCallOrder[1]).toBeLessThan(
      m.dismissReview.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER,
    );
    expect(adapter.canWrite).toBe(true);
  });

  it('does not dismiss blocking reviews when the fallback COMMENT publication fails', async () => {
    const m = makeClient();
    m.paginate.mockResolvedValue([
      {
        id: 77,
        body: SUMMARY_BODY,
        state: 'CHANGES_REQUESTED',
        user: { login: BOT_LOGIN },
      },
    ]);
    m.createReview
      .mockRejectedValueOnce(
        Object.assign(new Error('cannot approve its own pull request'), { status: 422 }),
      )
      .mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }));
    const adapter = new GitHubProviderAdapter({
      client: m.client,
      logger: makeLogger().logger,
      botLogin: BOT_LOGIN,
    });

    const outcome = await adapter.publishReview(
      PR,
      emptyPlan({ decision: 'APPROVE', hasChanges: true }),
      { cleanReview: true },
    );

    expect(outcome).toEqual({ posted: false, degraded: true, reason: 'forbidden' });
    expect(m.dismissReview).not.toHaveBeenCalled();
    expect(adapter.canWrite).toBe(false);
  });

  it('does not dismiss or retry when APPROVE fails with 403 (write permission missing)', async () => {
    const m = makeClient();
    m.createReview.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }));
    const adapter = new GitHubProviderAdapter({
      client: m.client,
      logger: makeLogger().logger,
      botLogin: BOT_LOGIN,
    });

    const outcome = await adapter.publishReview(
      PR,
      emptyPlan({ decision: 'APPROVE', hasChanges: true }),
      { cleanReview: true },
    );

    expect(outcome).toEqual({ posted: false, degraded: true, reason: 'forbidden' });
    expect(m.dismissReview).not.toHaveBeenCalled();
    expect(m.createReview).toHaveBeenCalledTimes(1);
    expect(adapter.canWrite).toBe(false);
  });

  it('degrades on 403 and disables further writes', async () => {
    const m = makeClient();
    m.createReview.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }));
    const { logger, warn } = makeLogger();
    const adapter = new GitHubProviderAdapter({ client: m.client, logger });

    const outcome = await adapter.publishReview(PR, SAMPLE_PLAN);

    expect(outcome).toEqual({ posted: false, degraded: true, reason: 'forbidden' });
    expect(adapter.canWrite).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);

    const second = await adapter.publishReview(PR, SAMPLE_PLAN);
    expect(second).toEqual({ posted: false, degraded: true, reason: 'forbidden' });
    expect(m.createReview).toHaveBeenCalledTimes(1);
  });

  it('rethrows non-403 failures that are not APPROVE retries', async () => {
    const m = makeClient();
    m.createReview.mockRejectedValueOnce(Object.assign(new Error('Server error'), { status: 500 }));
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: makeLogger().logger });

    await expect(adapter.publishReview(PR, SAMPLE_PLAN)).rejects.toThrow('Server error');
  });
});

describe('GitHubProviderAdapter.resolveThread', () => {
  const thread: ExistingThread = {
    fingerprint: 'fp-abc123',
    threadId: 'T1',
    commentId: 501,
    resolved: false,
    bodySummary: 'SQL injection',
  };

  it('resolves natively through the GraphQL mutation when threadId is present', async () => {
    const m = makeClient();
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: makeLogger().logger });

    const outcome = await adapter.resolveThread(PR, thread);

    expect(outcome).toBe('resolved');
    expect(m.graphql).toHaveBeenCalledWith(expect.stringContaining('resolveReviewThread'), { threadId: 'T1' });
    expect(m.createReply).not.toHaveBeenCalled();
  });

  it('leaves the thread open instead of replying when the native mutation fails', async () => {
    const m = makeClient();
    const log = makeLogger();
    m.graphql.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }));
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: log.logger });

    const outcome = await adapter.resolveThread(PR, thread);

    expect(outcome).toBe('skipped');
    expect(m.createReply).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      'Native thread resolution failed (status 403); leaving thread open.',
    );
  });

  it('logs only an allowlisted GraphQL error type, never the raw message', async () => {
    const m = makeClient();
    const log = makeLogger();
    m.graphql.mockRejectedValueOnce({
      errors: [{ type: 'FORBIDDEN', message: 'raw sensitive graphql body token=abc' }],
    });
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: log.logger });

    const outcome = await adapter.resolveThread(PR, thread);

    expect(outcome).toBe('skipped');
    expect(m.createReply).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      'Native thread resolution failed (type FORBIDDEN); leaving thread open.',
    );
    expect(String(log.warn.mock.calls[0]?.[0])).not.toContain('raw sensitive');
    expect(String(log.warn.mock.calls[0]?.[0])).not.toContain('token=abc');
  });

  it('leaves a REST-fallback thread open when threadId is absent', async () => {
    const m = makeClient();
    const log = makeLogger();
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: log.logger });
    // Build the thread explicitly: `delete` cannot be used on readonly optional fields.
    const threadWithoutId: ExistingThread = {
      fingerprint: thread.fingerprint,
      commentId: 501,
      file: 'src/a.ts',
      line: 10,
      resolved: false,
      bodySummary: '**High** SQL injection',
    };

    const outcome = await adapter.resolveThread(PR, threadWithoutId);

    expect(outcome).toBe('skipped');
    expect(m.graphql).not.toHaveBeenCalled();
    expect(m.createReply).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      'Native thread resolution unavailable (missing thread id); leaving thread open.',
    );
  });

  it('returns skipped when neither threadId nor commentId is available', async () => {
    const m = makeClient();
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: makeLogger().logger });
    const bare: ExistingThread = { fingerprint: 'fp-x', resolved: false, bodySummary: '' };

    const outcome = await adapter.resolveThread(PR, bare);

    expect(outcome).toBe('skipped');
    expect(m.graphql).not.toHaveBeenCalled();
    expect(m.createReply).not.toHaveBeenCalled();
  });
});

describe('GitHubProviderAdapter.upsertSummary', () => {
  it('updates the consolidated review body instead of creating an issue comment', async () => {
    const m = makeClient();
    m.paginate.mockResolvedValueOnce([
      { id: 1, body: 'unrelated comment' },
      { id: 55, body: SUMMARY_BODY, state: 'CHANGES_REQUESTED' },
    ]);
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: makeLogger().logger });

    await adapter.upsertSummary(PR, 'new summary');

    expect(m.updateReview).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'app',
      pull_number: 7,
      review_id: 55,
      body: 'new summary',
    });
    expect(m.createComment).not.toHaveBeenCalled();
    expect(m.updateComment).not.toHaveBeenCalled();
  });

  it('does not create an issue comment when no bot review exists', async () => {
    const m = makeClient();
    m.paginate.mockResolvedValueOnce([{ id: 1, body: 'unrelated comment' }]);
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: makeLogger().logger });

    await adapter.upsertSummary(PR, 'new summary');

    expect(m.createComment).not.toHaveBeenCalled();
    expect(m.updateComment).not.toHaveBeenCalled();
    expect(m.updateReview).not.toHaveBeenCalled();
  });

  it('degrades on 403 without throwing and marks the adapter read-only', async () => {
    const m = makeClient();
    m.paginate.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }));
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: makeLogger().logger });

    await expect(adapter.upsertSummary(PR, 'body')).resolves.toBeUndefined();
    expect(adapter.canWrite).toBe(false);
  });
});


describe('GitHubProviderAdapter blocking review management', () => {
  it('returns the active bot CHANGES_REQUESTED review', async () => {
    const m = makeClient();
    m.paginate.mockResolvedValueOnce([
      { id: 10, body: 'human', state: 'CHANGES_REQUESTED', user: { login: 'reviewer' } },
      {
        id: 77,
        body: SUMMARY_BODY,
        state: 'CHANGES_REQUESTED',
        user: { login: 'red-alert-bot[bot]' },
      },
      {
        id: 80,
        body: SUMMARY_BODY,
        state: 'DISMISSED',
        user: { login: 'red-alert-bot[bot]' },
      },
    ]);
    const adapter = new GitHubProviderAdapter({
      client: m.client,
      logger: makeLogger().logger,
      botLogin: 'red-alert-bot[bot]',
    });

    await expect(adapter.readActiveChangesRequestedReview(PR)).resolves.toEqual({ reviewId: 77 });
  });

  it('ignores a human CHANGES_REQUESTED review that merely contains the bot marker', async () => {
    const m = makeClient();
    m.paginate.mockResolvedValueOnce([
      {
        id: 91,
        body: SUMMARY_BODY,
        state: 'CHANGES_REQUESTED',
        user: { login: 'reviewer' },
      },
    ]);
    const adapter = new GitHubProviderAdapter({
      client: m.client,
      logger: makeLogger().logger,
      botLogin: 'red-alert-bot[bot]',
    });

    await expect(adapter.readActiveChangesRequestedReview(PR)).resolves.toBeUndefined();
  });

  it('returns undefined when the latest bot review is not CHANGES_REQUESTED', async () => {
    const m = makeClient();
    m.paginate.mockResolvedValueOnce([
      {
        id: 77,
        body: SUMMARY_BODY,
        state: 'CHANGES_REQUESTED',
        user: { login: 'red-alert-bot[bot]' },
      },
      {
        id: 78,
        body: SUMMARY_BODY,
        state: 'APPROVED',
        user: { login: 'red-alert-bot[bot]' },
      },
    ]);
    const adapter = new GitHubProviderAdapter({
      client: m.client,
      logger: makeLogger().logger,
      botLogin: 'red-alert-bot[bot]',
    });

    await expect(adapter.readActiveChangesRequestedReview(PR)).resolves.toBeUndefined();
  });

  it('dismisses the previous bot review with a message', async () => {
    const m = makeClient();
    const adapter = new GitHubProviderAdapter({ client: m.client, logger: makeLogger().logger });

    const outcome = await adapter.dismissReview(PR, 77, 'Resolved or contested');

    expect(outcome).toEqual({ posted: true, degraded: false });
    expect(m.dismissReview).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'app',
      pull_number: 7,
      review_id: 77,
      message: 'Resolved or contested',
    });
  });
});
