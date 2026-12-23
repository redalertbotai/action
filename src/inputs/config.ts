/**
 * Pure configuration parsing and validation for the Action inputs.
 * Zero I/O: no `@actions/*` imports, no network, no logging.
 * Error messages name inputs but never echo their values (secrets or URLs with credentials).
 */
import { ActionError, ActionErrorCode } from '../domain/errors';
import type {
  ActionConfig,
  FailOn,
  GitLabAuthMode,
  GitProviderName,
  LlmOverride,
  UnlockMode,
} from '../domain/models';

/** Raw string inputs as read from the runner (`core.getInput`). Unset inputs arrive as `undefined` or `''`. */
export interface RawInputs {
  readonly saasApiKey: string;
  /** Required only when the detected provider is `github`. Typed as `string` for runner compatibility; blank is rejected by `parseConfig`. */
  readonly githubToken: string;
  /** Required only when the detected provider is `gitlab`. */
  readonly gitlabToken?: string;
  /** GitLab API base URL. Resolved by the runner layer (input, then `CI_API_V4_URL`) before parsing. */
  readonly gitlabUrl?: string;
  readonly gitlabAuth?: string;
  /** Raw `provider` input (`auto`, `github` or `gitlab`). Resolved by the runner before `parseConfig`. */
  readonly provider?: string;
  readonly failOn?: string;
  readonly apiUrl?: string;
  readonly maxDiffChars?: string;
  readonly maxContextChars?: string;
  readonly maxContextItems?: string;
  readonly maxTotalChars?: string;
  readonly excludePaths?: string;
  readonly llmBaseUrl?: string;
  readonly llmApiKey?: string;
  readonly llmModel?: string;
  readonly maxInlineComments?: string;
  readonly autoResolve?: string;
  readonly postCleanReview?: string;
  readonly minSeverityToBlock?: string;
  readonly autoApproveWhenClean?: string;
  readonly unlockMode?: string;
  readonly botLogin?: string;
  readonly language?: string;
  readonly includeReadme?: string;
}

const DEFAULT_FAIL_ON: FailOn = 'high';
const DEFAULT_API_URL = 'https://api.redalertbot.ai';
const DEFAULT_MAX_DIFF_CHARS = 200_000;
const DEFAULT_MAX_CONTEXT_CHARS = 100_000;
const DEFAULT_MAX_CONTEXT_ITEMS = 100;
const MAX_CONTEXT_ITEMS = 100;
const DEFAULT_MAX_INLINE_COMMENTS = 25;
const DEFAULT_AUTO_RESOLVE = true;
const DEFAULT_POST_CLEAN_REVIEW = false;
const DEFAULT_MIN_SEVERITY_TO_BLOCK: FailOn = 'high';
const DEFAULT_AUTO_APPROVE_WHEN_CLEAN = false;
const UNLOCK_MODE_VALUES: readonly UnlockMode[] = ['approved', 'dismiss'];
const DEFAULT_INCLUDE_README = true;
const DEFAULT_LANGUAGE = 'auto';
const DEFAULT_GITLAB_URL = 'https://gitlab.com/api/v4';
const DEFAULT_GITLAB_AUTH: GitLabAuthMode = 'private-token';
const GITLAB_AUTH_MODES: readonly GitLabAuthMode[] = ['private-token', 'job-token'];
const MAX_RUNNER_BUDGET_CHARS = 2_000_000;
const FAIL_ON_VALUES: readonly FailOn[] = ['critical', 'high', 'medium', 'low', 'none'];
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1']);
const DIGITS_ONLY = /^\d+$/;
const BCP47_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const MAX_LANGUAGE_CHARS = 16;

function invalidInput(message: string): ActionError {
  return new ActionError(ActionErrorCode.INVALID_INPUT, message);
}

/**
 * Strict boolean parser: accepts `true` / `false` (case-insensitive, trimmed).
 * Blank or absent input yields `defaultValue`. Any other value is rejected naming the input only.
 */
