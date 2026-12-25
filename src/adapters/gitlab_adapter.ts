/**
 * GitLab implementation of `GitProviderAdapter` against the REST v4 API.
 *
 * Transport is injected (`FetchLike`) and time is never read, so the adapter runs
 * fully offline during tests. It never imports a GitLab SDK and never reads
 * `process.env` directly: runner variables arrive through `options.env`.
 * Comment bodies must already be redacted by the caller; this adapter never logs
 * tokens, request bodies, note bodies or URL credentials.
 */
import type { FetchLike, Logger } from '../client/api_client';
import { ActionError, ActionErrorCode, ThreadReadError } from '../domain/errors';
import {
  formatFindingMarker,
  isBotComment,
  isSummaryComment,
  parseFindingMarkers,
} from '../domain/fingerprint';
import type { Finding, InlineComment, PublishOutcome, ReviewPlan } from '../domain/models';
import type { ExistingThread } from '../domain/models';
import type { GitProviderAdapter, PrRef, ResolveOutcome } from './git_provider';

/** Maximum characters kept from a bot note when building `bodySummary`. */
const MAX_SUMMARY_CHARS = 200;
/** Maximum characters kept from a developer reply. */
const MAX_REPLY_CHARS = 4_000;
/** Hard cap on discussion pages read, guarding against loops and huge MRs. */
const MAX_PAGES = 10;
/** Default page size for paginated endpoints. */
const DEFAULT_PER_PAGE = 100;

/** HTTP method + query the adapter needs; kept minimal for the injected transport. */
interface Request {
  readonly method: 'GET' | 'POST' | 'PUT';
  readonly path: string;
  readonly form?: string;
  readonly json?: Record<string, unknown>;
}

/** Diff shas required to anchor positioned notes. */
interface DiffRefs {
  readonly base_sha?: string;
  readonly head_sha?: string;
  readonly start_sha?: string;
}

/** A `fallbackFindings` entry queued by `publishReview` for `upsertSummary`. */
interface FallbackFinding {
  readonly path: string;
  readonly line: number;
  readonly body: string;
}

/** Constructor options for `GitLabProviderAdapter`. */
export interface GitLabAdapterOptions {
  /** API base URL, e.g. `https://gitlab.com/api/v4` (no trailing slash required). */
  readonly baseUrl: string;
  readonly token: string;
  /** Which header carries the token: `PRIVATE-TOKEN` or `JOB-TOKEN`. */
  readonly authHeader: 'PRIVATE-TOKEN' | 'JOB-TOKEN';
  readonly fetch: FetchLike;
  readonly logger: Logger;
  /** Runner fallbacks for `diff_refs`, injected by `createRunnerDeps`. */
  readonly env?: {
    readonly CI_COMMIT_SHA?: string | undefined;
    readonly CI_MERGE_REQUEST_DIFF_BASE_SHA?: string | undefined;
  };
  /** Page size for paginated endpoints (default 100). */
  readonly perPage?: number;
}

interface RawNote {
  readonly id?: number;
  readonly body?: string | null;
  readonly resolvable?: boolean;
  readonly resolved?: boolean;
  readonly system?: boolean;
  readonly position?: { readonly new_path?: string; readonly new_line?: number } | null;
}

interface RawDiscussion {
  readonly id?: string;
  readonly notes?: readonly RawNote[];
  readonly resolved?: boolean;
}

interface RawMergeRequest {
  readonly diff_refs?: DiffRefs | null;
}

interface RawNoteListResponse {
  readonly [index: number]: unknown;
}

/** Removes hidden HTML comments, trims and bounds a developer reply. */
function sanitizeDeveloperReply(body: string, maxChars: number): string {
  return body.replace(/<!--[\s\S]*?-->/g, '').trim().slice(0, maxChars);
}

/** First non-empty line of a note body, hidden markers removed, capped in length. */
function summarize(body: string, maxChars: number): string {
  const visible = body.replace(/<!--[\s\S]*?-->/g, '');
  const firstLine = visible
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return (firstLine ?? '').slice(0, maxChars);
}

