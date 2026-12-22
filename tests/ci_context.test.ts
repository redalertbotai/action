import { describe, expect, it } from 'vitest';
import type { ActionEnv } from '../src/main';
import { ActionError, ActionErrorCode } from '../src/domain/errors';
import { detectProvider, resolveContext } from '../src/source/ci_context';

const GITHUB_PAYLOAD = {
  number: 42,
  pull_request: {
    base: { sha: 'a'.repeat(40) },
    head: { sha: 'b'.repeat(40) },
    title: 'Add safe endpoint',
    body: 'Adds a new endpoint and its tests.',
  },
};

const GITLAB_ENV: ActionEnv = {
  GITLAB_CI: 'true',
  CI_PROJECT_PATH: 'acme/platform/api',
  CI_MERGE_REQUEST_IID: '7',
  CI_MERGE_REQUEST_DIFF_BASE_SHA: 'c'.repeat(40),
  CI_COMMIT_SHA: 'd'.repeat(40),
  CI_MERGE_REQUEST_TITLE: 'Add safe endpoint',
  CI_MERGE_REQUEST_DESCRIPTION: 'Adds a new endpoint and its tests.',
};

function expectActionError(fn: () => unknown, code: ActionErrorCode): ActionError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ActionError);
    expect((error as ActionError).code).toBe(code);
    return error as ActionError;
  }
  throw new Error('expected ActionError to be thrown');
}

describe('detectProvider', () => {
  it('falls back to gitlab when only GITLAB_CI=true is set and input is empty', () => {
    expect(detectProvider({ GITLAB_CI: 'true' }, undefined)).toBe('gitlab');
    expect(detectProvider({ GITLAB_CI: 'true' }, '')).toBe('gitlab');
  });

  it('falls back to github when GITLAB_CI is absent and input is auto', () => {
    expect(detectProvider({}, 'auto')).toBe('github');
    expect(detectProvider({ GITLAB_CI: 'false' }, '  AUTO  ')).toBe('github');
  });

  it('honours an explicit provider regardless of environment', () => {
    expect(detectProvider({ GITLAB_CI: 'true' }, 'github')).toBe('github');
    expect(detectProvider({}, 'gitlab')).toBe('gitlab');
    expect(detectProvider({}, ' GitLab ')).toBe('gitlab');
  });

  it('rejects unsupported values with INVALID_INPUT without echoing the value', () => {
    const error = expectActionError(() => detectProvider({}, 'bitbucket-secret-x'), ActionErrorCode.INVALID_INPUT);
    expect(error.message).not.toContain('bitbucket-secret-x');
    expectActionError(() => detectProvider({}, 'git hub'), ActionErrorCode.INVALID_INPUT);
  });
});

describe('resolveContext (github)', () => {
  it('builds the context from GITHUB_REPOSITORY and the event payload', () => {
    const ctx = resolveContext({ GITHUB_REPOSITORY: 'acme/web' }, GITHUB_PAYLOAD, 'github');
    expect(ctx).toEqual({
      owner: 'acme',
      repo: 'web',
      prNumber: 42,
      baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      pr: { owner: 'acme', repo: 'web', number: 42 },
      title: 'Add safe endpoint',
      description: 'Adds a new endpoint and its tests.',
    });
  });

  it('falls back to GITHUB_BASE_REF and GITHUB_SHA when the payload lacks SHAs', () => {
    const ctx = resolveContext(
      { GITHUB_REPOSITORY: 'acme/web', GITHUB_BASE_REF: 'main', GITHUB_SHA: 'e'.repeat(40) },
      { number: 3 },
      'github',
    );
    expect(ctx.baseSha).toBe('origin/main');
    expect(ctx.headSha).toBe('e'.repeat(40));
  });

  it('throws MISSING_SHAS when no SHA can be resolved', () => {
    expectActionError(
      () => resolveContext({ GITHUB_REPOSITORY: 'acme/web' }, { number: 3 }, 'github'),
      ActionErrorCode.MISSING_SHAS,
    );
  });

  it('throws VALIDATION for a malformed slug or missing PR number', () => {
    expectActionError(
      () => resolveContext({ GITHUB_REPOSITORY: 'acme' }, GITHUB_PAYLOAD, 'github'),
      ActionErrorCode.VALIDATION,
    );
    expectActionError(
      () => resolveContext({ GITHUB_REPOSITORY: 'acme/web/extra' }, GITHUB_PAYLOAD, 'github'),
      ActionErrorCode.VALIDATION,
    );
    expectActionError(
      () => resolveContext({ GITHUB_REPOSITORY: 'acme/web' }, {}, 'github'),
      ActionErrorCode.VALIDATION,
    );
  });
});

