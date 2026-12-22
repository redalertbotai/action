import { describe, expect, it, vi } from 'vitest';
import { type SliceOptions, sliceRelatedContext } from '../src/context/context_slicer';
import { InMemoryWorkspaceReader, type WorkspaceReader } from '../src/context/workspace_reader';
import type { DiffFile } from '../src/domain/models';
import { Redactor } from '../src/reporting/redact';

const MATH_TS = [
  'export function computeTotal(items: number[]): number {',
  '  return items.reduce((a, b) => a + b, 0);',
  '}',
].join('\n');

const APP_TS = [
  "import { computeTotal } from './math';",
  'export function report(items: number[]) {',
  '  const total = computeTotal(items);',
  '  return total;',
  '}',
].join('\n');

/** Builds a minimal `DiffFile` whose single hunk adds `addedLine` at `newStart`. */
function diffFile(path: string, addedLine: string, newStart = 1, newCount = 1): DiffFile {
  const validNewLines = new Set<number>();
  for (let line = newStart; line < newStart + newCount; line += 1) {
    validNewLines.add(line);
  }
  const body = `@@ -${newStart},${newCount} +${newStart},${newCount} @@\n+${addedLine}`;
  return {
    path,
    isBinary: false,
    isNew: false,
    isDeleted: false,
    isRenamed: false,
    hunks: [{ oldStart: newStart, oldCount: newCount, newStart, newCount, body }],
    validNewLines,
    tier: 'source',
    rawText: body,
  };
}

/** Default scenario: the diff calls `computeTotal`, defined in `src/math.ts` and called from `src/app.ts`. */
function defaultFiles(): Record<string, string> {
  return { 'src/math.ts': MATH_TS, 'src/app.ts': APP_TS };
}

const FEATURE_DIFF = diffFile('src/feature.ts', 'const total = computeTotal(items);');

function baseOptions(overrides: Partial<SliceOptions> = {}): SliceOptions {
  return {
    files: [FEATURE_DIFF],
    filteredDiffChars: 0,
    maxContextChars: 10_000,
    maxContextItems: 30,
    workspace: new InMemoryWorkspaceReader(defaultFiles()),
    excludeMatcher: () => false,
    redactor: new Redactor([]),
    logger: { info: () => {} },
    ...overrides,
  };
}

