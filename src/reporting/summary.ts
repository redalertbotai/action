import type { AnalysisCoverage, ScaCoverage } from '../domain/analysis_coverage.js';
import { MAX_COVERAGE_LIST_ITEMS } from '../domain/analysis_coverage.js';
import { REVIEW_SUMMARY_MARKER } from '../domain/fingerprint.js';
import { sanitizeFindingField } from '../domain/finding_text.js';
import type { Finding, GitProviderName, NewReviewDecision, Severity } from '../domain/models.js';

/** Audience for a rendered summary. The public PR comment omits internal engine telemetry. */
export type SummaryAudience = 'pr' | 'job-summary';

/** Rendering options for {@link renderSummary}. Defaults to the public PR comment audience. */
export interface SummaryOptions {
  /** `pr` (default) renders the public comment; `job-summary` keeps detailed diagnostics. */
  readonly audience?: SummaryAudience | undefined;
}

/** Counters describing how a review run was published. All optional; omitted rows are not rendered. */
export interface PublishMetrics {
  readonly threadsRead?: number | undefined;
  /** `false` when the thread read was unavailable; renders `unavailable` and a fixed warning. */
  readonly threadsReadAvailable?: boolean | undefined;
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
  /** Optional coverage/diagnostics block. Absent or empty keeps the legacy summary unchanged. */
  readonly coverage?: AnalysisCoverage | undefined;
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

/**
 * Allowlist for coverage list tokens. Values are re-validated at render time (defense in depth) so a
 * malformed token can never reach the summary even if it slipped through the parser.
 */
const COVERAGE_TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;

/** Friendly labels for internal security surface categories shown in the public PR comment. */
const SURFACE_CATEGORY_LABELS: ReadonlyMap<string, string> = new Map([
  ['secrets_logs', 'Secrets & Logging'],
  ['filesystem', 'Filesystem'],
  ['unbounded_file_read', 'Resource & File Limits'],
  ['unsafe_file_write', 'File Writes'],
  ['sql_templates_deser', 'SQL, Templates & Deserialization'],
  ['http_client', 'Outbound HTTP / SSRF'],
  ['subprocess', 'Command Execution'],
  ['cicd_containers', 'CI/CD & Containers'],
]);

/** Friendly labels for internal stack identifiers shown in the public PR comment. */
const STACK_LABELS: ReadonlyMap<string, string> = new Map([
  ['go', 'Go'],
  ['golang', 'Go'],
  ['java', 'Java'],
  ['java-spring', 'Java (Spring)'],
  ['spring', 'Java (Spring)'],
  ['spring-boot', 'Java (Spring)'],
  ['kotlin', 'Kotlin'],
  ['node', 'Node.js'],
  ['nodejs', 'Node.js'],
  ['node-js', 'Node.js'],
  ['typescript', 'TypeScript'],
  ['javascript', 'JavaScript'],
  ['python', 'Python'],
  ['django', 'Python (Django)'],
  ['flask', 'Python (Flask)'],
  ['fastapi', 'Python (FastAPI)'],
  ['php', 'PHP'],
  ['laravel', 'PHP (Laravel)'],
  ['ruby', 'Ruby'],
  ['rails', 'Ruby (Rails)'],
  ['rust', 'Rust'],
  ['dotnet', '.NET'],
  ['csharp', 'C#'],
  ['react', 'React'],
  ['angular', 'Angular'],
  ['vue', 'Vue'],
  ['nextjs', 'Next.js'],
]);

const LABEL_ACRONYMS: ReadonlySet<string> = new Set([
  'api',
  'sql',
  'http',
  'https',
  'ssrf',
  'ci',
  'cd',
  'os',
  'url',
  'xss',
  'rce',
  'jwt',
  'tls',
  'ssl',
  'csv',
  'xml',
  'json',
  'yaml',
]);

/** Dedupes, validates and orders coverage tokens without applying the display cap. */
function validCoverageTokens(values: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const value of values ?? []) {
    if (typeof value !== 'string' || !COVERAGE_TOKEN.test(value) || seen.has(value)) {
      continue;
    }
    seen.add(value);
    valid.push(value);
  }
  return valid;
}

/** Renders a compact, deterministic coverage list: sanitized tokens, deduped, capped, overflow marked. */
function formatCoverageList(values: readonly string[] | undefined): string {
  const valid = validCoverageTokens(values);
  if (valid.length === 0) {
    return 'none';
  }
  const shown = valid.slice(0, MAX_COVERAGE_LIST_ITEMS);
  const overflow = valid.length - shown.length;
  const rendered = shown.join(', ');
  return overflow > 0 ? `${rendered}, ... +${String(overflow)} more` : rendered;
}

