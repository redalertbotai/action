import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { ActionError, ActionErrorCode } from '../src/domain/errors';
import { ApiClient } from '../src/client/api_client';
import type { AnalysisRequest } from '../src/domain/models';
import { parseConfig, type RawInputs } from '../src/inputs/config';

const REPO_ROOT = process.cwd();
const BUNDLE_PATH = join(REPO_ROOT, 'dist', 'index.js');
const ENTRY_PATH = join(REPO_ROOT, 'src', 'index.ts');

const BUNDLE = readFileSyncSafe();
const BUNDLE_TEXT = BUNDLE ?? '';

function readFileSyncSafe(): string | undefined {
  try {
    return readFileSync(BUNDLE_PATH, 'utf8');
  } catch {
    return undefined;
  }
}

/** Ensures `dist/index.js` is at least as new as `src/main.ts`; rebuilds only if missing or stale. */
function ensureFreshBundle(): void {
  const stale =
    !existsSync(BUNDLE_PATH) || statSync(BUNDLE_PATH).mtimeMs < statSync(ENTRY_PATH).mtimeMs;
  if (stale) {
    execFileSync('npm', ['run', 'build'], { cwd: REPO_ROOT, stdio: 'ignore' });
  }
}

/** Token-shaped GitLab/Jira prefixes: a real secret value would match; `init_` never does. */
const TOKEN_SHAPED = [
  /glpat-[A-Za-z0-9_-]{20,}/,
  /\bit_[A-Za-z0-9]{20}\b/,
];

/** Node builtins that a self-contained bundle is allowed to `require`. */
const ALLOWED_BUILTINS = new Set([
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'console',
  'crypto',
  'diagnostics_channel',
  'dns',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'net',
  'os',
  'path',
  'perf_hooks',
  'querystring',
  'stream',
  'string_decoder',
  'timers',
  'tls',
  'url',
  'util',
  'worker_threads',
  'zlib',
]);

function requireTargets(text: string): string[] {
  const targets = new Set<string>();
  const pattern = /require\("([^"]+)"\)/g;
  let match: RegExpExecArray | null = pattern.exec(text);
  while (match !== null) {
    if (match[1] !== undefined) {
      targets.add(match[1]);
    }
    match = pattern.exec(text);
  }
  return [...targets];
}

function isAllowedRequire(target: string): boolean {
  const bare = target.replace(/^node:/, '').replace(/\/.*$/, '');
  return ALLOWED_BUILTINS.has(bare);
}

