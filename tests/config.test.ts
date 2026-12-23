import { describe, expect, it } from 'vitest';
import { ActionError, ActionErrorCode } from '../src/domain/errors';
import {
  ensureHttps,
  parseBoolean,
  parseConfig,
  parseNonNegativeInt,
  parsePositiveInt,
  splitExcludePaths,
  type RawInputs,
} from '../src/inputs/config';

const SAAS_KEY = 'saas-key-SECRET-1111';
const GH_TOKEN = 'gh-token-SECRET-2222';

const BASE: RawInputs = { saasApiKey: SAAS_KEY, githubToken: GH_TOKEN };

/** Returns the thrown ActionError, or fails the test if `fn` does not throw one. */
function errorOf(fn: () => unknown): ActionError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ActionError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected an ActionError to be thrown');
}

/** Asserts the message does not echo any of the given input values. */
function expectNoLeak(error: ActionError, values: readonly string[]): void {
  for (const value of values) {
    expect(error.message).not.toContain(value);
  }
}

describe('parseConfig defaults', () => {
  it('applies every default when only required inputs are provided', () => {
    const config = parseConfig(BASE);
    expect(config).toEqual({
      saasApiKey: SAAS_KEY,
      provider: 'github',
      githubToken: GH_TOKEN,
      failOn: 'high',
      apiUrl: 'https://api.redalertbot.ai',
      maxDiffChars: 200_000,
      maxContextChars: 100_000,
      maxContextItems: 100,
      excludePaths: [],
      maxInlineComments: 25,
      autoResolve: true,
      postCleanReview: false,
      minSeverityToBlock: 'high',
      autoApproveWhenClean: false,
      unlockMode: 'dismiss',
      includeReadme: true,
      language: 'auto',
    });
    expect(config).not.toHaveProperty('llmOverride');
    expect(config).not.toHaveProperty('botLogin');
  });

  it('treats blank optional inputs as absent', () => {
    const config = parseConfig({
      ...BASE,
      failOn: '  ',
      apiUrl: '',
      maxDiffChars: ' ',
      maxContextChars: '',
      maxContextItems: '',
      excludePaths: '\n ,',
      llmBaseUrl: '',
      llmApiKey: ' ',
      llmModel: '',
    });
    expect(config.failOn).toBe('high');
    expect(config.apiUrl).toBe('https://api.redalertbot.ai');
    expect(config.maxDiffChars).toBe(200_000);
    expect(config.maxContextChars).toBe(100_000);
    expect(config.maxContextItems).toBe(100);
    expect(config.excludePaths).toEqual([]);
    expect(config).not.toHaveProperty('llmOverride');
  });

  it('overrides only fail-on and keeps the remaining defaults', () => {
    const config = parseConfig({ ...BASE, failOn: 'critical' });
    expect(config.failOn).toBe('critical');
    expect(config.apiUrl).toBe('https://api.redalertbot.ai');
    expect(config.maxDiffChars).toBe(200_000);
    expect(config.maxContextChars).toBe(100_000);
    expect(config.maxContextItems).toBe(100);
    expect(config.excludePaths).toEqual([]);
  });

  it('normalizes fail-on casing and whitespace', () => {
    const config = parseConfig({ ...BASE, failOn: ' NONE ' });
    expect(config.failOn).toBe('none');
    expect(config.failOnExplicit).toBe(true);
  });

  it('does not mark defaulted thresholds as explicit', () => {
    const config = parseConfig(BASE);
    expect(config).not.toHaveProperty('failOnExplicit');
    expect(config).not.toHaveProperty('minSeverityToBlockExplicit');
  });

  it('accepts every documented fail-on value', () => {
    for (const value of ['critical', 'high', 'medium', 'low', 'none']) {
      expect(parseConfig({ ...BASE, failOn: value }).failOn).toBe(value);
    }
  });
});

describe('required inputs', () => {
  it('rejects a missing saas-api-key without echoing values', () => {
    const error = errorOf(() => parseConfig({ ...BASE, saasApiKey: '   ' }));
    expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
    expect(error.message).toContain('saas-api-key');
  });

  it('rejects a missing github-token', () => {
    const error = errorOf(() => parseConfig({ ...BASE, githubToken: '' }));
    expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
    expect(error.message).toContain('github-token');
  });
});

