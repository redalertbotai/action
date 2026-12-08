import { describe, expect, it } from 'vitest';
import { resolveShas } from '../src/git/git_diff_source.js';
import { ActionError, ActionErrorCode } from '../src/domain/errors.js';

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

function catchError(fn: () => unknown): ActionError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ActionError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected function to throw');
}

const prPayload = {
  pull_request: { base: { sha: BASE }, head: { sha: HEAD } },
};

describe('resolveShas', () => {
  it('resolves SHAs from a pull_request payload', () => {
    expect(resolveShas(prPayload, {})).toEqual({ baseSha: BASE, headSha: HEAD });
  });

  it('resolves SHAs identically from a pull_request_target payload (same structure)', () => {
    const targetPayload = { pull_request: { base: { sha: BASE }, head: { sha: HEAD } } };
    expect(resolveShas(targetPayload, {})).toEqual(resolveShas(prPayload, {}));
  });

  it('falls back to origin/${GITHUB_BASE_REF} and GITHUB_SHA when payload has no SHAs', () => {
    const result = resolveShas({}, { GITHUB_BASE_REF: 'main', GITHUB_SHA: HEAD });
    expect(result).toEqual({ baseSha: 'origin/main', headSha: HEAD });
  });

  it('prefers payload SHAs over environment fallback', () => {
    const result = resolveShas(prPayload, { GITHUB_BASE_REF: 'main', GITHUB_SHA: 'c'.repeat(40) });
    expect(result).toEqual({ baseSha: BASE, headSha: HEAD });
  });

  it('throws MISSING_SHAS when nothing is resolvable', () => {
    let caught: unknown;
    try {
      resolveShas({}, {});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ActionError);
    expect((caught as ActionError).code).toBe(ActionErrorCode.MISSING_SHAS);
  });

  it('throws MISSING_SHAS when only head is resolvable', () => {
    const error = catchError(() => resolveShas({}, { GITHUB_SHA: HEAD }));
    expect(error.code).toBe(ActionErrorCode.MISSING_SHAS);
  });

  it('treats empty or option-like values as unresolvable', () => {
    const emptyBase = catchError(() =>
      resolveShas({ pull_request: { base: { sha: '' }, head: { sha: HEAD } } }, {}),
    );
    expect(emptyBase.code).toBe(ActionErrorCode.MISSING_SHAS);
    const optionLike = catchError(() =>
      resolveShas({ pull_request: { base: { sha: BASE }, head: { sha: '--upload-pack=x' } } }, {}),
    );
    expect(optionLike.code).toBe(ActionErrorCode.MISSING_SHAS);
  });
});
