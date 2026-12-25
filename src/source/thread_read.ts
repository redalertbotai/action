/**
 * Resilient reader for existing review threads.
 *
 * Wraps a `readThreads` call in an explicit {@link ThreadReadResult} so the orchestrator can tell a
 * successful (possibly empty) listing apart from an unavailable read. Failures that are transient
 * (no status, 408, 429 or 5xx) get at most one short retry; authentication/permission, not-found and
 * payload failures are never retried.
 *
 * Never throws: every path resolves a `ThreadReadResult`. Warnings carry only a safe HTTP status or a
 * fixed generic message; raw error messages, bodies, headers, logins and tokens are never logged.
 */
import type { PrRef } from '../adapters/git_provider';
import { ThreadReadError } from '../domain/errors';
import type { ExistingThread, ThreadReadResult } from '../domain/models';
import type { Logger } from '../client/api_client';
import { realClock } from '../util/clock';
import type { Clock } from '../util/clock';

/** Delay before the single transient retry. */
export const THREAD_READ_RETRY_DELAY_MS = 1_000;

/** Attempt budget: the initial read plus at most one retry. */
export const THREAD_READ_MAX_ATTEMPTS = 2;

/** Minimal reader contract; matches `GitProviderAdapter.readThreads`. */
export interface ThreadReader {
  readThreads(pr: PrRef): Promise<readonly ExistingThread[]>;
}

/** Fixed, safe warning for a non-`ThreadReadError` failure (e.g. a GitLab parse `ActionError`). */
const GENERIC_UNAVAILABLE_WARNING =
  'Thread read failed; existing review state is unavailable.';

/**
 * Reads threads with at most one short retry for transient failures.
 *
 * @param pr - pull/merge request to read.
 * @param reader - anything exposing `readThreads(pr)`.
 * @param logger - receives only sanitized warnings.
 * @param clock - injectable time source, so tests do not sleep for real.
 */
export async function readThreadsResilient(
  pr: PrRef,
  reader: ThreadReader,
  logger: Logger,
  clock: Clock = realClock,
): Promise<ThreadReadResult> {
  for (let attempt = 1; attempt <= THREAD_READ_MAX_ATTEMPTS; attempt += 1) {
    try {
      const threads = await reader.readThreads(pr);
      return { available: true, threads };
    } catch (error) {
      if (error instanceof ThreadReadError) {
        if (error.retryable) {
          if (attempt < THREAD_READ_MAX_ATTEMPTS) {
            logger.warn(
              error.status === undefined
                ? 'Thread read failed; retrying once.'
                : `Thread read failed (status ${String(error.status)}); retrying once.`,
            );
            await clock.sleep(THREAD_READ_RETRY_DELAY_MS);
            continue;
          }
          return transientUnavailable(error.status);
        }
        return nonRetryableFailure(error.status);
      }
      logger.warn(GENERIC_UNAVAILABLE_WARNING);
      return { available: false, reason: 'read-failed' };
    }
  }

  // Unreachable: the loop always returns on the last attempt. Kept for exhaustiveness.
  return { available: false, reason: 'transient-unavailable' };
}

/** Maps a retryable failure (before or after the retry) to `transient-unavailable`. */
function transientUnavailable(status: number | undefined): ThreadReadResult {
  return status === undefined
    ? { available: false, reason: 'transient-unavailable' }
    : { available: false, reason: 'transient-unavailable', status };
}

/** Maps a non-retryable failure to `forbidden`, `not-found` or `read-failed`, never retried. */
function nonRetryableFailure(status: number | undefined): ThreadReadResult {
  if (status === 401 || status === 403) {
    return status === undefined
      ? { available: false, reason: 'forbidden' }
      : { available: false, reason: 'forbidden', status };
  }
  if (status === 404) {
    return { available: false, reason: 'not-found', status: 404 };
  }
  return status === undefined
    ? { available: false, reason: 'read-failed' }
    : { available: false, reason: 'read-failed', status };
}
