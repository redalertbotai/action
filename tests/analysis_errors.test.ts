import { describe, expect, it } from 'vitest';
import { ActionErrorCode } from '../src/domain/errors';
import { mapTerminalErrorCode } from '../src/domain/analysis_errors';

describe('mapTerminalErrorCode — allowlist table (Tech Spec §5.4)', () => {
  const cases: ReadonlyArray<readonly [string, ActionErrorCode, string]> = [
    [
      'MCP_RESPONSE_TRUNCATED',
      ActionErrorCode.ANALYSIS_RESPONSE_TRUNCATED,
      'Analysis response was truncated. Reduce the diff/context scope and try again.',
    ],
    [
      'MCP_TIMEOUT',
      ActionErrorCode.ANALYSIS_FAILED,
      'The analysis timed out. Reduce the diff/context scope and try again.',
    ],
    [
      'JOB_TIMEOUT',
      ActionErrorCode.ANALYSIS_FAILED,
      'The analysis timed out. Reduce the diff/context scope and try again.',
    ],
    [
      'MCP_UNAVAILABLE',
      ActionErrorCode.ANALYSIS_FAILED,
      'The analysis service is temporarily unavailable. Try again later.',
    ],
    [
      'MCP_INVALID_RESPONSE',
      ActionErrorCode.ANALYSIS_FAILED,
      'The analysis service returned an invalid response. Try again or contact support.',
    ],
    [
      'MCP_REJECTED',
      ActionErrorCode.ANALYSIS_FAILED,
      'The analysis request was rejected. Review the action inputs and try again.',
    ],
    [
      'JOB_LOST',
      ActionErrorCode.ANALYSIS_FAILED,
      'The analysis job was lost or interrupted. Try again.',
    ],
    [
      'JOB_INTERRUPTED',
      ActionErrorCode.ANALYSIS_FAILED,
      'The analysis job was lost or interrupted. Try again.',
    ],
    [
      'INTERNAL_ERROR',
      ActionErrorCode.ANALYSIS_FAILED,
      'The analysis failed due to an internal error. Try again or contact support.',
    ],
  ];

  it.each(cases)('maps %s to the expected code and fixed message', (errorCode, code, message) => {
    const mapping = mapTerminalErrorCode(errorCode);
    expect(mapping).toBeDefined();
    expect(mapping?.code).toBe(code);
    expect(mapping?.message).toBe(message);
  });

  it('maps MCP_RESPONSE_TRUNCATED to ANALYSIS_RESPONSE_TRUNCATED (not ANALYSIS_FAILED)', () => {
    expect(mapTerminalErrorCode('MCP_RESPONSE_TRUNCATED')?.code).toBe(
      ActionErrorCode.ANALYSIS_RESPONSE_TRUNCATED,
    );
  });

  it('shares the same ActionErrorCode for all non-truncated known codes', () => {
    for (const errorCode of [
      'MCP_TIMEOUT',
      'JOB_TIMEOUT',
      'MCP_UNAVAILABLE',
      'MCP_INVALID_RESPONSE',
      'MCP_REJECTED',
      'JOB_LOST',
      'JOB_INTERRUPTED',
      'INTERNAL_ERROR',
    ]) {
      expect(mapTerminalErrorCode(errorCode)?.code).toBe(ActionErrorCode.ANALYSIS_FAILED);
    }
  });

  it('does not include LLM_OVERRIDE_REJECTED in the allowlist', () => {
    expect(mapTerminalErrorCode('LLM_OVERRIDE_REJECTED')).toBeUndefined();
  });
});

describe('mapTerminalErrorCode — invalid inputs', () => {
  it('returns undefined for null', () => {
    expect(mapTerminalErrorCode(null)).toBeUndefined();
  });

  it('returns undefined for undefined', () => {
    expect(mapTerminalErrorCode(undefined)).toBeUndefined();
  });

  it('returns undefined for an empty string', () => {
    expect(mapTerminalErrorCode('')).toBeUndefined();
  });

  it.each(['mcp_timeout', 'MCP_TIMEOUT ', 'MCP TIMEOUT', ' SOMETHING_ELSE', 'UNKNOWN_CODE'])(
    'returns undefined for unknown or non-exact code %j',
    (errorCode) => {
      expect(mapTerminalErrorCode(errorCode)).toBeUndefined();
    },
  );

  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', 'prototype'])(
    'returns undefined for prototype key %j',
    (key) => {
      expect(mapTerminalErrorCode(key)).toBeUndefined();
    },
  );
});

describe('mapTerminalErrorCode — fixed messages never echo input', () => {
  const knownCodes = [
    'MCP_RESPONSE_TRUNCATED',
    'MCP_TIMEOUT',
    'JOB_TIMEOUT',
    'MCP_UNAVAILABLE',
    'MCP_INVALID_RESPONSE',
    'MCP_REJECTED',
    'JOB_LOST',
    'JOB_INTERRUPTED',
    'INTERNAL_ERROR',
  ];

  it.each(knownCodes)('message for %s does not contain the errorCode', (errorCode) => {
    const mapping = mapTerminalErrorCode(errorCode);
    expect(mapping).toBeDefined();
    expect(mapping?.message).not.toContain(errorCode);
  });

  it('never interpolates arbitrary input into the message', () => {
    const mapping = mapTerminalErrorCode('__proto__');
    expect(mapping).toBeUndefined();

    const truncated = mapTerminalErrorCode('MCP_RESPONSE_TRUNCATED');
    expect(truncated?.message).not.toMatch(/__proto__|constructor|MCP_|JOB_|INTERNAL_ERROR/);
  });

  it('returns only safe, fixed strings with no secret-like content', () => {
    for (const errorCode of knownCodes) {
      const mapping = mapTerminalErrorCode(errorCode);
      expect(mapping?.message).not.toMatch(/token|authorization|bearer|secret|api[_-]?key/i);
      expect(mapping?.message).not.toContain('undefined');
      expect(mapping?.message).not.toContain('null');
    }
  });

  it('returns a stable object identical across repeated calls', () => {
    const first = mapTerminalErrorCode('MCP_UNAVAILABLE');
    const second = mapTerminalErrorCode('MCP_UNAVAILABLE');
    expect(first).toBe(second);
  });
});