describe('language validation', () => {
  it('defaults to auto and accepts BCP-47 tags', () => {
    expect(parseConfig(BASE).language).toBe('auto');
    expect(parseConfig({ ...BASE, language: '  ' }).language).toBe('auto');
    expect(parseConfig({ ...BASE, language: 'AUTO' }).language).toBe('auto');
    for (const value of ['pt-BR', 'en', 'es', 'eng', 'zh-Hant-TW', 'es-419', 'de-CH-1996']) {
      expect(parseConfig({ ...BASE, language: value }).language).toBe(value);
    }
  });

  it('trims valid tags', () => {
    expect(parseConfig({ ...BASE, language: ' pt-BR ' }).language).toBe('pt-BR');
  });

  it.each(['pt_BR', 'english language', 'x', 'en-', '-en', 'a'.repeat(36), 'en--US', 'en-US-u-ca-gregory', 'ab-C'])(
    'rejects invalid value %s with INVALID_INPUT without echoing it',
    (value) => {
      const error = errorOf(() => parseConfig({ ...BASE, language: value }));
      expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
      expect(error.message).toContain('language');
      expect(error.message).not.toContain(value);
    },
  );
});

describe('fail-on validation', () => {
  it('rejects an unknown fail-on value with INVALID_INPUT', () => {
    const error = errorOf(() => parseConfig({ ...BASE, failOn: 'severe-ish' }));
    expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
    expect(error.message).toContain('fail-on');
    expectNoLeak(error, ['severe-ish']);
  });
});

describe('min-severity-to-block and auto-approve-when-clean', () => {
  it('parses the blocking threshold and boolean flag', () => {
    const config = parseConfig({
      ...BASE,
      minSeverityToBlock: ' MEDIUM ',
      autoApproveWhenClean: 'true',
      botLogin: ' red-alert-bot[bot] ',
    });
    expect(config.minSeverityToBlock).toBe('medium');
    expect(config.minSeverityToBlockExplicit).toBe(true);
    expect(config.autoApproveWhenClean).toBe(true);
    expect(config.botLogin).toBe('red-alert-bot[bot]');
  });

  it('rejects an unknown min-severity-to-block without echoing it', () => {
    const error = errorOf(() =>
      parseConfig({ ...BASE, minSeverityToBlock: 'blocker-secret' }),
    );
    expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
    expect(error.message).toContain('min-severity-to-block');
    expectNoLeak(error, ['blocker-secret']);
  });

  it('rejects a non-boolean auto-approve-when-clean value', () => {
    const error = errorOf(() =>
      parseConfig({ ...BASE, autoApproveWhenClean: 'yes' }),
    );
    expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
    expect(error.message).toContain('auto-approve-when-clean');
  });

  it('derives unlock-mode from auto-approve-when-clean and honors an explicit override', () => {
    expect(parseConfig({ ...BASE, autoApproveWhenClean: 'true' }).unlockMode).toBe('approved');
    expect(parseConfig({ ...BASE, autoApproveWhenClean: 'false' }).unlockMode).toBe('dismiss');
    expect(
      parseConfig({ ...BASE, unlockMode: ' APPROVED ', autoApproveWhenClean: 'false' }).unlockMode,
    ).toBe('approved');
    expect(
      parseConfig({ ...BASE, unlockMode: 'dismiss', autoApproveWhenClean: 'true' }).unlockMode,
    ).toBe('dismiss');
  });

  it('rejects an unknown unlock-mode value without echoing it', () => {
    const error = errorOf(() => parseConfig({ ...BASE, unlockMode: 'secret-mode' }));
    expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
    expect(error.message).toContain('unlock-mode');
    expectNoLeak(error, ['secret-mode']);
  });
});

