import type { Finding, Severity } from '../domain/models.js';

/** Input required to render the step summary. Never carries raw diff text or secrets. */
export interface SummaryInput {
  readonly analysisUuid?: string | undefined;
  readonly findings: readonly Finding[];
  readonly highestSeverity: Severity;
  readonly reviewDecision: 'CHANGES_REQUESTED' | 'APPROVED';
  readonly excludedFiles: readonly string[];
  readonly truncatedFiles: readonly string[];
  readonly skippedEmptyDiff: boolean;
}

const SEVERITY_ORDER: readonly Severity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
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
  const lines: string[] = ['## Red Alert Bot review', ''];

  if (input.skippedEmptyDiff) {
    lines.push('No reviewable changes were found. The analysis API was not called.', '');
  } else if (input.analysisUuid !== undefined) {
    lines.push(`- Analysis ID: \`${safeName(input.analysisUuid)}\``);
  }

  lines.push(
    `- Findings: ${String(countActive(input.findings))}`,
    `- Highest severity: ${input.highestSeverity}`,
    `- Review decision: ${input.reviewDecision}`,
    '',
  );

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

  lines.push(...fileSection('Ignored files', input.excludedFiles));
  lines.push(...fileSection('Truncated files', input.truncatedFiles));

  return lines.join('\n');
}
