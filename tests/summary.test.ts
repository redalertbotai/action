import { describe, expect, it } from 'vitest';
import type { AnalysisCoverage } from '../src/domain/analysis_coverage.js';
import type { Finding } from '../src/domain/models.js';
import { type SummaryInput, renderSummary } from '../src/reporting/summary.js';

function finding(severity: Finding['severity'], active = true): Finding {
  return { fingerprint: `fp-${severity}-${String(active)}`, severity, title: 'Title', active };
}

const FULL_COVERAGE: AnalysisCoverage = {
  knowledge: {
    enabled: true,
    degraded: false,
    queries: 4,
    chunks: 12,
    surfaceCategories: ['auth', 'crypto', 'network'],
    checklists: { contexts: 3, stackItems: 8, stackIds: ['spring', 'node'] },
  },
  sca: {
    status: 'ok',
    manifests: 2,
    dependenciesExtracted: 30,
    dependenciesQueried: 28,
    advisoryDbIngestedAt: '2026-12-01T00:00:00Z',
    coveredEcosystems: ['npm', 'maven'],
    observedEcosystems: ['npm', 'maven'],
    uncoveredEcosystems: [],
  },
  diagnostics: { candidatesParsed: 10, candidatesDropped: 2, lineRangesAdjusted: 1 },
};

const PR_COVERAGE: AnalysisCoverage = {
  knowledge: {
    enabled: true,
    degraded: false,
    queries: 4,
    chunks: 12,
    surfaceCategories: ['secrets_logs', 'http_client', 'subprocess'],
    checklists: { contexts: 3, stackItems: 8, stackIds: ['go', 'java-spring'] },
  },
  sca: {
    status: 'skipped',
    manifests: 0,
    dependenciesExtracted: 0,
    dependenciesQueried: 0,
    coveredEcosystems: ['maven'],
    observedEcosystems: [],
    uncoveredEcosystems: [],
  },
  diagnostics: { candidatesParsed: 10, candidatesDropped: 2, lineRangesAdjusted: 1 },
};

const BASE: SummaryInput = {
  analysisUuid: '11111111-2222-3333-4444-555555555555',
  findings: [finding('HIGH'), finding('HIGH'), finding('LOW')],
  highestSeverity: 'HIGH',
  reviewDecision: 'CHANGES_REQUESTED',
  excludedFiles: [],
  truncatedFiles: [],
  skippedEmptyDiff: false,
};

