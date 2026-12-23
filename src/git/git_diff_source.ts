import { getExecOutput } from '@actions/exec';
import { ActionError, ActionErrorCode } from '../domain/errors.js';

/** Source of unified diffs between two commits. Injectable so domain and tests stay offline. */
export interface DiffSource {
  getDiff(baseSha: string, headSha: string): Promise<string>;
}

/** Resolved commit range for a pull request event. */
export interface ResolvedShas {
  baseSha: string;
  headSha: string;
}

/** Minimal shape of the pull request event payload used for SHA resolution. */
export interface PullRequestEventPayload {
  /** Webhook action (`opened`, `synchronize`, `review_requested`, `resolved`, ...). */
  action?: string | undefined;
  /** Top-level PR number; some events also carry it inside `pull_request.number`. */
  number?: number | undefined;
  requested_reviewer?: {
    login?: string | null | undefined;
    type?: string | null | undefined;
  } | null;
  thread?:
    | {
        node_id?: string | null | undefined;
        body?: string | null | undefined;
        comments?: readonly unknown[] | { readonly nodes?: readonly unknown[] | undefined } | null;
        comment?: { body?: string | null | undefined } | null;
      }
    | null;
  comment?: { body?: string | null | undefined } | null;
  pull_request?: {
    number?: number | undefined;
    base?: { sha?: string | undefined } | undefined;
    head?: { sha?: string | undefined } | undefined;
    title?: string | null | undefined;
    body?: string | null | undefined;
  } | undefined;
}

/** Environment variables consulted as fallback during SHA resolution. */
export interface ShaEnv {
  GITHUB_BASE_REF?: string | undefined;
  GITHUB_SHA?: string | undefined;
}

const SHALLOW_CLONE_PATTERN = /bad object|unknown revision/i;
const SHALLOW_CLONE_HINT = 'Configure actions/checkout with fetch-depth: 0';

/** Returns a trimmed candidate ref or undefined when it is empty or option-like (starts with '-'). */
function sanitizeRef(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.startsWith('-')) {
    return undefined;
  }
  return trimmed;
}

/**
 * Pure resolution of `baseSha` / `headSha` from the event payload, with env fallback.
 * Works identically for `pull_request` and `pull_request_target` (same payload structure).
 * @throws ActionError MISSING_SHAS when a value cannot be resolved.
 */
export function resolveShas(payload: PullRequestEventPayload, env: ShaEnv): ResolvedShas {
  const baseSha =
    sanitizeRef(payload.pull_request?.base?.sha) ??
    sanitizeRef(env.GITHUB_BASE_REF === undefined ? undefined : `origin/${env.GITHUB_BASE_REF}`);
  const headSha = sanitizeRef(payload.pull_request?.head?.sha) ?? sanitizeRef(env.GITHUB_SHA);

  if (baseSha === undefined || headSha === undefined) {
    throw new ActionError(
      ActionErrorCode.MISSING_SHAS,
      'Unable to resolve base/head commit SHAs from the event payload or environment.',
    );
  }
  return { baseSha, headSha };
}

/** Production `DiffSource` backed by the `git` binary via `@actions/exec`. */
export class ExecDiffSource implements DiffSource {
  async getDiff(baseSha: string, headSha: string): Promise<string> {
    const base = sanitizeRef(baseSha);
    const head = sanitizeRef(headSha);
    if (base === undefined || head === undefined) {
      throw new ActionError(ActionErrorCode.MISSING_SHAS, 'Invalid base/head SHA passed to git diff.');
    }

    const result = await getExecOutput(
      'git',
      ['diff', '--unified=3', '--no-color', '--no-ext-diff', base, head],
      { silent: true, ignoreReturnCode: true },
    );

    if (result.exitCode !== 0) {
      // stderr is inspected for classification only and never included in the message or logs.
      if (SHALLOW_CLONE_PATTERN.test(result.stderr)) {
        throw new ActionError(
          ActionErrorCode.GIT_SHALLOW_CLONE,
          `Commit objects are missing from the local clone. ${SHALLOW_CLONE_HINT}.`,
        );
      }
      throw new ActionError(
        ActionErrorCode.VALIDATION,
        `git diff failed with exit code ${result.exitCode}.`,
      );
    }

    // stdout carries the raw diff: returned to the caller, never logged here.
    return result.stdout;
  }
}
