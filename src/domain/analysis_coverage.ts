/**
 * Pure domain interfaces for the optional `analysisCoverage` block returned by the polling API
 * (Fase 05, mirroring the PRD 22 camelCase DTO).
 *
 * Zero I/O: this file must not import `@actions/*`, `picomatch` or any HTTP module. The parser in
 * `src/client/analysis_coverage.ts` validates raw payloads against these shapes; the summary
 * renderer consumes them. Absent, `null` or malformed blocks must never fail the analysis.
 */

/** Maximum number of list items rendered from any coverage list (see Tech Spec §3.3). */
export const MAX_COVERAGE_LIST_ITEMS = 10;

/** RAG / knowledge-base coverage of the analysis run. */
export interface KnowledgeCoverage {
  /** Whether knowledge retrieval was enabled for this run. */
  readonly enabled: boolean;
  /** Whether retrieval degraded (partial results / fallback path taken). */
  readonly degraded: boolean;
  /** Number of queries issued against the knowledge base. */
  readonly queries: number;
  /** Number of chunks retrieved. */
  readonly chunks: number;
  /** Surface categories inspected (safe enum-like tokens, not paths or symbols). */
  readonly surfaceCategories: readonly string[];
  /** Checklist coverage, when available. */
  readonly checklists?: CoverageChecklists;
}

/** Checklist coverage reported alongside `KnowledgeCoverage`. */
export interface CoverageChecklists {
  /** Number of checklist contexts applied. */
  readonly contexts: number;
  /** Number of stack items evaluated. */
  readonly stackItems: number;
  /** Stack identifiers involved (safe tokens only). */
  readonly stackIds: readonly string[];
}

/** Lifecycle status of the SCA (Software Composition Analysis) pass. */
export type ScaCoverageStatus = 'ok' | 'disabled' | 'degraded' | 'skipped';

/** SCA coverage of dependency analysis. */
export interface ScaCoverage {
  readonly status: ScaCoverageStatus;
  /** Number of manifests discovered. */
  readonly manifests: number;
  /** Number of dependencies extracted from manifests. */
  readonly dependenciesExtracted: number;
  /** Number of dependencies queried against the advisory database. */
  readonly dependenciesQueried: number;
  /** ISO-ish timestamp of the last advisory-database ingestion, when known. */
  readonly advisoryDbIngestedAt?: string;
  /** Ecosystems successfully covered. */
  readonly coveredEcosystems: readonly string[];
  /** Ecosystems observed in the manifests. */
  readonly observedEcosystems: readonly string[];
  /** Ecosystems observed but not covered. */
  readonly uncoveredEcosystems: readonly string[];
}

/** Parser diagnostics for candidate extraction and line-range adjustment. */
export interface CoverageDiagnostics {
  /** Number of candidates parsed from the analysis output. */
  readonly candidatesParsed: number;
  /** Number of candidates dropped during validation. */
  readonly candidatesDropped: number;
  /** Number of line ranges adjusted to valid diff positions. */
  readonly lineRangesAdjusted: number;
}

/**
 * Optional coverage block of the analysis response. Every sub-block is optional so a partial or
 * legacy payload can carry whatever the API exposes; nothing here affects review decision/outputs.
 */
export interface AnalysisCoverage {
  readonly knowledge?: KnowledgeCoverage;
  readonly sca?: ScaCoverage;
  readonly diagnostics?: CoverageDiagnostics;
}
