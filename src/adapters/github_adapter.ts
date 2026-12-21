/**
 * GitHub implementation of `GitProviderAdapter`.
 *
 * The Octokit client is injected. It is typed through `GitHubClient`, a structural
 * subset of the methods used here, so this module never imports `@actions/*`
 * and runs without the runtime dependency during offline tests.
 * Comment bodies must already be redacted by the caller; this adapter never logs them.
 */
import type { Logger } from '../client/api_client';
import {
  formatFindingMarker,
  isBotComment,
  isSummaryComment,
  parseFindingMarkers,
} from '../domain/fingerprint';
import type { ExistingThread, InlineComment, PublishOutcome, ReviewPlan } from '../domain/models';
import { buildReviewBody } from '../domain/review_planner';
import type { GitProviderAdapter, PrRef, ResolveOutcome } from './git_provider';

/** Structural subset of the Octokit client used by the adapter. */
export interface GitHubClient {
  rest: {
    pulls: {
      createReview(params: {
        owner: string;
        repo: string;
        pull_number: number;
        event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES';
        body: string;
        comments: readonly { path: string; line: number; side: 'RIGHT'; body: string }[];
      }): Promise<unknown>;
      createReplyForReviewComment(params: {
        owner: string;
        repo: string;
        pull_number: number;
        comment_id: number;
        body: string;
      }): Promise<unknown>;
    };
    issues: {
      createComment(params: {
        owner: string;
        repo: string;
        issue_number: number;
        body: string;
      }): Promise<unknown>;
      updateComment(params: {
        owner: string;
        repo: string;
        comment_id: number;
        body: string;
      }): Promise<unknown>;
    };
  };
  graphql<T>(query: string, variables: Record<string, unknown>): Promise<T>;
  paginate<T>(route: string, params: Record<string, unknown>): Promise<T[]>;
}

/** Maximum characters kept from a bot comment when building `bodySummary`. */
const MAX_SUMMARY_CHARS = 200;
/** Maximum characters kept from a developer reply. */
const MAX_REPLY_CHARS = 500;

const REVIEW_THREADS_QUERY = `
query ($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          path
          line
          originalLine
          comments(first: 50) {
            nodes { databaseId body author { login } }
          }
        }
      }
    }
  }
}`;

const RESOLVE_THREAD_MUTATION = `
mutation ($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}`;

interface GqlComment {
  readonly databaseId?: number | null;
  readonly body: string;
}

interface GqlThread {
  readonly id: string;
  readonly isResolved: boolean;
  readonly path?: string | null;
  readonly line?: number | null;
  readonly originalLine?: number | null;
  readonly comments: { readonly nodes: readonly GqlComment[] };
}

interface GqlThreadsResponse {
  readonly repository: {
    readonly pullRequest: {
      readonly reviewThreads: {
        readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null };
        readonly nodes: readonly GqlThread[];
      };
    };
  };
}

interface RestReviewComment {
  readonly id: number;
  readonly body: string;
  readonly path?: string;
  readonly line?: number | null;
  readonly original_line?: number | null;
  readonly in_reply_to_id?: number | null;
}

interface RestIssueComment {
  readonly id: number;
  readonly body?: string | null;
}

/** Provider-neutral view of one review thread, produced by both read paths. */
interface NormalizedThread {
  readonly threadId?: string;
  readonly commentId?: number;
  readonly resolved: boolean;
  readonly path?: string;
  readonly line: number | null;
  /** Body of the first bot comment in the thread (carries the fingerprint markers). */
  readonly botBody: string;
  /** Bodies of the human replies, in thread order. */
  readonly humanBodies: readonly string[];
}

/** Returns the HTTP status carried by an error object, if any. */
function statusOf(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    const status = (error as { status?: unknown }).status;
    return typeof status === 'number' ? status : undefined;
  }
  return undefined;
}

/** First non-empty line of a comment body, without hidden markers, capped in length. */
function summarize(body: string, maxChars: number): string {
  const visible = body.replace(/<!--[\s\S]*?-->/g, '');
  const firstLine = visible
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return (firstLine ?? '').slice(0, maxChars);
}

