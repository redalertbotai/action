import { describe, expect, it, vi } from 'vitest';
import {
  collectManifestContext,
  MANIFEST_FALLBACK_NAMES,
  MANIFEST_RESERVE_MAX_CHARS,
  maskManifestUrlUserInfo,
  type ManifestContextOptions,
} from '../src/context/manifest_context';
import { InMemoryWorkspaceReader, type WorkspaceReader } from '../src/context/workspace_reader';
import { serializedRelatedContextChars } from '../src/domain/related_context';
import { Redactor } from '../src/reporting/redact';

const SECRET = 'super-secret-token-value';

interface Logs {
  info: string[];
  warn: string[];
}

function options(
  files: Readonly<Record<string, string>>,
  overrides: Partial<ManifestContextOptions> = {},
): { opts: ManifestContextOptions; logs: Logs; workspace: InMemoryWorkspaceReader } {
  const info: string[] = [];
  const warn: string[] = [];
  const logs: Logs = { info, warn };
  const workspace = new InMemoryWorkspaceReader(files);
  const opts: ManifestContextOptions = {
    workspace,
    excludeMatcher: () => false,
    redactor: new Redactor([SECRET]),
    maxContextChars: 100_000,
    maxContextItems: 100,
    logger: { info: (message: string) => void info.push(message), warn: (message: string) => void warn.push(message) },
    ...overrides,
  };
  return { opts, logs, workspace };
}

/** Builds a multi-line body (~1.8k chars each) distinct per index so several fit in a reserve. */
function variantLines(index: number): string {
  return `${`dep-${String(index)}==1.0.0\n`.repeat(150)}`;
}

function filesOf(paths: readonly string[], body = 'content\n'): Record<string, string> {
  return Object.fromEntries(paths.map((path) => [path, body]));
}

describe('maskManifestUrlUserInfo', () => {
  it('masks user:pass and token userinfo in HTTP(S) URLs', () => {
    expect(maskManifestUrlUserInfo('registry = "https://ci:s3cr3t@registry.example/pkg"'))
      .toBe('registry = "https://***@registry.example/pkg"');
    expect(maskManifestUrlUserInfo('https://token@npm.example/x')).toBe('https://***@npm.example/x');
  });

  it('leaves SSH remotes, scoped paths and query strings untouched', () => {
    expect(maskManifestUrlUserInfo('git@github.com:org/repo.git')).toBe('git@github.com:org/repo.git');
    expect(maskManifestUrlUserInfo('https://registry.example/@scope/pkg')).toBe('https://registry.example/@scope/pkg');
    expect(maskManifestUrlUserInfo('https://host?email=a@b')).toBe('https://host?email=a@b');
  });
});

