import { describe, expect, it, vi } from 'vitest';
import { parseAnalysisCoverage, MALFORMED_BLOCK_WARNING } from '../src/client/analysis_coverage';
import { MAX_COVERAGE_LIST_ITEMS } from '../src/domain/analysis_coverage';

interface WarnLogger {
  warn: ReturnType<typeof vi.fn<(message: string) => void>>;
}

function makeLogger(): WarnLogger {
  return { warn: vi.fn<(message: string) => void>() };
}

const SECTION_WARNING = (section: string): string =>
  `analysis coverage ignored: malformed ${section} block`;

function validBlock(): Record<string, unknown> {
  return {
    knowledge: {
      enabled: true,
      degraded: false,
      queries: 3,
      chunks: 12,
      surfaceCategories: ['backend'],
      checklists: { contexts: 2, stackItems: 4, stackIds: ['java'] },
    },
    sca: {
      status: 'ok',
      manifests: 1,
      dependenciesExtracted: 20,
      dependenciesQueried: 20,
      advisoryDbIngestedAt: '2026-12-24T00:00:00Z',
      coveredEcosystems: ['maven'],
      observedEcosystems: ['maven'],
      uncoveredEcosystems: [],
    },
    diagnostics: { candidatesParsed: 10, candidatesDropped: 1, lineRangesAdjusted: 2 },
  };
}

function validKnowledge(): Record<string, unknown> {
  return {
    enabled: true,
    degraded: false,
    queries: 3,
    chunks: 12,
    surfaceCategories: ['backend'],
  };
}

function validSca(): Record<string, unknown> {
  return {
    status: 'ok',
    manifests: 1,
    dependenciesExtracted: 20,
    dependenciesQueried: 20,
    coveredEcosystems: ['maven'],
    observedEcosystems: ['maven'],
    uncoveredEcosystems: [],
  };
}

