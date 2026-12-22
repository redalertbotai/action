/**
 * Pure unified-diff parser and filter. Zero I/O: no `@actions/*`, no `picomatch`, no HTTP.
 * Glob matching is injected by the caller as a `PathPredicate` (see `src/diff_glob.ts`).
 */
import type { DiffFile, DiffFileTier, FilterOptions, FilterResult, Hunk } from './models';
import { pathPriorityRank } from './path_priority';

/** Injected predicate that reports whether a path matches `excludePaths` / `.redalertignore` globs. */
export type GlobPredicate = (path: string) => boolean;

const DIFF_HEADER = /^diff --git a\/(.+) b\/(.+)$/;
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const SENSITIVE_SUFFIXES = ['.pem', '.key', '.p12', '.pfx', '.credentials'];
const SENSITIVE_PREFIXES = ['.env', 'id_rsa', 'id_ed25519'];

const GENERATED_BASENAMES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'poetry.lock',
  'pipfile.lock',
  'cargo.lock',
  'go.sum',
  'composer.lock',
  'gemfile.lock',
]);
const GENERATED_SUFFIXES = ['.min.js', '.min.css', '.map'];
/** Directory names whose contents are generated or vendored (skipped by the workspace walker). */
export const GENERATED_DIRECTORIES: ReadonlySet<string> = new Set(['dist', 'build', 'vendor', 'node_modules']);

/** Source-code file extensions eligible for call-graph context. */
export const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.java', '.kt', '.go', '.rs', '.rb',
  '.php', '.cs', '.c', '.h', '.cc', '.cpp', '.hpp', '.swift', '.scala', '.sh',
]);
const CONFIG_EXTENSIONS = new Set([
  '.json', '.yml', '.yaml', '.toml', '.ini', '.xml', '.properties', '.gradle', '.cfg', '.conf',
]);
const DOCS_EXTENSIONS = new Set(['.md', '.rst', '.txt', '.adoc']);
const CONFIG_BASENAMES = new Set(['dockerfile', 'makefile', '.gitignore', '.npmrc', '.editorconfig']);

function stripCarriageReturn(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

function basenameOf(path: string): string {
  const index = path.lastIndexOf('/');
  return index === -1 ? path : path.slice(index + 1);
}

function extensionOf(basename: string): string {
  const index = basename.lastIndexOf('.');
  return index > 0 ? basename.slice(index) : '';
}

/** Returns `true` for files that must never leave the runner (unconditional blocklist). */
export function isSensitivePath(path: string): boolean {
  const base = basenameOf(path).toLowerCase();
  return SENSITIVE_SUFFIXES.some((suffix) => base.endsWith(suffix))
    || SENSITIVE_PREFIXES.some((prefix) => base.startsWith(prefix));
}

/** Returns `true` for lockfiles and generated artifacts (by basename or by directory segment). */
export function isGeneratedPath(path: string): boolean {
  const base = basenameOf(path).toLowerCase();
  if (GENERATED_BASENAMES.has(base) || GENERATED_SUFFIXES.some((suffix) => base.endsWith(suffix))) {
    return true;
  }
  const segments = path.toLowerCase().split('/').slice(0, -1);
  return segments.some((segment) => GENERATED_DIRECTORIES.has(segment));
}

/** Classifies a path into a truncation tier: `source > config > test > docs > fixture > other`. */
export function classifyTier(path: string): DiffFileTier {
  const lower = path.toLowerCase();
  const segments = lower.split('/');
  const base = segments[segments.length - 1] ?? lower;
  const ext = extensionOf(base);

  if (segments.some((s) => s === 'fixtures' || s === '__fixtures__' || s === 'testdata' || s === '__snapshots__')) {
    return 'fixture';
  }
  if (
    segments.some((s) => s === 'test' || s === 'tests' || s === '__tests__' || s === 'spec' || s === 'specs')
    || /\.(test|spec)\.[a-z0-9]+$/.test(base)
    || /_test\.[a-z0-9]+$/.test(base)
  ) {
    return 'test';
  }
  if (segments[0] === 'docs' || DOCS_EXTENSIONS.has(ext)) {
    return 'docs';
  }
  if (CONFIG_EXTENSIONS.has(ext) || CONFIG_BASENAMES.has(base)) {
    return 'config';
  }
  if (SOURCE_EXTENSIONS.has(ext)) {
    return 'source';
  }
  return 'other';
}

interface HeaderInfo {
  isNew: boolean;
  isDeleted: boolean;
  isBinary: boolean;
  renameFrom?: string;
  renameTo?: string;
}

function parseHeaderLines(lines: readonly string[]): HeaderInfo {
  const info: HeaderInfo = { isNew: false, isDeleted: false, isBinary: false };
  for (const raw of lines) {
    const line = stripCarriageReturn(raw);
    if (line.startsWith('new file mode')) {
      info.isNew = true;
    } else if (line.startsWith('deleted file mode')) {
      info.isDeleted = true;
    } else if (line.startsWith('rename from ')) {
      info.renameFrom = line.slice('rename from '.length);
    } else if (line.startsWith('rename to ')) {
      info.renameTo = line.slice('rename to '.length);
    } else if ((line.startsWith('Binary files ') && line.endsWith(' differ')) || line.startsWith('GIT binary patch')) {
      info.isBinary = true;
    }
  }
  return info;
}

/** Parses the hunks of one file and returns them together with the exact set of valid new-file lines. */
function parseHunks(lines: readonly string[], start: number): { hunks: Hunk[]; validNewLines: Set<number> } {
  const hunks: Hunk[] = [];
  const validNewLines = new Set<number>();
  let index = start;

  while (index < lines.length) {
    const match = HUNK_HEADER.exec(stripCarriageReturn(lines[index] ?? ''));
    if (!match) {
      index += 1;
      continue;
    }
    const hunkStart = index;
    index += 1;
    let newLine = Number(match[3]);

    while (index < lines.length && !HUNK_HEADER.test(stripCarriageReturn(lines[index] ?? ''))) {
      const marker = (lines[index] ?? '').charAt(0);
      if (marker === '+') {
        validNewLines.add(newLine);
        newLine += 1;
      } else if (marker === '-' || marker === '\\') {
        // Removed lines and "\ No newline at end of file" markers do not exist in the new file.
      } else {
        // Context lines (' ') and blank lines inside a hunk both exist in the new file.
        validNewLines.add(newLine);
        newLine += 1;
      }
      index += 1;
    }

    hunks.push({
      oldStart: Number(match[1]),
      oldCount: match[2] === undefined ? 1 : Number(match[2]),
      newStart: Number(match[3]),
      newCount: match[4] === undefined ? 1 : Number(match[4]),
      body: lines.slice(hunkStart, index).join('\n'),
    });
  }

  return { hunks, validNewLines };
}

function buildDiffFile(blockLines: readonly string[]): DiffFile {
  const headerLine = stripCarriageReturn(blockLines[0] ?? '');
  const headerMatch = DIFF_HEADER.exec(headerLine);
  const headerNewPath = headerMatch?.[2] ?? '';

  const firstHunk = blockLines.findIndex((line) => HUNK_HEADER.test(stripCarriageReturn(line)));
  const headerEnd = firstHunk === -1 ? blockLines.length : firstHunk;
  const info = parseHeaderLines(blockLines.slice(0, headerEnd));
  const { hunks, validNewLines } = parseHunks(blockLines, headerEnd);

  const rawText = `${blockLines.join('\n')}\n`;
  const isRenamed = info.renameFrom !== undefined && info.renameTo !== undefined;
  const path = info.renameTo ?? headerNewPath;
  const isBinary = info.isBinary || rawText.includes('\u0000');

  return {
    path,
    ...(isRenamed && info.renameFrom !== undefined ? { oldPath: info.renameFrom } : {}),
    isBinary,
    isNew: info.isNew,
    isDeleted: info.isDeleted,
    isRenamed,
    hunks,
    validNewLines,
    tier: classifyTier(path),
    rawText,
  };
}

/**
 * Parses a raw unified diff (`git diff` output) into per-file entries.
 * Each entry carries its hunks, the exact set of valid new-file lines and its raw text.
 * Pure function: no I/O. Empty input yields an empty list.
 */
export function parseUnifiedDiff(raw: string): readonly DiffFile[] {
  const blocks: string[][] = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith('diff --git ')) {
      blocks.push([line]);
    } else if (blocks.length > 0) {
      blocks[blocks.length - 1]?.push(line);
    }
  }

  return blocks.map((block) => {
    // Drop trailing blank separators produced by the final newline(s) of the diff.
    while (block.length > 1 && block[block.length - 1] === '') {
      block.pop();
    }
    return buildDiffFile(block);
  });
}

