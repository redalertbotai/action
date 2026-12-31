import { describe, expect, it } from 'vitest';
import {
  computeHighestSeverity,
  rank,
  type AnalysisExistingThread,
  type AnalysisFinding,
  type AnalysisRelatedContextItem,
  type AnalysisRequest,
  type AnalysisResponse,
  type ContextRelation,
  type Finding,
  type RelatedContextItem,
  type Severity,
  type ThreadReadResult,
} from '../src/domain/models';
import { ActionErrorCode } from '../src/domain/errors';
import {
  MAX_COVERAGE_LIST_ITEMS,
  type AnalysisCoverage,
} from '../src/domain/analysis_coverage';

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

  it('accepts all ContextRelation values', () => {
    const relations: readonly ContextRelation[] = ['definition', 'caller', 'readme', 'manifest'];
    expect(relations).toHaveLength(4);
    const caller: RelatedContextItem = { ...item, relation: 'caller' };
    const manifest: RelatedContextItem = { ...item, relation: 'manifest' };
    expect(caller.relation).toBe('caller');
    expect(manifest.relation).toBe('manifest');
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

  it('serializes exactly the five API contract fields when startLine is absent', () => {
    expect(Object.keys(JSON.parse(JSON.stringify(thread)) as Record<string, unknown>).sort()).toEqual(
      ['developerReply', 'filePath', 'fingerprint', 'ruleId', 'status'].sort(),
    );
  });

  it('serializes the optional startLine in camelCase', () => {
    const withLine: AnalysisExistingThread = { ...thread, startLine: 12 };
    expect(Object.keys(JSON.parse(JSON.stringify(withLine)) as Record<string, unknown>).sort()).toEqual(
      ['developerReply', 'filePath', 'fingerprint', 'ruleId', 'startLine', 'status'].sort(),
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

describe('Finding.impact (Fase 05)', () => {
  it('stays valid without impact and keeps the same shape', () => {
    const legacy: Finding = {
      fingerprint: 'fp-1',
      severity: 'HIGH',
      title: 'SQL injection',
      active: true,
    };
    expect('impact' in legacy).toBe(false);
    expect(Object.keys(JSON.parse(JSON.stringify(legacy)) as Record<string, unknown>).sort()).toEqual(
      ['active', 'fingerprint', 'severity', 'title'].sort(),
    );
  });

  it('accepts an optional impact string', () => {
    const withImpact: Finding = {
      fingerprint: 'fp-2',
      severity: 'CRITICAL',
      title: 'RCE',
      active: true,
      impact: 'Attackers can execute arbitrary code.',
    };
    expect(withImpact.impact).toBe('Attackers can execute arbitrary code.');
  });
});

describe('AnalysisFinding.impact (Fase 05)', () => {
  it('accepts impact as string, null, or omitted', () => {
    const base: AnalysisFinding = { fingerprint: 'fp-1', severity: 'LOW', title: 't' };
    const withString: AnalysisFinding = { ...base, impact: 'some impact' };
    const withNull: AnalysisFinding = { ...base, impact: null };
    expect(base.impact).toBeUndefined();
    expect(withString.impact).toBe('some impact');
    expect(withNull.impact).toBeNull();
  });
});

describe('AnalysisResponse.analysisCoverage (Fase 05)', () => {
  it('compiles for a legacy response without coverage', () => {
    const legacy: AnalysisResponse = { analysisUuid: 'uuid-1', status: 'COMPLETED' };
    expect(legacy.analysisCoverage).toBeUndefined();
  });

  it('accepts an absent, null or partially populated coverage block', () => {
    const base: AnalysisResponse = { analysisUuid: 'uuid-2', status: 'COMPLETED' };
    const nullCoverage: AnalysisResponse = { ...base, analysisCoverage: null };
    const partial: AnalysisCoverage = {
      knowledge: {
        enabled: true,
        degraded: false,
        queries: 3,
        chunks: 12,
        surfaceCategories: ['auth', 'input'],
      },
    };
    const withCoverage: AnalysisResponse = { ...base, analysisCoverage: partial };
    expect(nullCoverage.analysisCoverage).toBeNull();
    expect(withCoverage.analysisCoverage?.knowledge?.queries).toBe(3);
    expect(withCoverage.analysisCoverage?.sca).toBeUndefined();
  });

  it('exposes the MAX_COVERAGE_LIST_ITEMS constant', () => {
    expect(MAX_COVERAGE_LIST_ITEMS).toBe(10);
  });
});

describe('ThreadReadResult (Fase 05)', () => {
  it('carries a thread list on success, including empty', () => {
    const success: ThreadReadResult = { available: true, threads: [] };
    expect(success.available).toBe(true);
    if (success.available) {
      expect(success.threads).toEqual([]);
    }
  });

  it('carries a safe reason and optional status when unavailable', () => {
    const unavailable: ThreadReadResult = {
      available: false,
      reason: 'forbidden',
      status: 403,
    };
    expect(unavailable.available).toBe(false);
    if (!unavailable.available) {
      expect(unavailable.reason).toBe('forbidden');
      expect(unavailable.status).toBe(403);
    }
  });
});