describe('parseAnalysisCoverage — absence', () => {
  it('returns undefined without warning for undefined', () => {
    const logger = makeLogger();
    expect(parseAnalysisCoverage(undefined, logger)).toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('returns undefined without warning for null', () => {
    const logger = makeLogger();
    expect(parseAnalysisCoverage(null, logger)).toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('treats missing sections (empty object) as nothing valid', () => {
    const logger = makeLogger();
    expect(parseAnalysisCoverage({}, logger)).toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('parseAnalysisCoverage — root shape', () => {
  it.each([['array', []], ['populated array', ['knowledge']], ['number', 42], ['string', 'text'], ['boolean', true], ['function', () => ({})], ['symbol', Symbol('x')]])(
    'rejects non-plain-object root (%s) with a generic warning',
    (_label, raw) => {
      const logger = makeLogger();
      expect(parseAnalysisCoverage(raw, logger)).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(MALFORMED_BLOCK_WARNING);
    },
  );

  it('never logs raw content on a malformed root', () => {
    const logger = makeLogger();
    const secret = 'ghp_SECRET_TOKEN_VALUE';
    parseAnalysisCoverage([secret], logger);
    const logged = logger.warn.mock.calls.map((call) => call[0]).join('\n');
    expect(logged).not.toContain(secret);
    expect(logged).toBe(MALFORMED_BLOCK_WARNING);
  });

  it('treats throwing accessors as a malformed block without throwing', () => {
    const logger = makeLogger();
    const raw = {
      get knowledge(): unknown {
        throw new Error('boom');
      },
    };
    expect(() => parseAnalysisCoverage(raw, logger)).not.toThrow();
    expect(parseAnalysisCoverage(raw, logger)).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(MALFORMED_BLOCK_WARNING);
  });

  it('does not throw when the logger itself throws', () => {
    const logger = {
      warn(): void {
        throw new Error('logger down');
      },
    };
    expect(parseAnalysisCoverage([1], logger)).toBeUndefined();
  });
});

describe('parseAnalysisCoverage — valid blocks', () => {
  it('accepts a complete valid block', () => {
    const logger = makeLogger();
    expect(parseAnalysisCoverage(validBlock(), logger)).toEqual({
      knowledge: {
        enabled: true,
        degraded: false,
        queries: 3,
        chunks: 12,
        surfaceCategories: ['backend'],
        checklists: { contexts: 2, stackItems: 4, stackIds: ['java'] },
      },
      sca: {
        status: 'ok',
        manifests: 1,
        dependenciesExtracted: 20,
        dependenciesQueried: 20,
        advisoryDbIngestedAt: '2026-12-24T00:00:00Z',
        coveredEcosystems: ['maven'],
        observedEcosystems: ['maven'],
        uncoveredEcosystems: [],
      },
      diagnostics: { candidatesParsed: 10, candidatesDropped: 1, lineRangesAdjusted: 2 },
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('accepts a partial block with only knowledge', () => {
    const logger = makeLogger();
    const result = parseAnalysisCoverage({ knowledge: validKnowledge() }, logger);
    expect(result).toEqual({
      knowledge: {
        enabled: true,
        degraded: false,
        queries: 3,
        chunks: 12,
        surfaceCategories: ['backend'],
      },
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('ignores unknown extra fields without warning', () => {
    const logger = makeLogger();
    const result = parseAnalysisCoverage(
      {
        knowledge: { ...validKnowledge(), stacks: ['future'] },
        futureSection: { anything: true },
      },
      logger,
    );
    expect(result).toEqual({
      knowledge: {
        enabled: true,
        degraded: false,
        queries: 3,
        chunks: 12,
        surfaceCategories: ['backend'],
      },
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('parseAnalysisCoverage — malformed sections', () => {
  it('keeps a valid section next to a malformed one and warns only for the broken one', () => {
    const logger = makeLogger();
    const result = parseAnalysisCoverage(
      { knowledge: validKnowledge(), sca: { status: 'bogus' } },
      logger,
    );
    expect(result).toEqual({
      knowledge: {
        enabled: true,
        degraded: false,
        queries: 3,
        chunks: 12,
        surfaceCategories: ['backend'],
      },
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(SECTION_WARNING('sca'));
  });

  it('warns once per malformed section', () => {
    const logger = makeLogger();
    parseAnalysisCoverage({ knowledge: 1, sca: 'nope', diagnostics: [] }, logger);
    expect(logger.warn).toHaveBeenCalledTimes(3);
    expect(logger.warn.mock.calls.map((c) => c[0])).toEqual([
      SECTION_WARNING('knowledge'),
      SECTION_WARNING('sca'),
      SECTION_WARNING('diagnostics'),
    ]);
  });

  it('returns undefined when nothing is valid', () => {
    const logger = makeLogger();
    expect(parseAnalysisCoverage({ knowledge: null, sca: false, diagnostics: 'x' }, logger))
      .toBeUndefined();
  });
});

describe('parseAnalysisCoverage — strict scalars', () => {
  it.each([[1], [0], ['true'], [null]])('rejects non-boolean enabled value %p', (value) => {
    const logger = makeLogger();
    const result = parseAnalysisCoverage(
      { knowledge: { ...validKnowledge(), enabled: value } },
      logger,
    );
    expect(result).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(SECTION_WARNING('knowledge'));
  });

  it.each([[-1], [1.5], [Number.NaN], [Number.POSITIVE_INFINITY], [Number.MAX_SAFE_INTEGER + 1], ['3']])(
    'rejects non non-negative-integer value %p',
    (value) => {
      const logger = makeLogger();
      const result = parseAnalysisCoverage(
        { diagnostics: { candidatesParsed: value, candidatesDropped: 0, lineRangesAdjusted: 0 } },
        logger,
      );
      expect(result).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(SECTION_WARNING('diagnostics'));
    },
  );

  it('rejects an invalid SCA status', () => {
    const logger = makeLogger();
    const result = parseAnalysisCoverage({ sca: { ...validSca(), status: 'done' } }, logger);
    expect(result).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(SECTION_WARNING('sca'));
  });

  it.each([['ok'], ['disabled'], ['degraded'], ['skipped']])('accepts SCA status %p', (status) => {
    const logger = makeLogger();
    const result = parseAnalysisCoverage({ sca: { ...validSca(), status } }, logger);
    expect(result?.sca?.status).toBe(status);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('parseAnalysisCoverage — list tokens', () => {
  it.each([['../x'], ['with space'], ['<script>alert(1)</script>'], ['a'.repeat(65)], [''], [42], [{}]])(
    'filters invalid token %p',
    (bad) => {
      const logger = makeLogger();
      const result = parseAnalysisCoverage(
        {
          knowledge: {
            ...validKnowledge(),
            surfaceCategories: ['backend', bad, 'frontend'],
          },
        },
        logger,
      );
      expect(result?.knowledge?.surfaceCategories).toEqual(['backend', 'frontend']);
      expect(logger.warn).not.toHaveBeenCalled();
    },
  );

  it('keeps a safe 64-char token', () => {
    const token = 'a'.repeat(64);
    const result = parseAnalysisCoverage(
      { knowledge: { ...validKnowledge(), surfaceCategories: [token] } },
      makeLogger(),
    );
    expect(result?.knowledge?.surfaceCategories).toEqual([token]);
  });

  it.each([['backend'], [{}], [42]])(
    'treats a non-array list %p as empty with a section warning',
    (list) => {
      const logger = makeLogger();
      const result = parseAnalysisCoverage(
        { knowledge: { ...validKnowledge(), surfaceCategories: list } },
        logger,
      );
      expect(result?.knowledge?.surfaceCategories).toEqual([]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(SECTION_WARNING('knowledge'));
    },
  );

  it('treats null lists as empty without warning', () => {
    const logger = makeLogger();
    const result = parseAnalysisCoverage(
      { knowledge: { ...validKnowledge(), surfaceCategories: null } },
      logger,
    );
    expect(result?.knowledge?.surfaceCategories).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('warns and uses an empty list when a required list field is missing', () => {
    const logger = makeLogger();
    const result = parseAnalysisCoverage(
      { knowledge: { enabled: true, degraded: false, queries: 0, chunks: 0 } },
      logger,
    );
    expect(result?.knowledge?.surfaceCategories).toEqual([]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(SECTION_WARNING('knowledge'));
  });

  it('deduplicates preserving first occurrence order', () => {
    const result = parseAnalysisCoverage(
      { knowledge: { ...validKnowledge(), surfaceCategories: ['b', 'a', 'b', 'a', 'c'] } },
      makeLogger(),
    );
    expect(result?.knowledge?.surfaceCategories).toEqual(['b', 'a', 'c']);
  });

  it('caps lists at MAX_COVERAGE_LIST_ITEMS', () => {
    const items = Array.from({ length: MAX_COVERAGE_LIST_ITEMS + 5 }, (_, i) => `eco-${i}`);
    const result = parseAnalysisCoverage(
      { sca: { ...validSca(), coveredEcosystems: items } },
      makeLogger(),
    );
    expect(result?.sca?.coveredEcosystems).toHaveLength(MAX_COVERAGE_LIST_ITEMS);
    expect(result?.sca?.coveredEcosystems).toEqual(items.slice(0, MAX_COVERAGE_LIST_ITEMS));
  });
});

describe('parseAnalysisCoverage — advisoryDbIngestedAt', () => {
  it('keeps a valid advisory timestamp', () => {
    const result = parseAnalysisCoverage(
      { sca: { ...validSca(), advisoryDbIngestedAt: '2026-12-24T00:00:00Z' } },
      makeLogger(),
    );
    expect(result?.sca?.advisoryDbIngestedAt).toBe('2026-12-24T00:00:00Z');
  });

  it.each([[''], ['with space'], ['<b>'], ['a'.repeat(65)], [42]])(
    'omits an invalid advisory timestamp %p with a section warning',
    (value) => {
      const logger = makeLogger();
      const result = parseAnalysisCoverage(
        { sca: { ...validSca(), advisoryDbIngestedAt: value } },
        logger,
      );
      expect(result?.sca).toBeDefined();
      expect(result?.sca).not.toHaveProperty('advisoryDbIngestedAt');
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(SECTION_WARNING('sca'));
    },
  );

  it('omits a null advisory timestamp without warning', () => {
    const logger = makeLogger();
    const result = parseAnalysisCoverage(
      { sca: { ...validSca(), advisoryDbIngestedAt: null } },
      logger,
    );
    expect(result?.sca).toBeDefined();
    expect(result?.sca).not.toHaveProperty('advisoryDbIngestedAt');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('accepts the API payload with null advisoryDbIngestedAt and skipped SCA without warnings', () => {
    const logger = makeLogger();
    const result = parseAnalysisCoverage(
      {
        knowledge: validKnowledge(),
        sca: {
          ...validSca(),
          status: 'skipped',
          manifests: 0,
          dependenciesExtracted: 0,
          dependenciesQueried: 0,
          coveredEcosystems: ['maven'],
          observedEcosystems: [],
          uncoveredEcosystems: [],
          advisoryDbIngestedAt: null,
        },
      },
      logger,
    );
    expect(result?.sca).toMatchObject({ status: 'skipped', manifests: 0 });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('omits the field when absent without warning', () => {
    const logger = makeLogger();
    const result = parseAnalysisCoverage({ sca: validSca() }, logger);
    expect(result?.sca).not.toHaveProperty('advisoryDbIngestedAt');
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('parseAnalysisCoverage — checklists', () => {
  it('keeps a valid checklists block', () => {
    const result = parseAnalysisCoverage(
      {
        knowledge: {
          ...validKnowledge(),
          checklists: { contexts: 1, stackItems: 2, stackIds: ['java', '../bad', 'java'] },
        },
      },
      makeLogger(),
    );
    expect(result?.knowledge?.checklists).toEqual({
      contexts: 1,
      stackItems: 2,
      stackIds: ['java'],
    });
  });

  it('omits invalid checklists but keeps the rest of knowledge with one warning', () => {
    const logger = makeLogger();
    const result = parseAnalysisCoverage(
      { knowledge: { ...validKnowledge(), checklists: { contexts: -1, stackItems: 2, stackIds: [] } } },
      logger,
    );
    expect(result?.knowledge).toBeDefined();
    expect(result?.knowledge).not.toHaveProperty('checklists');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(SECTION_WARNING('knowledge'));
  });

  it('treats null checklists as absent without warning', () => {
    const logger = makeLogger();
    const result = parseAnalysisCoverage(
      { knowledge: { ...validKnowledge(), checklists: null } },
      logger,
    );
    expect(result?.knowledge).toBeDefined();
    expect(result?.knowledge).not.toHaveProperty('checklists');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('omits checklists when stackIds is not a list', () => {
    const logger = makeLogger();
    const result = parseAnalysisCoverage(
      {
        knowledge: {
          ...validKnowledge(),
          checklists: { contexts: 0, stackItems: 0, stackIds: 'not-a-list' },
        },
      },
      logger,
    );
    expect(result?.knowledge).toBeDefined();
    expect(result?.knowledge).not.toHaveProperty('checklists');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(SECTION_WARNING('knowledge'));
  });
});

describe('parseAnalysisCoverage — safe logging', () => {
  it('never includes raw values in warnings', () => {
    const logger = makeLogger();
    const secret = 'saas-api-key-SECRET-123';
    parseAnalysisCoverage(
      {
        knowledge: { ...validKnowledge(), surfaceCategories: [secret, '../../etc/passwd'] },
        sca: { status: secret },
        diagnostics: { candidatesParsed: `<script>${secret}</script>` },
      },
      logger,
    );
    const messages = logger.warn.mock.calls.map((call) => call[0]);
    expect(messages).toEqual([SECTION_WARNING('sca'), SECTION_WARNING('diagnostics')]);
    for (const message of messages) {
      expect(message).not.toContain(secret);
      expect(message).not.toContain('passwd');
      expect(message).not.toContain('<script>');
    }
  });

  it('produces at most one warning per malformed section per call', () => {
    const logger = makeLogger();
    parseAnalysisCoverage(
      {
        knowledge: { ...validKnowledge(), checklists: 'bad', surfaceCategories: ['../x'] },
      },
      logger,
    );
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(SECTION_WARNING('knowledge'));
  });
});
