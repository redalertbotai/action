import { describe, expect, it } from 'vitest';
import {
  FINDING_MARKER,
  SUMMARY_MARKER,
  formatFindingMarker,
  isBotComment,
  isSummaryComment,
  parseFindingMarkers,
  parseFingerprint,
  parseFingerprints,
} from '../src/domain/fingerprint';

describe('marker constants', () => {
  it('exposes the canonical marker names', () => {
    expect(FINDING_MARKER).toBe('rca-finding');
    expect(SUMMARY_MARKER).toBe('rca-summary');
  });
});

describe('parseFingerprint', () => {
  it('extracts the fingerprint from a canonical marker', () => {
    expect(parseFingerprint('<!-- rca-finding: abc:123_x-y -->\nSQL injection')).toBe('abc:123_x-y');
  });

  it('tolerates internal spaces around the marker tokens', () => {
    expect(parseFingerprint('<!--rca-finding:fp-1-->')).toBe('fp-1');
    expect(parseFingerprint('<!--   rca-finding:   fp-2   -->')).toBe('fp-2');
  });

  it('returns undefined when the body has no finding marker', () => {
    expect(parseFingerprint('plain human comment')).toBeUndefined();
    expect(parseFingerprint('<!-- rca-summary -->')).toBeUndefined();
  });

  it('returns undefined for undefined or empty input without throwing', () => {
    expect(parseFingerprint(undefined)).toBeUndefined();
    expect(parseFingerprint('')).toBeUndefined();
  });

  it('does not capture a fingerprint from a marker with an empty identifier', () => {
    expect(parseFingerprint('<!-- rca-finding:  -->')).toBeUndefined();
  });

  it('does not swallow the closing arrow into the fingerprint', () => {
    expect(parseFingerprint('<!-- rca-finding: abc-->')).toBe('abc');
  });

  it('returns the first marker when several are present', () => {
    expect(parseFingerprint('<!-- rca-finding: first --> <!-- rca-finding: second -->')).toBe('first');
  });
});

describe('parseFingerprints', () => {
  it('returns every fingerprint in body order for an aggregated review body', () => {
    const body = [
      'Review summary',
      '<!-- rca-finding: fp-b -->',
      'first finding',
      '<!-- rca-finding: fp-a -->',
      'second finding',
      '<!-- rca-finding: fp-c -->',
    ].join('\n');
    expect(parseFingerprints(body)).toEqual(['fp-b', 'fp-a', 'fp-c']);
  });

  it('removes duplicates while preserving the first occurrence', () => {
    const body = '<!-- rca-finding: fp-1 --> x <!-- rca-finding: fp-2 --> y <!-- rca-finding: fp-1 -->';
    expect(parseFingerprints(body)).toEqual(['fp-1', 'fp-2']);
  });

  it('returns an empty array when there is no marker', () => {
    expect(parseFingerprints('no markers here')).toEqual([]);
  });

  it('returns an empty array for undefined or empty input without throwing', () => {
    expect(parseFingerprints(undefined)).toEqual([]);
    expect(parseFingerprints('')).toEqual([]);
  });

  it('is not affected by reuse across calls (no shared regex state)', () => {
    const body = '<!-- rca-finding: fp-1 --> <!-- rca-finding: fp-2 -->';
    expect(parseFingerprints(body)).toEqual(['fp-1', 'fp-2']);
    expect(parseFingerprints(body)).toEqual(['fp-1', 'fp-2']);
    expect(parseFingerprint(body)).toBe('fp-1');
    expect(parseFingerprint(body)).toBe('fp-1');
  });
});

describe('parseFindingMarkers', () => {
  it('parses the fingerprint and ruleId from a new marker', () => {
    expect(parseFindingMarkers('<!-- rca-finding: fp-1 ruleId=SEC-SQLI -->')).toEqual([
      { fingerprint: 'fp-1', ruleId: 'SEC-SQLI' },
    ]);
  });

  it('parses a legacy marker without ruleId', () => {
    expect(parseFindingMarkers('<!-- rca-finding: fp-1 -->')).toEqual([{ fingerprint: 'fp-1' }]);
  });

  it('prefers a later ruleId when the first marker for a fingerprint omits it', () => {
    const body = '<!-- rca-finding: fp-1 --> x <!-- rca-finding: fp-1 ruleId=SEC-XSS -->';
    expect(parseFindingMarkers(body)).toEqual([{ fingerprint: 'fp-1', ruleId: 'SEC-XSS' }]);
  });
});