describe('numeric budgets', () => {
  it('accepts a total above 500000 (no fixed backend clamp)', () => {
    const config = parseConfig({ ...BASE, maxDiffChars: '400000', maxContextChars: '200000' });
    expect(config.maxDiffChars + config.maxContextChars).toBe(600_000);
  });

  it('accepts a total exactly equal to 2000000', () => {
    const config = parseConfig({ ...BASE, maxDiffChars: '1000000', maxContextChars: '1000000' });
    expect(config.maxDiffChars + config.maxContextChars).toBe(2_000_000);
  });

  it('rejects a total above 2000000 with INVALID_INPUT', () => {
    const error = errorOf(() =>
      parseConfig({ ...BASE, maxDiffChars: '1000000', maxContextChars: '1000001' }),
    );
    expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
    expect(error.message).toContain('2000000');
  });

  it('accepts max-total-chars when set and omits it otherwise', () => {
    expect(parseConfig({ ...BASE, maxTotalChars: '150000' }).maxTotalChars).toBe(150_000);
    expect(parseConfig(BASE)).not.toHaveProperty('maxTotalChars');
  });

  it('rejects an invalid or oversized max-total-chars', () => {
    for (const value of ['0', '-1', '2000001']) {
      const error = errorOf(() => parseConfig({ ...BASE, maxTotalChars: value }));
      expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
      expect(error.message).toContain('max-total-chars');
    }
  });

  it('accepts max-context-chars of 0', () => {
    expect(parseConfig({ ...BASE, maxContextChars: '0' }).maxContextChars).toBe(0);
  });

  it('caps max-context-items at the API hard limit', () => {
    expect(parseConfig({ ...BASE, maxContextItems: '0' }).maxContextItems).toBe(0);
    expect(parseConfig({ ...BASE, maxContextItems: '100' }).maxContextItems).toBe(100);
    const error = errorOf(() => parseConfig({ ...BASE, maxContextItems: '101' }));
    expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
    expect(error.message).toContain('max-context-items');
    expect(error.message).toContain('100');
  });

  it('rejects max-diff-chars of 0', () => {
    const error = errorOf(() => parseConfig({ ...BASE, maxDiffChars: '0' }));
    expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
  });

  it.each(['-1', '1.5', '1e3', 'abc', '12x', '+7', '0x10'])(
    'rejects non-strict integer %s without echoing it',
    (value) => {
      const error = errorOf(() => parseConfig({ ...BASE, maxDiffChars: value }));
      expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
      expectNoLeak(error, [value]);
    },
  );

  it('rejects a negative max-context-chars', () => {
    const error = errorOf(() => parseConfig({ ...BASE, maxContextChars: '-5' }));
    expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
    expectNoLeak(error, ['-5']);
  });
});

describe('parseNonNegativeInt / parsePositiveInt helpers', () => {
  it('parses digit-only strings', () => {
    expect(parseNonNegativeInt('0', 'x')).toBe(0);
    expect(parsePositiveInt('42', 'x')).toBe(42);
  });

  it('rejects values that exceed the safe integer range', () => {
    const error = errorOf(() => parseNonNegativeInt('9'.repeat(30), 'x'));
    expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
  });

  it('rejects zero in parsePositiveInt', () => {
    expect(() => parsePositiveInt('0', 'x')).toThrow(ActionError);
  });
});

describe('ensureHttps / apiUrl', () => {
  it('accepts https endpoints', () => {
    expect(ensureHttps('https://api.example.com/base', 'api-url')).toBe(
      'https://api.example.com/base',
    );
    expect(parseConfig({ ...BASE, apiUrl: 'https://api.example.com' }).apiUrl).toBe(
      'https://api.example.com',
    );
  });

  it('accepts http only for localhost and 127.0.0.1', () => {
    expect(ensureHttps('http://localhost:8080', 'api-url')).toBe('http://localhost:8080');
    expect(ensureHttps('http://127.0.0.1:9000', 'api-url')).toBe('http://127.0.0.1:9000');
    expect(parseConfig({ ...BASE, apiUrl: 'http://localhost:3000' }).apiUrl).toBe(
      'http://localhost:3000',
    );
  });

  it('rejects http for remote hosts with INSECURE_URL', () => {
    const error = errorOf(() => parseConfig({ ...BASE, apiUrl: 'http://api.example.com' }));
    expect(error.code).toBe(ActionErrorCode.INSECURE_URL);
    expect(error.message).toContain('api.example.com');
  });

  it('rejects non-http(s) schemes with INSECURE_URL', () => {
    const error = errorOf(() => parseConfig({ ...BASE, apiUrl: 'ftp://files.example.com' }));
    expect(error.code).toBe(ActionErrorCode.INSECURE_URL);
  });

  it('rejects a malformed URL with INVALID_INPUT without echoing it', () => {
    const value = 'not a url at all';
    const error = errorOf(() => parseConfig({ ...BASE, apiUrl: value }));
    expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
    expectNoLeak(error, [value]);
  });

  it('never echoes credentials embedded in an insecure URL', () => {
    const url = 'http://svc-user:hunter2-password@internal.example.com/path?token=abc123';
    const error = errorOf(() => parseConfig({ ...BASE, apiUrl: url }));
    expect(error.code).toBe(ActionErrorCode.INSECURE_URL);
    expectNoLeak(error, ['hunter2-password', 'svc-user', 'abc123', url]);
  });
});

