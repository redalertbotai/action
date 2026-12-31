/**
 * Pure, immutable domain models shared by every module.
 * Zero I/O: this file must not import `@actions/*`, `picomatch` or any HTTP module.
 */

import type { AnalysisCoverage } from './analysis_coverage';

/** Severity levels reported by the Red Alert Bot API, ordered from lowest to highest. */
export type Severity = 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

/** Threshold accepted by the `fail-on` input. */
export type FailOn = 'critical' | 'high' | 'medium' | 'low' | 'none';

/** How an active `CHANGES_REQUESTED` review is cleared after blocking findings drop to zero. */
export type UnlockMode = 'approved' | 'dismiss';

/** Ordinal rank of each severity: `NONE=0 < LOW=1 < MEDIUM=2 < HIGH=3 < CRITICAL=4`. */
const SEVERITY_RANK: Readonly<Record<Severity, number>> = {
  NONE: 0,
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  CRITICAL: 4,
};

/** Returns the ordinal rank of a severity (`NONE=0 ... CRITICAL=4`). */
export function rank(severity: Severity): number {
  return SEVERITY_RANK[severity];
}

/** A single finding emitted by the analysis. Fase 01 uses it only for counting and severity. */
export interface Finding {
  readonly fingerprint: string;
  readonly severity: Severity;
  readonly file?: string;
  readonly line?: number;
  readonly title: string;
  readonly active: boolean;
  /** Canonical rule identifier returned by the analysis service. */
  readonly ruleId?: string;
  /** Vulnerability category (e.g. CWE / OWASP identifier). */
  readonly category?: string;
  /** Detailed description of the attack vector or defect. */
  readonly description?: string;
  /** Suggested remediation. */
  readonly recommendation?: string;
  /** Optional impact statement returned by the analysis service (Fase 05). */
  readonly impact?: string;
}

/** An existing review thread read from the PR; `toAnalysisThreads` maps it to the API wire shape. */
export interface ExistingThread {
  readonly fingerprint: string;
  /** Canonical rule identifier persisted in the bot marker, when available. */
  readonly ruleId?: string;
  /** GraphQL node id (absent on the REST fallback). */
  readonly threadId?: string;
  /** REST comment id. */
  readonly commentId?: number;
  readonly file?: string;
  readonly line?: number;
  /** GraphQL `isResolved`; REST fallback is `false`. */
  readonly resolved: boolean;
  /** First line of the bot comment, sanitized and free of secrets. */
  readonly bodySummary: string;
  /** Latest human (non-bot) reply, if any. */
  readonly developerReply?: string;
}

/**
 * Why a thread read could not be completed. Mapped from `ThreadReadError` by the resilient reader.
 * - `transient-unavailable`: retryable failure (no status, 408, 429 or 5xx) after retries.
 * - `forbidden`: 401/403, not retried.
 * - `not-found`: 404, not retried.
 * - `read-failed`: any other non-retryable failure.
 */
export type ThreadReadUnavailableReason =
  | 'transient-unavailable'
  | 'forbidden'
  | 'not-found'
  | 'read-failed';

/**
 * Discriminated result of reading prior review threads.
 * Success carries the (possibly empty) thread list; unavailability carries a safe reason and an
 * optional HTTP status, never a raw error body or message.
 */
export type ThreadReadResult =
  | { readonly available: true; readonly threads: readonly ExistingThread[] }
  | {
      readonly available: false;
      readonly reason: ThreadReadUnavailableReason;
      readonly status?: number;
    };

/** An inline review comment anchored to a line of the new file (RIGHT side of the diff). */
export interface InlineComment {
  readonly path: string;
  readonly line: number;
  readonly side: 'RIGHT';
  readonly body: string;
  readonly fingerprint: string;
}

/** Decision submitted with the final PR review. */
export type ReviewDecision = 'REQUEST_CHANGES' | 'COMMENT' | 'APPROVE';

/** Output value of the `review-decision` action output. */
export type NewReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED';

/** Deterministic plan describing how a review run should publish its findings. */
export interface ReviewPlan {
  readonly inlineComments: readonly InlineComment[];
  /** Findings that go to the review body (outside the diff or file missing). */
  readonly outOfDiffFindings: readonly Finding[];
  /** Open threads to resolve or close. */
  readonly toResolve: readonly ExistingThread[];
  /**
   * Open threads intentionally kept because an active finding still targets the same file and
   * line/rule with a different fingerprint (for example the analysis reworded the finding).
   */
  readonly retainedThreads: readonly ExistingThread[];
  /** Fingerprints skipped because an open thread already exists. */
  readonly duplicatesSkipped: readonly string[];
  /** Fingerprints that exceeded `max-inline-comments`. */
  readonly overflowToSummary: readonly string[];
  readonly decision: ReviewDecision;
  /** `false` means only the summary comment needs to be upserted. */
  readonly hasChanges: boolean;
}

