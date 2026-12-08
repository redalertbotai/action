/**
 * Pure configuration parsing and validation for the Action inputs.
 * Zero I/O: no `@actions/*` imports, no network, no logging.
 * Error messages name inputs but never echo their values (secrets or URLs with credentials).
 */
import { ActionError, ActionErrorCode } from '../domain/errors';
import type { ActionConfig, FailOn, LlmOverride } from '../domain/models';

/** Raw string inputs as read from the runner (`core.getInput`). Unset inputs arrive as `undefined` or `''`. */
export interface RawInputs {
  readonly saasApiKey: string;
  readonly githubToken: string;
  readonly failOn?: string;
  readonly apiUrl?: string;
  readonly maxDiffChars?: string;
  readonly maxContextChars?: string;
  readonly excludePaths?: string;
  readonly llmBaseUrl?: string;
  readonly llmApiKey?: string;
  readonly llmModel?: string;
}

const DEFAULT_FAIL_ON: FailOn = 'high';
const DEFAULT_API_URL = 'https://api.redalertbot.ai';
const DEFAULT_MAX_DIFF_CHARS = 400_000;
const DEFAULT_MAX_CONTEXT_CHARS = 100_000;
const MAX_TOTAL_CHARS = 500_000;
const FAIL_ON_VALUES: readonly FailOn[] = ['critical', 'high', 'medium', 'low', 'none'];
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1']);
const DIGITS_ONLY = /^\d+$/;

function invalidInput(message: string): ActionError {
  return new ActionError(ActionErrorCode.INVALID_INPUT, message);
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

/** Validates raw Action inputs, applies defaults and returns an immutable `ActionConfig`. Pure. */
export function parseConfig(raw: RawInputs): ActionConfig {
  const saasApiKey = requireValue(raw.saasApiKey, 'saas-api-key');
  const githubToken = requireValue(raw.githubToken, 'github-token');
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
  if (maxDiffChars + maxContextChars > MAX_TOTAL_CHARS) {
    throw invalidInput(
      `max-diff-chars + max-context-chars must not exceed ${String(MAX_TOTAL_CHARS)}`,
    );
  }
  const excludePaths = splitExcludePaths(raw.excludePaths);
  const llmOverride = parseByok(raw);

  return {
    saasApiKey,
    githubToken,
    failOn,
    apiUrl,
    maxDiffChars,
    maxContextChars,
    excludePaths,
    ...(llmOverride !== undefined ? { llmOverride } : {}),
  };
}
