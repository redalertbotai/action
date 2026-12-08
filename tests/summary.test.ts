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
});