/** Maps normalized threads to one `ExistingThread` per fingerprint found in the bot comment. */
function toExistingThreads(threads: readonly NormalizedThread[]): ExistingThread[] {
  const result: ExistingThread[] = [];
  for (const thread of threads) {
    const markers = parseFindingMarkers(thread.botBody);
    if (markers.length === 0) {
      continue;
    }
    const lastHuman = thread.humanBodies[thread.humanBodies.length - 1];
    const bodySummary = summarize(thread.botBody, MAX_SUMMARY_CHARS);
    for (const marker of markers) {
      result.push({
        fingerprint: marker.fingerprint,
        resolved: thread.resolved,
        bodySummary,
        ...(marker.ruleId !== undefined ? { ruleId: marker.ruleId } : {}),
        ...(thread.threadId !== undefined ? { threadId: thread.threadId } : {}),
        ...(thread.commentId !== undefined ? { commentId: thread.commentId } : {}),
        ...(thread.path !== undefined ? { file: thread.path } : {}),
        ...(thread.line !== null ? { line: thread.line } : {}),
        ...(lastHuman !== undefined ? { developerReply: lastHuman.slice(0, MAX_REPLY_CHARS) } : {}),
      });
    }
  }
  return result;
}

/** Builds the inline comment list sent to the provider. */
function toInlineComments(comments: readonly InlineComment[]): {
  path: string;
  line: number;
  side: 'RIGHT';
  body: string;
}[] {
  return comments.map(({ path, line, side, body }) => ({ path, line, side, body }));
}

/** Constructor options for `GitHubProviderAdapter`. */
export interface GitHubProviderAdapterOptions {
  readonly client: GitHubClient;
  readonly logger: Logger;
}

/** GitHub adapter backed by GraphQL (threads) and REST (reviews, comments). */
export class GitHubProviderAdapter implements GitProviderAdapter {
  private writable = true;
  private readonly client: GitHubClient;
  private readonly logger: Logger;

  constructor(options: GitHubProviderAdapterOptions) {
    this.client = options.client;
    this.logger = options.logger;
  }

  get canWrite(): boolean {
    return this.writable;
  }

  async readThreads(pr: PrRef): Promise<readonly ExistingThread[]> {
    try {
      const nodes = await this.fetchGraphqlThreads(pr);
      return toExistingThreads(nodes.map(normalizeGraphqlThread));
    } catch (error) {
      this.logger.warn(
        `GraphQL review threads unavailable (status ${statusOf(error) ?? 'unknown'}); using REST fallback.`,
      );
      return toExistingThreads(await this.fetchRestThreads(pr));
    }
  }

  async publishReview(pr: PrRef, plan: ReviewPlan): Promise<PublishOutcome> {
    if (!plan.hasChanges) {
      return { posted: false, degraded: false };
    }
    if (!this.writable) {
      return { posted: false, degraded: true, reason: 'forbidden' };
    }

    const body = buildReviewBody(plan.outOfDiffFindings);
    const comments = toInlineComments(plan.inlineComments);
    try {
      await this.createReview(pr, plan.decision, body, comments);
      return { posted: true, degraded: false };
    } catch (error) {
      const status = statusOf(error);
      if (plan.decision === 'APPROVE' && (status === 422 || status === 403)) {
        this.logger.warn('APPROVE is not allowed for this token; retrying review as COMMENT.');
        try {
          await this.createReview(pr, 'COMMENT', body, comments);
          return { posted: true, degraded: true, reason: 'not-allowed-approve' };
        } catch (retryError) {
          return this.handleWriteFailure(retryError);
        }
      }
      return this.handleWriteFailure(error);
    }
  }

  async resolveThread(pr: PrRef, thread: ExistingThread, headSha: string): Promise<ResolveOutcome> {
    if (!this.writable) {
      return 'skipped';
    }

    if (thread.threadId !== undefined) {
      try {
        await this.client.graphql<unknown>(RESOLVE_THREAD_MUTATION, { threadId: thread.threadId });
        return 'resolved';
      } catch (error) {
        this.logger.warn(
          `Native thread resolution failed (status ${statusOf(error) ?? 'unknown'}); replying with marker.`,
        );
      }
    }

    if (thread.commentId === undefined) {
      return 'skipped';
    }

    try {
      await this.client.rest.pulls.createReplyForReviewComment({
        owner: pr.owner,
        repo: pr.repo,
        pull_number: pr.number,
        comment_id: thread.commentId,
        body: `Resolved in commit ${headSha.slice(0, 7)}\n\n${formatFindingMarker(thread.fingerprint, thread.ruleId)}`,
      });
      return 'replied';
    } catch (error) {
      if (statusOf(error) === 403) {
        this.disableWrites();
        return 'skipped';
      }
      throw error;
    }
  }

