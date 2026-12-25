import { describe, expect, it, vi } from 'vitest';
import type { PrRef } from '../src/adapters/git_provider';
import { ActionError, ActionErrorCode, ThreadReadError } from '../src/domain/errors';
import type { ExistingThread, ThreadReadResult } from '../src/domain/models';
import {
  THREAD_READ_MAX_ATTEMPTS,
  THREAD_READ_RETRY_DELAY_MS,
  readThreadsResilient,
  type ThreadReader,
} from '../src/source/thread_read.js';
import type { Clock } from '../src/util/clock';

const PR: PrRef = { owner: 'acme', repo: 'widgets', number: 42 };

const THREAD: ExistingThread = {
  fingerprint: 'fp-1',
  resolved: false,
  bodySummary: 'SQL injection',
};

/** Fake clock whose `sleep` is a spy; never blocks a real timer. */
function fakeClock(): { clock: Clock; sleep: ReturnType<typeof vi.fn> } {
  const sleep = vi.fn(() => Promise.resolve());
  return { clock: { now: () => 0, sleep }, sleep };
}

interface Harness {
  reader: ThreadReader;
  readThreads: ReturnType<typeof vi.fn>;
}

/** Reader whose `readThreads` follows a scripted sequence of results/errors. */
function scriptedReader(steps: ReadonlyArray<readonly ExistingThread[] | Error>): Harness {
  let index = 0;
  const readThreads = vi.fn((): Promise<readonly ExistingThread[]> => {
    const step = steps[index];
    index += 1;
    if (step === undefined) {
      return Promise.reject(new Error('unexpected extra call'));
    }
    if (step instanceof Error) {
      return Promise.reject(step);
    }
    return Promise.resolve(step);
  });
  return { reader: { readThreads }, readThreads };
}

function loggerObject(): { logger: { info: (m: string) => void; warn: (m: string) => void }; warn: ReturnType<typeof vi.fn> } {
  const warn = vi.fn();
  const info = vi.fn();
  return { logger: { info, warn }, warn };
}

