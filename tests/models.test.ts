import { describe, expect, it } from 'vitest';
import {
  computeHighestSeverity,
  rank,
  type AnalysisRequest,
  type ContextRelation,
  type Finding,
  type RelatedContextItem,
  type Severity,
} from '../src/domain/models';
import { ActionErrorCode } from '../src/domain/errors';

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

describe('RelatedContextItem', () => {
  const item: RelatedContextItem = {
    file: 'src/service/user.ts',
    startLine: 10,
    endLine: 24,
    symbol: 'findUser',
    relation: 'definition',
    snippet: 'export function findUser(id: string) {}',
  };

  it('serializes exactly the six contract fields', () => {
    expect(Object.keys(JSON.parse(JSON.stringify(item)) as Record<string, unknown>).sort()).toEqual(
      ['endLine', 'file', 'relation', 'snippet', 'startLine', 'symbol'].sort(),
    );
  });

  it('accepts both ContextRelation values', () => {
    const relations: readonly ContextRelation[] = ['definition', 'caller'];
    expect(relations).toHaveLength(2);
    const caller: RelatedContextItem = { ...item, relation: 'caller' };
    expect(caller.relation).toBe('caller');
  });
});

describe('AnalysisRequest.relatedContext', () => {
  const base: Omit<AnalysisRequest, 'relatedContext'> = {
    provider: 'github',
    repoSlug: 'owner/repo',
    prNumber: 1,
    headSha: 'a'.repeat(40),
    baseSha: 'b'.repeat(40),
    filteredDiff: '',
    existingThreads: [],
  };

  it('compiles with an empty array', () => {
    const request: AnalysisRequest = { ...base, relatedContext: [] };
    expect(request.relatedContext).toEqual([]);
  });

  it('compiles with a typed array of RelatedContextItem', () => {
    const item: RelatedContextItem = {
      file: 'a.ts',
      startLine: 1,
      endLine: 2,
      symbol: 'a',
      relation: 'caller',
      snippet: 'x',
    };
    const request: AnalysisRequest = { ...base, relatedContext: [item] };
    expect(request.relatedContext[0]?.symbol).toBe('a');
  });
});

describe('ActionErrorCode.CONTEXT_BUDGET', () => {
  it('exists as a non-blocking diagnostic code', () => {
    expect(ActionErrorCode.CONTEXT_BUDGET).toBe('CONTEXT_BUDGET');
  });
});
