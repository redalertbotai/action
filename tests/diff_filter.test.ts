import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createGlobMatcher } from '../src/diff_glob';
import {
  classifyTier,
  collectAndFilter,
  filterDiff,
  isGeneratedPath,
  isSensitivePath,
  parseUnifiedDiff,
} from '../src/domain/diff_filter';
import type { FilterOptions } from '../src/domain/models';

const NO_GLOB = (): boolean => false;

function loadFixture(name: string): string {
  return readFileSync(resolve(process.cwd(), 'tests/fixtures/diffs', name), 'utf8');
}

function options(overrides: Partial<FilterOptions> = {}): FilterOptions {
  return {
    maxDiffChars: 1_000_000,
    excludePaths: [],
    redalertIgnore: [],
    ...overrides,
  };
}

const INLINE_DOCS_THEN_SOURCE = [
  'diff --git a/docs/a.md b/docs/a.md',
  'index 1..2 100644',
  '--- a/docs/a.md',
  '+++ b/docs/a.md',
  '@@ -1 +1 @@',
  '-old doc',
  '+new doc',
  'diff --git a/src/a.ts b/src/a.ts',
  'index 3..4 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1 +1 @@',
  '-const a = 1;',
  '+const a = 2;',
  '',
].join('\n');

describe('parseUnifiedDiff', () => {
  it('returns an empty list for empty input', () => {
    expect(parseUnifiedDiff('')).toEqual([]);
  });

  it('parses every file block of the multi-file fixture', () => {
    const files = parseUnifiedDiff(loadFixture('multi_file.diff'));
    expect(files.map((f) => f.path)).toEqual([
      'src/app.ts',
      'src/new_module.ts',
      'src/old_gone.ts',
      'src/renamed_new.ts',
      'assets/logo.png',
      '.env',
      'package-lock.json',
      'docs/guide.md',
      'tests/app.test.ts',
      'config/app.yaml',
    ]);
  });

  it('computes validNewLines from added and context lines, ignoring removed lines', () => {
    const app = parseUnifiedDiff(loadFixture('multi_file.diff')).find((f) => f.path === 'src/app.ts');
    expect(app).toBeDefined();
    expect([...(app?.validNewLines ?? [])].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 11, 12, 13]);
    expect(app?.hunks).toHaveLength(2);
    expect(app?.hunks[0]).toMatchObject({ oldStart: 1, oldCount: 4, newStart: 1, newCount: 5 });
    expect(app?.hunks[1]).toMatchObject({ oldStart: 10, oldCount: 3, newStart: 11, newCount: 3 });
  });

  it('ignores "\\ No newline at end of file" markers when computing validNewLines', () => {
    const [tail] = parseUnifiedDiff(loadFixture('no_newline.diff'));
    expect([...(tail?.validNewLines ?? [])]).toEqual([1]);
  });

  it('flags new, deleted and renamed files with their paths', () => {
    const files = parseUnifiedDiff(loadFixture('multi_file.diff'));
    const byPath = new Map(files.map((f) => [f.path, f]));
    expect(byPath.get('src/new_module.ts')).toMatchObject({ isNew: true, isDeleted: false });
    expect(byPath.get('src/old_gone.ts')).toMatchObject({ isNew: false, isDeleted: true });

    const renamed = byPath.get('src/renamed_new.ts');
    expect(renamed).toMatchObject({ isRenamed: true, oldPath: 'src/renamed_old.ts', path: 'src/renamed_new.ts' });
  });

  it('marks binary files and keeps them without hunks', () => {
    const binary = parseUnifiedDiff(loadFixture('multi_file.diff')).find((f) => f.path === 'assets/logo.png');
    expect(binary?.isBinary).toBe(true);
    expect(binary?.hunks).toHaveLength(0);
  });

  it('keeps the raw text of each file block', () => {
    const [first] = parseUnifiedDiff(loadFixture('multi_file.diff'));
    expect(first?.rawText.startsWith('diff --git a/src/app.ts b/src/app.ts\n')).toBe(true);
    expect(first?.rawText.endsWith('\n')).toBe(true);
  });
});

