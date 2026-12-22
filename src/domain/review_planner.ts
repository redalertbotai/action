/**
 * Pure, deterministic review planner: decides which findings become inline comments,
 * which are routed to the review body, which open threads must be resolved, and the
 * final review verdict. Zero I/O: no `@actions/*`, no `picomatch`, no HTTP, no clock.
 */

import { REVIEW_SUMMARY_MARKER, formatFindingMarker } from './fingerprint';
import {
  rank,
  type DiffFile,
  type ExistingThread,
  type FailOn,
  type Finding,
  type InlineComment,
  type ReviewDecision,
  type ReviewPlan,
  type Severity,
} from './models';

/** Input of {@link planReview}. */
export interface PlannerInput {
  /** `AnalysisResponse.findings`. */
  readonly findings: readonly Finding[];
  readonly existingThreads: readonly ExistingThread[];
  /** Files produced by `collectAndFilter`; only `path` and `validNewLines` are read. */
  readonly files: readonly DiffFile[];
  /** Value of the `max-inline-comments` input. */
  readonly maxInlineComments: number;
  readonly autoResolve: boolean;
  readonly failOn: FailOn;
  /** Head commit SHA; kept in the input for the adapter's `Resolved in commit` reply. */
  readonly headSha: string;
}

/** Upper bound for the review body, kept well below GitHub's 65,536-character limit. */
const MAX_REVIEW_BODY_CHARS = 59_000;

/** Upper bound for a single finding description rendered in the review body. */
const MAX_FIELD_CHARS = 1_000;

/** Characters allowed in the analysis UUID footer; anything else is stripped. */
const UUID_CHARSET = /[^A-Za-z0-9-]/g;

/** Maximum length of the analysis identifier rendered in the review footer. */
const MAX_UUID_CHARS = 64;

/**
 * Returns the first occurrence of each finding by fingerprint, preserving input order.
 * A repeated fingerprint in the analysis response is treated as a single finding.
 */
function uniqueByFingerprint(findings: readonly Finding[]): Finding[] {
  const seen = new Set<string>();
  const unique: Finding[] = [];
  for (const finding of findings) {
    if (seen.has(finding.fingerprint)) {
      continue;
    }
    seen.add(finding.fingerprint);
    unique.push(finding);
  }
  return unique;
}

/** Maps each `fail-on` threshold to the severity it represents. */
const FAIL_ON_SEVERITY: Readonly<Record<Exclude<FailOn, 'none'>, Severity>> = {
  critical: 'CRITICAL',
  high: 'HIGH',
  medium: 'MEDIUM',
  low: 'LOW',
};

/**
 * Returns the anchor for an inline comment, or `undefined` when the finding is not eligible:
 * the finding must carry a file and line, the file must be in the diff, and the line must be
 * an eligible new-file line (`validNewLines`).
 */
function resolveInlineTarget(
  finding: Finding,
  filesByPath: ReadonlyMap<string, DiffFile>,
): { readonly path: string; readonly line: number } | undefined {
  const { file, line } = finding;
  if (file === undefined || line === undefined) {
    return undefined;
  }
  const diffFile = filesByPath.get(file);
  if (diffFile === undefined || !diffFile.validNewLines.has(line)) {
    return undefined;
  }
  return { path: file, line };
}

/** Builds the inline comment body: human-readable text followed by the hidden fingerprint anchor. */
function buildInlineBody(finding: Finding): string {
  const lines = [`**[${finding.severity}] ${finding.title}**`];
  if (finding.description !== undefined) {
    lines.push('', truncate(finding.description, MAX_FIELD_CHARS));
  }
  if (finding.recommendation !== undefined) {
    lines.push('', `Recommendation: ${truncate(finding.recommendation, MAX_FIELD_CHARS)}`);
  }
  lines.push('', formatFindingMarker(finding.fingerprint, finding.ruleId));
  return lines.join('\n');
}

/**
 * Computes the publication plan for one review run.
 *
 * Classification, applied in order to each active finding without an open thread:
 *  1. Open thread with the same fingerprint → `duplicatesSkipped`.
 *  2. File is in the diff and line is in `validNewLines` → `inlineComments`, up to `maxInlineComments`.
 *  3. Otherwise (file missing, line outside the hunk) → `outOfDiffFindings`.
 *  4. Within the eligible set but beyond `maxInlineComments` → `overflowToSummary`.
 * Open threads whose fingerprint is no longer active → `toResolve`, only when `autoResolve` is set.
 *
 * Deterministic: identical input always yields an identical plan.
 */