describe('renderSummary', () => {
  it('includes the analysis id, counts, highest severity and review decision', () => {
    const md = renderSummary(BASE);
    expect(md.startsWith('<!-- red-alert-bot-summary -->')).toBe(true);
    expect(md).toContain('## Red Alert Bot review');
    expect(md).toContain('`11111111-2222-3333-4444-555555555555`');
    expect(md).toContain('- Findings: 3');
    expect(md).toContain('- Highest severity: HIGH');
    expect(md).toContain('- Review decision: CHANGES_REQUESTED');
    expect(md).toContain('| HIGH | 2 |');
    expect(md).toContain('| LOW | 1 |');
  });

  it('ignores inactive findings in counts and severity rows', () => {
    const md = renderSummary({
      ...BASE,
      findings: [finding('CRITICAL', false), finding('MEDIUM')],
      highestSeverity: 'MEDIUM',
      reviewDecision: 'APPROVED',
    });
    expect(md).toContain('- Findings: 1');
    expect(md).not.toContain('CRITICAL');
    expect(md).toContain('| MEDIUM | 1 |');
  });

  it('lists ignored and truncated file names with their counts', () => {
    const md = renderSummary({
      ...BASE,
      excludedFiles: ['package-lock.json', 'logo.png'],
      truncatedFiles: ['src/big.ts'],
    });
    expect(md).toContain('### Ignored files (2)');
    expect(md).toContain('- `package-lock.json`');
    expect(md).toContain('- `logo.png`');
    expect(md).toContain('### Truncated files (1)');
    expect(md).toContain('- `src/big.ts`');
  });

  it('bounds long file lists and reports the overflow', () => {
    const excludedFiles = Array.from({ length: 55 }, (_, i) => `file-${String(i)}.bin`);
    const md = renderSummary({ ...BASE, excludedFiles });
    expect(md).toContain('### Ignored files (55)');
    expect(md).toContain('- ... and 5 more');
    expect(md).not.toContain('file-54.bin');
  });

  it('neutralizes backticks in file names', () => {
    const md = renderSummary({ ...BASE, excludedFiles: ['evil`name.txt'] });
    expect(md).toContain("- `evil'name.txt`");
  });

  it('renders the empty-diff case without an analysis id and without severity rows', () => {
    const md = renderSummary({
      findings: [],
      highestSeverity: 'NONE',
      reviewDecision: 'APPROVED',
      excludedFiles: [],
      truncatedFiles: [],
      skippedEmptyDiff: true,
    });
    expect(md).toContain('No reviewable changes were found. The analysis API was not called.');
    expect(md).not.toContain('Analysis ID');
    expect(md).toContain('- Findings: 0');
    expect(md).toContain('- Highest severity: NONE');
    expect(md).toContain('- Review decision: APPROVED');
    expect(md).not.toContain('### Findings by severity');
  });

  it('never contains diff content, related context or secret-like values', () => {
    const md = renderSummary({ ...BASE, excludedFiles: ['a.ts'] });
    expect(md).not.toMatch(/^diff --git /m);
    expect(md).not.toMatch(/^\+\+\+ |^--- a\//m);
    expect(md).not.toMatch(/@@ /);
    expect(md).not.toMatch(/Authorization|Bearer|saas-api-key|llm-api-key|github-token/i);
  });

  it('is deterministic for the same input', () => {
    expect(renderSummary(BASE)).toBe(renderSummary(BASE));
  });

  it('supports the three review decision states', () => {
    for (const decision of ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED'] as const) {
      const md = renderSummary({ ...BASE, reviewDecision: decision });
      expect(md).toContain(`- Review decision: ${decision}`);
    }
  });

  it('omits the out-of-diff section when there are no routed findings', () => {
    const md = renderSummary(BASE);
    expect(md).not.toContain('Out-of-diff');
  });

  it('renders out-of-diff findings with their fingerprint, skipping inactive ones', () => {
    const md = renderSummary({
      ...BASE,
      outOfDiffFindings: [finding('MEDIUM'), { ...finding('LOW'), fingerprint: 'fp-old', active: false }],
    });
    expect(md).toContain('### Out-of-diff / File-level Findings');
    expect(md).toContain('fp-MEDIUM-true');
    expect(md).not.toContain('fp-old');
  });

  it('renders only the publish counters that are present in the PR comment', () => {
    const md = renderSummary({
      ...BASE,
      publish: { threadsRead: 3, inlinePosted: 2, duplicatesSkipped: 1, publishDegraded: true },
    });
    expect(md).toContain('| Threads read | 3 |');
    expect(md).toContain('| Inline comments posted | 2 |');
    expect(md).toContain('| Duplicates skipped | 1 |');
    expect(md).not.toContain('Publication degraded');
    expect(md).not.toContain('Threads resolved');
  });

  it('omits Publication degraded from the PR comment and keeps it in the job summary', () => {
    const input: SummaryInput = {
      ...BASE,
      publish: { threadsRead: 1, publishDegraded: true },
    };
    expect(renderSummary(input)).not.toContain('Publication degraded');
    expect(renderSummary(input, { audience: 'job-summary' })).toContain('| Publication degraded | yes |');
    expect(
      renderSummary({ ...BASE, publish: { publishDegraded: false } }, { audience: 'job-summary' }),
    ).toContain('| Publication degraded | no |');
  });

  it('renders no publish block when metrics are absent', () => {
    expect(renderSummary(BASE)).not.toContain('| Threads read |');
  });

  it('renders the context line only when both counters are present', () => {
    const md = renderSummary({ ...BASE, contextSnippetsCount: 4, contextChars: 1234 });
    expect(md).toContain('- Context: 4 snippets / 1234 chars');
  });

  it('omits the context line when counters are absent or incomplete', () => {
    expect(renderSummary(BASE)).not.toContain('- Context:');
    expect(renderSummary({ ...BASE, contextSnippetsCount: 4 })).not.toContain('- Context:');
    expect(renderSummary({ ...BASE, contextChars: 100 })).not.toContain('- Context:');
  });

  it('renders zero context counters explicitly when both are provided', () => {
    const md = renderSummary({ ...BASE, contextSnippetsCount: 0, contextChars: 0 });
    expect(md).toContain('- Context: 0 snippets / 0 chars');
  });

  it('keeps the context line free of snippet or code content', () => {
    const md = renderSummary({ ...BASE, contextSnippetsCount: 2, contextChars: 512 });
    const line = md.split('\n').find((l) => l.startsWith('- Context:'));
    expect(line).toBe('- Context: 2 snippets / 512 chars');
    expect(md).not.toMatch(/relatedContext|snippet\s*[:=]|filteredDiff/);
  });
});

/** Extracts the coverage section (heading through its trailing blank line) from the summary. */
function coverageBlock(md: string): string {
  const lines = md.split('\n');
  let i = lines.indexOf('### Analysis coverage');
  if (i === -1) {
    return '';
  }
  const out: string[] = [lines[i] ?? ''];
  let seenContent = false;
  for (i += 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (line === '') {
      if (seenContent) {
        break;
      }
      continue;
    }
    seenContent = true;
    out.push(line);
  }
  return out.join('\n');
}

describe('renderSummary — Analysis coverage (PR comment)', () => {
  it('shows stacks, friendly security vectors and the no-manifests note without internal telemetry', () => {
    const md = renderSummary({
      ...BASE,
      coverage: PR_COVERAGE,
      publish: { threadsRead: 1, publishDegraded: true },
    });
    expect(md).toContain('### Analysis coverage');
    expect(md).toContain('- Stacks: Go, Java (Spring)');
    expect(md).toContain(
      '- Security vectors evaluated: Secrets & Logging, Outbound HTTP / SSRF, Command Execution',
    );
    expect(md).toContain('- Dependencies: No dependency manifests modified in this PR');
    expect(md).not.toContain('covered=');
    expect(md).not.toContain('queries=');
    expect(md).not.toContain('chunks=');
    expect(md).not.toContain('enabled=');
    expect(md).not.toContain('degraded=');
    expect(md).not.toContain('checklists=');
    expect(md).not.toContain('Diagnostics:');
    expect(md).not.toContain('uncovered=');
    expect(md).not.toContain('observed=');
    expect(md).not.toContain('advisoryDb=');
    expect(md).not.toContain('Publication degraded');
    expect(md).not.toContain('**Warning:**');
  });

  it('maps every internal security surface category to a friendly label', () => {
    const expected: Record<string, string> = {
      secrets_logs: 'Secrets & Logging',
      filesystem: 'Filesystem',
      unbounded_file_read: 'Resource & File Limits',
      unsafe_file_write: 'File Writes',
      sql_templates_deser: 'SQL, Templates & Deserialization',
      http_client: 'Outbound HTTP / SSRF',
      subprocess: 'Command Execution',
      cicd_containers: 'CI/CD & Containers',
    };
    for (const [token, label] of Object.entries(expected)) {
      const md = renderSummary({
        ...BASE,
        coverage: {
          knowledge: { ...FULL_COVERAGE.knowledge!, surfaceCategories: [token] },
        },
      });
      expect(md).toContain(`- Security vectors evaluated: ${label}`);
      expect(md).not.toContain(token);
    }
  });

  it('humanizes unknown categories and drops invalid or duplicate tokens', () => {
    const md = renderSummary({
      ...BASE,
      coverage: {
        knowledge: {
          ...FULL_COVERAGE.knowledge!,
          surfaceCategories: ['custom_input', 'custom_input', 'bad token', '../secret', '<script>'],
        },
      },
    });
    expect(md).toContain('- Security vectors evaluated: Custom Input');
    expect(md).not.toContain('bad token');
    expect(md).not.toContain('../secret');
    expect(md).not.toContain('<script>');
  });

  it('shows friendly stack labels and omits empty stacks/vectors lines', () => {
    const md = renderSummary({
      ...BASE,
      coverage: {
        knowledge: {
          enabled: true,
          degraded: false,
          queries: 1,
          chunks: 1,
          surfaceCategories: [],
          checklists: { contexts: 0, stackItems: 0, stackIds: ['go', 'spring', 'spring'] },
        },
      },
    });
    expect(md).toContain('- Stacks: Go, Java (Spring)');
    expect(md).not.toContain('- Security vectors evaluated:');
  });

  it('omits the whole section when only internal diagnostics or engine counters exist', () => {
    const md = renderSummary({
      ...BASE,
      coverage: {
        knowledge: { enabled: false, degraded: true, queries: 1, chunks: 2, surfaceCategories: [] },
        diagnostics: { candidatesParsed: 1, candidatesDropped: 0, lineRangesAdjusted: 0 },
      },
    });
    expect(md).not.toContain('### Analysis coverage');
    expect(md).not.toContain('Diagnostics');
    expect(md).not.toContain('queries=');
    expect(md).not.toContain('degraded=');
  });

  it('shows the uncovered-ecosystem note only for ecosystems reported as uncovered', () => {
    const md = renderSummary({
      ...BASE,
      coverage: {
        sca: {
          ...FULL_COVERAGE.sca!,
          status: 'ok',
          manifests: 1,
          coveredEcosystems: ['npm'],
          observedEcosystems: ['npm', 'go'],
          uncoveredEcosystems: ['go'],
        },
      },
    });
    expect(md).toContain(
      '- Dependencies: Dependency manifest detected (go); automated SCA advisory lookup is not yet available for this ecosystem',
    );
    expect(md).not.toContain('covered=');
    expect(md).not.toContain('observed=');
    expect(md).not.toContain('uncovered=');
    expect(md).not.toContain('**Warning:**');
  });

  it('shows only the temporarily-unavailable note when SCA is degraded', () => {
    const md = renderSummary({
      ...BASE,
      coverage: {
        sca: { ...FULL_COVERAGE.sca!, status: 'degraded', uncoveredEcosystems: ['go'] },
      },
    });
    expect(md).toContain('- Dependencies: Dependency advisory check temporarily unavailable');
    expect(md).not.toContain('Dependency manifest detected');
    expect(md).not.toContain('status=degraded');
    expect(md).not.toContain('**Warning:**');
  });

  it('shows the no-manifests note when manifests is zero even with ok status', () => {
    const md = renderSummary({
      ...BASE,
      coverage: { sca: { ...FULL_COVERAGE.sca!, status: 'ok', manifests: 0 } },
    });
    expect(md).toContain('- Dependencies: No dependency manifests modified in this PR');
    expect(md).not.toContain('covered=');
  });

  it('omits dependency notes when SCA is ok and fully covered', () => {
    const md = renderSummary({
      ...BASE,
      coverage: { sca: { ...FULL_COVERAGE.sca!, uncoveredEcosystems: [] } },
    });
    expect(md).not.toContain('- Dependencies:');
    expect(md).not.toContain('### Analysis coverage');
  });

  it('does not publish degraded-knowledge flags or warnings in the PR comment', () => {
    const md = renderSummary({
      ...BASE,
      coverage: {
        knowledge: { ...FULL_COVERAGE.knowledge!, degraded: true, enabled: false },
      },
    });
    expect(md).not.toContain('degraded');
    expect(md).not.toContain('enabled');
    expect(md).not.toContain('**Warning:**');
  });

  it('positions the coverage section after severity rows and before out-of-diff findings', () => {
    const md = renderSummary({
      ...BASE,
      coverage: PR_COVERAGE,
      outOfDiffFindings: [finding('MEDIUM')],
    });
    const sev = md.indexOf('### Findings by severity');
    const cov = md.indexOf('### Analysis coverage');
    const out = md.indexOf('### Out-of-diff / File-level Findings');
    expect(sev).toBeGreaterThan(-1);
    expect(cov).toBeGreaterThan(sev);
    expect(out).toBeGreaterThan(cov);
  });

  it('omits the section for absent or empty coverage, preserving the legacy output', () => {
    const legacy = renderSummary(BASE);
    expect(legacy).not.toContain('### Analysis coverage');
    expect(renderSummary({ ...BASE, coverage: undefined })).toBe(legacy);
    expect(renderSummary({ ...BASE, coverage: {} })).toBe(legacy);
    expect(renderSummary({ ...BASE, coverage: {} }, { audience: 'job-summary' })).toBe(
      renderSummary(BASE, { audience: 'job-summary' }),
    );
  });

  it('exposes no paths, symbols, advisory names, content or secrets in the coverage section', () => {
    const block = coverageBlock(renderSummary({ ...BASE, coverage: PR_COVERAGE }));
    expect(block).not.toMatch(/src\/|\.ts\b|package-lock|filteredDiff|relatedContext|Bearer|api-key/i);
    expect(block).not.toMatch(/GHSA-|CVE-/);
  });

  it('is deterministic for identical coverage input', () => {
    expect(renderSummary({ ...BASE, coverage: PR_COVERAGE })).toBe(
      renderSummary({ ...BASE, coverage: PR_COVERAGE }),
    );
  });
});

describe('renderSummary — Analysis coverage (job summary)', () => {
  const jobSummary = (input: SummaryInput): string =>
    renderSummary(input, { audience: 'job-summary' });

  it('renders a complete ok coverage block without warnings', () => {
    const md = jobSummary({ ...BASE, coverage: FULL_COVERAGE });
    expect(md).toContain('### Analysis coverage');
    expect(md).toContain(
      '- Knowledge: enabled=true, degraded=false, queries=4, chunks=12, ' +
        'categories=auth, crypto, network, checklists=3 contexts / 8 items, stackIds=spring, node',
    );
    expect(md).toContain(
      '- SCA: status=ok, manifests=2, dependencies=30 extracted / 28 queried, ' +
        'observed=npm, maven, covered=npm, maven, uncovered=none, ' +
        'advisoryDb=2026-12-01T00:00:00Z',
    );
    expect(md).toContain('- Diagnostics: parsed=10, dropped=2, line ranges adjusted=1');
    expect(md).not.toContain('**Warning:**');
  });

  it('orders bullets Knowledge, SCA, Diagnostics', () => {
    const block = coverageBlock(jobSummary({ ...BASE, coverage: FULL_COVERAGE }));
    const lines = block.split('\n').filter((l) => l.startsWith('- '));
    expect(lines[0]).toMatch(/^- Knowledge:/);
    expect(lines[1]).toMatch(/^- SCA:/);
    expect(lines[2]).toMatch(/^- Diagnostics:/);
  });

  it('warns when knowledge coverage is degraded', () => {
    const md = jobSummary({
      ...BASE,
      coverage: { knowledge: { ...FULL_COVERAGE.knowledge!, degraded: true } },
    });
    expect(md).toContain(
      '- **Warning:** Knowledge coverage was degraded; categories and checklists may be incomplete.',
    );
  });

  it('uses checklists=unavailable and omits stackIds when checklists are absent', () => {
    const md = jobSummary({
      ...BASE,
      coverage: {
        knowledge: {
          enabled: false,
          degraded: false,
          queries: 0,
          chunks: 0,
          surfaceCategories: [],
        },
      },
    });
    expect(md).toContain('categories=none, checklists=unavailable');
    expect(md).not.toContain('stackIds=');
  });

  it.each(['degraded', 'disabled', 'skipped'] as const)(
    'warns when SCA status is %s',
    (status) => {
      const md = jobSummary({ ...BASE, coverage: { sca: { ...FULL_COVERAGE.sca!, status } } });
      expect(md).toContain(
        `- **Warning:** SCA coverage status is ${status}; dependency findings may be incomplete.`,
      );
    },
  );

  it('warns about uncovered ecosystems and their list', () => {
    const md = jobSummary({
      ...BASE,
      coverage: {
        sca: { ...FULL_COVERAGE.sca!, coveredEcosystems: ['npm'], uncoveredEcosystems: ['golang', 'rust'] },
      },
    });
    expect(md).toContain('uncovered=golang, rust');
    expect(md).toContain(
      '- **Warning:** Uncovered ecosystems: golang, rust. ' +
        'No SCA findings does not mean complete dependency coverage.',
    );
  });

  it('omits advisoryDb when absent', () => {
    const sca = { ...FULL_COVERAGE.sca! };
    delete (sca as { advisoryDbIngestedAt?: string }).advisoryDbIngestedAt;
    const md = jobSummary({ ...BASE, coverage: { sca } });
    expect(md).toContain('- SCA: status=ok');
    expect(md).not.toContain('advisoryDb=');
  });

  it('caps long lists at 10 items and reports the overflow count', () => {
    const many = Array.from({ length: 13 }, (_, i) => `eco-${String(i)}`);
    const md = jobSummary({ ...BASE, coverage: { sca: { ...FULL_COVERAGE.sca!, observedEcosystems: many } } });
    expect(md).toContain('observed=eco-0, eco-1, eco-2, eco-3, eco-4, eco-5, eco-6, eco-7, eco-8, eco-9, ... +3 more');
    expect(md).not.toContain('eco-10');
  });

  it('revalidates list tokens at render time, dropping invalid entries and deduping', () => {
    const md = jobSummary({
      ...BASE,
      coverage: {
        knowledge: {
          ...FULL_COVERAGE.knowledge!,
          surfaceCategories: ['auth', 'auth', 'bad token', '../secret', '<script>', 'ok-token'],
        },
      },
    });
    expect(md).toContain('categories=auth, ok-token');
    expect(md).not.toContain('bad token');
    expect(md).not.toContain('../secret');
    expect(md).not.toContain('<script>');
  });

  it('renders partial coverage with only the present sub-block', () => {
    const md = jobSummary({
      ...BASE,
      coverage: { diagnostics: { candidatesParsed: 1, candidatesDropped: 0, lineRangesAdjusted: 0 } },
    });
    expect(md).toContain('### Analysis coverage');
    expect(md).toContain('- Diagnostics: parsed=1, dropped=0, line ranges adjusted=0');
    expect(md).not.toContain('- Knowledge:');
    expect(md).not.toContain('- SCA:');
  });

  it('exposes no paths, symbols, advisory names, content or secrets in the coverage section', () => {
    const block = coverageBlock(jobSummary({ ...BASE, coverage: FULL_COVERAGE }));
    expect(block).not.toMatch(/src\/|\.ts\b|package-lock|filteredDiff|relatedContext|Bearer|api-key/i);
    expect(block).not.toMatch(/GHSA-|CVE-/);
  });

  it('is deterministic for identical coverage input', () => {
    expect(jobSummary({ ...BASE, coverage: FULL_COVERAGE })).toBe(
      jobSummary({ ...BASE, coverage: FULL_COVERAGE }),
    );
  });
});

describe('renderSummary — Impact out-of-diff', () => {
  it('renders the sanitized Impact line after the fingerprint', () => {
    const md = renderSummary({
      ...BASE,
      outOfDiffFindings: [{ ...finding('HIGH'), file: 'src/app.ts', impact: 'Token theft' }],
    });
    expect(md).toContain('  - Impact: Token theft');
    const lines = md.split('\n');
    const fp = lines.findIndex((l) => l.includes('  - fingerprint:'));
    expect(lines[fp + 1]).toBe('  - Impact: Token theft');
  });

  it('omits the Impact line when impact is absent or empty', () => {
    const absent = renderSummary({ ...BASE, outOfDiffFindings: [finding('HIGH')] });
    expect(absent).not.toContain('Impact:');
    const empty = renderSummary({
      ...BASE,
      outOfDiffFindings: [{ ...finding('HIGH'), impact: '' }],
    });
    expect(empty).not.toContain('Impact:');
  });

  it('neutralizes backticks and HTML in impact and title', () => {
    const md = renderSummary({
      ...BASE,
      outOfDiffFindings: [
        {
          ...finding('HIGH'),
          title: 'evil`title`<!--x-->',
          impact: 'break `code` and <!--hidden--> comment',
        },
      ],
    });
    expect(md).toContain("- **[HIGH] evil'title'x**");
    expect(md).toContain("  - Impact: break 'code' and hidden comment");
    expect(md).not.toContain('<!--hidden-->');
  });

  it('truncates long impact text', () => {
    const md = renderSummary({
      ...BASE,
      outOfDiffFindings: [{ ...finding('HIGH'), impact: 'x'.repeat(2000) }],
    });
    const line = md.split('\n').find((l) => l.trimStart().startsWith('- Impact:'));
    expect(line).toBeDefined();
    expect(line ?? '').toContain('...');
    expect((line ?? '').length).toBeLessThan(2000);
  });

  it('keeps inactive out-of-diff findings ignored even with impact', () => {
    const md = renderSummary({
      ...BASE,
      outOfDiffFindings: [{ ...finding('LOW', false), impact: 'should not appear' }],
    });
    expect(md).not.toContain('should not appear');
  });
});

describe('renderSummary — thread read unavailable', () => {
  it('renders the fixed warning and unavailable row without the degraded flag in the PR comment', () => {
    const md = renderSummary({
      ...BASE,
      publish: { threadsReadAvailable: false, threadsRead: 7, inlinePosted: 0, publishDegraded: true },
    });
    expect(md).toContain('### Publication metrics');
    expect(md).toContain(
      '> **[THREAD_READ_UNAVAILABLE]** Existing review threads could not be read; inline comments and thread resolution were skipped.',
    );
    expect(md).toContain('| Threads read | unavailable |');
    expect(md).not.toContain('| Threads read | 7 |');
    expect(md).not.toContain('Publication degraded');
  });

  it('keeps the degraded flag in the job summary for technical diagnosis', () => {
    const md = renderSummary(
      {
        ...BASE,
        publish: { threadsReadAvailable: false, threadsRead: 7, inlinePosted: 0, publishDegraded: true },
      },
      { audience: 'job-summary' },
    );
    expect(md).toContain('| Publication degraded | yes |');
  });

  it('keeps the numeric threads row when threadsReadAvailable is true or undefined', () => {
    const explicitTrue = renderSummary({
      ...BASE,
      publish: { threadsReadAvailable: true, threadsRead: 3 },
    });
    expect(explicitTrue).toContain('| Threads read | 3 |');
    expect(explicitTrue).not.toContain('THREAD_READ_UNAVAILABLE');

    const omitted = renderSummary({ ...BASE, publish: { threadsRead: 3 } });
    expect(omitted).toContain('| Threads read | 3 |');
    expect(omitted).not.toContain('THREAD_READ_UNAVAILABLE');
  });
});