describe('exclude-paths', () => {
  it('splits multiline and comma-separated entries, trimming and dropping empties', () => {
    expect(splitExcludePaths(' docs/** ,\n  *.snap\n\n, vendor/**  \n')).toEqual([
      'docs/**',
      '*.snap',
      'vendor/**',
    ]);
  });

  it('returns an empty list for undefined input', () => {
    expect(splitExcludePaths(undefined)).toEqual([]);
  });

  it('is exposed on the parsed config', () => {
    expect(parseConfig({ ...BASE, excludePaths: 'a/**\nb/**,c/**' }).excludePaths).toEqual([
      'a/**',
      'b/**',
      'c/**',
    ]);
  });
});

describe('BYOK all-or-none', () => {
  const FULL = {
    llmBaseUrl: 'https://llm.example.com/v1',
    llmApiKey: 'llm-key-SECRET-3333',
    llmModel: 'model-x',
  };

  it('returns no override when no BYOK input is set', () => {
    expect(parseConfig(BASE)).not.toHaveProperty('llmOverride');
  });

  it('builds the override when all three inputs are set', () => {
    const config = parseConfig({ ...BASE, ...FULL });
    expect(config.llmOverride).toEqual({
      baseUrl: 'https://llm.example.com/v1',
      apiKey: 'llm-key-SECRET-3333',
      model: 'model-x',
    });
  });

  it('rejects exactly one BYOK input with BYOK_PARTIAL', () => {
    const error = errorOf(() => parseConfig({ ...BASE, llmApiKey: FULL.llmApiKey }));
    expect(error.code).toBe(ActionErrorCode.BYOK_PARTIAL);
    expect(error.message).toContain('llm-base-url');
    expect(error.message).toContain('llm-model');
    expectNoLeak(error, [FULL.llmApiKey]);
  });

  it('rejects exactly two BYOK inputs with BYOK_PARTIAL', () => {
    const error = errorOf(() =>
      parseConfig({ ...BASE, llmBaseUrl: FULL.llmBaseUrl, llmApiKey: FULL.llmApiKey }),
    );
    expect(error.code).toBe(ActionErrorCode.BYOK_PARTIAL);
    expect(error.message).toContain('llm-model');
    expect(error.message).toContain('2 of 3');
    expectNoLeak(error, [FULL.llmApiKey, FULL.llmBaseUrl]);
  });

  it('enforces HTTPS on llm-base-url with INSECURE_URL', () => {
    const error = errorOf(() =>
      parseConfig({ ...BASE, ...FULL, llmBaseUrl: 'http://llm.example.com/v1' }),
    );
    expect(error.code).toBe(ActionErrorCode.INSECURE_URL);
    expectNoLeak(error, [FULL.llmApiKey]);
  });

  it('accepts http llm-base-url on localhost', () => {
    const config = parseConfig({ ...BASE, ...FULL, llmBaseUrl: 'http://localhost:11434/v1' });
    expect(config.llmOverride?.baseUrl).toBe('http://localhost:11434/v1');
  });
});

