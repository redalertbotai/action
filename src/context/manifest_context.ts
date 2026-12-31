/**
 * Pure root-manifest collector for `relatedContext[]`.
 *
 * Discovers a deterministic, root-only set of package manifests, masks userinfo in HTTP(S) URLs,
 * applies the injected `Redactor`, truncates each item on a line boundary, and packs the result
 * inside a small character/slot reserve so manifests are never crowded out by code context.
 *
 * Zero I/O of its own: the workspace reader, exclusion matcher, redactor and logger are injected.
 * No `@actions/*`, no HTTP, no secret or content ever reaches the logs (aggregate counters only).
 */
import { isGeneratedPath, isSensitivePath } from '../domain/diff_filter';
import type { RelatedContextItem } from '../domain/models';
import {
  MAX_RELATED_CONTEXT_ITEM_CHARS,
  serializedRelatedContextChars,
} from '../domain/related_context';
import type { Redactor } from '../reporting/redact';
import { truncateOnLineBoundary } from './text_truncate';
import type { WorkspaceReader } from './workspace_reader';

/** Reserve ratio for manifest characters: `min(floor(ratio * effectiveChars), max)`. */
export const MANIFEST_RESERVE_RATIO = 0.2;
/** Absolute character ceiling for the manifest reserve. */
export const MANIFEST_RESERVE_MAX_CHARS = 20_000;
/** Reserve ratio for manifest slots: `max(1, floor(ratio * effectiveItems))`. */
export const MANIFEST_ITEM_RESERVE_RATIO = 0.2;

/** Exact root-level manifest names collected before applying blocklists/exclusions. */
export const MANIFEST_CANDIDATE_NAMES: readonly string[] = [
  'pyproject.toml',
  'Pipfile',
  'setup.py',
  'package.json',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'composer.json',
  'go.mod',
];

/** Matches the `requirements*.txt` family (case-insensitive) at the repository root. */
const REQUIREMENTS_PATTERN = /^requirements[^/]*\.txt$/i;

/** Fallback candidates for readers without `listRootFiles` (no `requirements*.txt` wildcard). */
export const MANIFEST_FALLBACK_NAMES: readonly string[] = [
  ...MANIFEST_CANDIDATE_NAMES,
  'requirements.txt',
];

/** Fixed, path-free warning emitted when the root scan fails. */
const SCAN_FAILED_WARNING = '[CONTEXT_BUDGET] manifest context skipped: workspace scan failed';

/** Minimal aggregate-only logger contract. */
export interface ManifestLogger {
  info(message: string): void;
  warn?(message: string): void;
}

/** Options for one manifest collection run. */
export interface ManifestContextOptions {
  /** Read-only workspace access. */
  readonly workspace: WorkspaceReader;
  /** `exclude-paths` plus `.redalertignore` matcher. */
  readonly excludeMatcher: (path: string) => boolean;
  /** Redactor applied after URL userinfo masking and before truncation. */
  readonly redactor: Redactor;
  /** Effective related-context character budget (`max-context-chars` after clamps). */
  readonly maxContextChars: number;
  /** Effective related-context item ceiling (`max-context-items` after clamps). */
  readonly maxContextItems: number;
  /** Optional logger; only aggregate counters are emitted. */
  readonly logger?: ManifestLogger;
}

/** Result of one manifest collection run. */
export interface ManifestContextResult {
  /** Accepted manifest snippets (`relation: 'manifest'`). */
  readonly items: readonly RelatedContextItem[];
  /** Exact serialized wire size of `items` (`0` when empty). */
  readonly chars: number;
  /** Number of root manifest candidates found before packing. */
  readonly candidates: number;
}

/**
 * Masks userinfo in HTTP(S) URLs (`https://user:pass@host` or `https://token@host` becomes
 * `https://***@host`). Leaves SSH remotes (`git@host:org/repo`), scoped registry paths
 * (`https://host/@scope/pkg`) and query strings (`https://host?email=a@b`) untouched.
 */
