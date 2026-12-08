import { ApiClient } from './client/api_client.js';
import type { AnalysisResult, FetchLike, Logger } from './client/api_client.js';
import { createGlobMatcher } from './diff_glob.js';
import { collectAndFilter } from './domain/diff_filter.js';
import { ActionError, ActionErrorCode } from './domain/errors.js';
import {
  computeHighestSeverity,
  rank,
  type ActionConfig,
  type AnalysisRequest,
  type FailOn,
  type Finding,
  type Severity,
} from './domain/models.js';
import type { DiffSource, PullRequestEventPayload, ShaEnv } from './git/git_diff_source.js';
import { resolveShas } from './git/git_diff_source.js';
import { parseConfig, type RawInputs } from './inputs/config.js';
import { Redactor } from './reporting/redact.js';
import { renderSummary } from './reporting/summary.js';
import type { Clock } from './util/clock.js';

/** Environment variables the orchestration reads from. Tests inject a plain object. */
export interface ActionEnv {
  readonly GITHUB_REPOSITORY?: string | undefined;
  readonly GITHUB_EVENT_PATH?: string | undefined;
  readonly GITHUB_WORKSPACE?: string | undefined;
  readonly GITHUB_BASE_REF?: string | undefined;
  readonly GITHUB_SHA?: string | undefined;
  readonly GITHUB_STEP_SUMMARY?: string | undefined;
}

/** All side-effecting collaborators and runner bindings, injected so tests stay offline. */
export interface ActionDeps {
  readonly env: ActionEnv;
  getInput: (name: string) => string;
  setSecret: (value: string) => void;
  setOutput: (name: string, value: string) => void;
  setFailed: (message: string) => void;
  info: (message: string) => void;
  warning: (message: string) => void;
  writeSummary: (markdown: string) => Promise<void>;
  readTextFile: (path: string) => Promise<string>;
  readonly diffSource: DiffSource;
  readonly fetch: FetchLike;
  readonly clock: Clock;
}

/** Terminal outcome of `runAction`. `kind` never throws to the caller; failures are reported to `setFailed`. */
export type RunOutcome =
  | { readonly kind: 'completed'; readonly failed: boolean; readonly highestSeverity: Severity }
  | { readonly kind: 'error'; readonly message: string };

interface AnalysisBody extends PullRequestEventPayload {
  number?: number | undefined;
}

const REDALERTIGNORE_FILE = '.redalertignore';
const OUTPUT_ANALYSIS_UUID = 'analysis-uuid';
const OUTPUT_FINDINGS_COUNT = 'findings-count';
const OUTPUT_HIGHEST_SEVERITY = 'highest-severity';
const OUTPUT_REVIEW_DECISION = 'review-decision';