/**
 * Applies deterministic exclusions and the priority-based budget to already parsed files.
 * Order: binary -> sensitive blocklist (unconditional) -> lockfiles/generated -> user globs.
 * Budget: files are ordered by deterministic path priority (production > config > tests/fixtures >
 * docs/metadata), preserving their relative order within each band, and admitted while their whole
 * raw text fits in `maxDiffChars`; an oversized file is dropped entirely, never cut.
 */
export function filterDiff(
  files: readonly DiffFile[],
  opts: FilterOptions,
  matchesGlob: GlobPredicate,
): FilterResult {
  const excludedFiles: string[] = [];
  const candidates: DiffFile[] = [];

  for (const file of files) {
    const paths = file.oldPath !== undefined ? [file.path, file.oldPath] : [file.path];
    const excluded = file.isBinary
      || paths.some((p) => isSensitivePath(p))
      || paths.some((p) => isGeneratedPath(p))
      || paths.some((p) => matchesGlob(p));
    if (excluded) {
      excludedFiles.push(file.path);
    } else {
      candidates.push(file);
    }
  }

  const byPriority = candidates
    .map((file, index) => ({ file, index }))
    .sort(
      (a, b) =>
        pathPriorityRank(a.file.path) - pathPriorityRank(b.file.path) || a.index - b.index,
    );

  const admitted = new Set<number>();
  const truncatedFiles: string[] = [];
  let total = 0;
  for (const { file, index } of byPriority) {
    if (total + file.rawText.length <= opts.maxDiffChars) {
      total += file.rawText.length;
      admitted.add(index);
    } else {
      truncatedFiles.push(file.path);
    }
  }

  const keptFiles = byPriority
    .filter(({ index }) => admitted.has(index))
    .map(({ file }) => file);
  const filteredDiff = keptFiles.map((file) => file.rawText).join('');

  return {
    filteredDiff,
    files: keptFiles,
    truncatedFiles,
    excludedFiles,
    totalChars: filteredDiff.length,
  };
}

/** Convenience entry point: parses the raw diff and filters it. Pure. */
export function collectAndFilter(raw: string, opts: FilterOptions, matchesGlob: GlobPredicate): FilterResult {
  return filterDiff(parseUnifiedDiff(raw), opts, matchesGlob);
}