describe('resolveContext (gitlab)', () => {
  it('builds the context from CI_* variables', () => {
    const ctx = resolveContext(GITLAB_ENV, undefined, 'gitlab');
    expect(ctx).toEqual({
      owner: 'acme/platform',
      repo: 'api',
      prNumber: 7,
      baseSha: 'c'.repeat(40),
      headSha: 'd'.repeat(40),
      pr: { owner: 'acme/platform', repo: 'api', number: 7 },
      title: 'Add safe endpoint',
      description: 'Adds a new endpoint and its tests.',
    });
  });

  it('trims the project path and IID before use', () => {
    const ctx = resolveContext(
      { ...GITLAB_ENV, CI_PROJECT_PATH: '  acme/api  ', CI_MERGE_REQUEST_IID: ' 12 ' },
      undefined,
      'gitlab',
    );
    expect(ctx.owner).toBe('acme');
    expect(ctx.repo).toBe('api');
    expect(ctx.prNumber).toBe(12);
  });

  it('throws MISSING_SHAS when the diff base or commit SHA is absent', () => {
    expectActionError(
      () => resolveContext({ ...GITLAB_ENV, CI_MERGE_REQUEST_DIFF_BASE_SHA: undefined }, undefined, 'gitlab'),
      ActionErrorCode.MISSING_SHAS,
    );
    expectActionError(
      () => resolveContext({ ...GITLAB_ENV, CI_COMMIT_SHA: '   ' }, undefined, 'gitlab'),
      ActionErrorCode.MISSING_SHAS,
    );
  });

  it('throws VALIDATION for a non-numeric IID without echoing it', () => {
    const error = expectActionError(
      () => resolveContext({ ...GITLAB_ENV, CI_MERGE_REQUEST_IID: '7abc-leak' }, undefined, 'gitlab'),
      ActionErrorCode.VALIDATION,
    );
    expect(error.message).not.toContain('7abc-leak');
    expectActionError(
      () => resolveContext({ ...GITLAB_ENV, CI_MERGE_REQUEST_IID: undefined }, undefined, 'gitlab'),
      ActionErrorCode.VALIDATION,
    );
    expectActionError(
      () => resolveContext({ ...GITLAB_ENV, CI_MERGE_REQUEST_IID: '0' }, undefined, 'gitlab'),
      ActionErrorCode.VALIDATION,
    );
  });

  it('throws VALIDATION for an empty or blank project slug without echoing it', () => {
    const empty = expectActionError(
      () => resolveContext({ ...GITLAB_ENV, CI_PROJECT_PATH: undefined }, undefined, 'gitlab'),
      ActionErrorCode.VALIDATION,
    );
    expect(empty.message).not.toContain('undefined');
    expectActionError(
      () => resolveContext({ ...GITLAB_ENV, CI_PROJECT_PATH: 'acme/ /api' }, undefined, 'gitlab'),
      ActionErrorCode.VALIDATION,
    );
    expectActionError(
      () => resolveContext({ ...GITLAB_ENV, CI_PROJECT_PATH: '/api' }, undefined, 'gitlab'),
      ActionErrorCode.VALIDATION,
    );
  });
});
