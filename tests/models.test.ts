import { describe, expect, it } from 'vitest';
import {
  computeHighestSeverity,
  rank,
  type AnalysisExistingThread,
  type AnalysisRelatedContextItem,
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

  it('keeps the internal slicer fields', () => {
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

describe('AnalysisRelatedContextItem', () => {
  const item: AnalysisRelatedContextItem = {
    filePath: 'src/service/user.ts',
    symbol: 'findUser',
    startLine: 10,
    content: 'export function findUser(id: string) {}',
  };

  it('serializes exactly the four API contract fields', () => {
    expect(Object.keys(JSON.parse(JSON.stringify(item)) as Record<string, unknown>).sort()).toEqual(
      ['content', 'filePath', 'startLine', 'symbol'].sort(),
    );
  });
});

describe('AnalysisExistingThread', () => {
  const thread: AnalysisExistingThread = {
    fingerprint: 'fp-1',
    filePath: 'src/service/user.ts',
    ruleId: 'SEC-SQLI',
    status: 'UNRESOLVED',
    developerReply: 'Will fix.',
  };

  it('serializes exactly the five API contract fields', () => {
    expect(Object.keys(JSON.parse(JSON.stringify(thread)) as Record<string, unknown>).sort()).toEqual(
      ['developerReply', 'filePath', 'fingerprint', 'ruleId', 'status'].sort(),
    );
  });
});

describe('AnalysisRequest', () => {
  const base: Omit<AnalysisRequest, 'relatedContext' | 'existingThreads'> = {
    provider: 'GITHUB',
    repoSlug: 'owner/repo',
    prNumber: 1,
    commitSha: 'a'.repeat(40),
    filteredDiff: '',
    language: 'auto',
  };

  it('compiles with empty arrays', () => {
    const request: AnalysisRequest = { ...base, relatedContext: [], existingThreads: [] };
    expect(request.relatedContext).toEqual([]);
    expect(request.existingThreads).toEqual([]);
  });

  it('compiles with typed wire items', () => {
    const item: AnalysisRelatedContextItem = {
      filePath: 'a.ts',
      symbol: 'a',
      startLine: 1,
      content: 'x',
    };
    const thread: AnalysisExistingThread = {
      fingerprint: 'fp-1',
      filePath: 'a.ts',
      ruleId: 'SEC-OTHER',
      status: 'RESOLVED',
    };
    const request: AnalysisRequest = {
      ...base,
      relatedContext: [item],
      existingThreads: [thread],
    };
    expect(request.relatedContext[0]?.symbol).toBe('a');
    expect(request.existingThreads[0]?.status).toBe('RESOLVED');
  });
});

describe('ActionErrorCode.CONTEXT_BUDGET', () => {
  it('exists as a non-blocking diagnostic code', () => {
    expect(ActionErrorCode.CONTEXT_BUDGET).toBe('CONTEXT_BUDGET');
  });
});
