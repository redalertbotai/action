import * as core from '@actions/core';
import { appendFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ActionDeps, ActionEnv } from './main.js';
import { GitHubProviderAdapter, type GitHubClient } from './adapters/github_adapter.js';
import { GitLabProviderAdapter } from './adapters/gitlab_adapter.js';
import type { GitProviderAdapter } from './adapters/git_provider.js';
import { FsWorkspaceReader } from './context/workspace_reader.js';
import type { ActionConfig } from './domain/models.js';
import { ExecDiffSource } from './git/git_diff_source.js';
import { realClock } from './util/clock.js';

/** Minimal structural shape of `@actions/github` (loaded lazily). */
interface ActionsGithubModule {
  readonly getOctokit: (token: string) => GitHubClient;
}

/**
 * Builds the real, side-effecting {@link ActionDeps} used by the GitHub Actions
 * runtime. Kept isolated from `main.ts` so the orchestration layer stays testable
 * without importing `@actions/core`.
 */
export function createRunnerDeps(env: ActionEnv = process.env): Promise<ActionDeps> {
  return Promise.resolve({
    env,
    getInput: (name) => core.getInput(name),
    setSecret: (value) => {
      core.setSecret(value);
    },
    setOutput: (name, value) => {
      core.setOutput(name, value);
    },
    setFailed: (message) => {
      core.setFailed(message);
    },
    info: (message) => {
      core.info(message);
    },
    warning: (message) => {
      core.warning(message);
    },
    writeSummary: async (markdown) => {
      const summaryPath =
        env.GITHUB_STEP_SUMMARY !== undefined && env.GITHUB_STEP_SUMMARY.length > 0
          ? env.GITHUB_STEP_SUMMARY
          : join(tmpdir(), 'red-alert-bot-summary.md');
      await appendFile(summaryPath, `${markdown}\n`, 'utf8');
    },
    readTextFile: (path) => readFile(path, 'utf8'),
    diffSource: new ExecDiffSource(),
    fetch: (url, init) => fetch(url, init),
    clock: realClock,
    gitProvider: createGitProvider(env),
    workspaceReader: new FsWorkspaceReader(env.GITHUB_WORKSPACE ?? env.CI_PROJECT_DIR ?? '.'),
  });
}

/**
 * Returns a `gitProvider(config)` thunk that builds the adapter for the detected provider exactly
 * once and caches it, so both the `github` and `gitlab` wiring can be selected after `parseConfig`.
 */
function createGitProvider(env: ActionEnv): (config: ActionConfig) => Promise<GitProviderAdapter> {
  let cached: Promise<GitProviderAdapter> | undefined;
  return (config: ActionConfig): Promise<GitProviderAdapter> => {
    cached ??= config.provider === 'gitlab' ? createGitLabProvider(config, env) : createGitHubProvider();
    return cached;
  };
}

/** Builds the GitLab adapter from the validated config, injecting the runner SHAs for `diff_refs`. */
function createGitLabProvider(config: ActionConfig, env: ActionEnv): Promise<GitProviderAdapter> {
  const adapter = new GitLabProviderAdapter({
    baseUrl: config.gitlabUrl ?? 'https://gitlab.com/api/v4',
    token: config.gitlabToken ?? '',
    authHeader: config.gitlabAuth === 'job-token' ? 'JOB-TOKEN' : 'PRIVATE-TOKEN',
    fetch: (url, init) => fetch(url, init),
    logger: {
      info: (message) => {
        core.info(message);
      },
      warn: (message) => {
        core.warning(message);
      },
    },
    env: {
      ...(env.CI_COMMIT_SHA !== undefined ? { CI_COMMIT_SHA: env.CI_COMMIT_SHA } : {}),
      ...(env.CI_MERGE_REQUEST_DIFF_BASE_SHA !== undefined
        ? { CI_MERGE_REQUEST_DIFF_BASE_SHA: env.CI_MERGE_REQUEST_DIFF_BASE_SHA }
        : {}),
    },
  });
  return Promise.resolve(adapter);
}

/**
 * Builds the GitHub adapter from a lazily loaded Octokit client. `@actions/github` is imported
 * dynamically so the bundle keeps working before the runtime dependency is installed; it is a
 * CJS package, so the ESM namespace is unwrapped via its `default` export.
 */
async function createGitHubProvider(): Promise<GitHubProviderAdapter> {
  const moduleId = '@actions/github';
  const loaded = (await import(/* @vite-ignore */ moduleId)) as unknown as {
    readonly getOctokit?: ActionsGithubModule['getOctokit'];
    readonly default?: ActionsGithubModule;
  };
  const getOctokit = loaded.getOctokit ?? loaded.default?.getOctokit;
  if (getOctokit === undefined) {
    throw new Error('@actions/github did not expose getOctokit');
  }
  const client = getOctokit(core.getInput('github-token'));
  return new GitHubProviderAdapter({
    client,
    logger: {
      info: (message) => {
        core.info(message);
      },
      warn: (message) => {
        core.warning(message);
      },
    },
  });
}