describe('readThreadsResilient', () => {
  it('returns available with threads after a single read (no sleep)', async () => {
    const { clock, sleep } = fakeClock();
    const { reader, readThreads } = scriptedReader([[THREAD]]);
    const { logger } = loggerObject();

    const result = await readThreadsResilient(PR, reader, logger, clock);

    expect(result).toEqual<ThreadReadResult>({ available: true, threads: [THREAD] });
    expect(readThreads).toHaveBeenCalledTimes(1);
    expect(readThreads).toHaveBeenCalledWith(PR);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('treats an empty list as success (no sleep)', async () => {
    const { clock, sleep } = fakeClock();
    const { reader, readThreads } = scriptedReader([[]]);
    const { logger } = loggerObject();

    const result = await readThreadsResilient(PR, reader, logger, clock);

    expect(result).toEqual<ThreadReadResult>({ available: true, threads: [] });
    expect(readThreads).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([undefined, 408, 429, 500, 503] as const)(
    'retries once on a transient failure (status %s) and succeeds on the second attempt',
    async (status) => {
      const { clock, sleep } = fakeClock();
      const { reader, readThreads } = scriptedReader([new ThreadReadError(status), [THREAD]]);
      const { logger } = loggerObject();

      const result = await readThreadsResilient(PR, reader, logger, clock);

      expect(result).toEqual<ThreadReadResult>({ available: true, threads: [THREAD] });
      expect(readThreads).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledTimes(1);
      expect(sleep).toHaveBeenCalledWith(THREAD_READ_RETRY_DELAY_MS);
    },
  );

  it.each([undefined, 500] as const)(
    'returns transient-unavailable after two transient failures (status %s)',
    async (status) => {
      const { clock, sleep } = fakeClock();
      const { reader, readThreads } = scriptedReader([
        new ThreadReadError(status),
        new ThreadReadError(status),
      ]);
      const { logger, warn } = loggerObject();

      const result = await readThreadsResilient(PR, reader, logger, clock);

      if (status === undefined) {
        expect(result).toEqual<ThreadReadResult>({ available: false, reason: 'transient-unavailable' });
        expect('status' in result).toBe(false);
      } else {
        expect(result).toEqual<ThreadReadResult>({
          available: false,
          reason: 'transient-unavailable',
          status,
        });
      }
      expect(readThreads).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledTimes(1);
      // Exactly one retry warning was emitted, none duplicating the final degradation message.
      expect(warn).toHaveBeenCalledTimes(1);
    },
  );

  it.each([401, 403] as const)('maps status %s to forbidden without retry', async (status) => {
    const { clock, sleep } = fakeClock();
    const { reader, readThreads } = scriptedReader([new ThreadReadError(status)]);
    const { logger } = loggerObject();

    const result = await readThreadsResilient(PR, reader, logger, clock);

    expect(result).toEqual<ThreadReadResult>({ available: false, reason: 'forbidden', status });
    expect(readThreads).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('maps status 404 to not-found without retry', async () => {
    const { clock, sleep } = fakeClock();
    const { reader, readThreads } = scriptedReader([new ThreadReadError(404)]);
    const { logger } = loggerObject();

    const result = await readThreadsResilient(PR, reader, logger, clock);

    expect(result).toEqual<ThreadReadResult>({ available: false, reason: 'not-found', status: 404 });
    expect(readThreads).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([400, 422] as const)('maps status %s to read-failed without retry', async (status) => {
    const { clock, sleep } = fakeClock();
    const { reader, readThreads } = scriptedReader([new ThreadReadError(status)]);
    const { logger } = loggerObject();

    const result = await readThreadsResilient(PR, reader, logger, clock);

    expect(result).toEqual<ThreadReadResult>({ available: false, reason: 'read-failed', status });
    expect(readThreads).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('omits the status key entirely when the failure has no status', async () => {
    const { clock, sleep } = fakeClock();
    // An undefined status is always retryable, so this exercises the conditional spread on the
    // transient-unavailable path: the result must not carry a `status` key at all.
    const { reader } = scriptedReader([new ThreadReadError(undefined), new ThreadReadError(undefined)]);
    const { logger } = loggerObject();

    const result = await readThreadsResilient(PR, reader, logger, clock);

    expect(result.available).toBe(false);
    expect(Object.keys(result)).not.toContain('status');
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('maps a non-ThreadReadError failure (e.g. GitLab parse) to read-failed without retry', async () => {
    const { clock, sleep } = fakeClock();
    const { reader, readThreads } = scriptedReader([
      new ActionError(ActionErrorCode.VALIDATION, 'unexpected payload shape'),
    ]);
    const { logger, warn } = loggerObject();

    const result = await readThreadsResilient(PR, reader, logger, clock);

    expect(result).toEqual<ThreadReadResult>({ available: false, reason: 'read-failed' });
    expect(readThreads).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'Thread read failed; existing review state is unavailable.',
    );
  });

  it('never leaks raw message, token or body in warnings', async () => {
    const { clock } = fakeClock();
    const secret = 'ghp_secretTokenValue123';
    const rawMessage = `boom ${secret} Authorization: Bearer ${secret}`;
    const failure = new ThreadReadError(503);
    failure.message = rawMessage; // escalate: even if message carries secrets, warnings must ignore it
    const { reader } = scriptedReader([failure, failure]);
    const { logger, warn } = loggerObject();

    await readThreadsResilient(PR, reader, logger, clock);

    const serialized = JSON.stringify(warn.mock.calls);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('Authorization');
    expect(serialized).not.toContain('Bearer');
    // Only status is surfaced, sanitized.
    expect(warn).toHaveBeenCalledWith('Thread read failed (status 503); retrying once.');
  });

  it('uses the safe status-less retry message when status is undefined', async () => {
    const { clock } = fakeClock();
    const { reader } = scriptedReader([new ThreadReadError(undefined), []]);
    const { logger, warn } = loggerObject();

    const result = await readThreadsResilient(PR, reader, logger, clock);

    expect(result).toEqual<ThreadReadResult>({ available: true, threads: [] });
    expect(warn).toHaveBeenCalledWith('Thread read failed; retrying once.');
  });

  it('exposes the documented retry constants', () => {
    expect(THREAD_READ_RETRY_DELAY_MS).toBe(1_000);
    expect(THREAD_READ_MAX_ATTEMPTS).toBe(2);
  });
});
