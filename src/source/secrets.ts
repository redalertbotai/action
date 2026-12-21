/**
 * Pure collection of every sensitive value that must be masked before any other work.
 * Zero I/O: no `process.env`, no logging, no throws, no `@actions/*`, no network.
 */
import type { RawInputs } from '../inputs/config.js';
import type { ActionEnv } from '../main.js';

/** Mirrors the threshold used by `Redactor`; shorter values would mask unrelated text. */
const MIN_SECRET_LENGTH = 4;

/** Everything that can carry a credential: parsed inputs plus the runner environment. */
export interface SecretSources {
  readonly raw: RawInputs;
  readonly env: ActionEnv;
}

/**
 * Returns the distinct sensitive values found in the inputs and environment.
 * Covers `saas-api-key`, `llm-api-key`, `github-token`, `gitlab-token`, `GITLAB_TOKEN` and `CI_JOB_TOKEN`.
 * Empty and sub-4-character values are dropped. Output order is unspecified: `Redactor` sorts by length.
 */
export function collectSecrets(sources: SecretSources): readonly string[] {
  const { raw, env } = sources;
  const candidates: readonly (string | undefined)[] = [
    raw.saasApiKey,
    raw.llmApiKey,
    raw.githubToken,
    raw.gitlabToken,
    env.GITLAB_TOKEN,
    env.CI_JOB_TOKEN,
  ];

  const unique = new Set<string>();
  for (const value of candidates) {
    if (value !== undefined && value.length >= MIN_SECRET_LENGTH) {
      unique.add(value);
    }
  }
  return [...unique];
}
