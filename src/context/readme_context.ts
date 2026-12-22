/**
 * Optional root README.md context collection. Runs after code slicing, only when a free snippet
 * slot and a useful character budget remain. The content is redacted, stripped of hidden HTML
 * comments and top badge lines, then bounded to a safe size.
 */
import { isSensitivePath } from '../domain/diff_filter';
import type { RelatedContextItem } from '../domain/models';
import type { Redactor } from '../reporting/redact';
import type { WorkspaceReader } from './workspace_reader';

/** Maximum characters contributed by the README snippet. */
export const README_CONTEXT_MAX_CHARS = 3_500;

/** Minimum remaining context budget required before attempting to include the README. */
export const README_MIN_REMAINING_CHARS = 500;

/** Canonical path emitted in the analysis request. */
const README_PATH = 'README.md';

/** Fallback candidates for custom readers that do not implement `listRootFiles`. */
const README_CANDIDATES: readonly string[] = [
  'README.md',
  'readme.md',
  'Readme.md',
  'ReadMe.md',
  'README.MD',
  'readme.MD',
];

const HTML_COMMENT_PATTERN = /<!--[\s\S]*?-->/g;
const MARKDOWN_BADGE_PATTERN = /^\[!\[/;
const HTML_IMAGE_LINE_PATTERN = /^<img\b[^>]*\/?>$/i;
const HTML_LINKED_IMAGE_LINE_PATTERN = /^<a\b[^>]*>\s*<img\b[^>]*\/?>\s*<\/a>$/i;
const HEADING_PATTERN = /^#{1,6}\s+/;

function isBadgeLine(trimmed: string): boolean {
  return MARKDOWN_BADGE_PATTERN.test(trimmed)
    || HTML_IMAGE_LINE_PATTERN.test(trimmed)
    || HTML_LINKED_IMAGE_LINE_PATTERN.test(trimmed);
}

/**
 * Removes HTML comments (hidden prompt-injection vector), strips standalone badge/image lines
 * from the leading README block (allowing a leading heading), and collapses excessive blank lines.
 */
export function sanitizeReadme(raw: string): string {
  const withoutComments = raw.replace(HTML_COMMENT_PATTERN, '');
  const kept: string[] = [];
  let inLeadingBlock = true;
  for (const line of withoutComments.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (inLeadingBlock) {
      if (trimmed.length === 0) {
        kept.push(line);
        continue;
      }
      if (HEADING_PATTERN.test(trimmed)) {
        kept.push(line);
        continue;
      }
      if (isBadgeLine(trimmed)) {
        continue;
      }
      inLeadingBlock = false;
    }
    kept.push(line);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Bounds text to `maxChars`, preferring the last newline inside the window so the cut happens on
 * a clean line boundary. Returns an empty string when no characters are allowed.
 */
export function truncateReadme(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return '';
  }
  if (text.length <= maxChars) {
    return text;
  }
  const sliced = text.slice(0, maxChars);
  const lastNewline = sliced.lastIndexOf('\n');
  if (lastNewline >= Math.floor(maxChars / 2)) {
    return sliced.slice(0, lastNewline).trimEnd();
  }
  return sliced.trimEnd();
}

/** Inputs for README collection. */
export interface ReadmeContextOptions {
  /** `include-readme` input. */
  readonly includeReadme: boolean;
  /** Read-only workspace access. */
  readonly workspace: WorkspaceReader;
  /** `exclude-paths` plus `.redalertignore` matcher. */
  readonly excludeMatcher: (path: string) => boolean;
  /** Applied before sanitization and truncation. */
  readonly redactor: Redactor;
  /** Effective related-context item ceiling (`max-context-items` clamped by the server). */
  readonly maxContextItems: number;
  /** Effective related-context character ceiling (`max-context-chars` clamped by the server). */
  readonly maxContextChars: number;
  /** Optional combined cap (`max-total-chars`). */
  readonly maxTotalChars?: number;
  /** Characters already used by the filtered diff, for the combined cap. */
  readonly filteredDiffChars: number;
  /** Snippets already accepted by the code slicer. */
  readonly existingItems: readonly RelatedContextItem[];
  /** Serialized size of `existingItems` (`SliceResult.chars`). */
  readonly existingChars: number;
  /** Paths already included as changed files in the diff (kept or truncated). */
  readonly changedPaths: readonly string[];
}

async function findReadme(
  workspace: WorkspaceReader,
): Promise<{ path: string; content?: string } | null> {
  if (workspace.listRootFiles !== undefined) {
    let files: readonly string[];
    try {
      files = await workspace.listRootFiles();
    } catch {
      files = [];
    }
    const match = files.find((name) => name.toLowerCase() === README_PATH.toLowerCase());
    return match !== undefined ? { path: match } : null;
  }

  for (const candidate of README_CANDIDATES) {
    try {
      const content = await workspace.readFile(candidate);
      if (content !== null) {
        return { path: candidate, content };
      }
    } catch {
      // Try the next candidate when the reader fails.
    }
  }
  return null;
}

/**
 * Appends the root README as the last related-context item when enabled, unblocked, inside the
 * item and character budgets, and not already present as a changed or related path.
 * Returns `null` when any condition is not met.
 */
export async function collectReadmeContext(
  options: ReadmeContextOptions,
): Promise<RelatedContextItem | null> {
  if (!options.includeReadme) {
    return null;
  }
  if (options.maxContextItems <= 0 || options.maxContextChars <= 0) {
    return null;
  }
  if (options.existingItems.length >= options.maxContextItems) {
    return null;
  }

  const contextBudget =
    options.maxTotalChars === undefined
      ? options.maxContextChars
      : Math.min(
          options.maxContextChars,
          Math.max(0, options.maxTotalChars - options.filteredDiffChars),
        );
  const remaining = contextBudget - options.existingChars;
  if (remaining < README_MIN_REMAINING_CHARS) {
    return null;
  }

  const found = await findReadme(options.workspace);
  if (found === null) {
    return null;
  }
  const lowerPath = found.path.toLowerCase();
  if (isSensitivePath(found.path)) {
    return null;
  }
  if (
    options.excludeMatcher(found.path)
    || options.excludeMatcher(README_PATH)
    || options.excludeMatcher(README_PATH.toLowerCase())
  ) {
    return null;
  }
  if (options.changedPaths.some((path) => path.toLowerCase() === lowerPath)) {
    return null;
  }
  if (options.existingItems.some((item) => item.file.toLowerCase() === lowerPath)) {
    return null;
  }

  let raw: string | null | undefined = found.content;
  if (raw === undefined) {
    try {
      raw = await options.workspace.readFile(found.path);
    } catch {
      raw = null;
    }
  }
  if (raw === null || raw === undefined) {
    return null;
  }

  const sanitized = sanitizeReadme(options.redactor.redact(raw));
  if (sanitized.trim().length === 0) {
    return null;
  }
  const content = truncateReadme(
    sanitized,
    Math.min(README_CONTEXT_MAX_CHARS, remaining),
  );
  if (content.trim().length === 0) {
    return null;
  }

  return {
    file: README_PATH,
    startLine: 0,
    endLine: 0,
    symbol: '',
    relation: 'readme',
    snippet: content,
  };
}