describe('collectManifestContext discovery', () => {
  it('collects exact candidates plus requirements*.txt and orders them lexically', () => {
    const files = filesOf([
      'pyproject.toml',
      'Pipfile',
      'setup.py',
      'package.json',
      'pom.xml',
      'build.gradle',
      'build.gradle.kts',
      'composer.json',
      'go.mod',
      'requirements.txt',
      'requirements-dev.txt',
    ]);
    return collectManifestContext(options(files).opts).then((result) => {
      expect(result.candidates).toBe(11);
      const order = result.items.map((item) => item.file);
      expect(order).toEqual([...order].sort());
      expect(order).toContain('requirements-dev.txt');
      expect(order).toContain('requirements.txt');
      expect(result.items.every((item) => item.relation === 'manifest')).toBe(true);
      expect(result.items.every((item) => item.startLine === 0 && item.endLine === 0 && item.symbol === '')).toBe(true);
    });
  });

  it('ignores lockfiles, sensitive files and non-manifest files', async () => {
    const files = {
      'package.json': '{ "name": "x" }\n',
      'package-lock.json': '{}',
      'yarn.lock': '',
      'poetry.lock': '',
      'Pipfile.lock': '',
      'go.sum': '',
      '.env': 'SECRET=1',
      'certs.pem': 'x',
      'README.md': '# readme',
    };
    const { opts } = options(files);
    const result = await collectManifestContext(opts);
    expect(result.items.map((item) => item.file)).toEqual(['package.json']);
    expect(result.candidates).toBe(1);
  });

  it('respects excludeMatcher and never reads README or subdirectories', async () => {
    const files = {
      'package.json': '{}\n',
      'pyproject.toml': 't\n',
      'services/api/pyproject.toml': 'nested\n',
      'README.md': '# readme',
    };
    const excludeMatcher = vi.fn((path: string) => path === 'pyproject.toml');
    const { opts } = options(files, { excludeMatcher });
    const result = await collectManifestContext(opts);
    expect(result.items.map((item) => item.file)).toEqual(['package.json']);
    expect(excludeMatcher).toHaveBeenCalledWith('pyproject.toml');
    expect(excludeMatcher).not.toHaveBeenCalledWith('README.md');
  });

  it('uses the exact-name fallback when listRootFiles is unavailable', async () => {
    const backing = new InMemoryWorkspaceReader({
      'package.json': '{}\n',
      'requirements.txt': 'fastapi\n',
      'requirements-dev.txt': 'pytest\n',
      'pyproject.toml': '[project]\n',
    });
    const readFile = vi.fn((path: string) => backing.readFile(path));
    const reader: WorkspaceReader = {
      readFile,
      listSourceFiles: () => backing.listSourceFiles(),
    };
    const { opts } = options({}, { workspace: reader });
    const result = await collectManifestContext(opts);
    const order = result.items.map((item) => item.file);
    expect(order).toContain('package.json');
    expect(order).toContain('requirements.txt');
    expect(order).toContain('pyproject.toml');
    // No wildcard in fallback: requirements-dev.txt is never probed.
    expect(order).not.toContain('requirements-dev.txt');
    expect(MANIFEST_FALLBACK_NAMES).toContain('requirements.txt');
    const probed = readFile.mock.calls.map((call) => call[0]);
    expect(probed).not.toContain('requirements-dev.txt');
  });

  it('produces a deterministic result for identical input', async () => {
    const files = filesOf(['package.json', 'pom.xml', 'go.mod']);
    const first = await collectManifestContext(options(files).opts);
    const second = await collectManifestContext(options(files).opts);
    expect(first).toEqual(second);
  });
});

describe('collectManifestContext budget reserve', () => {  it('caps the character reserve at 20k with 10 slots for 100k/100', async () => {
    const body = variantLines;
    const files: Record<string, string> = {};
    for (let i = 0; i < 20; i += 1) {
      files[`requirements-${String(i).padStart(2, '0')}.txt`] = body(i);
    }
    const { opts } = options(files, { maxContextChars: 100_000, maxContextItems: 100 });
    const result = await collectManifestContext(opts);
    expect(result.items.length).toBe(10);
    expect(result.chars).toBeLessThanOrEqual(MANIFEST_RESERVE_MAX_CHARS);
  });

  it('caps at 12k with 6 slots for 60k/30', async () => {
    const body = variantLines;
    const files: Record<string, string> = {};
    for (let i = 0; i < 10; i += 1) {
      files[`requirements-${String(i).padStart(2, '0')}.txt`] = body(i);
    }
    const { opts } = options(files, { maxContextChars: 60_000, maxContextItems: 30 });
    const result = await collectManifestContext(opts);
    expect(result.items.length).toBe(6);
    expect(result.chars).toBeLessThanOrEqual(12_000);
  });

  it('reserves only the real size and never inflates the ceiling', async () => {
    const files = { 'pyproject.toml': '[tool.poetry]\nname = "demo"\n'.padEnd(3_000, 'x') };
    const { opts } = options(files, { maxContextChars: 100_000, maxContextItems: 100 });
    const result = await collectManifestContext(opts);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.snippet.length).toBe(3_000);
    expect(result.chars).toBe(serializedRelatedContextChars(result.items));
    expect(result.chars).toBeLessThan(5_000);
  });

  it('allows manifests that fit the free space without consuming the full reserve', async () => {
    const files = { 'pyproject.toml': '[project]\ndependencies = ["fastapi"]\n' };
    const { opts } = options(files, { maxContextChars: 48_800, maxContextItems: 45 });
    const result = await collectManifestContext(opts);
    expect(result.items).toHaveLength(1);
    expect(result.chars).toBe(serializedRelatedContextChars(result.items));
  });

  it('truncates within a degenerate 1k reserve and trims each item to 15k', async () => {
    const large = `line\n`.repeat(10_000);
    const files = { 'package.json': large };
    const { opts } = options(files, { maxContextChars: 5_000, maxContextItems: 100 });
    const result = await collectManifestContext(opts);
    expect(result.items).toHaveLength(1);
    expect(result.chars).toBeLessThanOrEqual(1_000);
    expect(result.items[0]?.snippet.length).toBeLessThanOrEqual(1_000);
  });

  it('bounds a single item to 15k on a line boundary', async () => {
    const files = { 'requirements.txt': `${'dep==1\n'.repeat(5_000)}` };
    const { opts } = options(files, { maxContextChars: 500_000, maxContextItems: 100 });
    const result = await collectManifestContext(opts);
    const snippet = result.items[0]?.snippet ?? '';
    expect(snippet.length).toBeLessThanOrEqual(15_000);
    expect(snippet.endsWith('\n')).toBe(false);
  });
});

