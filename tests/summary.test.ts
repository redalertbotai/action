import { describe, expect, it } from 'vitest';
import type { Finding } from '../src/domain/models.js';
import { type SummaryInput, renderSummary } from '../src/reporting/summary.js';

function finding(severity: Finding['severity'], active = true): Finding {
  return { fingerprint: `fp-${severity}-${String(active)}`, severity, title: 'Title', active };
}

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

  it('renders only the publish counters that are present', () => {
    const md = renderSummary({
      ...BASE,
      publish: { threadsRead: 3, inlinePosted: 2, duplicatesSkipped: 1, publishDegraded: true },
    });
    expect(md).toContain('| Threads read | 3 |');
    expect(md).toContain('| Inline comments posted | 2 |');
    expect(md).toContain('| Duplicates skipped | 1 |');
    expect(md).toContain('| Publication degraded | yes |');
    expect(md).not.toContain('Threads resolved');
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