/** Builds the `application/x-www-form-urlencoded` body for a positioned note. */
function encodePosition(
  body: string,
  comment: { readonly path: string; readonly line: number },
  refs: { readonly baseSha: string; readonly headSha: string; readonly startSha: string },
): string {
  const fields: [string, string][] = [
    ['body', body],
    ['position[position_type]', 'text'],
    ['position[base_sha]', refs.baseSha],
    ['position[head_sha]', refs.headSha],
    ['position[start_sha]', refs.startSha],
    ['position[new_path]', comment.path],
    ['position[new_line]', String(comment.line)],
  ];
  return fields.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
}

/** GitLab adapter backed by the REST v4 merge request / discussion API. */
export class GitLabProviderAdapter implements GitProviderAdapter {
  private writable = true;
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly authHeader: 'PRIVATE-TOKEN' | 'JOB-TOKEN';
  private readonly fetchImpl: FetchLike;
  private readonly logger: Logger;
  private readonly env: {
    readonly CI_COMMIT_SHA?: string | undefined;
    readonly CI_MERGE_REQUEST_DIFF_BASE_SHA?: string | undefined;
  };
  private readonly perPage: number;
  private readonly fallbackFindings: FallbackFinding[] = [];

  constructor(options: GitLabAdapterOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token;
    this.authHeader = options.authHeader;
    this.fetchImpl = options.fetch;
    this.logger = options.logger;
    this.env = options.env ?? {};
    this.perPage = options.perPage ?? DEFAULT_PER_PAGE;
  }

  get canWrite(): boolean {
    return this.writable;
  }

  async readThreads(pr: PrRef): Promise<readonly ExistingThread[]> {
    const discussions = await this.fetchDiscussions(pr);
    const threads: ExistingThread[] = [];
    for (const discussion of discussions) {
      threads.push(...this.toExistingThreads(discussion));
    }
    return threads;
  }

  async publishReview(pr: PrRef, plan: ReviewPlan): Promise<PublishOutcome> {
    if (!plan.hasChanges) {
      return { posted: false, degraded: false };
    }
    if (!this.writable) {
      return { posted: false, degraded: true, reason: 'forbidden' };
    }

    const refs = await this.resolvePositionRefs(pr);
    let degraded = false;
    let inlinePosted = 0;
    let fallbackPosted = 0;
    let positionRejected = false;

    for (const comment of plan.inlineComments) {
      const queued = await this.postInline(pr, comment, refs);
      if (queued === 'posted') {
        inlinePosted += 1;
      } else if (queued === 'fallback') {
        fallbackPosted += 1;
        positionRejected = true;
      } else if (queued === 'forbidden') {
        return { posted: false, degraded: true, reason: 'forbidden' };
      } else {
        degraded = degraded || queued === 'degraded';
      }
    }

    for (const finding of plan.outOfDiffFindings) {
      this.fallbackFindings.push(toFallbackEntry(finding));
      fallbackPosted += 1;
    }

    this.logger.info(
      `gitlab: publish (inline=${inlinePosted}, fallback=${fallbackPosted}, degraded=${degraded})`,
    );

    const posted = inlinePosted > 0 || fallbackPosted > 0;
    if (positionRejected) {
      return { posted, degraded: true, reason: 'position-rejected' };
    }
    return { posted, degraded };
  }

  async resolveThread(pr: PrRef, thread: ExistingThread, headSha: string): Promise<ResolveOutcome> {
    if (!this.writable) {
      return 'skipped';
    }
    if (thread.threadId === undefined) {
      return 'skipped';
    }

    const resolved = await this.call(pr, {
      method: 'PUT',
      path: this.discussionPath(pr, thread.threadId, '?resolved=true'),
    });

    if (resolved.status === 200) {
      return 'resolved';
    }
    if (resolved.status === 403 || resolved.status === 404) {
      return this.replyResolved(pr, thread, headSha);
    }
    if (resolved.status >= 500) {
      return this.replyResolved(pr, thread, headSha);
    }
    throw new ActionError(ActionErrorCode.VALIDATION, 'gitlab: unexpected status resolving discussion');
  }