/** Humanizes an unknown internal token into a readable label (e.g. `custom_rule` -> `Custom Rule`). */
function humanizeToken(token: string): string {
  return token
    .split(/[_-]+/)
    .filter((part) => part.length > 0)
    .map((part) => {
      const lower = part.toLowerCase();
      return LABEL_ACRONYMS.has(lower)
        ? lower.toUpperCase()
        : `${lower.charAt(0).toUpperCase()}${lower.slice(1)}`;
    })
    .join(' ');
}

function surfaceCategoryLabel(token: string): string {
  return SURFACE_CATEGORY_LABELS.get(token.toLowerCase()) ?? humanizeToken(token);
}

function stackLabel(token: string): string {
  return STACK_LABELS.get(token.toLowerCase().replace(/_/g, '-')) ?? humanizeToken(token);
}

/**
 * Formats a friendly label list: re-validates tokens, maps to labels, dedupes, caps at the display
 * limit and marks overflow. Returns `undefined` when no valid token remains.
 */
function formatFriendlyList(
  values: readonly string[] | undefined,
  labelFor: (token: string) => string,
): string | undefined {
  const seenLabels = new Set<string>();
  const labels: string[] = [];
  for (const token of validCoverageTokens(values)) {
    const label = labelFor(token);
    if (seenLabels.has(label)) {
      continue;
    }
    seenLabels.add(label);
    labels.push(label);
  }
  if (labels.length === 0) {
    return undefined;
  }
  const shown = labels.slice(0, MAX_COVERAGE_LIST_ITEMS);
  const overflow = labels.length - shown.length;
  const rendered = shown.join(', ');
  return overflow > 0 ? `${rendered}, ... +${String(overflow)} more` : rendered;
}

/** Renders developer-facing dependency notes for the public PR comment, omitting internal details. */
function prDependencyLines(sca: ScaCoverage): string[] {
  if (sca.status === 'skipped' || sca.manifests === 0) {
    return ['- Dependencies: No dependency manifests modified in this PR'];
  }
  if (sca.status === 'degraded') {
    return ['- Dependencies: Dependency advisory check temporarily unavailable'];
  }
  if (sca.status === 'disabled') {
    return ['- Dependencies: Dependency advisory check is disabled'];
  }
  const uncovered = validCoverageTokens(sca.uncoveredEcosystems);
  const shown = uncovered.slice(0, MAX_COVERAGE_LIST_ITEMS);
  const lines = shown.map(
    (ecosystem) =>
      `- Dependencies: Dependency manifest detected (${ecosystem}); automated SCA advisory lookup is not yet available for this ecosystem`,
  );
  const overflow = uncovered.length - shown.length;
  if (overflow > 0) {
    lines.push(`- Dependencies: ... +${String(overflow)} more uncovered ecosystem(s)`);
  }
  return lines;
}

/**
 * Renders the public `### Analysis coverage` block for the PR comment. Only developer-facing
 * information is shown: friendly stack labels, translated security vectors and objective dependency
 * notes. Internal engine/parser counters, supported-ecosystem lists and generic coverage warnings
 * are never published here; they stay in the job summary and Actions logs.
 */