  async upsertSummary(pr: PrRef, body: string): Promise<void> {
    if (!this.writable) {
      return;
    }
    try {
      const comments = await this.client.paginate<RestIssueComment>(
        'GET /repos/{owner}/{repo}/issues/{issue_number}/comments',
        { owner: pr.owner, repo: pr.repo, issue_number: pr.number, per_page: 100 },
      );
      const existing = comments.find((comment) => isSummaryComment(comment.body ?? undefined));
      if (existing !== undefined) {
        await this.client.rest.issues.updateComment({
          owner: pr.owner,
          repo: pr.repo,
          comment_id: existing.id,
          body,
        });
      } else {
        await this.client.rest.issues.createComment({
          owner: pr.owner,
          repo: pr.repo,
          issue_number: pr.number,
          body,
        });
      }
    } catch (error) {
      if (statusOf(error) === 403) {
        this.handleWriteFailure(error);
        return;
      }
      throw error;
    }
  }

  private async createReview(
    pr: PrRef,
    event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES',
    body: string,
    comments: readonly { path: string; line: number; side: 'RIGHT'; body: string }[],
  ): Promise<void> {
    await this.client.rest.pulls.createReview({
      owner: pr.owner,
      repo: pr.repo,
      pull_number: pr.number,
      event,
      body,
      comments,
    });
  }

  private async fetchGraphqlThreads(pr: PrRef): Promise<GqlThread[]> {
    const threads: GqlThread[] = [];
    let cursor: string | null = null;
    do {
      const page: GqlThreadsResponse = await this.client.graphql<GqlThreadsResponse>(
        REVIEW_THREADS_QUERY,
        { owner: pr.owner, repo: pr.repo, number: pr.number, cursor },
      );
      const connection = page.repository.pullRequest.reviewThreads;
      threads.push(...connection.nodes);
      cursor =
        connection.pageInfo.hasNextPage && connection.pageInfo.endCursor !== null
          ? connection.pageInfo.endCursor
          : null;
    } while (cursor !== null);
    return threads;
  }

  private async fetchRestThreads(pr: PrRef): Promise<NormalizedThread[]> {
    const comments = await this.client.paginate<RestReviewComment>(
      'GET /repos/{owner}/{repo}/pulls/{pull_number}/comments',
      { owner: pr.owner, repo: pr.repo, pull_number: pr.number, per_page: 100 },
    );

    const repliesByRoot = new Map<number, RestReviewComment[]>();
    for (const comment of comments) {
      if (comment.in_reply_to_id === undefined || comment.in_reply_to_id === null) {
        continue;
      }
      const siblings = repliesByRoot.get(comment.in_reply_to_id) ?? [];
      siblings.push(comment);
      repliesByRoot.set(comment.in_reply_to_id, siblings);
    }

    const threads: NormalizedThread[] = [];
    for (const root of comments) {
      if (root.in_reply_to_id !== undefined && root.in_reply_to_id !== null) {
        continue;
      }
      const replies = repliesByRoot.get(root.id) ?? [];
      const botBody = isBotComment(root.body) ? root.body : undefined;
      if (botBody === undefined) {
        continue;
      }
      threads.push({
        commentId: root.id,
        resolved: false,
        ...(root.path !== undefined ? { path: root.path } : {}),
        line: root.line ?? root.original_line ?? null,
        botBody,
        humanBodies: replies.filter((reply) => !isBotComment(reply.body)).map((reply) => reply.body),
      });
    }
    return threads;
  }

  /** Marks the adapter read-only and logs a generic warning. Never includes response bodies. */
  private disableWrites(): void {
    if (this.writable) {
      this.logger.warn('Review publishing skipped: token is read-only (fork PR).');
    }
    this.writable = false;
  }

  /** Degrades on 403; rethrows any other failure. */
  private handleWriteFailure(error: unknown): PublishOutcome {
    if (statusOf(error) === 403) {
      this.disableWrites();
      return { posted: false, degraded: true, reason: 'forbidden' };
    }
    throw error;
  }
}

/** Maps a GraphQL thread node to the provider-neutral shape. */
function normalizeGraphqlThread(node: GqlThread): NormalizedThread {
  const comments = node.comments.nodes;
  const bot = comments.find((comment) => isBotComment(comment.body));
  const humanBodies = comments.filter((comment) => !isBotComment(comment.body)).map((c) => c.body);
  const commentId = bot?.databaseId;
  const path = node.path ?? undefined;
  return {
    threadId: node.id,
    ...(typeof commentId === 'number' ? { commentId } : {}),
    resolved: node.isResolved,
    ...(path !== undefined ? { path } : {}),
    // GitHub returns line:null once later commits change the anchored lines; keep originalLine.
    line: node.line ?? node.originalLine ?? null,
    botBody: bot?.body ?? '',
    humanBodies,
  };
}