/** Parses `.redalertignore` content: trims, drops blanks and `#` comments. */
export function parseIgnorePatterns(content: string): readonly string[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

/** `fail-on` comparison: `none` never fails; otherwise fails when `rank(sev) >= rank(failOn)`. */
export function shouldFail(highest: Severity, failOn: FailOn): boolean {
  if (failOn === 'none') {
    return false;
  }
  return rank(highest) >= rank(failOn.toUpperCase() as Severity);
}

function reviewDecisionFor(fails: boolean): 'CHANGES_REQUESTED' | 'APPROVED' {
  return fails ? 'CHANGES_REQUESTED' : 'APPROVED';
}

function normalizeInput(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readRawInputs(deps: ActionDeps): RawInputs {
  const opt = (name: string): string | undefined => normalizeInput(deps.getInput(name));
  const failOn = opt('fail-on');
  const apiUrl = opt('api-url');
  const maxDiffChars = opt('max-diff-chars');
  const maxContextChars = opt('max-context-chars');
  const excludePaths = opt('exclude-paths');
  const llmBaseUrl = opt('llm-base-url');
  const llmApiKey = opt('llm-api-key');
  const llmModel = opt('llm-model');
  return {
    saasApiKey: deps.getInput('saas-api-key'),
    githubToken: deps.getInput('github-token'),
    ...(failOn !== undefined ? { failOn } : {}),
    ...(apiUrl !== undefined ? { apiUrl } : {}),
    ...(maxDiffChars !== undefined ? { maxDiffChars } : {}),
    ...(maxContextChars !== undefined ? { maxContextChars } : {}),
    ...(excludePaths !== undefined ? { excludePaths } : {}),
    ...(llmBaseUrl !== undefined ? { llmBaseUrl } : {}),
    ...(llmApiKey !== undefined ? { llmApiKey } : {}),
    ...(llmModel !== undefined ? { llmModel } : {}),
  };
}

function buildRequest(
  config: ActionConfig,
  repoSlug: string,
  prNumber: number,
  headSha: string,
  baseSha: string,
  filteredDiff: string,
): AnalysisRequest {
  return {
    provider: 'github',
    repoSlug,
    prNumber,
    headSha,
    baseSha,
    filteredDiff,
    relatedContext: [],
    existingThreads: [],
    ...(config.llmOverride !== undefined ? { llmOverride: config.llmOverride } : {}),
  };
}

function applyOutputs(
  deps: ActionDeps,
  analysisUuid: string,
  findingsCount: number,
  highest: Severity,
  decision: 'CHANGES_REQUESTED' | 'APPROVED',
): void {
  deps.setOutput(OUTPUT_ANALYSIS_UUID, analysisUuid);
  deps.setOutput(OUTPUT_FINDINGS_COUNT, String(findingsCount));
  deps.setOutput(OUTPUT_HIGHEST_SEVERITY, highest);
  deps.setOutput(OUTPUT_REVIEW_DECISION, decision);
}

/** Parses the event payload file (`.pull_request.payload`), returning `{}` when absent. */
async function loadPayload(deps: ActionDeps): Promise<AnalysisBody> {
  const eventPath = deps.env.GITHUB_EVENT_PATH;
  if (eventPath === undefined) {
    return {};
  }
  const text = await deps.readTextFile(eventPath);
  return JSON.parse(text) as AnalysisBody;
}

/**
 * Runs the full action against injected dependencies.
 * Never throws: classified and unexpected errors are turned into a redacted `error` outcome.
 */
export async function runAction(deps: ActionDeps): Promise<RunOutcome> {
  const raw = readRawInputs(deps);

  const secrets = [raw.saasApiKey, raw.llmApiKey ?? '', raw.githubToken].filter(
    (s) => s.length > 0,
  );
  for (const secret of secrets) {
    deps.setSecret(secret);
  }
  const redactor = new Redactor(secrets);

  const toMessage = (error: unknown): string =>
    error instanceof ActionError
      ? `[${error.code}] ${error.message}`
      : (error instanceof Error ? error.message : String(error));

  try {
    const config = parseConfig(raw);
    const payload = await loadPayload(deps);

    if (payload.number === undefined || !Number.isInteger(payload.number)) {
      throw new ActionError(
        ActionErrorCode.VALIDATION,
        'Pull request number is missing from the event payload.',
      );
    }
    const prNumber = payload.number;

    const env: ShaEnv = { GITHUB_BASE_REF: deps.env.GITHUB_BASE_REF, GITHUB_SHA: deps.env.GITHUB_SHA };
    const shas = resolveShas(payload, env);

    const rawDiff = await deps.diffSource.getDiff(shas.baseSha, shas.headSha);
    const ignoreContent = await deps
      .readTextFile(`${deps.env.GITHUB_WORKSPACE ?? '.'}/${REDALERTIGNORE_FILE}`)
      .catch(() => '');
    const fromIgnore = parseIgnorePatterns(ignoreContent);
    const matcher = createGlobMatcher([...config.excludePaths, ...fromIgnore]);
    const res = collectAndFilter(
      rawDiff,
      {
        maxDiffChars: config.maxDiffChars,
        excludePaths: config.excludePaths,
        redalertIgnore: fromIgnore,
      },
      matcher,
    );

    if (res.filteredDiff.trim().length === 0 || res.files.length === 0) {
      const fails = shouldFail('NONE', config.failOn);
      const decision = reviewDecisionFor(fails);
      applyOutputs(deps, '', 0, 'NONE', decision);
      await deps.writeSummary(
        renderSummary({
          findings: [],
          highestSeverity: 'NONE',
          reviewDecision: decision,
          excludedFiles: res.excludedFiles,
          truncatedFiles: res.truncatedFiles,
          skippedEmptyDiff: true,
        }),
      );
      if (fails) {
        deps.setFailed(redactor.redact('Highest severity NONE meets the fail-on threshold.'));
      }
      return { kind: 'completed', failed: fails, highestSeverity: 'NONE' };
    }

    const apiClient = new ApiClient({
      baseUrl: config.apiUrl,
      apiKey: config.saasApiKey,
      fetch: deps.fetch,
      clock: deps.clock,
      logger: loggerFrom(deps, redactor),
      maxDiffChars: config.maxDiffChars,
      maxContextChars: config.maxContextChars,
    });

    const request = buildRequest(
      config,
      deps.env.GITHUB_REPOSITORY ?? 'unknown/unknown',
      prNumber,
      shas.headSha,
      shas.baseSha,
      res.filteredDiff,
    );

    const analysis: AnalysisResult = await apiClient.analyze(request);
    if (analysis.status === 'FAILED' || analysis.status === 'LLM_OVERRIDE_REJECTED') {
      throw new ActionError(
        ActionErrorCode.VALIDATION,
        `Analysis finished with terminal status ${analysis.status}.`,
      );
    }

    const highest =
      analysis.highestSeverity ?? computeHighestSeverity(analysis.findings);
    const fails = shouldFail(highest, config.failOn);
    const decision = reviewDecisionFor(fails);
    const activeCount = (analysis.findings ?? []).filter(
      (f: Finding) => f.active,
    ).length;

    applyOutputs(deps, analysis.analysisUuid, activeCount, highest, decision);
    await deps.writeSummary(
      renderSummary({
        analysisUuid: analysis.analysisUuid,
        findings: analysis.findings ?? [],
        highestSeverity: highest,
        reviewDecision: decision,
        excludedFiles: res.excludedFiles,
        truncatedFiles: res.truncatedFiles,
        skippedEmptyDiff: false,
      }),
    );

    if (fails) {
      deps.setFailed(
        redactor.redact(`Highest severity ${highest} meets the fail-on threshold.`),
      );
    }
    return { kind: 'completed', failed: fails, highestSeverity: highest };
  } catch (error) {
    const message = redactor.redact(toMessage(error));
    deps.setFailed(message);
    return { kind: 'error', message };
  }
}

/** Wraps the runner logger so nothing it emits can carry a raw secret. */
function loggerFrom(deps: ActionDeps, redactor: Redactor): Logger {
  return {
    info: (message) => {
      deps.info(redactor.redact(message));
    },
    warn: (message) => {
      deps.warning(redactor.redact(message));
    },
  };
}

/**
 * GitHub Actions entrypoint. Builds the real runner dependencies (lazily, so the
 * pure orchestration layer never imports `@actions/core` at module load) and runs
 * the action, converting any uncaught error into a redacted `setFailed`.
 */
export async function run(): Promise<void> {
  const { createRunnerDeps } = await import('./runner_deps.js');
  await runAction(createRunnerDeps());
}
