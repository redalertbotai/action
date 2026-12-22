/**
 * Workspace file access for the call-graph slicer.
 * `FsWorkspaceReader` is the only module in this phase that touches the real disk; tests use
 * `InMemoryWorkspaceReader`. Both apply the same path, size and blocklist rules.
 */
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import {
  GENERATED_DIRECTORIES,
  SOURCE_EXTENSIONS,
  isGeneratedPath,
  isSensitivePath,
} from '../domain/diff_filter';

/** Files larger than this are never read into context (returns `null`). */
export const MAX_CONTEXT_FILE_BYTES = 256 * 1024;

/** Upper bound on eligible source files returned by `listSourceFiles()`. */
export const MAX_SOURCE_FILES = 2_000;

/** Directory names never descended into during the walk (VCS metadata). */
const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set(['.git']);

/** Read-only view of the repository workspace used by the slicer. */
export interface WorkspaceReader {
  /** Reads a file relative to the workspace root; `null` if missing, unreadable, oversized, blocked or outside the root. */
  readFile(relativePath: string): Promise<string | null>;
  /** Lists eligible source paths (sorted, capped at `MAX_SOURCE_FILES`, sensitive/generated paths excluded). */
  listSourceFiles(): Promise<readonly string[]>;
  /** Lists root-level file names (sorted). Optional for backward compatibility with custom readers. */
  listRootFiles?(): Promise<readonly string[]>;
}

/** Returns `true` when a relative path has an eligible source extension and is neither sensitive nor generated. */
function isEligibleSourcePath(path: string): boolean {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) {
    return false;
  }
  const extension = base.slice(dot).toLowerCase();
  if (!SOURCE_EXTENSIONS.has(extension)) {
    return false;
  }
  return !isSensitivePath(path) && !isGeneratedPath(path);
}

/**
 * Normalizes a workspace-relative path to POSIX form. Returns `null` when the path is empty,
 * absolute, or escapes the root through `..` segments (path traversal).
 */
function normalizeRelativePath(relativePath: string): string | null {
  if (relativePath.length === 0 || isAbsolute(relativePath) || relativePath.includes('\u0000')) {
    return null;
  }
  const normalized = posix.normalize(relativePath.replace(/\\/g, '/'));
  if (normalized === '..' || normalized.startsWith('../') || normalized === '.' || normalized.startsWith('/')) {
    return null;
  }
  return normalized;
}

function sortAndCap(paths: readonly string[]): readonly string[] {
  return [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, MAX_SOURCE_FILES);
}

/**
 * Reads the real workspace under `root`. Symlinks are never followed during the walk, and
 * `readFile` resolves the real path so a symlink cannot point outside the root.
 */
export class FsWorkspaceReader implements WorkspaceReader {
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  async readFile(relativePath: string): Promise<string | null> {
    const normalized = normalizeRelativePath(relativePath);
    if (normalized === null || isSensitivePath(normalized)) {
      return null;
    }
    try {
      const absolute = resolve(this.root, normalized);
      if (!this.isInsideRoot(absolute)) {
        return null;
      }
      const realRoot = await realpath(this.root);
      const realTarget = await realpath(absolute);
      if (!this.isInside(realRoot, realTarget)) {
        return null;
      }
      const info = await stat(realTarget);
      if (!info.isFile() || info.size > MAX_CONTEXT_FILE_BYTES) {
        return null;
      }
      return await readFile(realTarget, 'utf8');
    } catch {
      return null;
    }
  }

  async listSourceFiles(): Promise<readonly string[]> {
    const collected: string[] = [];
    await this.walk('', collected);
    return sortAndCap(collected);
  }

  async listRootFiles(): Promise<readonly string[]> {
    try {
      const entries = await readdir(this.root, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile() && !entry.isSymbolicLink())
        .map((entry) => entry.name)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    } catch {
      return [];
    }
  }

  private async walk(relativeDir: string, collected: string[]): Promise<void> {
    const absoluteDir = relativeDir === '' ? this.root : join(this.root, relativeDir);
    let entries;
    try {
      entries = await readdir(absoluteDir, { withFileTypes: true });
    } catch {
      return;
    }
    const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of sorted) {
      const relativePath = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name) || GENERATED_DIRECTORIES.has(entry.name.toLowerCase())) {
          continue;
        }
        await this.walk(relativePath, collected);
      } else if (entry.isFile() && isEligibleSourcePath(relativePath)) {
        collected.push(relativePath);
      }
    }
  }

  private isInsideRoot(absolute: string): boolean {
    return this.isInside(this.root, absolute);
  }

  private isInside(base: string, target: string): boolean {
    const rel = relative(base, target);
    return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
  }
}

/** Offline reader backed by a map of relative path to file content. Used by tests. */
export class InMemoryWorkspaceReader implements WorkspaceReader {
  private readonly files: ReadonlyMap<string, string>;

  constructor(files: Readonly<Record<string, string>>) {
    this.files = new Map(Object.entries(files));
  }

  readFile(relativePath: string): Promise<string | null> {
    const normalized = normalizeRelativePath(relativePath);
    if (normalized === null || isSensitivePath(normalized)) {
      return Promise.resolve(null);
    }
    const content = this.files.get(normalized);
    if (content === undefined || Buffer.byteLength(content, 'utf8') > MAX_CONTEXT_FILE_BYTES) {
      return Promise.resolve(null);
    }
    return Promise.resolve(content);
  }

  listSourceFiles(): Promise<readonly string[]> {
    const eligible = [...this.files.keys()].filter((path) => isEligibleSourcePath(path));
    return Promise.resolve(sortAndCap(eligible));
  }

  listRootFiles(): Promise<readonly string[]> {
    const rootFiles = [...this.files.keys()]
      .filter((path) => !path.includes('/'))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return Promise.resolve(rootFiles);
  }
}
