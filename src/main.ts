import { ApiClient } from './client/api_client.js';
import type { AnalysisResult, FetchLike, Logger } from './client/api_client.js';
import { fetchIngressLimits } from './client/ingress_limits.js';
import { QUOTA_EXCEEDED_MESSAGE } from './client/retry_policy.js';
import { collectManifestContext } from './context/manifest_context.js';
import { collectReadmeContext } from './context/readme_context.js';
import { createGlobMatcher } from './diff_glob.js';
import { sliceRelatedContext, type SliceResult } from './context/context_slicer.js';
import type { WorkspaceReader } from './context/workspace_reader.js';
import { collectAndFilter } from './domain/diff_filter.js';
import { ActionError, ActionErrorCode } from './domain/errors.js';
import {
  effectiveContextBudgetChars,
  resolveIngressLimits,
  type EffectiveIngressLimits,
  type IngressLimits,
} from './domain/ingress_limits.js';
import type {
  ActiveBlockingReview,
  GitProviderAdapter,
  PrRef,
} from './adapters/git_provider.js';
import type { AnalysisCoverage } from './domain/analysis_coverage.js';
import {
  serializedRelatedContextChars,
  toAnalysisRelatedContext,
  type RelatedContextMappingLimits,
} from './domain/related_context.js';
import {
  rank,
  type ActionConfig,
  type AnalysisExistingThread,
  type AnalysisRequest,
  type DiffFile,
  type ExistingThread,
  type FailOn,
  type Finding,
  type GitProviderName,
  type NewReviewDecision,
  type PublishOutcome,
  type RelatedContextItem,
  type ReviewDecision,
  type ReviewPlan,
  type Severity,
  type ThreadReadResult,
} from './domain/models.js';
import { planReview } from './domain/review_planner.js';
import type { DiffSource, PullRequestEventPayload } from './git/git_diff_source.js';
import { parseConfig, type RawInputs } from './inputs/config.js';
import { Redactor } from './reporting/redact.js';
import { renderSummary, type PublishMetrics, type SummaryInput } from './reporting/summary.js';
import { detectProvider, resolveContext } from './source/ci_context.js';
import { evaluateEventGuard } from './source/event_guard.js';
import { collectSecrets } from './source/secrets.js';
import { readThreadsResilient } from './source/thread_read.js';
import type { Clock } from './util/clock.js';