export function parseBoolean(raw: string | undefined, name: string, defaultValue: boolean): boolean {
  const normalized = normalize(raw)?.toLowerCase();
  if (normalized === undefined) {
    return defaultValue;
  }
  if (normalized === 'true') {
    return true;
  }
  if (normalized === 'false') {
    return false;
  }
  throw invalidInput(`${name} must be 'true' or 'false'`);
}

/** Returns the trimmed value, or `undefined` when the input is absent or blank. */
function normalize(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function requireValue(value: string | undefined, name: string): string {
  const normalized = normalize(value);
  if (normalized === undefined) {
    throw invalidInput(`${name} is required`);
  }
  return normalized;
}

function isFailOn(value: string): value is FailOn {
  return (FAIL_ON_VALUES as readonly string[]).includes(value);
}

function parseFailOn(value: string | undefined): FailOn {
  const normalized = normalize(value)?.toLowerCase();
  if (normalized === undefined) {
    return DEFAULT_FAIL_ON;
  }
  if (!isFailOn(normalized)) {
    throw invalidInput(`fail-on must be one of: ${FAIL_ON_VALUES.join(', ')}`);
  }
  return normalized;
}

/** Parses `unlock-mode`, defaulting from `auto-approve-when-clean` when absent. */
function parseUnlockMode(
  value: string | undefined,
  autoApproveWhenClean: boolean,
): UnlockMode {
  const normalized = normalize(value)?.toLowerCase();
  if (normalized === undefined) {
    return autoApproveWhenClean ? 'approved' : 'dismiss';
  }
  if (normalized === 'approved' || normalized === 'dismiss') {
    return normalized;
  }
  throw invalidInput(`unlock-mode must be one of: ${UNLOCK_MODE_VALUES.join(', ')}`);
}

/** `min-severity-to-block`: absent or blank yields `high`; validates the same levels as `fail-on`. */
function parseMinSeverityToBlock(value: string | undefined): FailOn {
  const normalized = normalize(value)?.toLowerCase();
  if (normalized === undefined) {
    return DEFAULT_MIN_SEVERITY_TO_BLOCK;
  }
  if (!isFailOn(normalized)) {
    throw invalidInput(`min-severity-to-block must be one of: ${FAIL_ON_VALUES.join(', ')}`);
  }
  return normalized;
}

/** Strict non-negative integer parser: accepts only ASCII digits (rejects decimals, signs, exponents, NaN). */
export function parseNonNegativeInt(raw: string, name: string): number {
  if (!DIGITS_ONLY.test(raw)) {
    throw invalidInput(`${name} must be a non-negative integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw invalidInput(`${name} is out of range`);
  }
  return value;
}

/** Strict positive integer parser (`> 0`). */
export function parsePositiveInt(raw: string, name: string): number {
  const value = parseNonNegativeInt(raw, name);
  if (value <= 0) {
    throw invalidInput(`${name} must be a positive integer`);
  }
  return value;
}

/**
 * Validates an absolute URL: `https:` is always accepted; `http:` only for `localhost` / `127.0.0.1`.
 * Returns the input unchanged when valid. The error exposes only the scheme and host, never the full URL.
 */
export function ensureHttps(rawUrl: string, name: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw invalidInput(`${name} must be an absolute URL`);
  }
  if (url.protocol === 'https:') {
    return rawUrl;
  }
  if (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname)) {
    return rawUrl;
  }
  throw new ActionError(
    ActionErrorCode.INSECURE_URL,
    `${name} must use https (scheme "${url.protocol}", host "${url.hostname}"); http is allowed only for localhost or 127.0.0.1`,
  );
}

/** Validates `language`: blank yields `auto`; otherwise `auto` or a bounded BCP-47 tag. */
function parseLanguage(value: string | undefined): string {
  const normalized = normalize(value);
  if (normalized === undefined || normalized.toLowerCase() === DEFAULT_LANGUAGE) {
    return DEFAULT_LANGUAGE;
  }
  if (normalized.length > MAX_LANGUAGE_CHARS || !BCP47_PATTERN.test(normalized)) {
    throw invalidInput("language must be 'auto' or a BCP-47 tag such as 'pt-BR', 'en' or 'es'");
  }
  return normalized;
}

/** Splits the multiline or comma-separated `exclude-paths` input, trimming entries and dropping empty ones. */
export function splitExcludePaths(raw: string | undefined): readonly string[] {
  return (raw ?? '')
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * BYOK all-or-none: returns `undefined` when 0 of the 3 inputs are set, the override when all 3 are set,
 * and throws `BYOK_PARTIAL` (naming only the missing inputs) otherwise.
 */
function parseByok(raw: RawInputs): LlmOverride | undefined {
  const baseUrl = normalize(raw.llmBaseUrl);
  const apiKey = normalize(raw.llmApiKey);
  const model = normalize(raw.llmModel);
  const provided = [baseUrl, apiKey, model].filter((value) => value !== undefined).length;

  if (provided === 0) {
    return undefined;
  }
  if (baseUrl === undefined || apiKey === undefined || model === undefined) {
    const missing = [
      baseUrl === undefined ? 'llm-base-url' : undefined,
      apiKey === undefined ? 'llm-api-key' : undefined,
      model === undefined ? 'llm-model' : undefined,
    ].filter((name): name is string => name !== undefined);
    throw new ActionError(
      ActionErrorCode.BYOK_PARTIAL,
      `BYOK requires llm-base-url, llm-api-key and llm-model together (${provided} of 3 set); missing: ${missing.join(', ')}`,
    );
  }
  return {
    baseUrl: ensureHttps(baseUrl, 'llm-base-url'),
    apiKey,
    model,
  };
}

function isGitLabAuthMode(value: string): value is GitLabAuthMode {
  return (GITLAB_AUTH_MODES as readonly string[]).includes(value);
}

/** `gitlab-auth`: absent or blank yields `private-token`; any value other than the two modes is rejected. */
function parseGitLabAuth(value: string | undefined): GitLabAuthMode {
  const normalized = normalize(value)?.toLowerCase();
  if (normalized === undefined) {
    return DEFAULT_GITLAB_AUTH;
  }
  if (!isGitLabAuthMode(normalized)) {
    throw invalidInput(`gitlab-auth must be one of: ${GITLAB_AUTH_MODES.join(', ')}`);
  }
  return normalized;
}

/**
 * Resolves the token and GitLab settings for the detected provider only.
 * GitHub requires `github-token`; GitLab requires `gitlab-token` and a validated `gitlab-url`/`gitlab-auth`.
 */
function parseProviderConfig(
  raw: RawInputs,
  provider: GitProviderName,
): Pick<ActionConfig, 'githubToken' | 'gitlabToken' | 'gitlabUrl' | 'gitlabAuth'> {
  if (provider === 'github') {
    return { githubToken: requireValue(raw.githubToken, 'github-token') };
  }
  const gitlabToken = requireValue(raw.gitlabToken, 'gitlab-token');
  const gitlabUrl = ensureHttps(
    normalize(raw.gitlabUrl) ?? DEFAULT_GITLAB_URL,
    'gitlab-url',
  ).replace(/\/+$/, '');
  const gitlabAuth = parseGitLabAuth(raw.gitlabAuth);
  return { gitlabToken, gitlabUrl, gitlabAuth };
}

/**
 * Validates raw Action inputs for the already-detected `provider`, applies defaults and returns an
 * immutable `ActionConfig`. Pure: never reads the environment. `provider` defaults to `github` so
 * single-argument callers keep working until the runner passes the detected provider explicitly.
 */
export function parseConfig(raw: RawInputs, provider: GitProviderName = 'github'): ActionConfig {
  const saasApiKey = requireValue(raw.saasApiKey, 'saas-api-key');
  const providerConfig = parseProviderConfig(raw, provider);
  const rawFailOn = normalize(raw.failOn);
  const failOn = parseFailOn(raw.failOn);
  const apiUrl = ensureHttps(normalize(raw.apiUrl) ?? DEFAULT_API_URL, 'api-url');
  const maxDiffChars = parsePositiveInt(
    normalize(raw.maxDiffChars) ?? String(DEFAULT_MAX_DIFF_CHARS),
    'max-diff-chars',
  );
  const maxContextChars = parseNonNegativeInt(
    normalize(raw.maxContextChars) ?? String(DEFAULT_MAX_CONTEXT_CHARS),
    'max-context-chars',
  );
  const maxContextItems = parseNonNegativeInt(
    normalize(raw.maxContextItems) ?? String(DEFAULT_MAX_CONTEXT_ITEMS),
    'max-context-items',
  );
  if (maxContextItems > MAX_CONTEXT_ITEMS) {
    throw invalidInput(`max-context-items must not exceed ${String(MAX_CONTEXT_ITEMS)}`);
  }
  const rawMaxTotalChars = normalize(raw.maxTotalChars);
  const maxTotalChars =
    rawMaxTotalChars !== undefined ? parsePositiveInt(rawMaxTotalChars, 'max-total-chars') : undefined;
  if (maxDiffChars + maxContextChars > MAX_RUNNER_BUDGET_CHARS) {
    throw invalidInput(
      `max-diff-chars + max-context-chars must not exceed ${String(MAX_RUNNER_BUDGET_CHARS)}`,
    );
  }
  if (maxTotalChars !== undefined && maxTotalChars > MAX_RUNNER_BUDGET_CHARS) {
    throw invalidInput(`max-total-chars must not exceed ${String(MAX_RUNNER_BUDGET_CHARS)}`);
  }
  const excludePaths = splitExcludePaths(raw.excludePaths);
  const llmOverride = parseByok(raw);
  const maxInlineComments = parsePositiveInt(
    normalize(raw.maxInlineComments) ?? String(DEFAULT_MAX_INLINE_COMMENTS),
    'max-inline-comments',
  );
  const autoResolve = parseBoolean(raw.autoResolve, 'auto-resolve', DEFAULT_AUTO_RESOLVE);
  const postCleanReview = parseBoolean(
    raw.postCleanReview,
    'post-clean-review',
    DEFAULT_POST_CLEAN_REVIEW,
  );
  const rawMinSeverityToBlock = normalize(raw.minSeverityToBlock);
  const minSeverityToBlock = parseMinSeverityToBlock(raw.minSeverityToBlock);
  const autoApproveWhenClean = parseBoolean(
    raw.autoApproveWhenClean,
    'auto-approve-when-clean',
    DEFAULT_AUTO_APPROVE_WHEN_CLEAN,
  );
  const unlockMode = parseUnlockMode(raw.unlockMode, autoApproveWhenClean);
  const botLogin = normalize(raw.botLogin);
  const language = parseLanguage(raw.language);
  const includeReadme = parseBoolean(
    raw.includeReadme,
    'include-readme',
    DEFAULT_INCLUDE_README,
  );

  return {
    saasApiKey,
    provider,
    ...providerConfig,
    failOn,
    ...(rawFailOn !== undefined ? { failOnExplicit: true } : {}),
    apiUrl,
    maxDiffChars,
    maxContextChars,
    maxContextItems,
    ...(maxTotalChars !== undefined ? { maxTotalChars } : {}),
    excludePaths,
    maxInlineComments,
    autoResolve,
    postCleanReview,
    minSeverityToBlock,
    ...(rawMinSeverityToBlock !== undefined ? { minSeverityToBlockExplicit: true } : {}),
    autoApproveWhenClean,
    unlockMode,
    ...(botLogin !== undefined ? { botLogin } : {}),
    includeReadme,
    language,
    ...(llmOverride !== undefined ? { llmOverride } : {}),
  };
}