/** Result of publishing a review through a git provider adapter. */
export interface PublishOutcome {
  readonly posted: boolean;
  readonly degraded: boolean;
  readonly reason?:
    | 'forbidden'
    | 'not-allowed-approve'
    | 'not-allowed-resolve'
    | 'not-allowed-dismiss'
    | 'position-rejected';
  /** Number of bot CHANGES_REQUESTED reviews dismissed during an APPROVE fallback. */
  readonly dismissedReviews?: number;
}

/**
 * Returns the highest severity among active findings.
 * Inactive findings (`active=false`) are ignored; an empty list yields `NONE`.
 */
export function computeHighestSeverity(findings: readonly Finding[] | undefined): Severity {
  let highest: Severity = 'NONE';
  for (const finding of findings ?? []) {
    if (!finding.active) {
      continue;
    }
    if (rank(finding.severity) > rank(highest)) {
      highest = finding.severity;
    }
  }
  return highest;
}

/** A unified diff hunk. `body` holds the raw hunk lines, starting with the `@@` header. */
export interface Hunk {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly body: string;
}

/** Priority tier used when the filtered diff must be truncated. */
export type DiffFileTier = 'source' | 'config' | 'test' | 'docs' | 'fixture' | 'other';

/** A file entry parsed from a unified diff. */
export interface DiffFile {
  /** Post-rename path (the `b/` side). */
  readonly path: string;
  /** Pre-rename path, present only for renames. */
  readonly oldPath?: string;
  readonly isBinary: boolean;
  readonly isNew: boolean;
  readonly isDeleted: boolean;
  readonly isRenamed: boolean;
  readonly hunks: readonly Hunk[];
  /** Line numbers of the new file that are eligible for inline comments. */
  readonly validNewLines: ReadonlySet<number>;
  readonly tier: DiffFileTier;
  /** Full unified text for this file (header and hunks). */
  readonly rawText: string;
}

/** Options that control diff filtering. */
export interface FilterOptions {
  readonly maxDiffChars: number;
  /** Extra glob patterns (picomatch syntax) from the `exclude-paths` input. */
  readonly excludePaths: readonly string[];
  /** Patterns loaded from the repository `.redalertignore` file. */
  readonly redalertIgnore: readonly string[];
}

/** Result of filtering a unified diff. */
export interface FilterResult {
  readonly filteredDiff: string;
  readonly files: readonly DiffFile[];
  readonly truncatedFiles: readonly string[];
  readonly excludedFiles: readonly string[];
  readonly totalChars: number;
}

/** Optional BYOK LLM override. Present only when all three inputs are configured. */
export interface LlmOverride {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
}

/** Git hosting platform that owns the pull or merge request under review. */
export type GitProviderName = 'github' | 'gitlab';

/** GitLab authentication mode: project/group access token or CI job token (GitLab 16.0+). */
export type GitLabAuthMode = 'private-token' | 'job-token';

/** Validated action configuration. */
export interface ActionConfig {
  readonly saasApiKey: string;
  readonly provider: GitProviderName;
  /** GitHub token. Required when `provider` is `github`. */
  readonly githubToken?: string;
  /** GitLab token (access token or CI job token). Required when `provider` is `gitlab`. */
  readonly gitlabToken?: string;
  /** GitLab API base URL, e.g. `https://gitlab.example.com/api/v4`. */
  readonly gitlabUrl?: string;
  readonly gitlabAuth?: GitLabAuthMode;
  readonly failOn: FailOn;
  /** Set when `fail-on` was explicitly supplied by the caller. */
  readonly failOnExplicit?: boolean;
  readonly apiUrl: string;
  readonly maxDiffChars: number;
  readonly maxContextChars: number;
  /** Maximum number of related-context snippets sent to the API. Mirrors the API hard cap. */
  readonly maxContextItems: number;
  /** Optional combined cap; when absent only `maxContextChars` bounds the context slice. */
  readonly maxTotalChars?: number;
  readonly excludePaths: readonly string[];
  readonly maxInlineComments: number;
  readonly autoResolve: boolean;
  readonly postCleanReview: boolean;
  /** Lowest finding severity that blocks a pull/merge request. `none` disables blocking. */
  readonly minSeverityToBlock: FailOn;
  /** Set when `min-severity-to-block` was explicitly supplied by the caller. */
  readonly minSeverityToBlockExplicit?: boolean;
  /** Submit an APPROVE review (instead of dismissing) when blocking findings are cleared. */
  readonly autoApproveWhenClean: boolean;
  /** Effective unlock action: explicit `unlock-mode`, or derived from `auto-approve-when-clean`. */
  readonly unlockMode: UnlockMode;
  /** Optional GitHub login of the bot/app actor that owns this Action. */
  readonly botLogin?: string;
  /** Whether the root README.md may be appended to relatedContext when budget allows. */
  readonly includeReadme: boolean;
  /** Analysis language: `auto` or a BCP-47 tag such as `pt-BR`, `en` or `es`. */
  readonly language: string;
  readonly llmOverride?: LlmOverride;
}

/**
 * How a context snippet relates to the changed code: a depended-on definition, a caller of the diff,
 * the root README, or a root manifest. Internal only; never serialized to the API.
 */
