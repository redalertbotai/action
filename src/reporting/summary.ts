import { REVIEW_SUMMARY_MARKER } from '../domain/fingerprint.js';
import type { Finding, GitProviderName, NewReviewDecision, Severity } from '../domain/models.js';

/** Counters describing how a review run was published. All optional; omitted rows are not rendered. */
export interface PublishMetrics {
  readonly threadsRead?: number | undefined;
  readonly inlinePosted?: number | undefined;
  readonly outOfDiffPosted?: number | undefined;
  readonly duplicatesSkipped?: number | undefined;
  readonly threadsResolved?: number | undefined;
  readonly publishDegraded?: boolean | undefined;
}

/** How a previous blocking review was cleared after blocking findings dropped to zero. */
export interface BlockingUnlockSummary {
  readonly mode: 'approved' | 'dismissed';
  readonly blockingFindings: number;
}

/** Input required to render the step summary. Never carries raw diff text or secrets. */
export interface SummaryInput {
  readonly analysisUuid?: string | undefined;
  readonly findings: readonly Finding[];
  readonly highestSeverity: Severity;
  readonly reviewDecision: NewReviewDecision;
  readonly excludedFiles: readonly string[];
  readonly truncatedFiles: readonly string[];
  readonly skippedEmptyDiff: boolean;
  /** Git hosting provider the review was published to. Rendered as a display label; omitted when unknown. */
  readonly provider?: GitProviderName | undefined;
  /** Findings routed to the review body because they fall outside the diff. */
  readonly outOfDiffFindings?: readonly Finding[] | undefined;
  /** Publication counters produced by the review planner and provider outcome. */
  readonly publish?: PublishMetrics | undefined;
  /** Number of `relatedContext[]` snippets attached to the request. Counters only, never snippet text. */
  readonly contextSnippetsCount?: number | undefined;
  /** Characters used by `relatedContext[]`. Rendered only together with `contextSnippetsCount`. */
  readonly contextChars?: number | undefined;
  /** Present when an active `CHANGES_REQUESTED` review was cleared in this run. */
  readonly unlock?: BlockingUnlockSummary | undefined;
}

const SEVERITY_ORDER: readonly Severity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];

/** Maps the provider name to its display label used in the summary header. */
function providerDisplayName(provider: GitProviderName | undefined): string | undefined {
  switch (provider) {
    case 'github':
      return 'GitHub';
    case 'gitlab':
      return 'GitLab';
    default:
      return undefined;
  }
}
const MAX_LISTED_FILES = 50;

/** Counts active findings per severity. Inactive findings are ignored. */
export function countBySeverity(
  findings: readonly Finding[] | undefined,
): Record<Severity, number> {
  const counts: Record<Severity, number> = { NONE: 0, LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 };
  for (const finding of findings ?? []) {
    if (!finding.active) {
      continue;
    }
    counts[finding.severity] += 1;
  }
  return counts;
}

/** Counts active findings. */
function countActive(findings: readonly Finding[]): number {
  return findings.filter((f) => f.active).length;
}