  async upsertSummary(pr: PrRef, body: string): Promise<void> {
    if (!this.writable) {
      return;
    }
    const merged = this.composeSummaryBody(body);
    const listResult = await this.call(pr, {
      method: 'GET',
      path: this.notesPath(pr, `?per_page=${this.perPage}&sort=asc`),
    });
    if (listResult.status === 403) {
      this.disableWrites();
      return;
    }
    if (listResult.status !== 200) {
      throw new ActionError(ActionErrorCode.VALIDATION, 'gitlab: unexpected status listing notes');
    }

    const notes = this.parseNotes(listResult.body);
    const existing = notes.find((note) => isSummaryComment(note.body ?? undefined));
    const writeResult =
      existing !== undefined && typeof existing.id === 'number'
        ? await this.call(pr, {
            method: 'PUT',
            path: `/projects/${encodeURIComponent(slug(pr))}/merge_requests/${pr.number}/notes/${existing.id}`,
            form: `body=${encodeURIComponent(merged)}`,
          })
        : await this.call(pr, {
            method: 'POST',
            path: this.notesPath(pr),
            form: `body=${encodeURIComponent(merged)}`,
          });

    if (writeResult.status === 403) {
      this.disableWrites();
      return;
    }
    if (writeResult.status !== 200 && writeResult.status !== 201) {
      throw new ActionError(ActionErrorCode.VALIDATION, 'gitlab: unexpected status writing summary note');
    }
  }

  /** Reads a merge request's `diff_refs`, cached by `head_sha`. */
  private async resolvePositionRefs(
    pr: PrRef,
  ): Promise<{ readonly baseSha?: string | undefined; readonly headSha?: string | undefined; readonly startSha?: string | undefined }> {
    const refs = await this.fetchDiffRefs(pr);
    const baseSha = refs?.base_sha;
    const headSha = refs?.head_sha ?? this.env.CI_COMMIT_SHA;
    const startSha = refs?.start_sha ?? refs?.base_sha ?? this.env.CI_MERGE_REQUEST_DIFF_BASE_SHA;

    if (baseSha === undefined || headSha === undefined || startSha === undefined) {
      const missing = [
        baseSha === undefined ? 'base_sha' : undefined,
        startSha === undefined ? 'start_sha' : undefined,
        headSha === undefined ? 'head_sha' : undefined,
      ]
        .filter((value): value is string => value !== undefined)
        .join(',');
      this.logger.info(`gitlab: diff_refs incomplete (missing=${missing})`);
    }
    return { baseSha, headSha, startSha };
  }

  private async fetchDiffRefs(pr: PrRef): Promise<DiffRefs | undefined> {
    const result = await this.call(pr, { method: 'GET', path: this.mrPath(pr) });
    if (result.status !== 200) {
      this.logger.warn(`gitlab: merge request fetch failed (status=${result.status}); using env fallbacks`);
      return undefined;
    }
    const parsed = this.parseMergeRequest(result.body);
    return parsed.diff_refs ?? undefined;
  }

  private async fetchDiscussions(pr: PrRef): Promise<readonly RawDiscussion[]> {
    const discussions: RawDiscussion[] = [];
    let page = 1;
    for (;;) {
      const result = await this.call(pr, {
        method: 'GET',
        path: this.discussionsPath(pr, `?per_page=${this.perPage}&page=${page}`),
      });
      if (result.status !== 200) {
        // Safe failure: carries only the HTTP status so the resilient reader can classify
        // retry/permission. Parse errors below stay `ActionError(VALIDATION)` (not retryable).
        throw new ThreadReadError(result.status);
      }
      const items = this.parseDiscussions(result.body);
      discussions.push(...items);

      const nextPage = result.headers.get('X-Next-Page') ?? '';
      if (nextPage.trim().length === 0) {
        break;
      }
      if (page >= MAX_PAGES) {
        this.logger.info(`gitlab: discussions page cap reached (pages=${MAX_PAGES})`);
        break;
      }
      page = Number.parseInt(nextPage, 10);
      if (!Number.isFinite(page) || page <= 0) {
        break;
      }
    }
    this.logger.info(`gitlab: read threads (pages-capped=${MAX_PAGES}, threads=${discussions.length})`);
    return discussions;
  }