describe('path classification', () => {
  it.each([
    ['.env', true],
    ['.env.production', true],
    ['config/server.pem', true],
    ['certs/tls.key', true],
    ['certs/bundle.p12', true],
    ['certs/bundle.pfx', true],
    ['id_rsa', true],
    ['keys/id_ed25519', true],
    ['secrets/db.credentials', true],
    ['src/app.ts', false],
    ['src/env.ts', false],
  ])('isSensitivePath(%s) === %s', (path, expected) => {
    expect(isSensitivePath(path)).toBe(expected);
  });

  it.each([
    ['package-lock.json', true],
    ['yarn.lock', true],
    ['pnpm-lock.yaml', true],
    ['go.sum', true],
    ['static/app.min.js', true],
    ['dist/bundle.js', true],
    ['node_modules/pkg/index.js', true],
    ['src/app.ts', false],
  ])('isGeneratedPath(%s) === %s', (path, expected) => {
    expect(isGeneratedPath(path)).toBe(expected);
  });

  it.each([
    ['src/app.ts', 'source'],
    ['config/app.yaml', 'config'],
    ['tests/app.test.ts', 'test'],
    ['docs/guide.md', 'docs'],
    ['tests/fixtures/data.json', 'fixture'],
    ['assets/logo.png', 'other'],
  ])('classifyTier(%s) === %s', (path, expected) => {
    expect(classifyTier(path)).toBe(expected);
  });
});

describe('filterDiff exclusions', () => {
  it('applies binary, sensitive and generated exclusions before user globs', () => {
    const { files, excludedFiles } = collectAndFilter(loadFixture('multi_file.diff'), options(), NO_GLOB);
    expect(excludedFiles).toEqual(['assets/logo.png', '.env', 'package-lock.json']);
    expect(files.map((f) => f.path)).not.toContain('.env');
    expect(files.map((f) => f.path)).toContain('src/app.ts');
  });

  it('applies user glob patterns from exclude-paths and .redalertignore', () => {
    const matcher = createGlobMatcher(['docs/**', 'config/*.yaml', '*.test.ts']);
    const { files, excludedFiles } = collectAndFilter(loadFixture('multi_file.diff'), options(), matcher);
    expect(excludedFiles).toContain('docs/guide.md');
    expect(excludedFiles).toContain('config/app.yaml');
    expect(excludedFiles).toContain('tests/app.test.ts');
    expect(files.map((f) => f.path)).toContain('src/app.ts');
  });

  it('cannot re-include sensitive files through negated glob patterns', () => {
    const matcher = createGlobMatcher(['!.env', '!**/*.pem']);
    expect(matcher('.env')).toBe(false);
    const { files, excludedFiles } = collectAndFilter(loadFixture('multi_file.diff'), options(), matcher);
    expect(excludedFiles).toContain('.env');
    expect(files.map((f) => f.path)).not.toContain('.env');
  });

  it('keeps sensitive files excluded even when the glob predicate says they do not match', () => {
    const { files, excludedFiles } = filterDiff(parseUnifiedDiff(loadFixture('multi_file.diff')), options(), () => false);
    expect(excludedFiles).toContain('.env');
    expect(files.some((f) => f.path === '.env')).toBe(false);
  });

  it('returns an empty filtered diff when every file is excluded', () => {
    const result = collectAndFilter(loadFixture('multi_file.diff'), options(), () => true);
    expect(result.files).toHaveLength(0);
    expect(result.filteredDiff).toBe('');
    expect(result.totalChars).toBe(0);
  });
});

