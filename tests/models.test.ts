import { describe, expect, it } from 'vitest';
import { computeHighestSeverity, rank, type Finding, type Severity } from '../src/domain/models';

function finding(severity: Severity, active = true): Finding {
  return { fingerprint: `fp-${severity}-${String(active)}`, severity, title: 't', active };
}

describe('rank', () => {
  it('orders severities ordinally from NONE to CRITICAL', () => {
    expect(rank('NONE')).toBe(0);
    expect(rank('LOW')).toBe(1);
    expect(rank('MEDIUM')).toBe(2);
    expect(rank('HIGH')).toBe(3);
    expect(rank('CRITICAL')).toBe(4);
  });
});

describe('computeHighestSeverity', () => {
  it('returns NONE for an empty list', () => {
    expect(computeHighestSeverity([])).toBe('NONE');
  });

  it('returns NONE when findings are undefined', () => {
    expect(computeHighestSeverity(undefined)).toBe('NONE');
  });

  it('ignores inactive findings', () => {
    expect(computeHighestSeverity([finding('CRITICAL', false), finding('LOW')])).toBe('LOW');
    expect(computeHighestSeverity([finding('HIGH', false)])).toBe('NONE');
  });

  it('returns the highest severity by ordinal order, regardless of input order', () => {
    expect(computeHighestSeverity([finding('MEDIUM'), finding('CRITICAL'), finding('HIGH')])).toBe(
      'CRITICAL',
    );
    expect(computeHighestSeverity([finding('LOW'), finding('MEDIUM')])).toBe('MEDIUM');
    expect(computeHighestSeverity([finding('HIGH'), finding('LOW')])).toBe('HIGH');
  });
});