/** Environment variables the orchestration reads from. Tests inject a plain object. */
export interface ActionEnv {
  readonly GITHUB_REPOSITORY?: string | undefined;
  readonly GITHUB_EVENT_PATH?: string | undefined;
  readonly GITHUB_EVENT_NAME?: string | undefined;
  readonly GITHUB_WORKSPACE?: string | undefined;
  readonly GITHUB_BASE_REF?: string | undefined;
  readonly GITHUB_SHA?: string | undefined;
  readonly GITHUB_STEP_SUMMARY?: string | undefined;
  readonly GITLAB_CI?: string | undefined;
  readonly CI_PROJECT_PATH?: string | undefined;
  readonly CI_MERGE_REQUEST_IID?: string | undefined;
  readonly CI_MERGE_REQUEST_DIFF_BASE_SHA?: string | undefined;
  readonly CI_MERGE_REQUEST_TITLE?: string | undefined;
  readonly CI_MERGE_REQUEST_DESCRIPTION?: string | undefined;
  readonly CI_COMMIT_SHA?: string | undefined;
  readonly CI_API_V4_URL?: string | undefined;
  readonly GITLAB_TOKEN?: string | undefined;
  readonly CI_JOB_TOKEN?: string | undefined;
  readonly CI_PROJECT_DIR?: string | undefined;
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
  /** Debug-only runner output (hidden unless step debug logging is enabled). */
  debug: (message: string) => void;
  writeSummary: (markdown: string) => Promise<void>;
  readTextFile: (path: string) => Promise<string>;
  readonly diffSource: DiffSource;
  readonly fetch: FetchLike;
  readonly clock: Clock;
  /**
   * Resolves the git hosting adapter for the detected provider. Called at most once per run and
   * memoized by the caller so a rejected construction surfaces as a single classified error.
   */
  readonly gitProvider: (config: ActionConfig) => Promise<GitProviderAdapter>;
  /** Read-only workspace access used by the call-graph slicer. */
  readonly workspaceReader: WorkspaceReader;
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
const MAX_EXISTING_THREADS = 200;
const MAX_THREAD_FILE_PATH_CHARS = 512;
const MAX_THREAD_RULE_ID_CHARS = 64;
const MAX_DEVELOPER_REPLY_CHARS = 4_000;
const MAX_PR_TEXT_CHARS = 4_000;
const UNKNOWN_THREAD_METADATA = 'UNKNOWN';
const DISMISS_MESSAGE =
  'Blocking findings were resolved or contested; the CHANGES_REQUESTED block was removed by Red Alert Bot.';
/** Fixed, safe warning emitted and rendered in the summary when thread reading is unavailable. */
const THREAD_READ_UNAVAILABLE_WARNING =
  '[THREAD_READ_UNAVAILABLE] Existing review threads could not be read; inline comments and thread resolution were skipped.';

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

/** Maps the planner verdict to the `review-decision` output value. */
export function toOutputDecision(decision: ReviewDecision): NewReviewDecision {
  switch (decision) {
    case 'APPROVE':
      return 'APPROVED';
    case 'REQUEST_CHANGES':
      return 'CHANGES_REQUESTED';
    case 'COMMENT':
      return 'COMMENTED';
  }
}

const BLOCKING_SEVERITY: Readonly<Record<Exclude<FailOn, 'none'>, Severity>> = {
  critical: 'CRITICAL',
  high: 'HIGH',
  medium: 'MEDIUM',
  low: 'LOW',
};

const THRESHOLD_RANK: Readonly<Record<FailOn, number>> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

/** Picks the strictest threshold: lower non-`none` severity blocks more findings. */
function mostRestrictiveThreshold(values: readonly FailOn[]): FailOn {
  const active = values.filter((value) => value !== 'none');
  if (active.length === 0) {
    return values.includes('none') ? 'none' : 'high';
  }
  return active.reduce((best, current) =>
    THRESHOLD_RANK[current] < THRESHOLD_RANK[best] ? current : best,
  );
}

/**
 * Resolves the single blocking threshold: API Web policy first, with any explicit local
 * override winning only when stricter; otherwise the strictest explicit local input, then `high`.
 */
export function resolveEffectiveMinSeverityToBlock(
  config: Pick<ActionConfig, 'failOn' | 'minSeverityToBlock' | 'failOnExplicit' | 'minSeverityToBlockExplicit'>,
  apiThreshold: FailOn | undefined,
): FailOn {
  const local: FailOn[] = [];
  if (config.failOnExplicit === true) {
    local.push(config.failOn);
  }
  if (config.minSeverityToBlockExplicit === true) {
    local.push(config.minSeverityToBlock);
  }
  if (apiThreshold !== undefined) {
    return mostRestrictiveThreshold([apiThreshold, ...local]);
  }
  return mostRestrictiveThreshold(local);
}

/** Counts active OPEN findings at or above `minSeverityToBlock` (`none` disables blocking). */
export function countBlockingFindings(findings: readonly Finding[], minSeverityToBlock: FailOn): number {
  if (minSeverityToBlock === 'none') {
    return 0;
  }
  const threshold = rank(BLOCKING_SEVERITY[minSeverityToBlock]);
  return findings.filter((finding) => finding.active && rank(finding.severity) >= threshold).length;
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
  const maxContextItems = opt('max-context-items');
  const maxTotalChars = opt('max-total-chars');
  const excludePaths = opt('exclude-paths');
  const llmBaseUrl = opt('llm-base-url');
  const llmApiKey = opt('llm-api-key');
  const llmModel = opt('llm-model');
  const maxInlineComments = opt('max-inline-comments');
  const autoResolve = opt('auto-resolve');
  const postCleanReview = opt('post-clean-review');
  const minSeverityToBlock = opt('min-severity-to-block');
  const autoApproveWhenClean = opt('auto-approve-when-clean');
  const unlockMode = opt('unlock-mode');
  const botLogin = opt('bot-login');
  const language = opt('language');
  const includeReadme = opt('include-readme');
  const provider = opt('provider');
  const gitlabToken = opt('gitlab-token');
  const gitlabUrl = opt('gitlab-url');
  const gitlabAuth = opt('gitlab-auth');
  return {
    saasApiKey: deps.getInput('saas-api-key'),
    githubToken: deps.getInput('github-token'),
    ...(provider !== undefined ? { provider } : {}),
    ...(gitlabToken !== undefined ? { gitlabToken } : {}),
    ...(gitlabUrl !== undefined ? { gitlabUrl } : {}),
    ...(gitlabAuth !== undefined ? { gitlabAuth } : {}),
    ...(failOn !== undefined ? { failOn } : {}),
    ...(apiUrl !== undefined ? { apiUrl } : {}),
    ...(maxDiffChars !== undefined ? { maxDiffChars } : {}),
    ...(maxContextChars !== undefined ? { maxContextChars } : {}),
    ...(maxContextItems !== undefined ? { maxContextItems } : {}),
    ...(maxTotalChars !== undefined ? { maxTotalChars } : {}),
    ...(excludePaths !== undefined ? { excludePaths } : {}),
    ...(llmBaseUrl !== undefined ? { llmBaseUrl } : {}),
    ...(llmApiKey !== undefined ? { llmApiKey } : {}),
    ...(llmModel !== undefined ? { llmModel } : {}),
    ...(maxInlineComments !== undefined ? { maxInlineComments } : {}),
    ...(autoResolve !== undefined ? { autoResolve } : {}),
    ...(postCleanReview !== undefined ? { postCleanReview } : {}),
    ...(minSeverityToBlock !== undefined ? { minSeverityToBlock } : {}),
    ...(autoApproveWhenClean !== undefined ? { autoApproveWhenClean } : {}),
    ...(unlockMode !== undefined ? { unlockMode } : {}),
    ...(botLogin !== undefined ? { botLogin } : {}),
    ...(language !== undefined ? { language } : {}),
    ...(includeReadme !== undefined ? { includeReadme } : {}),
  };
}

/** Limits applied when mapping internal snippets to the API wire shape. */
export type { RelatedContextMappingLimits };
export { toAnalysisRelatedContext } from './domain/related_context.js';

function buildRequest(
  config: ActionConfig,
  repoSlug: string,
  prNumber: number,
  commitSha: string,
  filteredDiff: string,
  relatedContext: readonly RelatedContextItem[],
  existingThreads: readonly ExistingThread[],
  prTitle: string | undefined,
  prDescription: string | undefined,
  limits: EffectiveIngressLimits,
  redactor: Redactor,
): AnalysisRequest {
  return {
    provider: config.provider === 'github' ? 'GITHUB' : 'GITLAB',
    repoSlug,
    prNumber,
    commitSha,
    filteredDiff,
    relatedContext: toAnalysisRelatedContext(relatedContext, {
      maxItems: limits.maxContextItems,
      maxTotalChars: limits.maxContextChars,
    }),
    existingThreads: toAnalysisThreads(existingThreads, redactor),
    language: config.language,
    ...(prTitle !== undefined ? { pr_title: prTitle } : {}),
    ...(prDescription !== undefined ? { pr_description: prDescription } : {}),
    ...(config.llmOverride !== undefined ? { llmOverride: config.llmOverride } : {}),
  };
}

/** Maps internal threads to the API's `existingThreads[]` contract and limits. */
export function toAnalysisThreads(
  threads: readonly ExistingThread[],
  redactor?: Redactor,
): AnalysisExistingThread[] {
  const result: AnalysisExistingThread[] = [];
  for (const thread of threads) {
    if (result.length >= MAX_EXISTING_THREADS) {
      break;
    }
    const fingerprint = thread.fingerprint.trim();
    if (fingerprint.length === 0) {
      continue;
    }
    const filePath = threadMetadata(thread.file, MAX_THREAD_FILE_PATH_CHARS);
    const ruleId = threadMetadata(thread.ruleId, MAX_THREAD_RULE_ID_CHARS);
    const startLine = validThreadStartLine(thread.line);
    const developerReply = sanitizeDeveloperReply(thread.developerReply, redactor);
    result.push({
      fingerprint,
      filePath: filePath ?? UNKNOWN_THREAD_METADATA,
      ruleId: ruleId ?? UNKNOWN_THREAD_METADATA,
      status: thread.resolved ? 'RESOLVED' : 'UNRESOLVED',
      ...(startLine !== undefined ? { startLine } : {}),
      ...(developerReply !== undefined ? { developerReply } : {}),
    });
  }
  return result;
}

/** Accepts only a reliable 1-based thread line; anything else is omitted from the API payload. */
function validThreadStartLine(line: number | undefined): number | undefined {
  return typeof line === 'number' && Number.isInteger(line) && line >= 1 ? line : undefined;
}

/** Strips hidden markers, redacts secrets and bounds the last developer reply. */
function sanitizeDeveloperReply(
  value: string | undefined,
  redactor: Redactor | undefined,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const stripped = value
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/[\u200B-\u200D\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trim();
  if (stripped.length === 0) {
    return undefined;
  }
  const redacted = redactor === undefined ? stripped : redactor.redact(stripped);
  const bounded = redacted.slice(0, MAX_DEVELOPER_REPLY_CHARS);
  return bounded.length > 0 ? bounded : undefined;
}

function threadMetadata(value: string | undefined, maxChars: number): string | undefined {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    return undefined;
  }
  return trimmed.slice(0, maxChars);
}

/** Redacts and bounds PR/MR title and description before they leave the runner. */
function sanitizePrText(value: string | undefined, redactor: Redactor): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const redacted = redactor.redact(value).trim();
  if (redacted.length === 0) {
    return undefined;
  }
  return redacted.slice(0, MAX_PR_TEXT_CHARS);
}

