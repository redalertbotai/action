import { describe, expect, it, vi } from 'vitest';

vi.mock('@actions/core', () => ({
  getInput: vi.fn(() => ''),
  setSecret: vi.fn(),
  setOutput: vi.fn(),
  setFailed: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
  summary: { addRaw: vi.fn(() => ({ write: vi.fn(() => Promise.resolve()) })) },
}));
vi.mock('@actions/exec', () => ({ getExecOutput: vi.fn() }));

import { type ActionDeps, parseIgnorePatterns, runAction, shouldFail } from '../src/main';
import type { DiffSource } from '../src/git/git_diff_source';
import type { FetchLike } from '../src/client/api_client';
import type { Clock } from '../src/util/clock';

const SAAS_KEY = 'saas-secret-key-123';
const GH_TOKEN = 'ghp_secret_token_456';
const EVENT_PATH = '/tmp/event.json';

const EVENT = {
  number: 42,
  pull_request: {
    base: { sha: 'a'.repeat(40) },
    head: { sha: 'b'.repeat(40) },
  },
};

const DIFF = [
  'diff --git a/src/app.ts b/src/app.ts',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,1 +1,2 @@',
  ' const a = 1;',
  '+const b = 2;',
  '',
].join('\n');

const INPUTS: Record<string, string> = {
  'saas-api-key': SAAS_KEY,
  'github-token': GH_TOKEN,
  'fail-on': 'high',
  'api-url': 'https://api.redalertbot.ai',
  'max-diff-chars': '100000',
  'max-context-chars': '50000',
  'exclude-paths': '',
  'llm-base-url': '',
  'llm-api-key': '',
  'llm-model': '',
};

const instantClock: Clock = {
  now: () => 0,
  sleep: () => Promise.resolve(),
};

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeDeps(overrides: Partial<ActionDeps> & { fetchBody?: unknown; diff?: string } = {}) {
  const outputs: Record<string, string> = {};
  const failures: string[] = [];
  const infos: string[] = [];
  const summaries: string[] = [];
  const fetchCalls: string[] = [];
  const diffSource: DiffSource = {
    getDiff: vi.fn(() => Promise.resolve(overrides.diff ?? DIFF)),
  };
  const fetch: FetchLike = (url) => {
    fetchCalls.push(url);
    return Promise.resolve(
      jsonResponse(overrides.fetchBody ?? { analysisUuid: 'uuid-1', status: 'COMPLETED', findings: [] }),
    );
  };
  const files: Record<string, string> = { [EVENT_PATH]: JSON.stringify(EVENT) };
  const deps: ActionDeps = {
    env: {
      GITHUB_REPOSITORY: 'acme/app',
      GITHUB_EVENT_PATH: EVENT_PATH,
      GITHUB_WORKSPACE: '/workspace',
    },
    getInput: (name) => INPUTS[name] ?? '',
    setSecret: vi.fn(),
    setOutput: (name, value) => {
      outputs[name] = value;
    },
    setFailed: (message) => {
      failures.push(message);
    },
    info: (message) => {
      infos.push(message);
    },
    warning: vi.fn(),
    writeSummary: (markdown) => {
      summaries.push(markdown);
      return Promise.resolve();
    },
    readTextFile: (filePath) => Promise.resolve(files[filePath] ?? ''),
    diffSource,
    fetch,
    clock: instantClock,
    ...overrides,
  };
  return { deps, outputs, failures, summaries, fetchCalls, diffSource };
}

const HIGH_FINDING = {
  fingerprint: 'fp-1',
  severity: 'HIGH',
  file: 'src/app.ts',
  line: 2,
  title: 'Unsafe call',
  active: true,
};

describe('shouldFail', () => {
  it.each([
    ['CRITICAL', 'critical', true],
    ['HIGH', 'critical', false],
    ['HIGH', 'high', true],
    ['MEDIUM', 'high', false],
    ['MEDIUM', 'medium', true],
    ['LOW', 'medium', false],
    ['LOW', 'low', true],
    ['NONE', 'low', false],
    ['CRITICAL', 'none', false],
  ] as const)('severity %s with fail-on %s -> %s', (severity, failOn, expected) => {
    expect(shouldFail(severity, failOn)).toBe(expected);
  });
});

describe('parseIgnorePatterns', () => {
  it('ignores blank lines and comments and trims entries', () => {
    expect(parseIgnorePatterns('# comment\n\n  dist/**  \r\nsrc/generated/*.ts\n')).toEqual([
      'dist/**',
      'src/generated/*.ts',
    ]);
  });
});