export type ContextRelation = 'definition' | 'caller' | 'readme' | 'manifest';

/**
 * A connected code snippet produced by the call-graph slicer.
 * `buildRequest` maps it to the `AnalysisRelatedContextItem` wire shape.
 */
export interface RelatedContextItem {
  /** Workspace-relative file path. */
  readonly file: string;
  /** First line of the snippet (1-based, inclusive). */
  readonly startLine: number;
  /** Last line of the snippet (1-based, inclusive). */
  readonly endLine: number;
  /** Symbol that links the snippet to the changed code. */
  readonly symbol: string;
  /** Whether the snippet is a definition the diff depends on or a caller of the diff. */
  readonly relation: ContextRelation;
  /** Redacted source text of the snippet. */
  readonly snippet: string;
}

/** Provider values accepted by the API enum. */
export type AnalysisProvider = 'GITHUB' | 'GITLAB';

/** `relatedContext[]` item exactly as serialized to `POST /v1/analyses/pr`. */
export interface AnalysisRelatedContextItem {
  readonly filePath: string;
  readonly symbol?: string;
  readonly startLine?: number;
  readonly content: string;
}

/** `existingThreads[]` item exactly as serialized to `POST /v1/analyses/pr`. */
export interface AnalysisExistingThread {
  readonly fingerprint: string;
  readonly filePath: string;
  readonly ruleId: string;
  readonly status: 'RESOLVED' | 'UNRESOLVED';
  /** Optional 1-based thread line used by the API to disambiguate same file/rule threads. */
  readonly startLine?: number;
  readonly developerReply?: string;
}

/** Body sent to `POST /v1/analyses/pr`. Field names mirror the API DTO. */
export interface AnalysisRequest {
  readonly provider: AnalysisProvider;
  readonly repoSlug: string;
  readonly prNumber: number;
  readonly commitSha: string;
  readonly filteredDiff: string;
  readonly relatedContext: readonly AnalysisRelatedContextItem[];
  readonly existingThreads: readonly AnalysisExistingThread[];
  /** Requested analysis language (`auto` or BCP-47). */
  readonly language: string;
  /** PR/MR title, redacted and truncated by the caller. */
  readonly pr_title?: string;
  /** PR/MR description, redacted and truncated by the caller. */
  readonly pr_description?: string;
  readonly llmOverride?: LlmOverride;
}

/** Status values reported by `GET /v1/analyses/{analysisUuid}`. */
export type AnalysisStatus =
  | 'QUEUED'
  | 'PROCESSING'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'LLM_OVERRIDE_REJECTED';

/** Final status of one finding returned in `items[]`. Only `OPEN` is actionable. */
export type FindingStatus = 'OPEN' | 'SUPPRESSED' | 'ACKNOWLEDGED';

/** Aggregated counters returned in `findings` by the analysis API. */
export interface FindingsCounts {
  readonly critical: number;
  readonly high: number;
  readonly medium: number;
  readonly low: number;
  readonly suppressed: number;
  readonly acknowledged: number;
  /** Optional blocking count supplied by the API policy. */
  readonly blocking?: number | null;
  readonly blockingCount?: number | null;
}

/** Policy fields returned by the analysis API (Web-configured policy). */
export interface AnalysisPolicy {
  readonly minSeverityToBlock?: string | null;
  readonly min_severity_to_block?: string | null;
  readonly blockingFindingsCount?: number | null;
  readonly blockingCount?: number | null;
  readonly blocking_findings_count?: number | null;
}

/** One detailed finding returned in `items[]` by the analysis API. */
export interface AnalysisFinding {
  readonly fingerprint: string;
  readonly severity: Severity;
  readonly filePath?: string | null;
  readonly startLine?: number | null;
  readonly endLine?: number | null;
  readonly ruleId?: string | null;
  readonly title: string;
  readonly description?: string | null;
  readonly recommendation?: string | null;
  readonly impact?: string | null;
  readonly status?: FindingStatus;
}

/** Response body of the analysis endpoints. */
export interface AnalysisResponse {
  readonly analysisUuid: string;
  readonly status: AnalysisStatus;
  /** Aggregated counters. The legacy inline-findings array is still accepted. */
  readonly findings?: FindingsCounts | readonly Finding[];
  readonly resultAvailable?: boolean;
  readonly items?: readonly AnalysisFinding[] | null;
  /** Legacy field; current API derives severity from `items`/`findings`. */
  readonly highestSeverity?: Severity;
  /** Effective Web policy returned with the analysis result. */
  readonly policy?: AnalysisPolicy | null;
  readonly minSeverityToBlock?: string | null;
  readonly min_severity_to_block?: string | null;
  readonly blockingFindingsCount?: number | null;
  readonly blockingCount?: number | null;
  readonly blocking_count?: number | null;
  readonly errorCode?: string | null;
  readonly durationMs?: number | null;
  readonly createdAt?: string | null;
  readonly completedAt?: string | null;
  /** Optional coverage/diagnostics block (Fase 05); absent or `null` keeps legacy behavior. */
  readonly analysisCoverage?: AnalysisCoverage | null;
}