function applyOutputs(
  deps: ActionDeps,
  analysisUuid: string,
  findingsCount: number,
  highest: Severity,
  decision: NewReviewDecision,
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

  const secrets = collectSecrets({ raw, env: deps.env });
  for (const secret of secrets) {
    deps.setSecret(secret);
  }
  const redactor = new Redactor(secrets);

  const toMessage = (error: unknown): string =>
    error instanceof ActionError
      ? `[${error.code}] ${error.message}`
      : (error instanceof Error ? error.message : String(error));

  let providerPromise: Promise<GitProviderAdapter> | undefined;
  const gitProvider = (config: ActionConfig): Promise<GitProviderAdapter> => {
    providerPromise ??= deps.gitProvider(config);
    return providerPromise;
  };

  try {
    const provider = detectProvider(deps.env, raw.provider);
    const config = parseConfig(raw, provider);
    const payload = await loadPayload(deps);
    const guard = evaluateEventGuard(payload, {
      eventName: deps.env.GITHUB_EVENT_NAME,
      botLogin: config.botLogin,
    });
    if (!guard.allowed) {
      deps.info(redactor.redact(`Event skipped: ${guard.reason ?? 'not applicable'}.`));
      return { kind: 'completed', failed: false, highestSeverity: 'NONE' };
    }
    const context = resolveContext(deps.env, payload, provider);

    const rawDiff = await deps.diffSource.getDiff(context.baseSha, context.headSha);
    const discovered =
      rawDiff.trim().length > 0
        ? await discoverIngressLimits(deps, redactor, config)
        : undefined;
    let limits = resolveIngressLimits(config, discovered);
    const ignoreContent = await deps
      .readTextFile(`${deps.env.GITHUB_WORKSPACE ?? deps.env.CI_PROJECT_DIR ?? '.'}/${REDALERTIGNORE_FILE}`)
      .catch(() => '');
    const fromIgnore = parseIgnorePatterns(ignoreContent);
    const matcher = createGlobMatcher([...config.excludePaths, ...fromIgnore]);
    const filterWithLimits = (currentLimits: EffectiveIngressLimits) =>
      collectAndFilter(
        rawDiff,
        {
          maxDiffChars: currentLimits.maxDiffChars,
          excludePaths: config.excludePaths,
          redalertIgnore: fromIgnore,
        },
        matcher,
      );
    let res = filterWithLimits(limits);

    if (res.filteredDiff.trim().length === 0 || res.files.length === 0) {
      const fails = shouldFail('NONE', config.failOn);
      const decision = toOutputDecision(fails ? 'REQUEST_CHANGES' : 'APPROVE');
      applyOutputs(deps, '', 0, 'NONE', decision);
      await deps.writeSummary(
        renderSummary(
          {
            findings: [],
            highestSeverity: 'NONE',
            reviewDecision: decision,
            excludedFiles: res.excludedFiles,
            truncatedFiles: res.truncatedFiles,
            skippedEmptyDiff: true,
            provider: config.provider,
          },
          { audience: 'job-summary' },
        ),
      );
      if (fails) {
        deps.setFailed(redactor.redact('Highest severity NONE meets the fail-on threshold.'));
      }
      return { kind: 'completed', failed: fails, highestSeverity: 'NONE' };
    }

    let slice = await prepareRelatedContext(deps, redactor, matcher, config, limits, res);

    const prRef = context.pr;
    const adapter = await gitProvider(config);
    // Thread reading is resilient: a successful (possibly empty) listing and an unavailable read are
    // distinguished so publication can degrade safely instead of silently assuming "no threads".
    const threadRead: ThreadReadResult = await readThreadsResilient(
      prRef,
      adapter,
      loggerFrom(deps, redactor),
      deps.clock,
    );
    const existingThreads: readonly ExistingThread[] = threadRead.available ? threadRead.threads : [];

    const repoSlug = `${context.owner}/${context.repo}`;
    const prTitle = sanitizePrText(context.title, redactor);
    const prDescription = sanitizePrText(context.description, redactor);
    const buildCurrentRequest = (): AnalysisRequest =>
      buildRequest(
        config,
        repoSlug,
        context.prNumber,
        context.headSha,
        res.filteredDiff,
        slice.items,
        existingThreads,
        prTitle,
        prDescription,
        limits,
        redactor,
      );

    const analyzeOptions = guard.forceReanalyze ? { forceReanalyze: true } : {};
    let analysis: AnalysisResult;
    try {
      analysis = await createAnalysisClient(deps, redactor, config, limits).analyze(
        buildCurrentRequest(),
        analyzeOptions,
      );
    } catch (error) {
      if (!(error instanceof ActionError) || error.code !== ActionErrorCode.PAYLOAD_TOO_LARGE) {
        throw error;
      }
      const refreshed = await discoverIngressLimits(deps, redactor, config);
      limits = resolveIngressLimits(config, refreshed);
      res = filterWithLimits(limits);
      slice = await prepareRelatedContext(deps, redactor, matcher, config, limits, res);
      analysis = await createAnalysisClient(deps, redactor, config, limits).analyze(
        buildCurrentRequest(),
        analyzeOptions,
      );
    }
    if (analysis.status === 'FAILED' || analysis.status === 'LLM_OVERRIDE_REJECTED') {
      throw new ActionError(
        ActionErrorCode.VALIDATION,
        `Analysis finished with terminal status ${analysis.status}.`,
      );
    }

    const highest = analysis.highestSeverity;
    const findings = analysis.findings;
    // Web-configured policy returned by the API is the single source of truth; local inputs are
    // only a fallback. `min-severity-to-block` wins over `fail-on` when explicitly supplied.
    const effectiveMinSeverityToBlock = resolveEffectiveMinSeverityToBlock(
      config,
      analysis.minSeverityToBlock,
    );
    const usePolicyBlockingCount =
      analysis.minSeverityToBlock === undefined && analysis.blockingFindingsCount !== undefined;
    const blockingFindingsCount = usePolicyBlockingCount
      ? (analysis.blockingFindingsCount ?? 0)
      : countBlockingFindings(findings, effectiveMinSeverityToBlock);
    const fails = usePolicyBlockingCount
      ? blockingFindingsCount > 0
      : shouldFail(highest, effectiveMinSeverityToBlock);
    const unresolvedDeveloperReply = existingThreads.some(
      (thread) =>
        !thread.resolved &&
        thread.developerReply !== undefined &&
        thread.developerReply.trim().length > 0,
    );
    const plannedReviewBase = planReview({
      findings,
      existingThreads,
      files: res.files,
      maxInlineComments: config.maxInlineComments,
      autoResolve: config.autoResolve && !unresolvedDeveloperReply,
      failOn: usePolicyBlockingCount ? 'none' : effectiveMinSeverityToBlock,
      headSha: context.headSha,
    });
    const plannedReview =
      usePolicyBlockingCount &&
      blockingFindingsCount > 0 &&
      plannedReviewBase.decision !== 'REQUEST_CHANGES'
        ? { ...plannedReviewBase, decision: 'REQUEST_CHANGES' as const }
        : plannedReviewBase;
    const decision = toOutputDecision(plannedReview.decision);
    if (plannedReview.retainedThreads.length > 0) {
      deps.warning(
        redactor.redact(
          `${String(plannedReview.retainedThreads.length)} open review thread(s) kept because an active finding still targets the same location.`,
        ),
      );
    }
    const activeCount = findings.filter((f: Finding) => f.active).length;
    const coverage = analysis.coverage !== undefined ? { coverage: analysis.coverage } : {};
    logCoverageTelemetry(deps, redactor, analysis.coverage);

    if (!threadRead.available) {
      return await runDegraded(deps, redactor, adapter, prRef, {
        analysisUuid: analysis.analysisUuid,
        findings,
        highest,
        decision,
        activeCount,
        fails,
        excludedFiles: res.excludedFiles,
        truncatedFiles: res.truncatedFiles,
        provider: config.provider,
        outOfDiffFindings: plannedReview.outOfDiffFindings,
        duplicatesSkipped: plannedReview.duplicatesSkipped.length,
        slice,
        threadRead,
        coverage,
      });
    }

    const activeBlockingReview = await readActiveBlockingReview(
      deps,
      redactor,
      adapter,
      prRef,
      blockingFindingsCount,
    );
    const supportsInspection = typeof adapter.readActiveChangesRequestedReview === 'function';
    const canUnlock =
      blockingFindingsCount === 0 &&
      !unresolvedDeveloperReply &&
      plannedReview.decision !== 'REQUEST_CHANGES';
    if (blockingFindingsCount === 0 && unresolvedDeveloperReply && activeBlockingReview !== undefined) {
      deps.warning(
        redactor.redact(
          'Automatic unlock skipped: an unresolved thread has a developer reply; resolve the thread before clearing CHANGES_REQUESTED.',
        ),
      );
    }
    const wantsApproval = config.unlockMode === 'approved';
    const unlockMode: 'approved' | 'dismissed' | undefined =
      canUnlock && wantsApproval && (activeBlockingReview !== undefined || !supportsInspection)
        ? 'approved'
        : canUnlock && !wantsApproval && activeBlockingReview !== undefined
          ? 'dismissed'
          : undefined;
    const reviewWithoutApproval =
      unresolvedDeveloperReply && plannedReview.decision === 'APPROVE'
        ? { ...plannedReview, decision: 'COMMENT' as const }
        : plannedReview;
    const plan: ReviewPlan =
      unlockMode === 'approved' ? { ...reviewWithoutApproval, decision: 'APPROVE' } : reviewWithoutApproval;
    const unlockDecision = toOutputDecision(plan.decision);

    applyOutputs(deps, analysis.analysisUuid, activeCount, highest, unlockDecision);
    const outcome = await publishToProvider(
      deps,
      redactor,
      adapter,
      prRef,
      plan,
      context.headSha,
      config.postCleanReview && unlockMode !== 'dismissed' && !unresolvedDeveloperReply,
      unlockMode === 'approved',
      unlockMode === 'approved',
    );
    const unlockResult = await applyBlockingUnlock(
      deps,
      redactor,
      adapter,
      prRef,
      unlockMode,
      activeBlockingReview,
      outcome,
    );
    const publish: PublishMetrics = {
      threadsRead: existingThreads.length,
      threadsReadAvailable: true,
      inlinePosted: outcome.posted ? plan.inlineComments.length : 0,
      outOfDiffPosted: outcome.posted ? plan.outOfDiffFindings.length : 0,
      duplicatesSkipped: plan.duplicatesSkipped.length,
      threadsResolved: outcome.resolved,
      publishDegraded: outcome.degraded,
    };
    logPublishMetrics(deps, redactor, publish);
    const summaryInput: SummaryInput = {
      analysisUuid: analysis.analysisUuid,
      findings,
      highestSeverity: highest,
      reviewDecision: unlockDecision,
      excludedFiles: res.excludedFiles,
      truncatedFiles: res.truncatedFiles,
      skippedEmptyDiff: false,
      provider: config.provider,
      outOfDiffFindings: plan.outOfDiffFindings,
      ...(slice.items.length > 0 ? { contextSnippetsCount: slice.items.length, contextChars: slice.chars } : {}),
      ...coverage,
      publish,
      ...(unlockResult !== undefined
        ? { unlock: { mode: unlockResult, blockingFindings: blockingFindingsCount } }
        : {}),
    };
    const jobSummaryMarkdown = renderSummary(summaryInput, { audience: 'job-summary' });
    await deps.writeSummary(jobSummaryMarkdown);
    if (outcome.posted || unlockResult === 'dismissed' || adapter.summaryInReview !== true) {
      const prSummaryMarkdown = renderSummary(summaryInput, { audience: 'pr' });
      await upsertProviderSummary(deps, redactor, adapter, prRef, prSummaryMarkdown);
    }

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

/** Inputs required to finish a run in degraded thread-read mode. */
interface DegradedRunInputs {
  readonly analysisUuid: string;
  readonly findings: readonly Finding[];
  readonly highest: Severity;
  readonly decision: NewReviewDecision;
  readonly activeCount: number;
  readonly fails: boolean;
  readonly excludedFiles: readonly string[];
  readonly truncatedFiles: readonly string[];
  readonly provider: GitProviderName;
  readonly outOfDiffFindings: readonly Finding[];
  readonly duplicatesSkipped: number;
  readonly slice: SliceResult;
  readonly threadRead: Extract<ThreadReadResult, { readonly available: false }>;
  /** `{ coverage }` when the analysis returned coverage, otherwise `{}`; spread into the summary. */
  readonly coverage: { readonly coverage?: AnalysisCoverage | undefined };
}

/**
 * Finishes a run when existing review threads could not be read.
 *
 * Because the prior thread state is unknown, no inline comments are posted, no threads are resolved
 * and no active blocking review is approved or dismissed (that would risk duplicate comments and
 * clearing state on incomplete information). The decision, `fail-on` and outputs are still derived
 * from the findings; the summary carries a fixed safe warning and is written to the step summary
 * always, and to the provider only when writes are allowed. The GitHub adapter updates an existing
 * `<!-- rca-summary -->` review in place and never creates a new one in this mode.
 */
async function runDegraded(
  deps: ActionDeps,
  redactor: Redactor,
  adapter: GitProviderAdapter,
  prRef: PrRef,
  input: DegradedRunInputs,
): Promise<RunOutcome> {
  const unavailable = input.threadRead;
  const safeDetail =
    (unavailable.status !== undefined ? ` (status=${String(unavailable.status)}` : ' (') +
    `reason=${unavailable.reason})`;
  deps.warning(redactor.redact(`${THREAD_READ_UNAVAILABLE_WARNING}${safeDetail}`));

  applyOutputs(deps, input.analysisUuid, input.activeCount, input.highest, input.decision);

  const publish: PublishMetrics = {
    threadsReadAvailable: false,
    publishDegraded: true,
    inlinePosted: 0,
    outOfDiffPosted: 0,
    threadsResolved: 0,
    duplicatesSkipped: input.duplicatesSkipped,
  };
  logPublishMetrics(deps, redactor, publish);
  const summaryInput: SummaryInput = {
    analysisUuid: input.analysisUuid,
    findings: input.findings,
    highestSeverity: input.highest,
    reviewDecision: input.decision,
    excludedFiles: input.excludedFiles,
    truncatedFiles: input.truncatedFiles,
    skippedEmptyDiff: false,
    provider: input.provider,
    outOfDiffFindings: input.outOfDiffFindings,
    ...(input.slice.items.length > 0
      ? { contextSnippetsCount: input.slice.items.length, contextChars: input.slice.chars }
      : {}),
    ...input.coverage,
    publish,
  };
  const jobSummaryMarkdown = redactor.redact(
    renderSummary(summaryInput, { audience: 'job-summary' }),
  );
  await deps.writeSummary(jobSummaryMarkdown);
  if (adapter.canWrite) {
    const prSummaryMarkdown = redactor.redact(renderSummary(summaryInput, { audience: 'pr' }));
    await upsertProviderSummary(deps, redactor, adapter, prRef, prSummaryMarkdown);
  }

  if (input.fails) {
    deps.setFailed(
      redactor.redact(`Highest severity ${input.highest} meets the fail-on threshold.`),
    );
  }
  return { kind: 'completed', failed: input.fails, highestSeverity: input.highest };
}

/** Fetches runtime ingress limits; on any failure warns and returns `undefined` for configured defaults. */
async function discoverIngressLimits(
  deps: ActionDeps,
  redactor: Redactor,
  config: ActionConfig,
): Promise<IngressLimits | undefined> {
  const discovery = await fetchIngressLimits({
    baseUrl: config.apiUrl,
    apiKey: config.saasApiKey,
    fetch: deps.fetch,
    clock: deps.clock,
    logger: loggerFrom(deps, redactor),
  });
  if (discovery.kind === 'quota_exceeded') {
    throw new ActionError(ActionErrorCode.QUOTA_EXCEEDED, QUOTA_EXCEEDED_MESSAGE);
  }
  if (discovery.kind === 'ok') {
    return discovery.limits;
  }
  deps.warning(
    redactor.redact(
      `Ingress limits discovery unavailable (${discovery.reason}); using configured limits.`,
    ),
  );
  return undefined;
}

function createAnalysisClient(
  deps: ActionDeps,
  redactor: Redactor,
  config: ActionConfig,
  limits: EffectiveIngressLimits,
): ApiClient {
  return new ApiClient({
    baseUrl: config.apiUrl,
    apiKey: config.saasApiKey,
    fetch: deps.fetch,
    clock: deps.clock,
    logger: loggerFrom(deps, redactor),
    maxDiffChars: limits.maxDiffChars,
    maxContextChars: limits.maxContextChars,
  });
}

/**
 * Builds `relatedContext[]` for the current diff in deterministic order: code snippets, then root
 * manifests, then the root README (last). Manifests are collected first into a small reserve so
 * heavy code cannot crowd them out; the slicer then receives the remaining budget and the README is
 * appended only when the final wire payload fits. Any collection failure degrades to the current
 * behavior with a sanitized warning and never fails the run.
 */
async function prepareRelatedContext(
  deps: ActionDeps,
  redactor: Redactor,
  excludeMatcher: (path: string) => boolean,
  config: ActionConfig,
  limits: EffectiveIngressLimits,
  res: {
    readonly files: readonly DiffFile[];
    readonly filteredDiff: string;
    readonly truncatedFiles: readonly string[];
    readonly excludedFiles: readonly string[];
  },
): Promise<SliceResult> {
  const filteredDiffChars = res.filteredDiff.length;
  const effectiveChars = effectiveContextBudgetChars(
    limits.maxContextChars,
    limits.maxTotalChars,
    filteredDiffChars,
  );
  const effectiveItems = limits.maxContextItems;

  const manifests = await collectManifests(deps, redactor, excludeMatcher, effectiveChars, effectiveItems);
  const codeLimits: EffectiveIngressLimits = {
    ...limits,
    maxContextChars: Math.max(0, effectiveChars - manifests.chars),
    maxContextItems: Math.max(0, effectiveItems - manifests.items.length),
  };
  const slice = await sliceContext(deps, redactor, excludeMatcher, codeLimits, res.files, filteredDiffChars);
  const merged: RelatedContextItem[] = [...slice.items, ...manifests.items];

  const finish = (items: readonly RelatedContextItem[]): SliceResult => ({
    ...slice,
    items,
    chars: items.length > 0 ? JSON.stringify(items).length : 0,
  });

  if (!config.includeReadme) {
    return finish(merged);
  }
  const existingWireChars = serializedRelatedContextChars(merged);
  const readme = await collectReadmeContext({
    includeReadme: config.includeReadme,
    workspace: deps.workspaceReader,
    excludeMatcher,
    redactor,
    maxContextItems: effectiveItems,
    maxContextChars: limits.maxContextChars,
    ...(limits.maxTotalChars !== undefined ? { maxTotalChars: limits.maxTotalChars } : {}),
    filteredDiffChars,
    existingItems: merged,
    existingChars: existingWireChars,
    changedPaths: [
      ...res.files.map((file) => file.path),
      ...res.truncatedFiles,
      ...res.excludedFiles,
    ],
  });
  if (
    readme === null ||
    serializedRelatedContextChars([...merged, readme]) > effectiveChars
  ) {
    return finish(merged);
  }
  deps.info(redactor.redact(`README context included (${readme.snippet.length} chars)`));
  return finish([...merged, readme]);
}

/**
 * Collects root manifests with a redacting logger. An unexpected collector failure is caught and
 * degraded to an empty result with a fixed, path-free warning; the run never fails on context.
 */
async function collectManifests(
  deps: ActionDeps,
  redactor: Redactor,
  excludeMatcher: (path: string) => boolean,
  maxContextChars: number,
  maxContextItems: number,
): Promise<Awaited<ReturnType<typeof collectManifestContext>>> {
  const empty = { items: [], chars: 0, candidates: 0 };
  try {
    return await collectManifestContext({
      workspace: deps.workspaceReader,
      excludeMatcher,
      redactor,
      maxContextChars,
      maxContextItems,
      logger: {
        info: (message) => deps.info(redactor.redact(message)),
        warn: (message) => deps.warning(redactor.redact(message)),
      },
    });
  } catch {
    deps.warning(
      redactor.redact(
        `[${ActionErrorCode.CONTEXT_BUDGET}] manifest context skipped: workspace scan failed`,
      ),
    );
    return empty;
  }
}

/**
 * Builds `relatedContext[]` for the current diff. A slicing failure never changes the action
 * outcome: it degrades to an empty slice with a redacted diagnostic warning.
 */
async function sliceContext(
  deps: ActionDeps,
  redactor: Redactor,
  excludeMatcher: (path: string) => boolean,
  limits: EffectiveIngressLimits,
  files: readonly DiffFile[],
  filteredDiffChars: number,
): Promise<SliceResult> {
  const empty: SliceResult = { items: [], chars: 0, skippedSensitive: 0, budgetExhausted: false };
  if (limits.maxContextChars === 0 || limits.maxContextItems === 0) {
    return empty;
  }
  try {
    return await sliceRelatedContext({
      files,
      filteredDiffChars,
      maxContextChars: limits.maxContextChars,
      maxContextItems: limits.maxContextItems,
      ...(limits.maxTotalChars !== undefined
        ? { maxTotalChars: limits.maxTotalChars }
        : {}),
      workspace: deps.workspaceReader,
      excludeMatcher,
      redactor,
      logger: {
        info: (message) => deps.info(redactor.redact(message)),
        warn: (message) =>
          deps.warning(redactor.redact(`[${ActionErrorCode.CONTEXT_BUDGET}] ${message}`)),
      },
    });
  } catch (error) {
    deps.warning(
      redactor.redact(
        `[${ActionErrorCode.CONTEXT_BUDGET}] related context skipped: ${errorText(error)}`,
      ),
    );
    return empty;
  }
}

/** Extracts a printable message from an unknown thrown value. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Maps a `PublishOutcome.reason` to a human-readable degradation detail. Read-only/permission
 * refusals must be actionable from the logs, so each known reason gets its own explanation.
 */
export function degradationDetail(reason: PublishOutcome['reason']): string {
  switch (reason) {
    case 'forbidden':
      return 'forbidden; the token lacks permission to write reviews on this repository';
    case 'not-allowed-approve':
      return 'approval rejected; the token cannot approve its own pull request';
    case 'not-allowed-resolve':
      return 'thread resolution rejected; the token cannot resolve review threads';
    case 'not-allowed-dismiss':
      return 'review dismissal rejected; the token cannot dismiss this review';
    case 'position-rejected':
      return 'position rejected; inline comments could not be anchored and were routed to the summary';
    case undefined:
      return 'unknown reason';
    default:
      return String(reason);
  }
}

/**
 * Publishes the plan through the git provider. Each write is isolated: a failure is reported as a
 * redacted warning and never changes the action outcome, which is decided by `fail-on` alone.
 */
async function publishToProvider(
  deps: ActionDeps,
  redactor: Redactor,
  provider: GitProviderAdapter,
  prRef: PrRef,
  plan: ReviewPlan,
  headSha: string,
  postCleanReview: boolean,
  forceCleanReview: boolean,
  unlockAuthorized: boolean,
): Promise<{
  posted: boolean;
  degraded: boolean;
  resolved: number;
  reason?: PublishOutcome['reason'] | undefined;
  dismissedReviews?: number | undefined;
}> {
  const warn = (error: unknown): void => {
    deps.warning(redactor.redact(errorText(error)));
  };

  const allowCleanReview = postCleanReview || forceCleanReview;
  const shouldPublish =
    plan.hasChanges || (allowCleanReview && plan.decision === 'APPROVE');
  let posted = false;
  let degraded = false;
  let reason: PublishOutcome['reason'] | undefined;
  let dismissedReviews: number | undefined;
  if (shouldPublish) {
    try {
      const outcome = await provider.publishReview(prRef, plan, {
        cleanReview: allowCleanReview && !plan.hasChanges,
        commitId: headSha,
        ...(unlockAuthorized ? { unlockAuthorized: true } : {}),
      });
      posted = outcome.posted;
      degraded = outcome.degraded;
      reason = outcome.reason;
      dismissedReviews = outcome.dismissedReviews;
      if (outcome.degraded) {
        deps.warning(
          redactor.redact(`Review publication was degraded (${degradationDetail(outcome.reason)}).`),
        );
      }
    } catch (error) {
      warn(error);
    }
  }

  let resolved = 0;
  for (const thread of plan.toResolve) {
    try {
      if ((await provider.resolveThread(prRef, thread, headSha)) !== 'skipped') {
        resolved += 1;
      }
    } catch (error) {
      warn(error);
    }
  }

  return {
    posted,
    degraded,
    resolved,
    ...(reason !== undefined ? { reason } : {}),
    ...(dismissedReviews !== undefined ? { dismissedReviews } : {}),
  };
}

const ACTIVE_REVIEW_METHOD_ALIASES = [
  'readActiveChangesRequestedReview',
  'getActiveChangesRequestedReview',
  'findActiveChangesRequestedReview',
  'readBlockingReview',
  'getBlockingReview',
] as const;

function normalizeActiveReview(value: unknown): ActiveBlockingReview | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return { reviewId: value };
  }
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const record = value as { reviewId?: unknown; id?: unknown };
  const reviewId = record.reviewId ?? record.id;
  return typeof reviewId === 'number' && Number.isSafeInteger(reviewId)
    ? { reviewId }
    : undefined;
}