describe('max-inline-comments', () => {
  it('defaults to 25 when absent or blank', () => {
    expect(parseConfig(BASE).maxInlineComments).toBe(25);
    expect(parseConfig({ ...BASE, maxInlineComments: '  ' }).maxInlineComments).toBe(25);
  });

  it('accepts a valid positive integer', () => {
    expect(parseConfig({ ...BASE, maxInlineComments: ' 10 ' }).maxInlineComments).toBe(10);
  });

  it.each(['0', '-3', '2.5', 'many', '1e2'])(
    'rejects invalid value %s with INVALID_INPUT without echoing it',
    (value) => {
      const error = errorOf(() => parseConfig({ ...BASE, maxInlineComments: value }));
      expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
      expect(error.message).toContain('max-inline-comments');
      expectNoLeak(error, [value]);
    },
  );
});

describe('parseBoolean (strict, case-insensitive)', () => {
  it('returns the default for absent or blank input', () => {
    expect(parseBoolean(undefined, 'x', true)).toBe(true);
    expect(parseBoolean('', 'x', false)).toBe(false);
    expect(parseBoolean('   ', 'x', true)).toBe(true);
  });

  it.each([
    ['true', true],
    ['TRUE', true],
    ['True', true],
    [' false ', false],
    ['FALSE', false],
    ['False', false],
  ])('parses %s as %s', (raw, expected) => {
    expect(parseBoolean(raw, 'x', !expected)).toBe(expected);
  });

  it.each(['yes', 'no', '1', '0', 'on', 'truee', 'enabled'])(
    'rejects %s naming the input without echoing the value',
    (value) => {
      const error = errorOf(() => parseBoolean(value, 'auto-resolve', true));
      expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
      expect(error.message).toContain('auto-resolve');
      expectNoLeak(error, [value]);
    },
  );
});

describe('auto-resolve and post-clean-review', () => {
  it('defaults auto-resolve to true and post-clean-review to false', () => {
    const config = parseConfig(BASE);
    expect(config.autoResolve).toBe(true);
    expect(config.postCleanReview).toBe(false);
  });

  it('parses case-insensitive boolean values', () => {
    const config = parseConfig({ ...BASE, autoResolve: 'FALSE', postCleanReview: 'TRUE' });
    expect(config.autoResolve).toBe(false);
    expect(config.postCleanReview).toBe(true);
  });

  it('rejects non-boolean auto-resolve with INVALID_INPUT naming the input', () => {
    const value = 'maybe-zz';
    const error = errorOf(() => parseConfig({ ...BASE, autoResolve: value }));
    expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
    expect(error.message).toContain('auto-resolve');
    expectNoLeak(error, [value]);
  });

  it('rejects non-boolean post-clean-review with INVALID_INPUT naming the input', () => {
    const value = 'sometimes-zz';
    const error = errorOf(() => parseConfig({ ...BASE, postCleanReview: value }));
    expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
    expect(error.message).toContain('post-clean-review');
    expectNoLeak(error, [value]);
  });
});

describe('include-readme', () => {
  it('defaults to true and accepts true/false case-insensitively', () => {
    expect(parseConfig(BASE).includeReadme).toBe(true);
    expect(parseConfig({ ...BASE, includeReadme: ' ' }).includeReadme).toBe(true);
    expect(parseConfig({ ...BASE, includeReadme: 'TRUE' }).includeReadme).toBe(true);
    expect(parseConfig({ ...BASE, includeReadme: ' false ' }).includeReadme).toBe(false);
  });

  it('rejects non-boolean include-readme with INVALID_INPUT naming the input', () => {
    const value = 'maybe-zz';
    const error = errorOf(() => parseConfig({ ...BASE, includeReadme: value }));
    expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
    expect(error.message).toContain('include-readme');
    expectNoLeak(error, [value]);
  });
});

