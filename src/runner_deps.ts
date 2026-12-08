import * as core from '@actions/core';
import { appendFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ActionDeps, ActionEnv } from './main.js';
import { ExecDiffSource } from './git/git_diff_source.js';
import { realClock } from './util/clock.js';

/**
 * Builds the real, side-effecting {@link ActionDeps} used by the GitHub Actions
 * runtime. Kept isolated from `main.ts` so the orchestration layer stays testable
 * without importing `@actions/core`.
 */
export function createRunnerDeps(env: ActionEnv = process.env): ActionDeps {
  return {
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
  };
}
