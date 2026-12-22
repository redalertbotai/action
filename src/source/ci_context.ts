import type { ActionEnv } from '../main.js';
import type { PrRef } from '../adapters/git_provider.js';
import { ActionError, ActionErrorCode } from '../domain/errors.js';
import type { GitProviderName } from '../domain/models.js';
import { resolveShas, type PullRequestEventPayload, type ShaEnv } from '../git/git_diff_source.js';

/** Provider-neutral view of the pull/merge request under review. */
export interface ResolvedContext {
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly pr: PrRef;
  /** Pull/merge request title, when available. Never logged. */
  readonly title?: string;
  /** Pull/merge request description, when available. Never logged. */
  readonly description?: string;
}

/** Minimal GitHub event shape read from the already-parsed payload. */
interface GitHubEventPayload extends PullRequestEventPayload {
  number?: number | undefined;
}

const PROVIDER_INPUT_EXPLICIT: readonly GitProviderName[] = ['github', 'gitlab'];
const POSITIVE_INTEGER_PATTERN = /^[1-9]\d*$/;

/**
 * Resolves the git provider from the `provider` input and the environment.
 * Empty or `auto` falls back to `GITLAB_CI === 'true'`; any other unknown value is rejected.
 * @throws ActionError INVALID_INPUT for an unsupported provider value (the value is not echoed).
 */
export function detectProvider(env: ActionEnv, input: string | undefined): GitProviderName {
  const normalized = (input ?? '').trim().toLowerCase();
  if (normalized === '' || normalized === 'auto') {
    return env.GITLAB_CI === 'true' ? 'gitlab' : 'github';
  }
  if ((PROVIDER_INPUT_EXPLICIT as readonly string[]).includes(normalized)) {
    return normalized as GitProviderName;
  }
  throw new ActionError(
    ActionErrorCode.INVALID_INPUT,
    'provider must be one of: auto, github, gitlab.',
  );
}

/** Trims a project slug and splits it into `owner` (namespace, may contain '/') and `repo`. */
function splitSlug(rawSlug: string | undefined): { owner: string; repo: string } {
  const slug = (rawSlug ?? '').trim();
  const cut = slug.lastIndexOf('/');
  const owner = cut > 0 ? slug.slice(0, cut) : '';
  const repo = cut > 0 ? slug.slice(cut + 1) : '';
  const segments = slug.split('/');
  const hasBlankSegment = segments.some((segment) => segment.trim().length === 0 || /\s/.test(segment));
  if (owner.length === 0 || repo.length === 0 || hasBlankSegment) {
    throw new ActionError(ActionErrorCode.VALIDATION, 'Project path must be in owner/repo form.');
  }
  return { owner, repo };
}

/** Returns a trimmed SHA candidate, or undefined when empty or option-like. */
function cleanSha(value: string | undefined): string | undefined {
  const trimmed = (value ?? '').trim();
  return trimmed.length === 0 || trimmed.startsWith('-') ? undefined : trimmed;
}

function resolveGitHub(env: ActionEnv, payload: unknown): ResolvedContext {
  const event = (payload ?? {}) as GitHubEventPayload;
  const { owner, repo } = splitSlug(env.GITHUB_REPOSITORY);
  if (owner.includes('/')) {
    throw new ActionError(ActionErrorCode.VALIDATION, 'GITHUB_REPOSITORY must be in owner/repo form.');
  }
  const prNumber = event.number;
  if (typeof prNumber !== 'number' || !Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new ActionError(ActionErrorCode.VALIDATION, 'Pull request number is missing or invalid.');
  }
  const shaEnv: ShaEnv = { GITHUB_BASE_REF: env.GITHUB_BASE_REF, GITHUB_SHA: env.GITHUB_SHA };
  const shas = resolveShas(event, shaEnv);
  const title = normalizeText(event.pull_request?.title);
  const description = normalizeText(event.pull_request?.body);
  return {
    owner,
    repo,
    prNumber,
    baseSha: shas.baseSha,
    headSha: shas.headSha,
    pr: { owner, repo, number: prNumber },
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
  };
}

/** Returns a trimmed, non-empty text value, or `undefined`. */
function normalizeText(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveGitLab(env: ActionEnv): ResolvedContext {
  const { owner, repo } = splitSlug(env.CI_PROJECT_PATH);
  const iid = (env.CI_MERGE_REQUEST_IID ?? '').trim();
  if (!POSITIVE_INTEGER_PATTERN.test(iid)) {
    throw new ActionError(ActionErrorCode.VALIDATION, 'CI_MERGE_REQUEST_IID must be a positive integer.');
  }
  const prNumber = Number(iid);
  if (!Number.isSafeInteger(prNumber)) {
    throw new ActionError(ActionErrorCode.VALIDATION, 'CI_MERGE_REQUEST_IID must be a positive integer.');
  }
  const baseSha = cleanSha(env.CI_MERGE_REQUEST_DIFF_BASE_SHA);
  const headSha = cleanSha(env.CI_COMMIT_SHA);
  if (baseSha === undefined || headSha === undefined) {
    throw new ActionError(
      ActionErrorCode.MISSING_SHAS,
      'Unable to resolve base/head commit SHAs from the GitLab CI environment.',
    );
  }
  const title = normalizeText(env.CI_MERGE_REQUEST_TITLE);
  const description = normalizeText(env.CI_MERGE_REQUEST_DESCRIPTION);
  return {
    owner,
    repo,
    prNumber,
    baseSha,
    headSha,
    pr: { owner, repo, number: prNumber },
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
  };
}

/**
 * Builds the provider-neutral review context. Pure: `env` and the parsed `payload` are injected.
 * GitHub reads `GITHUB_REPOSITORY` and the event payload; GitLab reads the `CI_*` variables.
 * @throws ActionError MISSING_SHAS when a commit SHA cannot be resolved.
 * @throws ActionError VALIDATION when the project path or PR/MR number is malformed.
 */
export function resolveContext(
  env: ActionEnv,
  payload: unknown,
  provider: GitProviderName,
): ResolvedContext {
  return provider === 'gitlab' ? resolveGitLab(env) : resolveGitHub(env, payload);
}