describe('sliceRelatedContext: budget and early exits', () => {
  it('returns an empty slice without touching the workspace when maxContextChars is 0', async () => {
    const readFile = vi.fn(() => Promise.resolve(null));
    const listSourceFiles = vi.fn(() => Promise.resolve([]));
    const workspace: WorkspaceReader = { readFile, listSourceFiles };
    const result = await sliceRelatedContext(baseOptions({ maxContextChars: 0, workspace }));

    expect(result).toEqual({ items: [], chars: 0, skippedSensitive: 0, budgetExhausted: false });
    expect(listSourceFiles).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('returns an empty slice when the diff references no symbols', async () => {
    const result = await sliceRelatedContext(
      baseOptions({ files: [diffFile('src/feature.ts', 'const value = 1;')] }),
    );

    expect(result).toEqual({ items: [], chars: 0, skippedSensitive: 0, budgetExhausted: false });
  });

  it('reports chars as the JSON length of the whole items array', async () => {
    const result = await sliceRelatedContext(baseOptions());

    expect(result.items).toHaveLength(2);
    expect(result.chars).toBe(JSON.stringify(result.items).length);
  });

  it('accepts every candidate when maxContextChars equals the serialized size exactly', async () => {
    const full = await sliceRelatedContext(baseOptions());
    const exact = await sliceRelatedContext(baseOptions({ maxContextChars: full.chars }));

    expect(exact.items).toHaveLength(full.items.length);
    expect(exact.budgetExhausted).toBe(false);
  });

  it('keeps only the candidates that fit and flags budgetExhausted without truncating an item', async () => {
    const full = await sliceRelatedContext(baseOptions());
    const first = full.items[0];
    if (!first) {
      throw new Error('expected at least one context item');
    }
    const budget = JSON.stringify([first]).length;

    const result = await sliceRelatedContext(baseOptions({ maxContextChars: budget }));

    expect(result.items).toEqual([first]);
    expect(result.chars).toBeLessThanOrEqual(budget);
    expect(result.budgetExhausted).toBe(true);
  });

  it('caps the context by maxContextItems and flags budgetExhausted', async () => {
    const full = await sliceRelatedContext(baseOptions());
    expect(full.items.length).toBeGreaterThan(1);
    const first = full.items[0];
    if (!first) {
      throw new Error('expected at least one context item');
    }

    const result = await sliceRelatedContext(baseOptions({ maxContextItems: 1 }));

    expect(result.items).toEqual([first]);
    expect(result.budgetExhausted).toBe(true);
  });

  it('returns an empty slice without touching the workspace when maxContextItems is 0', async () => {
    const readFile = vi.fn(() => Promise.resolve(null));
    const listSourceFiles = vi.fn(() => Promise.resolve([]));
    const workspace: WorkspaceReader = { readFile, listSourceFiles };
    const result = await sliceRelatedContext(baseOptions({ maxContextItems: 0, workspace }));

    expect(result).toEqual({ items: [], chars: 0, skippedSensitive: 0, budgetExhausted: false });
    expect(listSourceFiles).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('closes the budget when maxTotalChars leaves no room after the filtered diff', async () => {
    const result = await sliceRelatedContext(
      baseOptions({ filteredDiffChars: 500, maxTotalChars: 500 }),
    );

    expect(result).toEqual({ items: [], chars: 0, skippedSensitive: 0, budgetExhausted: true });
  });

  it('caps the context by maxTotalChars minus filteredDiffChars', async () => {
    const full = await sliceRelatedContext(baseOptions());
    const first = full.items[0];
    if (!first) {
      throw new Error('expected at least one context item');
    }
    const result = await sliceRelatedContext(
      baseOptions({
        filteredDiffChars: 500,
        maxTotalChars: 500 + JSON.stringify([first]).length,
      }),
    );

    expect(result.items).toEqual([first]);
    expect(result.budgetExhausted).toBe(true);
  });
});

describe('sliceRelatedContext: definitions', () => {
  it('returns the definition of a referenced symbol with its line range', async () => {
    const result = await sliceRelatedContext(baseOptions());
    const definition = result.items.find((item) => item.relation === 'definition');

    expect(definition).toEqual({
      file: 'src/math.ts',
      startLine: 1,
      endLine: 3,
      symbol: 'computeTotal',
      relation: 'definition',
      snippet: MATH_TS,
    });
  });

  it('captures at most 35 lines of a definition', async () => {
    const longBody = Array.from({ length: 59 }, (_, index) => `  const line${index} = ${index};`);
    const longFile = ['export function computeTotal(items: number[]): number {', ...longBody, '}'].join('\n');

    const result = await sliceRelatedContext(
      baseOptions({ workspace: new InMemoryWorkspaceReader({ 'src/math.ts': longFile }) }),
    );
    const definition = result.items.find((item) => item.relation === 'definition');

    expect(definition?.startLine).toBe(1);
    expect(definition?.endLine).toBe(35);
    expect(definition?.snippet.split('\n')).toHaveLength(35);
  });

  it('ignores symbols shorter than four characters', async () => {
    const result = await sliceRelatedContext(
      baseOptions({
        files: [diffFile('src/feature.ts', 'const v = add(1, 2);')],
        workspace: new InMemoryWorkspaceReader({
          'src/math.ts': 'export function add(a: number, b: number): number {\n  return a + b;\n}',
        }),
      }),
    );

    expect(result.items).toEqual([]);
  });

  it('places definitions before callers even when a caller path sorts earlier', async () => {
    const result = await sliceRelatedContext(baseOptions());

    expect(result.items.map((item) => item.relation)).toEqual(['definition', 'caller']);
    expect(result.items[0]?.file).toBe('src/math.ts');
    expect(result.items[1]?.file).toBe('src/app.ts');
  });
});

describe('sliceRelatedContext: callers', () => {
  it('captures a caller window of 10 lines on each side of the call site', async () => {
    const callerFile = Array.from({ length: 40 }, (_, index) =>
      index === 19 ? '  const total = computeTotal(items);' : `  const filler${index} = ${index};`,
    ).join('\n');

    const result = await sliceRelatedContext(
      baseOptions({ workspace: new InMemoryWorkspaceReader({ 'src/math.ts': MATH_TS, 'src/app.ts': callerFile }) }),
    );
    const caller = result.items.find((item) => item.relation === 'caller');

    expect(caller).toMatchObject({ file: 'src/app.ts', startLine: 10, endLine: 30, symbol: 'computeTotal' });
  });

  it('keeps at most two callers per symbol', async () => {
    const callerSource = ['export function run(items: number[]) {', '  return computeTotal(items);', '}'].join('\n');

    const result = await sliceRelatedContext(
      baseOptions({
        workspace: new InMemoryWorkspaceReader({
          'src/math.ts': MATH_TS,
          'src/a.ts': callerSource,
          'src/b.ts': callerSource,
          'src/c.ts': callerSource,
        }),
      }),
    );
    const callerFiles = result.items.filter((item) => item.relation === 'caller').map((item) => item.file);

    expect(callerFiles).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('selects production definitions before test/fixture definitions even when tests sort earlier', async () => {
    const result = await sliceRelatedContext(
      baseOptions({
        maxContextItems: 1,
        workspace: new InMemoryWorkspaceReader({
          'aaa/math.test.ts': MATH_TS,
          'aaa/fixtures/math.ts': MATH_TS,
          'zzz/math.ts': MATH_TS,
        }),
      }),
    );

    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.file).toBe('zzz/math.ts');
  });

  it('packs source callers before test callers', async () => {
    const callerSource = ['export function run(items: number[]) {', '  return computeTotal(items);', '}'].join('\n');

    const result = await sliceRelatedContext(
      baseOptions({
        workspace: new InMemoryWorkspaceReader({
          'src/math.ts': MATH_TS,
          'src/calc_test.ts': callerSource,
          'src/zeta.ts': callerSource,
        }),
      }),
    );
    const callerFiles = result.items.filter((item) => item.relation === 'caller').map((item) => item.file);

    expect(callerFiles).toEqual(['src/zeta.ts', 'src/calc_test.ts']);
  });

  it('skips a caller whose window overlaps a hunk already shown in filteredDiff', async () => {
    const result = await sliceRelatedContext(
      baseOptions({
        files: [diffFile('src/app.ts', 'const total = computeTotal(items);', 1, 5)],
      }),
    );

    expect(result.items.some((item) => item.file === 'src/app.ts')).toBe(false);
  });
});

describe('sliceRelatedContext: deduplication and filters', () => {
  it('drops a definition whose window overlaps a hunk of the same file in filteredDiff', async () => {
    const result = await sliceRelatedContext(
      baseOptions({
        files: [diffFile('src/math.ts', 'const total = computeTotal(items);', 1, 2)],
      }),
    );

    expect(result.items.some((item) => item.relation === 'definition')).toBe(false);
  });

  it('keeps a definition whose window does not overlap any hunk of its file', async () => {
    const result = await sliceRelatedContext(
      baseOptions({
        files: [diffFile('src/math.ts', 'const total = computeTotal(items);', 50, 2)],
      }),
    );

    expect(result.items.some((item) => item.relation === 'definition')).toBe(true);
  });

  it('does not return files matched by excludeMatcher', async () => {
    const result = await sliceRelatedContext(
      baseOptions({ excludeMatcher: (path) => path === 'src/app.ts' }),
    );

    expect(result.items.map((item) => item.file)).toEqual(['src/math.ts']);
  });

  it('skips sensitive paths and counts them without reading their content', async () => {
    const readFile = vi.fn((path: string) =>
      Promise.resolve(
        {
          'src/math.ts': MATH_TS,
          'src/keys/server.pem': 'export function computeTotal(items: number[]) {}',
          'src/.env.ts': 'export function computeTotal(items: number[]) {}',
        }[path] ?? null,
      ),
    );
    const workspace: WorkspaceReader = {
      readFile,
      listSourceFiles: () => Promise.resolve(['src/.env.ts', 'src/keys/server.pem', 'src/math.ts']),
    };

    const result = await sliceRelatedContext(baseOptions({ workspace }));

    expect(result.skippedSensitive).toBe(2);
    expect(result.items.map((item) => item.file)).toEqual(['src/math.ts']);
    expect(readFile).not.toHaveBeenCalledWith('src/keys/server.pem');
    expect(readFile).not.toHaveBeenCalledWith('src/.env.ts');
  });
});

describe('sliceRelatedContext: redaction', () => {
  it('redacts secrets in snippets and measures chars after redaction', async () => {
    const secretFile = [
      'export function computeTotal(items: number[]): number {',
      "  const apiKey = 'super-secret-token';",
      '  return items.length;',
      '}',
    ].join('\n');

    const result = await sliceRelatedContext(
      baseOptions({
        workspace: new InMemoryWorkspaceReader({ 'src/math.ts': secretFile }),
        redactor: new Redactor(['super-secret-token']),
      }),
    );
    const definition = result.items.find((item) => item.relation === 'definition');

    expect(definition?.snippet).toContain('***');
    expect(definition?.snippet).not.toContain('super-secret-token');
    expect(result.chars).toBe(JSON.stringify(result.items).length);
  });
});

describe('sliceRelatedContext: failure tolerance and logging', () => {
  it('skips a file whose read throws and keeps the rest of the slice', async () => {
    const inner = new InMemoryWorkspaceReader({ ...defaultFiles(), 'src/broken.ts': MATH_TS });
    const workspace: WorkspaceReader = {
      readFile: async (path) => {
        if (path === 'src/broken.ts') {
          throw new Error('disk error');
        }
        return inner.readFile(path);
      },
      listSourceFiles: () => inner.listSourceFiles(),
    };

    const result = await sliceRelatedContext(baseOptions({ workspace }));

    expect(result.items.map((item) => item.file)).toEqual(['src/math.ts', 'src/app.ts']);
  });

  it('degrades to an empty slice when the workspace listing fails', async () => {
    const workspace: WorkspaceReader = {
      readFile: () => Promise.resolve(null),
      listSourceFiles: () => Promise.reject(new Error('listing failed')),
    };

    const result = await sliceRelatedContext(baseOptions({ workspace }));

    expect(result).toEqual({ items: [], chars: 0, skippedSensitive: 0, budgetExhausted: false });
  });

  it('logs one aggregate line without leaking snippet content', async () => {
    const info = vi.fn();
    await sliceRelatedContext(baseOptions({ logger: { info } }));

    expect(info).toHaveBeenCalledTimes(1);
    const message = String(info.mock.calls[0]?.[0]);
    expect(message).toMatch(/context sliced: 2 snippets/);
    expect(message).not.toContain('reduce');
    expect(message).not.toContain('items: number[]');
  });
});
