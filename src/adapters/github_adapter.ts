/**
 * GitHub implementation of `GitProviderAdapter`.
 *
 * The Octokit client is injected. It is typed through `GitHubClient`, a structural
 * subset of the methods used here, so this module never imports `@actions/*`
 * and runs without the runtime dependency during offline tests.
 * Comment bodies must already be redacted by the caller; this adapter never logs them.
 */
import type { Logger } from '../client/api_client';
import { ThreadReadError } from '../domain/errors';
import { isSummaryComment, parseFindingMarkers } from '../domain/fingerprint';
import type { ExistingThread, InlineComment, PublishOutcome, ReviewPlan } from '../domain/models';
import { buildReviewBody } from '../domain/review_planner';
import type {
  ActiveBlockingReview,
  GitProviderAdapter,
  PrRef,
  PublishOptions,
  ResolveOutcome,
} from './git_provider';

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
      dismissReview?(params: {
        owner: string;
        repo: string;
        pull_number: number;
        review_id: number;
        message: string;
        event?: 'DISMISS';
      }): Promise<unknown>;
      updateReview(params: {
        owner: string;
        repo: string;
        pull_number: number;
        review_id: number;
        body: string;
      }): Promise<unknown>;
      createReviewComment(params: {
        owner: string;
        repo: string;
        pull_number: number;
        commit_id: string;
        path: string;
        line: number;
        side: 'RIGHT';
        body: string;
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
const MAX_REPLY_CHARS = 4_000;
/** Message used when clearing blocking reviews after an APPROVE rejection. */
const BLOCKING_REVIEW_DISMISS_MESSAGE =
  'Blocking findings were resolved or contested; clearing the previous CHANGES_REQUESTED review.';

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
  readonly author?: { readonly login?: string | null } | null;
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
  readonly user?: { readonly login?: string | null } | null;
  readonly path?: string;
  readonly line?: number | null;
  readonly original_line?: number | null;
  readonly in_reply_to_id?: number | null;
}

interface RestReview {
  readonly id: number;
  readonly body?: string | null;
  readonly state?: string | null;
  readonly user?: { readonly login?: string | null } | null;
}

/** Recognizes consolidated reviews and legacy review bodies written before the marker existed. */
function isBotReviewBody(body: string | null | undefined): boolean {
  if (isSummaryComment(body ?? undefined)) {
    return true;
  }
  return /^### Red Alert Bot review(?:\r?\n|$)/.test((body ?? '').trimStart());
}

/** Maps the action decision to the GitHub review state used on create/compare. */
function reviewStateFor(decision: ReviewPlan['decision']): string {
  switch (decision) {
    case 'APPROVE':
      return 'APPROVED';
    case 'REQUEST_CHANGES':
      return 'CHANGES_REQUESTED';
    default:
      return 'COMMENTED';
  }
}

/** One review thread comment with its normalized author identity. */
interface NormalizedThreadComment {
  readonly body: string;
  /** Lowercase login with an optional `[bot]` suffix removed. */
  readonly authorLogin?: string;
}

/** Provider-neutral view of one review thread, produced by both read paths. */
interface NormalizedThread {
  readonly threadId?: string;
  readonly commentId?: number;
  readonly resolved: boolean;
  readonly path?: string;
  readonly line: number | null;
  /** All comments in thread order; `comments[0]` is the root comment. */
  readonly comments: readonly NormalizedThreadComment[];
}

/** Normalizes GitHub logins so `bot[bot]`, `bot`, and case differences compare equal. */
function normalizeLogin(login: string | null | undefined): string | undefined {
  if (typeof login !== 'string') {
    return undefined;
  }
  const normalized = login.trim().replace(/\[bot\]$/i, '').toLowerCase();
  return normalized.length > 0 ? normalized : undefined;
}

/** True only when the comment author matches the configured bot/app login. */
function isBotAuthor(authorLogin: string | undefined, normalizedBotLogin: string | undefined): boolean {
  return (
    authorLogin !== undefined &&
    normalizedBotLogin !== undefined &&
    authorLogin === normalizedBotLogin
  );
}

/** Returns the HTTP status carried by an error object, if any. */
function statusOf(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    const status = (error as { status?: unknown }).status;
    return typeof status === 'number' ? status : undefined;
  }
  return undefined;
}

/**
 * Returns a safe, allowlisted diagnostic for a GraphQL failure: the HTTP status when present or
 * the first allowlisted GraphQL error type/code. The error message/body is never included.
 */