describe('runAction', () => {
  it('skips the API and reports APPROVED when the diff is empty', async () => {
    const { deps, outputs, summaries, fetchCalls } = makeDeps({ diff: '' });
    const outcome = await runAction(deps);

    expect(fetchCalls).toHaveLength(0);
    expect(outcome).toMatchObject({ kind: 'completed', failed: false, highestSeverity: 'NONE' });
    expect(outputs).toEqual({
      'analysis-uuid': '',
      'findings-count': '0',
      'highest-severity': 'NONE',
      'review-decision': 'APPROVED',
    });
    expect(summaries[0]).toContain('The analysis API was not called');
  });

  it('fails the step and requests changes when findings reach the fail-on threshold', async () => {
    const { deps, outputs, failures } = makeDeps({
      fetchBody: { analysisUuid: 'uuid-2', status: 'COMPLETED', findings: [HIGH_FINDING] },
    });
    const outcome = await runAction(deps);

    expect(outcome).toMatchObject({ kind: 'completed', failed: true, highestSeverity: 'HIGH' });
    expect(outputs['analysis-uuid']).toBe('uuid-2');
    expect(outputs['findings-count']).toBe('1');
    expect(outputs['highest-severity']).toBe('HIGH');
    expect(outputs['review-decision']).toBe('CHANGES_REQUESTED');
    expect(failures).toHaveLength(1);
  });

  it('never fails the step when fail-on is none', async () => {
    const critical = { ...HIGH_FINDING, severity: 'CRITICAL' };
    const { deps, outputs, failures } = makeDeps({
      fetchBody: { analysisUuid: 'uuid-3', status: 'COMPLETED', findings: [critical] },
    });
    deps.getInput = (name) => (name === 'fail-on' ? 'none' : (INPUTS[name] ?? ''));
    const outcome = await runAction(deps);

    expect(outcome).toMatchObject({ kind: 'completed', failed: false });
    expect(outputs['review-decision']).toBe('APPROVED');
    expect(failures).toHaveLength(0);
  });

  it('does not count inactive findings toward the output or the severity', async () => {
    const inactive = { ...HIGH_FINDING, active: false };
    const { deps, outputs } = makeDeps({
      fetchBody: { analysisUuid: 'uuid-4', status: 'COMPLETED', findings: [inactive] },
    });
    await runAction(deps);

    expect(outputs['findings-count']).toBe('0');
    expect(outputs['highest-severity']).toBe('NONE');
    expect(outputs['review-decision']).toBe('APPROVED');
  });

  it('runs normally when .redalertignore is absent', async () => {
    const { deps, fetchCalls } = makeDeps();
    const outcome = await runAction(deps);

    expect(outcome.kind).toBe('completed');
    expect(fetchCalls).toHaveLength(1);
  });

  it('registers secrets with setSecret before doing any work', async () => {
    const { deps } = makeDeps();
    const setSecret = deps.setSecret;
    await runAction(deps);

    expect(setSecret).toHaveBeenCalledWith(SAAS_KEY);
    expect(setSecret).toHaveBeenCalledWith(GH_TOKEN);
  });

  it('reports a missing pull request number without calling the API', async () => {
    const { deps, failures, fetchCalls } = makeDeps();
    const files: Record<string, string> = { [EVENT_PATH]: JSON.stringify({ pull_request: EVENT.pull_request }) };
    deps.readTextFile = (filePath) => Promise.resolve(files[filePath] ?? '');
    const outcome = await runAction(deps);

    expect(outcome.kind).toBe('error');
    expect(failures[0]).toContain('Pull request number is missing');
    expect(fetchCalls).toHaveLength(0);
  });

  it('never leaks the API key or GitHub token into the failure message', async () => {
    const { deps, failures } = makeDeps({
      fetch: () => Promise.reject(new Error(`network down for ${SAAS_KEY} and ${GH_TOKEN}`)),
    });
    const outcome = await runAction(deps);

    expect(outcome.kind).toBe('error');
    expect(failures.join('\n')).not.toContain(SAAS_KEY);
    expect(failures.join('\n')).not.toContain(GH_TOKEN);
  });

  it('redacts secrets echoed in finding titles inside the job summary', async () => {
    const leaky = { ...HIGH_FINDING, severity: 'LOW', title: `Token ${GH_TOKEN} exposed` };
    const { deps, summaries } = makeDeps({
      fetchBody: { analysisUuid: 'uuid-5', status: 'COMPLETED', findings: [leaky] },
    });
    await runAction(deps);

    expect(summaries[0]).not.toContain(GH_TOKEN);
  });

  it('keeps diff content out of the job summary', async () => {
    const { deps, summaries } = makeDeps({
      fetchBody: { analysisUuid: 'uuid-6', status: 'COMPLETED', findings: [HIGH_FINDING] },
    });
    await runAction(deps);

    expect(summaries[0]).not.toContain('const b = 2;');
  });

  it('reports a non-COMPLETED terminal status as an error', async () => {
    const { deps, outputs, failures } = makeDeps({
      fetchBody: { analysisUuid: 'uuid-7', status: 'FAILED' },
    });
    const outcome = await runAction(deps);

    expect(outcome.kind).toBe('error');
    expect(failures[0]).toContain('FAILED');
    expect(outputs['review-decision']).toBeUndefined();
  });
});
