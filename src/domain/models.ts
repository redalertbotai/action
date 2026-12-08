/**
 * Pure, immutable domain models shared by every module.
 * Zero I/O: this file must not import `@actions/*`, `picomatch` or any HTTP module.
 */

/** Severity levels reported by the Red Alert Bot API, ordered from lowest to highest. */
export type Severity = 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

/** Threshold accepted by the `fail-on` input. */
export type FailOn = 'critical' | 'high' | 'medium' | 'low' | 'none';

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

/** Validated action configuration. */
export interface ActionConfig {
  readonly saasApiKey: string;
  readonly githubToken: string;
  readonly failOn: FailOn;
  readonly apiUrl: string;
  readonly maxDiffChars: number;
  readonly maxContextChars: number;
  readonly excludePaths: readonly string[];
  readonly llmOverride?: LlmOverride;
}

/** Body sent to `POST /v1/analyses/pr`. Field names mirror the API DTO. */
export interface AnalysisRequest {
  readonly provider: 'github';
  readonly repoSlug: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly filteredDiff: string;
  readonly relatedContext: readonly unknown[];
  readonly existingThreads: readonly unknown[];
  readonly llmOverride?: LlmOverride;
}

/** Status values reported by `GET /v1/analyses/{analysisUuid}`. */
export type AnalysisStatus = 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'LLM_OVERRIDE_REJECTED';

/** Response body of the analysis endpoints. */
export interface AnalysisResponse {
  readonly analysisUuid: string;
  readonly status: AnalysisStatus;
  readonly findings?: readonly Finding[];
  readonly highestSeverity?: Severity;
  readonly errorCode?: string;
}