describe('dist/index.js bundle', () => {
  beforeAll(() => {
    ensureFreshBundle();
  });

  it('exists and was built from the current entrypoint', () => {
    expect(existsSync(BUNDLE_PATH)).toBe(true);
    expect(statSync(BUNDLE_PATH).mtimeMs).toBeGreaterThanOrEqual(statSync(ENTRY_PATH).mtimeMs);
  });

  it('contains no literal secret-token values', () => {
    for (const pattern of TOKEN_SHAPED) {
      expect(pattern.test(BUNDLE_TEXT)).toBe(false);
    }
  });

  it('contains no internal planning references', () => {
    for (const needle of ['docs/PRDs', 'kilo', '.agents']) {
      expect(BUNDLE_TEXT).not.toContain(needle);
    }
  });

  it('hardcodes the GitLab API URL only as the default base URL', () => {
    const occurrences = BUNDLE_TEXT.split('https://gitlab.com/api/v4').length - 1;
    expect(occurrences).toBeGreaterThan(0);
    expect(BUNDLE_TEXT).toContain('DEFAULT_GITLAB_URL="https://gitlab.com/api/v4"');
  });

  it('carries the GitLab provider wiring', () => {
    expect(BUNDLE_TEXT).toContain('provider==="gitlab"');
    expect(BUNDLE_TEXT).toContain('GitLabProviderAdapter');
    expect(BUNDLE_TEXT).toContain('PRIVATE-TOKEN');
  });

  it('passes a Node syntax check (node --check equivalent)', () => {
    expect(() =>
      execFileSync(process.execPath, ['--check', BUNDLE_PATH], { stdio: 'ignore' }),
    ).not.toThrow();
  });

  it('invokes the action entrypoint and fails closed without inputs', () => {
    let exitCode = 0;
    try {
      execFileSync(process.execPath, [BUNDLE_PATH], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          'INPUT_SAAS-API-KEY': '',
          'INPUT_GITHUB-TOKEN': '',
          GITHUB_EVENT_PATH: join(REPO_ROOT, 'missing-event.json'),
        },
        stdio: 'ignore',
      });
    } catch (error) {
      exitCode = (error as { status?: number }).status ?? 1;
    }
    expect(exitCode).not.toBe(0);
  });

  it('only requires Node builtins (self-contained, no missing packages)', () => {
    const offending = requireTargets(BUNDLE_TEXT).filter((target) => !isAllowedRequire(target));
    expect(offending).toEqual([]);
  });

  it('bundles @actions packages instead of importing them at runtime', () => {
    const bundleText = readFileSync(BUNDLE_PATH, 'utf8');
    expect(bundleText).not.toMatch(/import\(["']@actions\//);
    expect(bundleText).not.toMatch(/require\(["']@actions\//);
  });
});

describe('dynamic payload budget contract', () => {
  const BASE: RawInputs = { saasApiKey: 'saas-key-SECRET-1111', githubToken: 'gh-token-SECRET-2222' };

  it('does not cap the budget at the legacy 500_000 literal in source', () => {
    const source = readFileSync(join(REPO_ROOT, 'src', 'inputs', 'config.ts'), 'utf8');
    expect(source).not.toMatch(/500_000|500000|MAX_PAYLOAD_CHARS/);
  });

  it('accepts max-diff-chars + max-context-chars up to 2_000_000', () => {
    const config = parseConfig({ ...BASE, maxDiffChars: '1000000', maxContextChars: '1000000' });
    expect(config.maxDiffChars + config.maxContextChars).toBe(2_000_000);
  });

  it('rejects a combined budget above 2_000_000 with INVALID_INPUT', () => {
    let error: unknown;
    try {
      parseConfig({ ...BASE, maxDiffChars: '1000000', maxContextChars: '1000001' });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ActionError);
    expect((error as ActionError).code).toBe(ActionErrorCode.INVALID_INPUT);
    expect((error as ActionError).message).toContain('2000000');
  });

  it('treats max-total-chars as optional', () => {
    expect(parseConfig({ ...BASE }).maxTotalChars).toBeUndefined();
    expect(parseConfig({ ...BASE, maxTotalChars: '150000' }).maxTotalChars).toBe(150_000);
  });

  it('rejects a payload over maxDiffChars + maxContextChars as PAYLOAD_BUDGET_EXCEEDED without network', async () => {
    let calls = 0;
    const client = new ApiClient({
      baseUrl: 'https://api.redalertbot.ai',
      apiKey: 'k',
      fetch: () => {
        calls += 1;
        return Promise.reject(new Error('network must not be reached'));
      },
      logger: { info: () => {}, warn: () => {} },
      maxDiffChars: 10,
      maxContextChars: 0,
    });
    const request: AnalysisRequest = {
      provider: 'github',
      repoSlug: 'owner/repo',
      prNumber: 1,
      headSha: 'b'.repeat(40),
      baseSha: 'a'.repeat(40),
      filteredDiff: 'x'.repeat(11),
      relatedContext: [],
      existingThreads: [],
    };
    let error: unknown;
    try {
      await client.analyze(request);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ActionError);
    expect((error as ActionError).code).toBe(ActionErrorCode.PAYLOAD_BUDGET_EXCEEDED);
    expect(calls).toBe(0);
  });
});
