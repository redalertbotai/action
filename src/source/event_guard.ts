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
        readonly comment?: { readonly body?: string | null | undefined } | null | undefined;
      }
    | null
    | undefined;
  readonly comment?: { readonly body?: string | null | undefined } | null | undefined;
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
const BOT_LOGIN_PATTERN = /\[bot\]$/i;
const KNOWN_ACTION_LOGIN_PATTERN = /red[-_]?alert/i;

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

/** Returns `true` when the reviewer is the Action's bot/app actor. */
export function isActionBotReviewer(
  reviewer: GuardEventPayload['requested_reviewer'],
  botLogin: string | undefined,
): boolean {
  const login = reviewer?.login?.trim();
  if (login === undefined || login.length === 0) {
    return false;
  }
  const configured = botLogin?.trim();
  if (configured !== undefined && configured.length > 0) {
    return login.toLowerCase() === configured.toLowerCase();
  }
  const type = reviewer?.type?.trim().toLowerCase();
  if (type === 'bot') {
    return true;
  }
  return BOT_LOGIN_PATTERN.test(login) || KNOWN_ACTION_LOGIN_PATTERN.test(login);
}

/** Collects every comment body carried by a review-thread payload, defensively. */
function collectThreadBodies(payload: GuardEventPayload): string[] {
  const bodies: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === 'string') {
      bodies.push(value);
    } else if (typeof value === 'object' && value !== null && 'body' in value) {
      const body = (value as { body?: unknown }).body;
      if (typeof body === 'string') {
        bodies.push(body);
      }
    }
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
  return bodies;
}

/** Returns `true` when at least one thread comment carries the Red Alert finding marker. */
export function threadHasRedAlertMarker(payload: GuardEventPayload): boolean {
  return collectThreadBodies(payload).some((body) => FINDING_MARKER_PATTERN.test(body));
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
    if (!threadHasRedAlertMarker(payload)) {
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
