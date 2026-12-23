/**
 * Pure event guard for the workflow triggers that can re-run the Action.
 * Zero I/O: the parsed webhook payload and event name are injected.
 *
 * Loop-prevention rules:
 *  - `pull_request` / `review_requested` only runs when the requested reviewer is the
 *    Action's own bot/app actor.
 *  - `pull_request_review_thread` only runs when at least one comment in the thread carries
 *    the Red Alert Bot finding fingerprint marker.
 */
import { FINDING_MARKER } from '../domain/fingerprint.js';

/** Minimal shape of the event fields inspected by the guard. */
export interface GuardEventPayload {
  readonly action?: string | undefined;
  readonly requested_reviewer?:
    | {
        readonly login?: string | null | undefined;
        readonly type?: string | null | undefined;
      }
    | null
    | undefined;
  readonly thread?:
    | {
        readonly node_id?: string | null | undefined;
        readonly body?: string | null | undefined;
        readonly comments?:
          | readonly unknown[]
          | { readonly nodes?: readonly unknown[] | undefined }
          | null
          | undefined;
        readonly comment?:
    | {
        readonly body?: string | null | undefined;
        readonly user?: { readonly login?: string | null | undefined } | null | undefined;
        readonly author?: { readonly login?: string | null | undefined } | null | undefined;
      }
    | null
    | undefined;
      }
    | null
    | undefined;
  readonly comment?:
    | {
        readonly body?: string | null | undefined;
        readonly user?: { readonly login?: string | null | undefined } | null | undefined;
        readonly author?: { readonly login?: string | null | undefined } | null | undefined;
      }
    | null
    | undefined;
  readonly pull_request?:
    | {
        readonly number?: number | undefined;
        readonly base?: unknown;
        readonly head?: unknown;
        readonly title?: string | null | undefined;
        readonly body?: string | null | undefined;
      }
    | null
    | undefined;
}

/** Inputs that influence whether the current event should be processed. */
export interface EventGuardOptions {
  /** Value of `GITHUB_EVENT_NAME`, when available. */
  readonly eventName?: string | undefined;
  /** Configured bot/app login (`bot-login` input), when available. */
  readonly botLogin?: string | undefined;
}

/** Decision produced for one event. */
export interface EventGuardDecision {
  readonly allowed: boolean;
  /** `true` for re-request and review-thread events, which ask for a fresh attempt. */
  readonly forceReanalyze: boolean;
  readonly reason?: string | undefined;
}

const FINDING_MARKER_PATTERN = new RegExp(`<!--\\s*${FINDING_MARKER}:`);

/** Returns the trimmed, lowercase event name, or the inferred event from the payload. */
function eventNameOf(payload: GuardEventPayload, explicit: string | undefined): string {
  const normalized = (explicit ?? '').trim().toLowerCase();
  if (normalized.length > 0) {
    return normalized;
  }
  const action = (payload.action ?? '').trim().toLowerCase();
  if (payload.thread !== undefined || action === 'resolved' || action === 'unresolved') {
    return 'pull_request_review_thread';
  }
  return 'pull_request';
}

/** Returns `true` only when the reviewer matches the configured bot/app login. */
export function isActionBotReviewer(
  reviewer: GuardEventPayload['requested_reviewer'],
  botLogin: string | undefined,
): boolean {
  const login = reviewer?.login?.trim();
  const configured = botLogin?.trim();
  if (login === undefined || login.length === 0) {
    return false;
  }
  if (configured === undefined || configured.length === 0) {
    return false;
  }
  return login.toLowerCase() === configured.toLowerCase();
}

/** One comment body and its author login, when carried by the payload. */
interface ThreadCommentEntry {
  readonly body: string;
  readonly authorLogin?: string | undefined;
}

/** Extracts author login from common GitHub payload shapes (`user.login` / `author.login`). */
function authorLoginOf(value: object): string | undefined {
  const record = value as {
    user?: { login?: unknown } | null;
    author?: { login?: unknown } | null;
    login?: unknown;
  };
  for (const candidate of [record.user?.login, record.author?.login, record.login]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return undefined;
}

/** Collects every comment body and author carried by a review-thread payload, defensively. */
function collectThreadComments(payload: GuardEventPayload): ThreadCommentEntry[] {
  const entries: ThreadCommentEntry[] = [];
  const push = (value: unknown): void => {
    if (typeof value === 'string') {
      entries.push({ body: value });
      return;
    }
    if (typeof value !== 'object' || value === null) {
      return;
    }
    const body = (value as { body?: unknown }).body;
    if (typeof body !== 'string') {
      return;
    }
    const authorLogin = authorLoginOf(value);
    entries.push({
      body,
      ...(authorLogin !== undefined ? { authorLogin } : {}),
    });
  };
  const thread = payload.thread;
  if (thread !== null && thread !== undefined) {
    push(thread.body);
    push(thread.comment);
    const comments = thread.comments;
    if (Array.isArray(comments)) {
      for (const comment of comments) {
        push(comment);
      }
    } else if (comments !== null && comments !== undefined && typeof comments === 'object') {
      const nodes = (comments as { nodes?: unknown }).nodes;
      if (Array.isArray(nodes)) {
        for (const comment of nodes) {
          push(comment);
        }
      }
    }
  }
  push(payload.comment);
  return entries;
}

/** Returns `true` only when a thread comment by the configured bot carries the marker. */
export function threadHasRedAlertMarker(
  payload: GuardEventPayload,
  botLogin: string | undefined,
): boolean {
  const configured = botLogin?.trim().toLowerCase();
  if (configured === undefined || configured.length === 0) {
    return false;
  }
  return collectThreadComments(payload).some(
    (entry) =>
      FINDING_MARKER_PATTERN.test(entry.body) &&
      entry.authorLogin?.toLowerCase() === configured,
  );
}

/**
 * Decides whether the current event should be processed and whether it forces reanalysis.
 * Pure: identical payload/options always produce the same decision.
 */
export function evaluateEventGuard(
  payload: GuardEventPayload,
  options: EventGuardOptions = {},
): EventGuardDecision {
  const eventName = eventNameOf(payload, options.eventName);
  const action = (payload.action ?? '').trim().toLowerCase();

  const isThreadEvent =
    eventName === 'pull_request_review_thread' ||
    payload.thread !== undefined ||
    action === 'resolved' ||
    action === 'unresolved';
  if (isThreadEvent) {
    if (!threadHasRedAlertMarker(payload, options.botLogin)) {
      return {
        allowed: false,
        forceReanalyze: false,
        reason: 'thread has no Red Alert Bot finding marker',
      };
    }
    return { allowed: true, forceReanalyze: true };
  }

  if (eventName === 'pull_request' && action === 'review_requested') {
    if (!isActionBotReviewer(payload.requested_reviewer, options.botLogin)) {
      return {
        allowed: false,
        forceReanalyze: false,
        reason: 'requested reviewer is not the Action bot/app actor',
      };
    }
    return { allowed: true, forceReanalyze: true };
  }

  return { allowed: true, forceReanalyze: false };
}