describe('collectManifestContext security', () => {
  it('redacts known secrets and masks URL userinfo before truncation', async () => {
    const files = {
      'package.json': `{\n  "registry": "https://ci:s3cr3t@npm.example/pkg",\n  "token": "${SECRET}"\n}\n`,
    };
    const { opts } = options(files);
    const result = await collectManifestContext(opts);
    const snippet = result.items[0]?.snippet ?? '';
    expect(snippet).not.toContain('s3cr3t');
    expect(snippet).not.toContain(SECRET);
    expect(snippet).toContain('https://***@npm.example/pkg');
    expect(snippet).toContain('"token": "***"');
  });

  it('masks URL userinfo before the item is truncated to the reserve', async () => {
    const files = {
      'package.json': `"https://ci:s3cr3t@host/${'a'.repeat(2_000)}"\n`,
    };
    const { opts } = options(files, { maxContextChars: 5_000, maxContextItems: 100 });
    const result = await collectManifestContext(opts);
    expect(result.items[0]?.snippet).not.toContain('s3cr3t');
    expect(result.items[0]?.snippet.startsWith('"https://***@host/')).toBe(true);
  });

  it('never writes content or paths to the aggregate log', async () => {
    const files = { 'pyproject.toml': `[project]\nname = "${SECRET}"\n` };
    const { opts, logs } = options(files);
    await collectManifestContext(opts);
    expect(logs.info).toHaveLength(1);
    expect(logs.info[0]).toMatch(/^manifest context: \d+ snippets, \d+ chars$/u);
    expect(logs.info.join('\n')).not.toContain(SECRET);
    expect(logs.info.join('\n')).not.toContain('pyproject.toml');
  });

  it('emits a fixed warning without path or raw message when the scan fails', async () => {
    const workspace: WorkspaceReader = {
      readFile: () => Promise.resolve(null),
      listSourceFiles: () => Promise.resolve([]),
      listRootFiles: () => Promise.reject(new Error('boom /secret/path')),
    };
    const { opts, logs } = options({}, { workspace });
    const result = await collectManifestContext(opts);
    expect(result).toEqual({ items: [], chars: 0, candidates: 0 });
    expect(logs.warn).toEqual(['[CONTEXT_BUDGET] manifest context skipped: workspace scan failed']);
  });

  it('skips unreadable and empty manifests without failing', async () => {
    const workspace: WorkspaceReader = {
      readFile: (path: string) => (path === 'pom.xml' ? Promise.reject(new Error('io')) : Promise.resolve('   ')),
      listSourceFiles: () => Promise.resolve([]),
      listRootFiles: () => Promise.resolve(['pom.xml', 'package.json']),
    };
    const { opts } = options({}, { workspace });
    const result = await collectManifestContext(opts);
    expect(result.items).toEqual([]);
    expect(result.candidates).toBe(2);
  });
});

describe('collectManifestContext zero budget', () => {
  it('performs no I/O when maxContextChars is 0', async () => {
    const listRootFiles = vi.fn(() => Promise.resolve(['package.json']));
    const readFile = vi.fn(() => Promise.resolve('{}'));
    const workspace: WorkspaceReader = { readFile, listSourceFiles: () => Promise.resolve([]), listRootFiles };
    const result = await collectManifestContext(options({}, { workspace, maxContextChars: 0 }).opts);
    expect(result).toEqual({ items: [], chars: 0, candidates: 0 });
    expect(listRootFiles).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('performs no I/O when maxContextItems is 0', async () => {
    const listRootFiles = vi.fn(() => Promise.resolve(['package.json']));
    const readFile = vi.fn(() => Promise.resolve('{}'));
    const workspace: WorkspaceReader = { readFile, listSourceFiles: () => Promise.resolve([]), listRootFiles };
    const result = await collectManifestContext(options({}, { workspace, maxContextItems: 0 }).opts);
    expect(result).toEqual({ items: [], chars: 0, candidates: 0 });
    expect(listRootFiles).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });
});

