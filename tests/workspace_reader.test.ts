import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FsWorkspaceReader,
  InMemoryWorkspaceReader,
  MAX_CONTEXT_FILE_BYTES,
  MAX_SOURCE_FILES,
} from '../src/context/workspace_reader';

describe('InMemoryWorkspaceReader', () => {
  it('reads known files and returns null for missing ones', async () => {
    const reader = new InMemoryWorkspaceReader({ 'src/a.ts': 'export const a = 1;' });
    await expect(reader.readFile('src/a.ts')).resolves.toBe('export const a = 1;');
    await expect(reader.readFile('src/missing.ts')).resolves.toBeNull();
  });

  it('lists only eligible source files in sorted order', async () => {
    const reader = new InMemoryWorkspaceReader({
      'src/b.ts': '',
      'src/a.ts': '',
      'README.md': '',
      'config/.env': 'SECRET=1',
      'keys/server.pem': '',
      'dist/bundle.js': '',
      'node_modules/x/index.js': '',
    });
    await expect(reader.listSourceFiles()).resolves.toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('rejects path traversal and absolute paths', async () => {
    const reader = new InMemoryWorkspaceReader({ 'secret.ts': 'x' });
    await expect(reader.readFile('../../etc/passwd')).resolves.toBeNull();
    await expect(reader.readFile('/etc/passwd')).resolves.toBeNull();
    await expect(reader.readFile('')).resolves.toBeNull();
  });

  it('refuses to read sensitive files even when present', async () => {
    const reader = new InMemoryWorkspaceReader({ '.env': 'A=1', 'id_rsa': 'key' });
    await expect(reader.readFile('.env')).resolves.toBeNull();
    await expect(reader.readFile('id_rsa')).resolves.toBeNull();
  });

  it('returns null for content above the 256 KB limit', async () => {
    const reader = new InMemoryWorkspaceReader({
      'big.ts': 'a'.repeat(MAX_CONTEXT_FILE_BYTES + 1),
      'ok.ts': 'a'.repeat(MAX_CONTEXT_FILE_BYTES),
    });
    await expect(reader.readFile('big.ts')).resolves.toBeNull();
    await expect(reader.readFile('ok.ts')).resolves.toHaveLength(MAX_CONTEXT_FILE_BYTES);
  });
});

describe('FsWorkspaceReader', () => {
  let root: string;
  let outside: string;

  beforeEach(async () => {
    const base = await mkdtemp(join(tmpdir(), 'rca-workspace-'));
    root = join(base, 'repo');
    outside = join(base, 'outside');
    await mkdir(root);
    await mkdir(outside);
    await writeFile(join(outside, 'passwd.ts'), 'secret outside root');
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src', 'b.ts'), 'export const b = 2;');
    await writeFile(join(root, 'src', 'a.ts'), 'export const a = 1;');
    await writeFile(join(root, 'src', 'notes.md'), '# notes');
    await writeFile(join(root, '.env'), 'TOKEN=abc');
    await writeFile(join(root, 'server.pem'), 'pem');
    await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(root, 'node_modules', 'pkg', 'index.js'), 'x');
    await mkdir(join(root, 'dist'));
    await writeFile(join(root, 'dist', 'index.js'), 'bundle');
    await writeFile(join(root, 'big.ts'), 'a'.repeat(MAX_CONTEXT_FILE_BYTES + 1));
  });

  afterEach(async () => {
    await rm(join(root, '..'), { recursive: true, force: true });
  });

  it('reads a regular file under the root', async () => {
    const reader = new FsWorkspaceReader(root);
    await expect(reader.readFile('src/a.ts')).resolves.toBe('export const a = 1;');
  });

  it('rejects path traversal that escapes the root', async () => {
    const reader = new FsWorkspaceReader(root);
    await expect(reader.readFile('../../etc/passwd')).resolves.toBeNull();
    await expect(reader.readFile('../outside/passwd.ts')).resolves.toBeNull();
    await expect(reader.readFile('src/../../outside/passwd.ts')).resolves.toBeNull();
  });

  it('rejects absolute paths', async () => {
    const reader = new FsWorkspaceReader(root);
    await expect(reader.readFile(join(outside, 'passwd.ts'))).resolves.toBeNull();
  });

  it('returns null for files above 256 KB', async () => {
    const reader = new FsWorkspaceReader(root);
    await expect(reader.readFile('big.ts')).resolves.toBeNull();
  });

  it('returns null for missing files and for directories', async () => {
    const reader = new FsWorkspaceReader(root);
    await expect(reader.readFile('nope.ts')).resolves.toBeNull();
    await expect(reader.readFile('src')).resolves.toBeNull();
  });

  it('refuses sensitive files', async () => {
    const reader = new FsWorkspaceReader(root);
    await expect(reader.readFile('.env')).resolves.toBeNull();
    await expect(reader.readFile('server.pem')).resolves.toBeNull();
  });

  it('does not follow symlinks that point outside the root', async () => {
    await symlink(join(outside, 'passwd.ts'), join(root, 'link.ts'));
    const reader = new FsWorkspaceReader(root);
    await expect(reader.readFile('link.ts')).resolves.toBeNull();
    await expect(reader.listSourceFiles()).resolves.not.toContain('link.ts');
  });

  it('lists eligible source files deterministically, skipping sensitive and generated paths', async () => {
    const reader = new FsWorkspaceReader(root);
    const first = await reader.listSourceFiles();
    const second = await reader.listSourceFiles();
    expect(first).toEqual(['big.ts', 'src/a.ts', 'src/b.ts']);
    expect(second).toEqual(first);
  });

  it('caps the listing at MAX_SOURCE_FILES entries', async () => {
    const many = await mkdtemp(join(tmpdir(), 'rca-many-'));
    try {
      const count = MAX_SOURCE_FILES + 5;
      await Promise.all(
        Array.from({ length: count }, (_, i) => writeFile(join(many, `f${String(i).padStart(4, '0')}.ts`), '')),
      );
      const listed = await new FsWorkspaceReader(many).listSourceFiles();
      expect(listed).toHaveLength(MAX_SOURCE_FILES);
      expect(listed[0]).toBe('f0000.ts');
    } finally {
      await rm(many, { recursive: true, force: true });
    }
  });
});
