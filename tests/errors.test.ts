import { describe, expect, it } from 'vitest';
import { ActionErrorCode, ThreadReadError } from '../src/domain/errors';

describe('ThreadReadError', () => {
  it('uses the fixed message when no status is given', () => {
    const error = new ThreadReadError();
    expect(error.name).toBe('ThreadReadError');
    expect(error.message).toBe('Thread read failed.');
    expect(error.status).toBeUndefined();
    expect(error.retryable).toBe(true);
  });

  it.each([408, 429, 500, 503])('treats status %i as retryable', (status) => {
    const error = new ThreadReadError(status);
    expect(error.status).toBe(status);
    expect(error.retryable).toBe(true);
    expect(error.message).toBe(`Thread read failed (status ${status}).`);
  });

  it.each([400, 401, 403, 404])('treats status %i as non-retryable', (status) => {
    const error = new ThreadReadError(status);
    expect(error.status).toBe(status);
    expect(error.retryable).toBe(false);
    expect(error.message).toBe(`Thread read failed (status ${status}).`);
  });

  it('never exposes anything beyond the status in the message', () => {
    const error = new ThreadReadError(403);
    // Message must not interpolate bodies, headers, tokens or logins.
    expect(error.message).not.toMatch(/token|authorization|bearer|secret|https?:/i);
    expect(error.message).not.toContain('undefined');
    expect(error.message).not.toContain('null');
    // The only variable part of the message is the numeric status.
    expect(error.message.replace('403', '<status>')).toBe('Thread read failed (status <status>).');
  });

  it('keeps undefined-status errors free of status text', () => {
    const error = new ThreadReadError(undefined);
    expect(error.message).not.toContain('status');
    expect(error.name).toBe('ThreadReadError');
    expect(error).toBeInstanceOf(Error);
  });
});

describe('ActionErrorCode additions (Fase 05)', () => {
  it('exposes the new additive codes', () => {
    expect(ActionErrorCode.ANALYSIS_FAILED).toBe('ANALYSIS_FAILED');
    expect(ActionErrorCode.ANALYSIS_RESPONSE_TRUNCATED).toBe('ANALYSIS_RESPONSE_TRUNCATED');
    expect(ActionErrorCode.THREAD_READ_UNAVAILABLE).toBe('THREAD_READ_UNAVAILABLE');
  });

  it('keeps existing codes intact', () => {
    expect(ActionErrorCode.CONTEXT_BUDGET).toBe('CONTEXT_BUDGET');
    expect(ActionErrorCode.ANALYSIS_RESULT_UNAVAILABLE).toBe('ANALYSIS_RESULT_UNAVAILABLE');
    expect(ActionErrorCode.LLM_OVERRIDE_REJECTED).toBe('LLM_OVERRIDE_REJECTED');
  });
});