/** Reads the active blocking review only when no blocking finding remains. */
async function readActiveBlockingReview(
  deps: ActionDeps,
  redactor: Redactor,
  provider: GitProviderAdapter,
  prRef: PrRef,
  blockingFindingsCount: number,
): Promise<ActiveBlockingReview | undefined> {
  if (blockingFindingsCount > 0) {
    return undefined;
  }
  const bridge = provider as unknown as Record<string, unknown>;
  const methodName = ACTIVE_REVIEW_METHOD_ALIASES.find(
    (name) => typeof bridge[name] === 'function',
  );
  if (methodName === undefined) {
    return undefined;
  }
  try {
    const method = bridge[methodName] as (pr: PrRef) => Promise<unknown>;
    return normalizeActiveReview(await method.call(provider, prRef));
  } catch (error) {
    deps.warning(
      redactor.redact(`Could not read the active review state: ${errorText(error)}`),
    );
    return undefined;
  }
}

/** Applies the APPROVE or dismiss transition when findings are no longer blocking. */
async function applyBlockingUnlock(
  deps: ActionDeps,
  redactor: Redactor,
  provider: GitProviderAdapter,
  prRef: PrRef,
  mode: 'approved' | 'dismissed' | undefined,
  activeReview: ActiveBlockingReview | undefined,
  publishOutcome: {
    posted: boolean;
    degraded: boolean;
    reason?: PublishOutcome['reason'] | undefined;
    dismissedReviews?: number | undefined;
  },
): Promise<'approved' | 'dismissed' | undefined> {
  if (mode === undefined) {
    return undefined;
  }
  const approveFailed =
    !publishOutcome.posted ||
    (publishOutcome.degraded && publishOutcome.reason === 'not-allowed-approve');
  if (mode === 'approved' && !approveFailed) {
    return 'approved';
  }
  if (
    mode === 'approved' &&
    publishOutcome.degraded &&
    publishOutcome.reason === 'not-allowed-approve' &&
    (publishOutcome.dismissedReviews ?? 0) > 0
  ) {
    return 'dismissed';
  }
  if (activeReview === undefined || typeof provider.dismissReview !== 'function') {
    if (mode === 'approved') {
      deps.warning(
        redactor.redact(
          'Blocking review could not be cleared automatically because no active review was found to dismiss.',
        ),
      );
    }
    return undefined;
  }
  try {
    const dismissed = await provider.dismissReview(
      prRef,
      activeReview.reviewId,
      redactor.redact(DISMISS_MESSAGE),
    );
    if (dismissed.degraded) {
      deps.warning(
        redactor.redact(`Review dismissal was degraded (${degradationDetail(dismissed.reason)}).`),
      );
    }
    return dismissed.posted ? 'dismissed' : undefined;
  } catch (error) {
    deps.warning(redactor.redact(`Could not dismiss the previous review: ${errorText(error)}`));
    return undefined;
  }
}