export function maskManifestUrlUserInfo(text: string): string {
  return text.replace(/(https?:\/\/)[^/\s?#]+@/gi, '$1***@');
}

function isRequirementsName(name: string): boolean {
  return REQUIREMENTS_PATTERN.test(name);
}

function isManifestName(name: string): boolean {
  return MANIFEST_CANDIDATE_NAMES.includes(name) || isRequirementsName(name);
}

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Lists root-level manifest candidates. Uses `listRootFiles()` when available; otherwise probes the
 * exact `MANIFEST_FALLBACK_NAMES` via `readFile` (and returns the content alongside the path).
 * Returns `null` when listing failed, so the caller can emit the fixed scan warning.
 */
async function discoverCandidates(
  options: ManifestContextOptions,
): Promise<readonly { path: string; content?: string }[] | null> {
  const { workspace } = options;

  if (workspace.listRootFiles !== undefined) {
    let names: readonly string[];
    try {
      names = await workspace.listRootFiles();
    } catch {
      return null;
    }
    return names
      .filter((name) => isManifestName(name))
      .map((name) => ({ path: name }));
  }

  const found: { path: string; content?: string }[] = [];
  for (const name of MANIFEST_FALLBACK_NAMES) {
    try {
      const content = await workspace.readFile(name);
      if (content !== null) {
        found.push({ path: name, content });
      }
    } catch {
      // Try the next fallback name when the reader fails.
    }
  }
  return found;
}

async function readCandidate(
  workspace: WorkspaceReader,
  path: string,
  preloaded: string | undefined,
): Promise<string | null> {
  if (preloaded !== undefined) {
    return preloaded;
  }
  try {
    return await workspace.readFile(path);
  } catch {
    return null;
  }
}

/**
 * Finds the longest prefix of `content` (cut on a line boundary) that still fits the wire budget
 * when appended to `packed`. Returns the empty string when nothing fits.
 */
function fitContent(
  packed: readonly RelatedContextItem[],
  file: string,
  content: string,
  reserveChars: number,
): string {
  const build = (size: number): RelatedContextItem => ({
    file,
    startLine: 0,
    endLine: 0,
    symbol: '',
    relation: 'manifest',
    snippet: truncateOnLineBoundary(content, size),
  });
  const fits = (size: number): boolean =>
    serializedRelatedContextChars([...packed, build(size)]) <= reserveChars;

  let low = 0;
  let high = content.length;
  let best = '';
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (fits(mid)) {
      best = build(mid).snippet;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/**
 * Collects root manifests into internal related-context items within the reserved character and
 * slot budget. Returns an empty result (with `chars: 0`) when the context is disabled, the scan
 * fails, or nothing fits; never throws on a per-file read failure.
 */
export async function collectManifestContext(
  options: ManifestContextOptions,
): Promise<ManifestContextResult> {
  const empty: ManifestContextResult = { items: [], chars: 0, candidates: 0 };
  const { maxContextChars, maxContextItems } = options;
  if (maxContextChars <= 0 || maxContextItems <= 0) {
    return empty;
  }

  const discovered = await discoverCandidates(options);
  if (discovered === null) {
    options.logger?.warn?.(SCAN_FAILED_WARNING);
    return empty;
  }

  const candidates = discovered
    .filter(({ path }) =>
      !isSensitivePath(path)
      && !isGeneratedPath(path)
      && !options.excludeMatcher(path))
    .sort((a, b) => comparePaths(a.path, b.path));
  if (candidates.length === 0) {
    return empty;
  }

  const reserveChars = Math.min(
    Math.floor(maxContextChars * MANIFEST_RESERVE_RATIO),
    MANIFEST_RESERVE_MAX_CHARS,
  );
  const slotCap = Math.min(
    candidates.length,
    Math.max(1, Math.floor(maxContextItems * MANIFEST_ITEM_RESERVE_RATIO)),
  );

  const packed: RelatedContextItem[] = [];
  for (const candidate of candidates) {
    if (packed.length >= slotCap) {
      break;
    }

    const raw = await readCandidate(options.workspace, candidate.path, candidate.content);
    if (raw === null) {
      continue;
    }
    const redacted = options.redactor.redact(maskManifestUrlUserInfo(raw));
    const bounded = truncateOnLineBoundary(redacted, MAX_RELATED_CONTEXT_ITEM_CHARS);
    if (bounded.trim().length === 0) {
      continue;
    }

    const item: RelatedContextItem = {
      file: candidate.path,
      startLine: 0,
      endLine: 0,
      symbol: '',
      relation: 'manifest',
      snippet: bounded,
    };
    if (serializedRelatedContextChars([...packed, item]) <= reserveChars) {
      packed.push(item);
      continue;
    }

    const fitted = fitContent(packed, candidate.path, bounded, reserveChars);
    if (fitted.trim().length === 0) {
      continue;
    }
    packed.push({
      file: candidate.path,
      startLine: 0,
      endLine: 0,
      symbol: '',
      relation: 'manifest',
      snippet: fitted,
    });
  }

  const chars = serializedRelatedContextChars(packed);
  if (packed.length > 0) {
    options.logger?.info(`manifest context: ${String(packed.length)} snippets, ${String(chars)} chars`);
  }
  return { items: packed, chars, candidates: candidates.length };
}