  private toExistingThreads(discussion: RawDiscussion): ExistingThread[] {
    if (typeof discussion.id !== 'string') {
      return [];
    }
    const notes: readonly RawNote[] = Array.isArray(discussion.notes) ? discussion.notes : [];
    const botNotes = notes.filter((note) => isBotComment(note.body ?? undefined));
    if (botNotes.length === 0) {
      return [];
    }
    const humanBodies = notes
      .filter((note) => !isBotComment(note.body ?? undefined) && note.system !== true)
      .map((note) => note.body ?? '');
    const lastHuman = humanBodies[humanBodies.length - 1];
    const developerReply =
      lastHuman === undefined ? undefined : sanitizeDeveloperReply(lastHuman, MAX_REPLY_CHARS);
    const firstBot = botNotes[0];
    if (firstBot === undefined) {
      return [];
    }
    const resolved = discussion.resolved ?? notes.some((note) => note.resolvable === true && note.resolved !== true);
    const path = firstBot.position?.new_path;
    const line = firstBot.position?.new_line;
    const bodySummary = summarize(firstBot.body ?? '', MAX_SUMMARY_CHARS);

    const result: ExistingThread[] = [];
    for (const marker of parseFindingMarkers(firstBot.body ?? undefined)) {
      result.push({
        fingerprint: marker.fingerprint,
        threadId: discussion.id,
        resolved,
        bodySummary,
        ...(marker.ruleId !== undefined ? { ruleId: marker.ruleId } : {}),
        ...(typeof firstBot.id === 'number' ? { commentId: firstBot.id } : {}),
        ...(path !== undefined ? { file: path } : {}),
        ...(typeof line === 'number' ? { line } : {}),
        ...(developerReply !== undefined && developerReply.length > 0
          ? { developerReply }
          : {}),
      });
    }
    return result;
  }

  /** Posts one inline note. Returns how it was handled. */
  private async postInline(
    pr: PrRef,
    comment: InlineComment,
    refs: { readonly baseSha?: string | undefined; readonly headSha?: string | undefined; readonly startSha?: string | undefined },
  ): Promise<'posted' | 'fallback' | 'forbidden' | 'degraded'> {
    if (refs.baseSha === undefined || refs.headSha === undefined || refs.startSha === undefined) {
      this.fallbackFindings.push({ path: comment.path, line: comment.line, body: comment.body });
      return 'fallback';
    }

    const form = encodePosition(
      comment.body,
      { path: comment.path, line: comment.line },
      { baseSha: refs.baseSha, headSha: refs.headSha, startSha: refs.startSha },
    );
    const result = await this.call(pr, { method: 'POST', path: this.discussionsPath(pr), form });

    if (result.status === 201 || result.status === 200) {
      return 'posted';
    }
    if (result.status === 400 || result.status === 422) {
      this.fallbackFindings.push({ path: comment.path, line: comment.line, body: comment.body });
      return 'fallback';
    }
    if (result.status === 403) {
      this.disableWrites();
      return 'forbidden';
    }
    this.fallbackFindings.push({ path: comment.path, line: comment.line, body: comment.body });
    return 'degraded';
  }