/** Upserts the `<!-- rca-summary -->` comment, isolated so a refusal never fails the action. */
async function upsertProviderSummary(
  deps: ActionDeps,
  redactor: Redactor,
  provider: GitProviderAdapter,
  prRef: PrRef,
  summaryMarkdown: string,
): Promise<void> {
  try {
    await provider.upsertSummary(prRef, redactor.redact(summaryMarkdown));
  } catch (error) {
    deps.warning(redactor.redact(errorText(error)));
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
 * Logs the complete sanitized `analysisCoverage` block to the runner log for technical diagnosis.
 * Only validated counters, tokens and enums are emitted; no code content or secrets are included.
 */
function logCoverageTelemetry(
  deps: ActionDeps,
  redactor: Redactor,
  coverage: AnalysisCoverage | undefined,
): void {
  const payload = coverage === undefined ? 'none' : JSON.stringify(coverage);
  deps.debug(redactor.redact(`analysis coverage: ${payload}`));
}

/** Logs full publication counters (including the internal degraded flag) to the runner debug log. */
function logPublishMetrics(deps: ActionDeps, redactor: Redactor, metrics: PublishMetrics): void {
  deps.debug(redactor.redact(`publication metrics: ${JSON.stringify(metrics)}`));
}

/**
 * GitHub Actions entrypoint. Builds the real runner dependencies (lazily, so the
 * pure orchestration layer never imports `@actions/core` at module load) and runs
 * the action, converting any uncaught error into a redacted `setFailed`.
 */
export async function run(): Promise<void> {
  const { createRunnerDeps } = await import('./runner_deps.js');
  await runAction(await createRunnerDeps());
}