describe('provider-aware parsing (GitLab)', () => {
  const GL_TOKEN = 'gl-token-SECRET-4444';
  // The runner passes an empty string for unset inputs, so github-token is present but blank.
  const GL_BASE = { saasApiKey: SAAS_KEY, githubToken: '', gitlabToken: GL_TOKEN };

  it('defaults gitlab-url and gitlab-auth and omits github-token', () => {
    const config = parseConfig(GL_BASE, 'gitlab');
    expect(config.provider).toBe('gitlab');
    expect(config.gitlabToken).toBe(GL_TOKEN);
    expect(config.gitlabUrl).toBe('https://gitlab.com/api/v4');
    expect(config.gitlabAuth).toBe('private-token');
    expect(config).not.toHaveProperty('githubToken');
  });

  it('does not require github-token when provider is gitlab', () => {
    expect(() => parseConfig(GL_BASE, 'gitlab')).not.toThrow();
  });

  it('does not require gitlab-token when provider is github', () => {
    const config = parseConfig(BASE, 'github');
    expect(config.githubToken).toBe(GH_TOKEN);
    expect(config).not.toHaveProperty('gitlabToken');
    expect(config).not.toHaveProperty('gitlabUrl');
    expect(config).not.toHaveProperty('gitlabAuth');
  });

  it('rejects a missing gitlab-token naming only the input', () => {
    const error = errorOf(() =>
      parseConfig({ saasApiKey: SAAS_KEY, githubToken: '', gitlabToken: '  ' }, 'gitlab'),
    );
    expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
    expect(error.message).toContain('gitlab-token');
  });

  it('accepts job-token and private-token gitlab-auth values case-insensitively', () => {
    expect(parseConfig({ ...GL_BASE, gitlabAuth: ' JOB-TOKEN ' }, 'gitlab').gitlabAuth).toBe('job-token');
    expect(parseConfig({ ...GL_BASE, gitlabAuth: 'private-token' }, 'gitlab').gitlabAuth).toBe(
      'private-token',
    );
  });

  it('rejects an unknown gitlab-auth without echoing it', () => {
    const value = 'oauth-zz-value';
    const error = errorOf(() => parseConfig({ ...GL_BASE, gitlabAuth: value }, 'gitlab'));
    expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
    expect(error.message).toContain('gitlab-auth');
    expectNoLeak(error, [value]);
  });

  it('strips trailing slashes from gitlab-url and keeps the configured host', () => {
    const config = parseConfig(
      { ...GL_BASE, gitlabUrl: 'https://gitlab.example.com/api/v4///' },
      'gitlab',
    );
    expect(config.gitlabUrl).toBe('https://gitlab.example.com/api/v4');
  });

  it('accepts http gitlab-url only for localhost', () => {
    expect(parseConfig({ ...GL_BASE, gitlabUrl: 'http://localhost:8929/api/v4' }, 'gitlab').gitlabUrl).toBe(
      'http://localhost:8929/api/v4',
    );
    const error = errorOf(() =>
      parseConfig({ ...GL_BASE, gitlabUrl: 'http://gitlab.example.com/api/v4' }, 'gitlab'),
    );
    expect(error.code).toBe(ActionErrorCode.INSECURE_URL);
    expect(error.message).toContain('gitlab.example.com');
  });

  it('rejects a malformed gitlab-url with INVALID_INPUT without echoing it', () => {
    const value = 'gitlab url not valid';
    const error = errorOf(() => parseConfig({ ...GL_BASE, gitlabUrl: value }, 'gitlab'));
    expect(error.code).toBe(ActionErrorCode.INVALID_INPUT);
    expect(error.message).toContain('gitlab-url');
    expectNoLeak(error, [value]);
  });

  it('never echoes the GitLab token in validation errors', () => {
    const error = errorOf(() =>
      parseConfig({ ...GL_BASE, gitlabUrl: 'ftp://x.example.com', gitlabToken: GL_TOKEN }, 'gitlab'),
    );
    expectNoLeak(error, [GL_TOKEN, SAAS_KEY]);
  });
});

describe('error messages never echo input values', () => {
  it('does not include secrets in any validation error', () => {
    const cases: readonly RawInputs[] = [
      { saasApiKey: SAAS_KEY, githubToken: GH_TOKEN, failOn: 'bogus-value-zz' },
      { saasApiKey: SAAS_KEY, githubToken: GH_TOKEN, maxDiffChars: 'weird-value-zz' },
      { saasApiKey: SAAS_KEY, githubToken: GH_TOKEN, llmModel: 'only-model-zz' },
    ];
    for (const raw of cases) {
      const error = errorOf(() => parseConfig(raw));
      expectNoLeak(error, [SAAS_KEY, GH_TOKEN, 'bogus-value-zz', 'weird-value-zz', 'only-model-zz']);
    }
  });
});
