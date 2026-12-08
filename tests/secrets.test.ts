import { describe, expect, it } from 'vitest';
import { collectSecrets, type SecretSources } from '../src/source/secrets.js';
import type { RawInputs } from '../src/inputs/config.js';
import type { ActionEnv } from '../src/main.js';

/** Minimal valid fixtures: optional properties are omitted, never set to `undefined`. */
function makeRaw(overrides: Partial<RawInputs> = {}): RawInputs {
  return {
    saasApiKey: 'saas-key-0001',
    githubToken: 'github-token-0001',
    ...overrides,
  };
}

function makeEnv(overrides: Partial<ActionEnv> = {}): ActionEnv {
  return { ...overrides };
}

function sources(raw: RawInputs, env: ActionEnv = makeEnv()): SecretSources {
  return { raw, env };
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort();
}

describe('collectSecrets', () => {
  it('includes GITLAB_TOKEN and CI_JOB_TOKEN from the environment', () => {
    const result = collectSecrets(
      sources(
        makeRaw(),
        makeEnv({ GITLAB_TOKEN: 'env-gitlab-token', CI_JOB_TOKEN: 'env-job-token' }),
      ),
    );

    expect(sorted(result)).toEqual(
      sorted(['saas-key-0001', 'github-token-0001', 'env-gitlab-token', 'env-job-token']),
    );
  });

  it('includes saasApiKey, llmApiKey, githubToken and gitlabToken from raw inputs', () => {
    const result = collectSecrets(
      sources(
        makeRaw({
          llmApiKey: 'llm-key-0001',
          gitlabToken: 'gitlab-input-0001',
        }),
      ),
    );

    expect(sorted(result)).toEqual(
      sorted(['saas-key-0001', 'github-token-0001', 'llm-key-0001', 'gitlab-input-0001']),
    );
  });

  it('returns only the required saas and github values when no optional secrets are set', () => {
    const result = collectSecrets(sources(makeRaw()));

    expect(sorted(result)).toEqual(sorted(['saas-key-0001', 'github-token-0001']));
  });

  it('deduplicates identical values across sources', () => {
    const shared = 'shared-secret-value';
    const result = collectSecrets(
      sources(
        makeRaw({
          saasApiKey: shared,
          githubToken: shared,
          llmApiKey: shared,
          gitlabToken: shared,
        }),
        makeEnv({ GITLAB_TOKEN: shared, CI_JOB_TOKEN: shared }),
      ),
    );

    expect(result).toEqual([shared]);
  });

  it('keeps distinct values that only differ in case or whitespace', () => {
    const result = collectSecrets(
      sources(makeRaw({ saasApiKey: 'Token-ABCD', githubToken: 'token-abcd' })),
    );

    expect(sorted(result)).toEqual(sorted(['Token-ABCD', 'token-abcd']));
  });

  it('ignores empty strings', () => {
    const result = collectSecrets(
      sources(
        makeRaw({ saasApiKey: '', githubToken: '', llmApiKey: '', gitlabToken: '' }),
        makeEnv({ GITLAB_TOKEN: '', CI_JOB_TOKEN: '' }),
      ),
    );

    expect(result).toEqual([]);
  });

  it('ignores values shorter than 4 characters and keeps values of exactly 4', () => {
    const result = collectSecrets(
      sources(
        makeRaw({ saasApiKey: 'abc', githubToken: 'abcd', llmApiKey: 'a' }),
        makeEnv({ GITLAB_TOKEN: 'xyz', CI_JOB_TOKEN: 'wxyz' }),
      ),
    );

    expect(sorted(result)).toEqual(sorted(['abcd', 'wxyz']));
  });

  it('returns an empty list for absent optional values only when required ones are short', () => {
    const result = collectSecrets(sources(makeRaw({ saasApiKey: 'ab', githubToken: 'cd' })));

    expect(result).toEqual([]);
  });
});