export function planReview(input: PlannerInput): ReviewPlan {
  const filesByPath = new Map<string, DiffFile>();
  for (const file of input.files) {
    filesByPath.set(file.path, file);
  }

  const findings = uniqueByFingerprint(input.findings);
  const activeFindings = findings.filter((finding) => finding.active);
  const activeFingerprints = new Set(activeFindings.map((finding) => finding.fingerprint));

  const openThreadFingerprints = new Set<string>();
  for (const thread of input.existingThreads) {
    if (!thread.resolved) {
      openThreadFingerprints.add(thread.fingerprint);
    }
  }

  const duplicatesSkipped: string[] = [];
  const inlineComments: InlineComment[] = [];
  const outOfDiffFindings: Finding[] = [];
  const overflowToSummary: string[] = [];

  const inlineLimit = Math.max(0, Math.floor(input.maxInlineComments));

  for (const finding of activeFindings) {
    if (openThreadFingerprints.has(finding.fingerprint)) {
      duplicatesSkipped.push(finding.fingerprint);
      continue;
    }
    const target = resolveInlineTarget(finding, filesByPath);
    if (target === undefined) {
      outOfDiffFindings.push(finding);
      continue;
    }
    if (inlineComments.length >= inlineLimit) {
      overflowToSummary.push(finding.fingerprint);
      outOfDiffFindings.push(finding);
      continue;
    }
    inlineComments.push({
      path: target.path,
      line: target.line,
      side: 'RIGHT',
      body: buildInlineBody(finding),
      fingerprint: finding.fingerprint,
    });
  }

  const toResolve: ExistingThread[] = [];
  if (input.autoResolve) {
    for (const thread of input.existingThreads) {
      if (!thread.resolved && !activeFingerprints.has(thread.fingerprint)) {
        toResolve.push(thread);
      }
    }
  }

  const decision = computeDecision(activeFindings, input.failOn);

  // Per TechSpec §3.2, overflow findings are also rendered in the review body, but they must
  // not by themselves flag a change: the first run already posted them inline, so an identical
  // re-run stays idempotent. Findings with no anchor in the diff do flag a change, because the
  // review body is the only place they are published.
  const overflowFingerprints = new Set(overflowToSummary);
  const hasBodyOnlyFindings = outOfDiffFindings.some(
    (finding) => !overflowFingerprints.has(finding.fingerprint),
  );
  const hasChanges =
    inlineComments.length > 0 || toResolve.length > 0 || hasBodyOnlyFindings;

  return {
    inlineComments,
    outOfDiffFindings,
    toResolve,
    duplicatesSkipped,
    overflowToSummary,
    decision,
    hasChanges,
  };
}

/**
 * Review verdict (RF-04):
 * - `REQUEST_CHANGES` when an active finding reaches the `fail-on` threshold (never when `none`);
 * - `COMMENT` when active findings exist but all sit below the threshold;
 * - `APPROVE` otherwise.
 */
function computeDecision(activeFindings: readonly Finding[], failOn: FailOn): ReviewDecision {
  if (activeFindings.length === 0) {
    return 'APPROVE';
  }
  if (failOn !== 'none') {
    const threshold = rank(FAIL_ON_SEVERITY[failOn]);
    if (activeFindings.some((finding) => rank(finding.severity) >= threshold)) {
      return 'REQUEST_CHANGES';
    }
  }
  return 'COMMENT';
}

/**
 * Builds the Markdown body of the review. Every finding carries its hidden fingerprint
 * anchor so later runs can reconcile it. The body is truncated to stay below 60,000
 * characters; the optional `summaryUuid` is appended as a footer.
 */
export function buildReviewBody(findings: readonly Finding[], summaryUuid?: string): string {
  const footer =
    summaryUuid === undefined
      ? ''
      : `\n\n_Analysis: ${String(summaryUuid).replace(UUID_CHARSET, '').slice(0, MAX_UUID_CHARS)}_`;
  const header = `${REVIEW_SUMMARY_MARKER}\n### Red Alert Bot review\n`;
  const budget = MAX_REVIEW_BODY_CHARS - header.length - footer.length;

  const sections: string[] = [];
  let used = 0;
  let omitted = 0;

  for (const finding of uniqueByFingerprint(findings)) {
    const location =
      finding.file === undefined ? '' : ` (\`${finding.file}${finding.line === undefined ? '' : `:${finding.line}`}\`)`;
    const parts = [`- **[${finding.severity}] ${finding.title}**${location}`];
    if (finding.description !== undefined) {
      parts.push(`  ${truncate(finding.description, MAX_FIELD_CHARS)}`);
    }
    if (finding.recommendation !== undefined) {
      parts.push(`  Recommendation: ${truncate(finding.recommendation, MAX_FIELD_CHARS)}`);
    }
    parts.push(`  ${formatFindingMarker(finding.fingerprint, finding.ruleId)}`);
    const section = parts.join('\n');

    const cost = section.length + 1;
    if (used + cost > budget) {
      omitted += 1;
      continue;
    }
    sections.push(section);
    used += cost;
  }

  let body = header + sections.join('\n');
  if (omitted > 0) {
    body += `\n\n_${omitted} additional finding(s) omitted to keep this review within size limits._`;
  }
  return body + footer;
}

/** Truncates `text` to `max` characters, appending an ellipsis marker when cut. */
function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 3)}...`;
}