describe('filterDiff budget and truncation', () => {
  it('keeps every file whole when the budget is generous and reports totalChars', () => {
    const result = collectAndFilter(loadFixture('multi_file.diff'), options(), NO_GLOB);
    expect(result.truncatedFiles).toEqual([]);
    expect(result.totalChars).toBe(result.filteredDiff.length);
    for (const file of result.files) {
      expect(result.filteredDiff).toContain(file.rawText);
    }
  });

  it('prefers source files over docs when only one fits, even if docs appear first', () => {
    const files = parseUnifiedDiff(INLINE_DOCS_THEN_SOURCE);
    const sourceSize = files.find((f) => f.tier === 'source')?.rawText.length ?? 0;
    const result = collectAndFilter(INLINE_DOCS_THEN_SOURCE, options({ maxDiffChars: sourceSize }), NO_GLOB);
    expect(result.files.map((f) => f.path)).toEqual(['src/a.ts']);
    expect(result.truncatedFiles).toEqual(['docs/a.md']);
  });

  it('admits production before config, tests and docs and keeps priority order in output', () => {
    const blocks = [
      ['docs/a.md', '-old', '+new doc'],
      ['tests/a.test.ts', '-old', '+new test'],
      ['package.json', '-old', '+new config'],
      ['src/app.ts', '-old', '+new code'],
    ] as const;
    const raw = blocks
      .map(([path, oldLine, newLine]) =>
        [
          `diff --git a/${path} b/${path}`,
          `--- a/${path}`,
          `+++ b/${path}`,
          '@@ -1 +1 @@',
          oldLine,
          newLine,
        ].join('\n'),
      )
      .join('\n');
    const parsed = parseUnifiedDiff(raw);
    const source = parsed.find((file) => file.path === 'src/app.ts');
    const config = parsed.find((file) => file.path === 'package.json');
    const budget = (source?.rawText.length ?? 0) + (config?.rawText.length ?? 0);

    const result = collectAndFilter(raw, options({ maxDiffChars: budget }), NO_GLOB);

    expect(result.files.map((file) => file.path)).toEqual(['src/app.ts', 'package.json']);
    expect(result.truncatedFiles).toEqual(['tests/a.test.ts', 'docs/a.md']);
    expect(result.filteredDiff.startsWith(source?.rawText ?? '')).toBe(true);
  });

  it('preserves the relative order of files in the same priority band', () => {
    const raw = ['src/zeta.ts', 'src/alpha.ts']
      .map((path) =>
        [
          `diff --git a/${path} b/${path}`,
          `--- a/${path}`,
          `+++ b/${path}`,
          '@@ -1 +1 @@',
          '-old',
          '+new',
        ].join('\n'),
      )
      .join('\n');

    const result = collectAndFilter(raw, options(), NO_GLOB);

    expect(result.files.map((file) => file.path)).toEqual(['src/zeta.ts', 'src/alpha.ts']);
  });

  it('drops a file that does not fit entirely and keeps smaller admitted files intact', () => {
    const files = parseUnifiedDiff(loadFixture('multi_file.diff'));
    const newModule = files.find((f) => f.path === 'src/new_module.ts');
    const budget = newModule?.rawText.length ?? 0;
    const result = collectAndFilter(loadFixture('multi_file.diff'), options({ maxDiffChars: budget }), NO_GLOB);

    expect(result.files.map((f) => f.path)).toEqual(['src/new_module.ts']);
    expect(result.truncatedFiles).toContain('src/app.ts');
    expect(result.filteredDiff).toBe(newModule?.rawText);
  });

  it('never exceeds maxDiffChars and never cuts a hunk', () => {
    const raw = loadFixture('multi_file.diff');
    const full = collectAndFilter(raw, options(), NO_GLOB).totalChars;
    for (const max of [0, 50, 200, 400, Math.floor(full / 2), full]) {
      const result = collectAndFilter(raw, options({ maxDiffChars: max }), NO_GLOB);
      expect(result.totalChars).toBeLessThanOrEqual(max);
      expect(result.totalChars).toBe(result.filteredDiff.length);
      for (const file of result.files) {
        expect(result.filteredDiff).toContain(file.rawText);
      }
    }
  });

  it('returns empty output for empty input', () => {
    const result = collectAndFilter('', options(), NO_GLOB);
    expect(result).toEqual({ filteredDiff: '', files: [], truncatedFiles: [], excludedFiles: [], totalChars: 0 });
  });
});