  private async replyResolved(
    pr: PrRef,
    thread: ExistingThread,
    headSha: string,
  ): Promise<ResolveOutcome> {
    if (thread.threadId === undefined) {
      return 'skipped';
    }
    const shortSha = headSha.slice(0, 7);
    const body = `Resolved in commit ${shortSha}\n\n${formatFindingMarker(thread.fingerprint, thread.ruleId)}`;
    const result = await this.call(pr, {
      method: 'POST',
      path: this.discussionPath(pr, thread.threadId, '/notes'),
      form: `body=${encodeURIComponent(body)}`,
    });
    if (result.status === 201 || result.status === 200) {
      return 'replied';
    }
    if (result.status === 403) {
      this.disableWrites();
      return 'skipped';
    }
    return 'skipped';
  }

  /** Appends queued fallback findings to the summary body once per run. */
  private composeSummaryBody(body: string): string {
    if (this.fallbackFindings.length === 0) {
      return body;
    }
    const sections = this.fallbackFindings.map((finding) =>
      [`- \`${finding.path}:${finding.line}\``, finding.body].join('\n'),
    );
    this.fallbackFindings.length = 0;
    return `${body}\n\n${sections.join('\n\n')}`;
  }

  private parseMergeRequest(body: string): RawMergeRequest {
    const parsed: unknown = safeJson(body);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new ActionError(ActionErrorCode.VALIDATION, 'gitlab: unexpected merge request payload');
    }
    return parsed;
  }

  private parseDiscussions(body: string): readonly RawDiscussion[] {
    const parsed: unknown = safeJson(body);
    if (!Array.isArray(parsed)) {
      throw new ActionError(ActionErrorCode.VALIDATION, 'gitlab: unexpected discussions payload');
    }
    return parsed as readonly RawDiscussion[];
  }

  private parseNotes(body: string): readonly RawNote[] {
    const parsed: unknown = safeJson(body);
    if (!Array.isArray(parsed)) {
      throw new ActionError(ActionErrorCode.VALIDATION, 'gitlab: unexpected notes payload');
    }
    return (parsed as RawNoteListResponse) as readonly RawNote[];
  }

  private mrPath(pr: PrRef): string {
    return `/projects/${encodeURIComponent(slug(pr))}/merge_requests/${pr.number}`;
  }

  private discussionsPath(pr: PrRef, query = ''): string {
    return `/projects/${encodeURIComponent(slug(pr))}/merge_requests/${pr.number}/discussions${query}`;
  }

  private notesPath(pr: PrRef, query = ''): string {
    return `/projects/${encodeURIComponent(slug(pr))}/merge_requests/${pr.number}/notes${query}`;
  }

  private discussionPath(pr: PrRef, discussionId: string, suffix = ''): string {
    return `/projects/${encodeURIComponent(slug(pr))}/merge_requests/${pr.number}/discussions/${encodeURIComponent(
      discussionId,
    )}${suffix}`;
  }

  private async call(
    _pr: PrRef,
    request: Request,
  ): Promise<{ readonly status: number; readonly body: string; readonly headers: Headers }> {
    const headers: Record<string, string> = {
      [this.authHeader]: this.token,
      Accept: 'application/json',
    };
    const init: RequestInit = { method: request.method, headers };
    if (request.form !== undefined) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      init.body = request.form;
    } else if (request.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(request.json);
    }
    const response = await this.fetchImpl(`${this.baseUrl}${request.path}`, init);
    const body = await response.text();
    return { status: response.status, body, headers: response.headers };
  }

  private disableWrites(): void {
    if (this.writable) {
      this.logger.warn('Review publishing skipped: token is read-only.');
    }
    this.writable = false;
  }
}

function slug(pr: PrRef): string {
  return `${pr.owner}/${pr.repo}`;
}

/** Maps an out-of-diff finding to a fallback entry with its hidden marker preserved. */
function toFallbackEntry(finding: Finding): FallbackFinding {
  const path = finding.file ?? '';
  const line = finding.line ?? 0;
  const header = `- **[${finding.severity}] ${finding.title}**`;
  const marker = formatFindingMarker(finding.fingerprint, finding.ruleId);
  return { path, line, body: `${header}\n  ${marker}` };
}

function safeJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}