function prCoverageSection(coverage: AnalysisCoverage | undefined): string[] {
  if (coverage === undefined) {
    return [];
  }
  const bullets: string[] = [];

  const knowledge = coverage.knowledge;
  if (knowledge !== undefined) {
    const stacks = formatFriendlyList(knowledge.checklists?.stackIds, stackLabel);
    if (stacks !== undefined) {
      bullets.push(`- Stacks: ${stacks}`);
    }
    const vectors = formatFriendlyList(knowledge.surfaceCategories, surfaceCategoryLabel);
    if (vectors !== undefined) {
      bullets.push(`- Security vectors evaluated: ${vectors}`);
    }
  }

  const sca = coverage.sca;
  if (sca !== undefined) {
    bullets.push(...prDependencyLines(sca));
  }

  if (bullets.length === 0) {
    return [];
  }
  return ['### Analysis coverage', '', ...bullets, ''];
}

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
export function renderSummary(input: SummaryInput, options: SummaryOptions = {}): string {
  const audience: SummaryAudience = options.audience ?? 'pr';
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

  lines.push(...(audience === 'pr' ? prCoverageSection(input.coverage) : detailedCoverageSection(input.coverage)));
  lines.push(...outOfDiffSection(input.outOfDiffFindings ?? []));
  lines.push(...publishSection(input.publish, audience));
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

/**
 * Renders the detailed `### Analysis coverage` block for the internal job summary. Only safe
 * counters, booleans, enums and short token lists are emitted; paths, symbols, content, advisory
 * names and secrets are never included. The section is omitted entirely when no sub-block is present.
 */
function detailedCoverageSection(coverage: AnalysisCoverage | undefined): string[] {
  if (coverage === undefined) {
    return [];
  }
  const bullets: string[] = [];
  const warnings: string[] = [];

  const knowledge = coverage.knowledge;
  if (knowledge !== undefined) {
    const base =
      `- Knowledge: enabled=${String(knowledge.enabled)}, degraded=${String(knowledge.degraded)}, ` +
      `queries=${String(knowledge.queries)}, chunks=${String(knowledge.chunks)}, ` +
      `categories=${formatCoverageList(knowledge.surfaceCategories)}`;
    const checklists = knowledge.checklists;
    const checklistPart =
      checklists !== undefined
        ? `checklists=${String(checklists.contexts)} contexts / ${String(checklists.stackItems)} items, ` +
          `stackIds=${formatCoverageList(checklists.stackIds)}`
        : 'checklists=unavailable';
    bullets.push(`${base}, ${checklistPart}`);
    if (knowledge.degraded === true) {
      warnings.push(
        '- **Warning:** Knowledge coverage was degraded; categories and checklists may be incomplete.',
      );
    }
  }

  const sca = coverage.sca;
  if (sca !== undefined) {
    const base =
      `- SCA: status=${sca.status}, manifests=${String(sca.manifests)}, ` +
      `dependencies=${String(sca.dependenciesExtracted)} extracted / ${String(sca.dependenciesQueried)} queried, ` +
      `observed=${formatCoverageList(sca.observedEcosystems)}, ` +
      `covered=${formatCoverageList(sca.coveredEcosystems)}, ` +
      `uncovered=${formatCoverageList(sca.uncoveredEcosystems)}`;
    const advisoryDb =
      sca.advisoryDbIngestedAt !== undefined && sca.advisoryDbIngestedAt.length > 0
        ? `, advisoryDb=${sanitizeFindingField(sca.advisoryDbIngestedAt)}`
        : '';
    bullets.push(`${base}${advisoryDb}`);
    if (sca.status !== 'ok') {
      warnings.push(
        `- **Warning:** SCA coverage status is ${sca.status}; dependency findings may be incomplete.`,
      );
    }
    if (sca.uncoveredEcosystems.length > 0) {
      warnings.push(
        `- **Warning:** Uncovered ecosystems: ${formatCoverageList(sca.uncoveredEcosystems)}. ` +
          'No SCA findings does not mean complete dependency coverage.',
      );
    }
  }

  const diagnostics = coverage.diagnostics;
  if (diagnostics !== undefined) {
    bullets.push(
      `- Diagnostics: parsed=${String(diagnostics.candidatesParsed)}, ` +
        `dropped=${String(diagnostics.candidatesDropped)}, ` +
        `line ranges adjusted=${String(diagnostics.lineRangesAdjusted)}`,
    );
  }

  if (bullets.length === 0 && warnings.length === 0) {
    return [];
  }
  return ['### Analysis coverage', '', ...bullets, ...warnings, ''];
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
    lines.push(
      `- **[${finding.severity}] ${sanitizeFindingField(finding.title)}** — ${location}`,
      `  - fingerprint: \`${safeName(finding.fingerprint)}\``,
    );
    if (finding.impact !== undefined) {
      const impact = sanitizeFindingField(finding.impact);
      if (impact.length > 0) {
        lines.push(`  - Impact: ${impact}`);
      }
    }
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

/** Renders the publication counters, omitting absent values (and the internal degraded flag for PRs). */
function publishSection(metrics: PublishMetrics | undefined, audience: SummaryAudience): string[] {
  if (metrics === undefined) {
    return [];
  }
  const unavailable = metrics.threadsReadAvailable === false;
  const rows: string[] = [];
  const add = (label: string, value: number | undefined): void => {
    if (value !== undefined) {
      rows.push(`| ${label} | ${String(value)} |`);
    }
  };
  if (unavailable) {
    rows.push('| Threads read | unavailable |');
  } else {
    add('Threads read', metrics.threadsRead);
  }
  add('Inline comments posted', metrics.inlinePosted);
  add('Out-of-diff findings posted', metrics.outOfDiffPosted);
  add('Duplicates skipped', metrics.duplicatesSkipped);
  add('Threads resolved', metrics.threadsResolved);
  if (metrics.publishDegraded !== undefined && audience !== 'pr') {
    rows.push(`| Publication degraded | ${metrics.publishDegraded ? 'yes' : 'no'} |`);
  }
  if (rows.length === 0) {
    return [];
  }
  const warning = unavailable
    ? [
        '> **[THREAD_READ_UNAVAILABLE]** Existing review threads could not be read; inline comments and thread resolution were skipped.',
        '',
      ]
    : [];
  return ['### Publication metrics', '', ...warning, '| Metric | Value |', '| --- | --- |', ...rows, ''];
}