function graphqlFailureDetail(error: unknown): string {
  const status = statusOf(error);
  if (status !== undefined) {
    return `status ${String(status)}`;
  }
  if (typeof error === 'object' && error !== null && 'errors' in error) {
    const errors = (error as { errors?: unknown }).errors;
    if (Array.isArray(errors)) {
      for (const entry of errors) {
        if (typeof entry !== 'object' || entry === null) {
          continue;
        }
        const type = (entry as { type?: unknown }).type;
        const extensions = (entry as { extensions?: unknown }).extensions;
        const code =
          typeof extensions === 'object' && extensions !== null && 'code' in extensions
            ? (extensions as { code?: unknown }).code
            : undefined;
        const candidate = typeof type === 'string' ? type : typeof code === 'string' ? code : undefined;
        if (candidate !== undefined && /^[A-Z][A-Z0-9_]{0,63}$/.test(candidate)) {
          return `type ${candidate}`;
        }
      }
    }
  }
  return 'status unknown';
}

/** Removes hidden HTML comments, trims and bounds a developer reply. */
function sanitizeDeveloperReply(body: string, maxChars: number): string {
  const visible = body.replace(/<!--[\s\S]*?-->/g, '').trim();
  return visible.slice(0, maxChars);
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

/** Accepts only a reliable 1-based line; anything else is omitted. */
function validLine(line: number | null | undefined): number | undefined {
  return typeof line === 'number' && Number.isInteger(line) && line >= 1 ? line : undefined;
}

/**
 * Maps normalized threads to one `ExistingThread` per fingerprint found in the bot root comment.
 * The root must be authored by the configured bot and carry the hidden marker; replies are
 * classified as human exclusively by authorship, never by markers in their bodies.
 */
function toExistingThreads(
  threads: readonly NormalizedThread[],
  normalizedBotLogin: string | undefined,
): ExistingThread[] {
  const result: ExistingThread[] = [];
  for (const thread of threads) {
    const root = thread.comments[0];
    if (root === undefined || !isBotAuthor(root.authorLogin, normalizedBotLogin)) {
      continue;
    }
    const markers = parseFindingMarkers(root.body);
    if (markers.length === 0) {
      continue;
    }
    const humanBodies = thread.comments
      .filter((comment) => !isBotAuthor(comment.authorLogin, normalizedBotLogin))
      .map((comment) => comment.body);
    const lastHuman = humanBodies[humanBodies.length - 1];
    const developerReply =
      lastHuman === undefined ? undefined : sanitizeDeveloperReply(lastHuman, MAX_REPLY_CHARS);
    const bodySummary = summarize(root.body, MAX_SUMMARY_CHARS);
    // A root carrying several findings cannot attribute its line unambiguously to each one.
    const line = markers.length === 1 ? validLine(thread.line) : undefined;
    for (const marker of markers) {
      result.push({
        fingerprint: marker.fingerprint,
        resolved: thread.resolved,
        bodySummary,
        ...(marker.ruleId !== undefined ? { ruleId: marker.ruleId } : {}),
        ...(thread.threadId !== undefined ? { threadId: thread.threadId } : {}),
        ...(thread.commentId !== undefined ? { commentId: thread.commentId } : {}),
        ...(thread.path !== undefined ? { file: thread.path } : {}),
        ...(line !== undefined ? { line } : {}),
        ...(developerReply !== undefined && developerReply.length > 0
          ? { developerReply }
          : {}),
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
  /** Configured bot/app login; required to trust bot-authored reviews for unlock/dismiss. */
  readonly botLogin?: string | undefined;
}

/** GitHub adapter backed by GraphQL (threads) and REST (reviews, comments). */
export class GitHubProviderAdapter implements GitProviderAdapter {
  readonly summaryInReview = true;
  private writable = true;
  private readonly client: GitHubClient;
  private readonly logger: Logger;
  private readonly botLogin: string | undefined;
  private readonly normalizedBotLogin: string | undefined;

  constructor(options: GitHubProviderAdapterOptions) {
    this.client = options.client;
    this.logger = options.logger;
    this.botLogin = options.botLogin?.trim();
    this.normalizedBotLogin = normalizeLogin(options.botLogin);
  }

  get canWrite(): boolean {
    return this.writable;
  }

  async readThreads(pr: PrRef): Promise<readonly ExistingThread[]> {
    try {
      const nodes = await this.fetchGraphqlThreads(pr);
      return toExistingThreads(nodes.map(normalizeGraphqlThread), this.normalizedBotLogin);
    } catch (error) {
      this.logger.warn(
        `GraphQL review threads unavailable (status ${statusOf(error) ?? 'unknown'}); using REST fallback.`,
      );
      let restThreads: NormalizedThread[];
      try {
        restThreads = await this.fetchRestThreads(pr);
      } catch (restError) {
        // Collapse both read paths into a safe error carrying only the REST status; the
        // original error body/message is never propagated or logged here.
        throw new ThreadReadError(statusOf(restError));
      }
      return toExistingThreads(restThreads, this.normalizedBotLogin);
    }
  }

  async publishReview(
    pr: PrRef,
    plan: ReviewPlan,
    options?: PublishOptions,
  ): Promise<PublishOutcome> {
    if (!plan.hasChanges && options?.cleanReview !== true) {
      return { posted: false, degraded: false };
    }
    if (!this.writable) {
      return { posted: false, degraded: true, reason: 'forbidden' };
    }

    const body = buildReviewBody(plan.outOfDiffFindings);
    const comments = toInlineComments(plan.inlineComments);
    let existing: RestReview | undefined;
    try {
      existing = await this.findSummaryReview(pr);
    } catch (error) {
      return this.handleWriteFailure(error);
    }

    // The review body can be updated in place. New inline comments are posted
    // individually when the head SHA is available, so the review is not duplicated.
    // GitHub cannot change a review's state in place; a verdict transition still
    // requires a new review.
    if (
      existing !== undefined &&
      existing.state === reviewStateFor(plan.decision) &&
      (comments.length === 0 || options?.commitId !== undefined)
    ) {
      try {
        await this.client.rest.pulls.updateReview({
          owner: pr.owner,
          repo: pr.repo,
          pull_number: pr.number,
          review_id: existing.id,
          body,
        });
        if (options?.commitId !== undefined) {
          for (const comment of comments) {
            await this.client.rest.pulls.createReviewComment({
              owner: pr.owner,
              repo: pr.repo,
              pull_number: pr.number,
              commit_id: options.commitId,
              path: comment.path,
              line: comment.line,
              side: comment.side,
              body: comment.body,
            });
          }
        }
        return { posted: true, degraded: false };
      } catch (error) {
        return this.handleWriteFailure(error);
      }
    }

    try {
      await this.createReview(pr, plan.decision, body, comments);
      return { posted: true, degraded: false };
    } catch (error) {
      const status = statusOf(error);
      if (plan.decision === 'APPROVE' && status === 422) {
        this.logger.warn('APPROVE is not allowed for this token; publishing fallback COMMENT first.');
        try {
          await this.createReview(pr, 'COMMENT', body, comments);
        } catch (retryError) {
          return this.handleWriteFailure(retryError);
        }
        // Only clear blocking state after the substitute review is published and only when
        // the orchestrator explicitly authorized unlock (fail-closed).
        const dismissedReviews =
          options?.unlockAuthorized === true
            ? await this.dismissBotChangesRequestedReviews(
                pr,
                BLOCKING_REVIEW_DISMISS_MESSAGE,
              )
            : 0;
        return {
          posted: true,
          degraded: true,
          reason: 'not-allowed-approve',
          ...(dismissedReviews > 0 ? { dismissedReviews } : {}),
        };
      }
      return this.handleWriteFailure(error);
    }
  }

  async resolveThread(_pr: PrRef, thread: ExistingThread): Promise<ResolveOutcome> {
    if (!this.writable) {
      return 'skipped';
    }
    if (thread.threadId === undefined) {
      this.logger.warn('Native thread resolution unavailable (missing thread id); leaving thread open.');
      return 'skipped';
    }
    try {
      await this.client.graphql<unknown>(RESOLVE_THREAD_MUTATION, { threadId: thread.threadId });
      return 'resolved';
    } catch (error) {
      this.logger.warn(
        `Native thread resolution failed (${graphqlFailureDetail(error)}); leaving thread open.`,
      );
      return 'skipped';
    }
  }

  async upsertSummary(pr: PrRef, body: string): Promise<void> {
    if (!this.writable) {
      return;
    }
    try {
      const existing = await this.findSummaryReview(pr);
      if (existing === undefined) {
        return;
      }
      await this.client.rest.pulls.updateReview({
        owner: pr.owner,
        repo: pr.repo,
        pull_number: pr.number,
        review_id: existing.id,
        body,
      });
    } catch (error) {
      if (statusOf(error) === 403) {
        this.handleWriteFailure(error);
        return;
      }
      throw error;
    }
  }

  private isOwnBotReview(review: RestReview): boolean {
    if (!isBotReviewBody(review.body)) {
      return false;
    }
    if (this.botLogin === undefined || this.botLogin.length === 0) {
      return false;
    }
    const author = normalizeLogin(review.user?.login);
    return (
      author !== undefined &&
      this.normalizedBotLogin !== undefined &&
      author === this.normalizedBotLogin
    );
  }

  async readActiveChangesRequestedReview(pr: PrRef): Promise<ActiveBlockingReview | undefined> {
    const reviews = await this.client.paginate<RestReview>(
      'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews',
      { owner: pr.owner, repo: pr.repo, pull_number: pr.number, per_page: 100 },
    );
    let latestDecisive: RestReview | undefined;
    for (const review of reviews) {
      if (!this.isOwnBotReview(review)) {
        continue;
      }
      if (review.state === 'CHANGES_REQUESTED' || review.state === 'APPROVED') {
        latestDecisive = review;
      }
    }
    if (latestDecisive === undefined || latestDecisive.state !== 'CHANGES_REQUESTED') {
      return undefined;
    }
    return typeof latestDecisive.id === 'number'
      ? { reviewId: latestDecisive.id }
      : undefined;
  }

  async dismissReview(pr: PrRef, reviewId: number, message: string): Promise<PublishOutcome> {
    if (!this.writable) {
      return { posted: false, degraded: true, reason: 'forbidden' };
    }
    const pulls = this.client.rest.pulls;
    if (typeof pulls.dismissReview !== 'function') {
      return { posted: false, degraded: true, reason: 'not-allowed-dismiss' };
    }
    try {
      await pulls.dismissReview({
        owner: pr.owner,
        repo: pr.repo,
        pull_number: pr.number,
        review_id: reviewId,
        message,
      });
      return { posted: true, degraded: false };
    } catch (error) {
      const status = statusOf(error);
      if (status === 403) {
        return this.handleWriteFailure(error);
      }
      if (status === 422) {
        return { posted: false, degraded: true, reason: 'not-allowed-dismiss' };
      }
      throw error;
    }
  }

  /** Dismisses every active bot-authored CHANGES_REQUESTED review on the pull request. */
  private async dismissBotChangesRequestedReviews(pr: PrRef, message: string): Promise<number> {
    const pulls = this.client.rest.pulls;
    if (typeof pulls.dismissReview !== 'function') {
      return 0;
    }
    let reviews: readonly RestReview[];
    try {
      reviews = await this.client.paginate<RestReview>(
        'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews',
        { owner: pr.owner, repo: pr.repo, pull_number: pr.number, per_page: 100 },
      );
    } catch (error) {
      this.logger.warn(
        `Could not list reviews for dismissal (status ${statusOf(error) ?? 'unknown'}).`,
      );
      return 0;
    }
    let dismissed = 0;
    for (const review of reviews) {
      if (
        typeof review.id !== 'number' ||
        review.state !== 'CHANGES_REQUESTED' ||
        !this.isOwnBotReview(review)
      ) {
        continue;
      }
      try {
        await pulls.dismissReview({
          owner: pr.owner,
          repo: pr.repo,
          pull_number: pr.number,
          review_id: review.id,
          message,
        });
        dismissed += 1;
      } catch (error) {
        this.logger.warn(
          `Could not dismiss bot review ${String(review.id)} (status ${statusOf(error) ?? 'unknown'}).`,
        );
      }
    }
    return dismissed;
  }

  /** Finds the latest bot review carrying the consolidated summary marker (or legacy header). */
  private async findSummaryReview(pr: PrRef): Promise<RestReview | undefined> {
    const reviews = await this.client.paginate<RestReview>(
      'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews',
      { owner: pr.owner, repo: pr.repo, pull_number: pr.number, per_page: 100 },
    );
    let found: RestReview | undefined;
    for (const review of reviews) {
      if (!isBotReviewBody(review.body)) {
        continue;
      }
      if (this.botLogin !== undefined && this.botLogin.length > 0 && !this.isOwnBotReview(review)) {
        continue;
      }
      found = review;
    }
    return found;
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
      const toComment = (comment: RestReviewComment): NormalizedThreadComment => {
        const authorLogin = normalizeLogin(comment.user?.login);
        return { body: comment.body, ...(authorLogin !== undefined ? { authorLogin } : {}) };
      };
      threads.push({
        commentId: root.id,
        resolved: false,
        ...(root.path !== undefined ? { path: root.path } : {}),
        line: root.line ?? root.original_line ?? null,
        comments: [root, ...replies].map(toComment),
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

/** Maps a GraphQL thread node to the provider-neutral shape, preserving author logins. */
function normalizeGraphqlThread(node: GqlThread): NormalizedThread {
  const comments: NormalizedThreadComment[] = node.comments.nodes.map((comment) => {
    const authorLogin = normalizeLogin(comment.author?.login);
    return {
      body: comment.body,
      ...(authorLogin !== undefined ? { authorLogin } : {}),
    };
  });
  const root = node.comments.nodes[0];
  const commentId = root?.databaseId;
  const path = node.path ?? undefined;
  return {
    threadId: node.id,
    ...(typeof commentId === 'number' ? { commentId } : {}),
    resolved: node.isResolved,
    ...(path !== undefined ? { path } : {}),
    // GitHub returns line:null once later commits change the anchored lines; keep originalLine.
    line: node.line ?? node.originalLine ?? null,
    comments,
  };
}