/** Neutralizes backticks so a crafted file name cannot break the markdown fence. */
function safeName(name: string): string {
  return name.replace(/`/g, "'");
}

function fileSection(title: string, files: readonly string[]): string[] {
  if (files.length === 0) {
    return [];
  }
  const shown = files.slice(0, MAX_LISTED_FILES);
  const overflow = files.length - shown.length;
  const lines = [`### ${title} (${String(files.length)})`, '', ...shown.map((f) => `- \`${safeName(f)}\``)];
  if (overflow > 0) {
    lines.push(`- ... and ${String(overflow)} more`);
  }
  lines.push('');
  return lines;
}

/** Renders a deterministic markdown summary. Contains only counts and file names, never diff content. */
export function renderSummary(input: SummaryInput): string {
  const lines: string[] = [REVIEW_SUMMARY_MARKER, '## Red Alert Bot review', ''];
  const providerLabel = providerDisplayName(input.provider);
  if (providerLabel !== undefined) {
    lines.push(`- Provider: ${providerLabel}`);
  }

  if (input.skippedEmptyDiff) {
    lines.push('No reviewable changes were found. The analysis API was not called.', '');
  } else if (input.analysisUuid !== undefined) {
    lines.push(`- Analysis ID: \`${safeName(input.analysisUuid)}\``);
  }

  lines.push(
    `- Findings: ${String(countActive(input.findings))}`,
    `- Highest severity: ${input.highestSeverity}`,
    `- Review decision: ${input.reviewDecision}`,
  );
  const contextLine = contextSection(input.contextSnippetsCount, input.contextChars);
  if (contextLine !== undefined) {
    lines.push(contextLine);
  }
  lines.push('');

  if (!input.skippedEmptyDiff) {
    const counts = countBySeverity(input.findings);
    const rows = SEVERITY_ORDER.filter((sev) => counts[sev] > 0).map(
      (sev) => `| ${sev} | ${String(counts[sev])} |`,
    );
    lines.push(
      '### Findings by severity',
      '',
      '| Severity | Count |',
      '| --- | --- |',
      ...rows,
      '',
    );
  }

  lines.push(...outOfDiffSection(input.outOfDiffFindings ?? []));
  lines.push(...publishSection(input.publish));
  lines.push(...unlockSection(input.unlock));
  lines.push(...fileSection('Ignored files', input.excludedFiles));
  lines.push(...fileSection('Truncated files', input.truncatedFiles));

  return lines.join('\n');
}

/**
 * Renders the informational context line, only when both counters are present.
 * Emits counts only; relatedContext[] content is never accepted or rendered here.
 */
function contextSection(
  snippetsCount: number | undefined,
  chars: number | undefined,
): string | undefined {
  if (snippetsCount === undefined || chars === undefined) {
    return undefined;
  }
  return `- Context: ${String(snippetsCount)} snippets / ${String(chars)} chars`;
}

/** Renders file-level findings that could not be anchored inline, keeping each fingerprint hidden. */
function outOfDiffSection(findings: readonly Finding[]): string[] {
  const active = findings.filter((f) => f.active);
  if (active.length === 0) {
    return [];
  }
  const lines = ['### Out-of-diff / File-level Findings', ''];
  for (const finding of active) {
    const location = finding.file !== undefined ? `\`${safeName(finding.file)}\`` : '(no file)';
    lines.push(`- **[${finding.severity}] ${safeName(finding.title)}** — ${location}`, `  - fingerprint: \`${safeName(finding.fingerprint)}\``);
  }
  lines.push('');
  return lines;
}

/** Renders the blocking-review unlock record, only when an unlock happened. */
function unlockSection(unlock: BlockingUnlockSummary | undefined): string[] {
  if (unlock === undefined) {
    return [];
  }
  const method =
    unlock.mode === 'approved'
      ? 'submitted an APPROVE review'
      : 'dismissed the previous bot review';
  return [
    '### Blocking review unlocked',
    '',
    `- Blocking findings remaining: ${String(unlock.blockingFindings)}`,
    `- Previous CHANGES_REQUESTED review cleared: ${method}.`,
    '- Findings were resolved or contested; the blocking review was removed.',
    '',
  ];
}

/** Renders the publication counters, omitting absent values. */
function publishSection(metrics: PublishMetrics | undefined): string[] {
  if (metrics === undefined) {
    return [];
  }
  const rows: string[] = [];
  const add = (label: string, value: number | undefined): void => {
    if (value !== undefined) {
      rows.push(`| ${label} | ${String(value)} |`);
    }
  };
  add('Threads read', metrics.threadsRead);
  add('Inline comments posted', metrics.inlinePosted);
  add('Out-of-diff findings posted', metrics.outOfDiffPosted);
  add('Duplicates skipped', metrics.duplicatesSkipped);
  add('Threads resolved', metrics.threadsResolved);
  if (metrics.publishDegraded !== undefined) {
    rows.push(`| Publication degraded | ${metrics.publishDegraded ? 'yes' : 'no'} |`);
  }
  if (rows.length === 0) {
    return [];
  }
  return ['### Publication metrics', '', '| Metric | Value |', '| --- | --- |', ...rows, ''];
}