describe('formatFindingMarker', () => {
  it('formats a canonical marker line', () => {
    expect(formatFindingMarker('fp-42')).toBe('<!-- rca-finding: fp-42 -->');
  });

  it('persists the optional ruleId', () => {
    expect(formatFindingMarker('fp-42', 'SEC-SQLI')).toBe(
      '<!-- rca-finding: fp-42 ruleId=SEC-SQLI -->',
    );
  });

  it('round-trips through parseFindingMarkers', () => {
    const marker = formatFindingMarker('abc:DEF_123-x', 'SEC-XSS');
    expect(parseFindingMarkers(marker)).toEqual([
      { fingerprint: 'abc:DEF_123-x', ruleId: 'SEC-XSS' },
    ]);
  });

  it('round-trips through parseFingerprint', () => {
    const marker = formatFindingMarker('abc:DEF_123-x');
    expect(parseFingerprint(marker)).toBe('abc:DEF_123-x');
  });

  it('strips an injected --> so the HTML comment is never closed early', () => {
    const marker = formatFindingMarker('fp --> <script>alert(1)</script>');
    expect(marker).not.toContain('<script>');
    expect(marker.indexOf('-->')).toBe(marker.length - 3);
    expect(marker.startsWith('<!-- rca-finding: ')).toBe(true);
    expect(parseFingerprint(marker)).toBe('fp--scriptalert1script');
  });

  it('never produces a premature --> even when the fingerprint is only arrows', () => {
    const marker = formatFindingMarker('-->-->-->');
    expect(marker.indexOf('-->')).toBe(marker.length - 3);
    expect(marker.split('-->')).toHaveLength(2);
  });

  it('keeps the marker well-formed when the fingerprint is fully stripped', () => {
    expect(() => formatFindingMarker('<>!@#$%')).not.toThrow();
    expect(formatFindingMarker('<>!@#$%')).toBe('<!-- rca-finding:  -->');
  });
});

describe('isSummaryComment', () => {
  it('detects the summary anchor', () => {
    expect(isSummaryComment('<!-- rca-summary -->\n## Red Alert')).toBe(true);
    expect(isSummaryComment('<!--rca-summary-->')).toBe(true);
  });

  it('detects the consolidated review marker', () => {
    expect(isSummaryComment('<!-- red-alert-bot-summary -->\n## Red Alert')).toBe(true);
    expect(isSummaryComment('<!--red-alert-bot-summary-->')).toBe(true);
  });

  it('rejects bodies without the summary anchor', () => {
    expect(isSummaryComment('<!-- rca-finding: fp -->')).toBe(false);
    expect(isSummaryComment(undefined)).toBe(false);
  });
});

describe('isBotComment', () => {
  it('detects an inline finding anchor', () => {
    expect(isBotComment('<!-- rca-finding: fp-1 -->\nbody')).toBe(true);
  });

  it('detects the summary anchor', () => {
    expect(isBotComment('<!-- rca-summary -->')).toBe(true);
  });

  it('returns true for a bot marker even when the author would be human', () => {
    // Authorship is intentionally not an input: the hidden marker alone decides.
    const humanAuthoredBody = 'Thanks, fixed it. <!-- rca-finding: fp-9 -->';
    expect(isBotComment(humanAuthoredBody)).toBe(true);
  });

  it('returns false for a plain human reply', () => {
    expect(isBotComment('I disagree with this finding')).toBe(false);
  });

  it('returns false for undefined or empty input without throwing', () => {
    expect(isBotComment(undefined)).toBe(false);
    expect(isBotComment('')).toBe(false);
  });
});
