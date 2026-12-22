/**
 * Call-graph slicer: builds `relatedContext[]` from the symbols touched by the diff.
 * Orchestrates pure extraction over injected I/O (`WorkspaceReader`). No HTTP, no `@actions/*`,
 * no `picomatch`: the exclusion matcher and redactor are injected by the caller.
 */
import { isSensitivePath } from '../domain/diff_filter';
import type { ContextRelation, DiffFile, RelatedContextItem } from '../domain/models';
import type { Redactor } from '../reporting/redact';
import { extractSymbols } from './symbol_extractor';
import type { WorkspaceReader } from './workspace_reader';

/** Number of source lines captured from a definition, starting at its declaration line. */
const DEFINITION_WINDOW_LINES = 35;
/** Lines captured on each side of a call site. */
const CALLER_RADIUS_LINES = 10;
/** Maximum number of caller snippets kept per symbol. */
const MAX_CALLERS_PER_SYMBOL = 2;

/** Sort rank of each relation: definitions are packed before callers. */
const RELATION_ORDER: Readonly<Record<ContextRelation, number>> = { definition: 0, caller: 1, readme: 2 };

/** Test sources are packed after production sources. */
const TEST_PATH_PATTERN = /(^|\/)tests\/|\.test\.|_test\./;

/** Options for one slicing run. */
export interface SliceOptions {
  /** Files parsed from the diff (the ones included in `filteredDiff`). */
  readonly files: readonly DiffFile[];
  /** Length of the `filteredDiff` string sent alongside the context. */
  readonly filteredDiffChars: number;
  /** Context budget in characters (`max-context-chars`). */
  readonly maxContextChars: number;
  /** Maximum number of snippets kept. Mirrors the API hard cap (`max-context-items`). */
  readonly maxContextItems: number;
  /** Optional combined cap (`max-total-chars`); when absent only `maxContextChars` applies. */
  readonly maxTotalChars?: number;
  /** Read-only workspace access. The only I/O channel of the slicer. */
  readonly workspace: WorkspaceReader;
  /** Returns `true` for paths that must be skipped (`exclude-paths` / `.redalertignore`). */
  readonly excludeMatcher: (path: string) => boolean;
  /** Applied to every snippet before its size is measured. */
  readonly redactor: Redactor;
  /** Receives aggregate counters only, never file content. */
  readonly logger: { info(message: string): void; warn?(message: string): void };
}

/** Outcome of one slicing run. */
export interface SliceResult {
  readonly items: readonly RelatedContextItem[];
  /**
   * `JSON.stringify(items).length`, the same measure `ApiClient` applies. `0` when `items` is empty,
   * so an empty slice never consumes budget.
   */
  readonly chars: number;
  /** Files skipped by the sensitive-file blocklist during the scan. */
  readonly skippedSensitive: number;
  /**
   * `true` when a candidate was rejected because it would exceed the character budget or the
   * item cap.
   */
  readonly budgetExhausted: boolean;
}

/** Intermediate result of the workspace scan, before prioritization and packing. */
interface GatheredCandidates {
  readonly definitions: readonly RelatedContextItem[];
  readonly callers: readonly RelatedContextItem[];
  readonly skippedSensitive: number;
}

/**
 * Resolves related definitions and callers for the symbols referenced by the diff, then packs them
 * within the context budget. Never throws: unexpected workspace failures degrade to an empty slice.
 */
export async function sliceRelatedContext(options: SliceOptions): Promise<SliceResult> {
  const effectiveBudget = computeEffectiveBudget(options);
  if (options.maxContextItems <= 0) {
    // Explicit opt-out: do not touch the workspace and do not report exhaustion.
    return finish(options, [], 0, false, false);
  }
  if (effectiveBudget <= 0) {
    // Budget closed: no workspace access at all.
    return finish(options, [], 0, false, options.maxContextChars > 0);
  }

  const targets = collectTargetSymbols(options.files);
  if (targets.size === 0) {
    return finish(options, [], 0, false, false);
  }

  let gathered: GatheredCandidates;
  try {
    gathered = await gatherCandidates(options, targets);
  } catch {
    // Degrade: related context is advisory and must never fail the run.
    options.logger.warn?.('related context skipped: workspace scan failed');
    return finish(options, [], 0, false, false);
  }

  const candidates = dedupeCandidates(
    applyHunkDedup(
      [...gathered.definitions, ...gathered.callers],
      options.files,
    ),
  ).sort(compareCandidates);

  const { accepted, budgetExhausted } = packWithinBudget(
    candidates,
    effectiveBudget,
    options.maxContextItems,
    options.redactor,
  );
  return finish(options, accepted, gathered.skippedSensitive, budgetExhausted, false);
}

/** Budget left for the context: `maxContextChars`, further capped by `maxTotalChars - filteredDiffChars`. */
function computeEffectiveBudget(options: SliceOptions): number {
  if (options.maxTotalChars === undefined) {
    return options.maxContextChars;
  }
  return Math.min(options.maxContextChars, Math.max(0, options.maxTotalChars - options.filteredDiffChars));
}

/**
 * Builds the final result and logs counters only. `chars` is `0` for an empty slice.
 * `closedByTotal` is `true` when the budget was closed by `max-total-chars` (a real exhaustion);
 * a budget closed by `max-context-chars=0` is a deliberate opt-out and is not reported as exhausted.
 */
function finish(
  options: SliceOptions,
  items: readonly RelatedContextItem[],
  skippedSensitive: number,
  budgetExhausted: boolean,
  closedByTotal: boolean,
): SliceResult {
  const chars = items.length === 0 ? 0 : JSON.stringify(items).length;
  options.logger.info(
    `context sliced: ${items.length} snippets, ${chars} chars (budget exhausted: ${budgetExhausted || closedByTotal}, sensitive skipped: ${skippedSensitive})`,
  );
  return {
    items,
    chars,
    skippedSensitive,
    budgetExhausted: closedByTotal || budgetExhausted,
  };
}

/**
 * Collects symbols referenced by the diff. Only the `+` and context lines of each hunk are analysed,
 * so the slice stays focused on code the PR touches rather than on the whole file.
 */
function collectTargetSymbols(files: readonly DiffFile[]): Set<string> {
  const targets = new Set<string>();
  for (const file of files) {
    const code = hunkCode(file);
    if (code.length === 0) {
      continue;
    }
    for (const symbol of extractSymbols(file.path, code).referencedSymbols) {
      targets.add(symbol);
    }
  }
  return targets;
}

/** Source text of a file's hunks: added and context lines without their diff marker. */
function hunkCode(file: DiffFile): string {
  const lines: string[] = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.body.split(/\r?\n/)) {
      if (line.startsWith('+') || line.startsWith(' ')) {
        lines.push(line.slice(1));
      }
    }
  }
  return lines.join('\n');
}

/**
 * Scans the workspace once. Definitions of target symbols are kept in full; callers are kept only
 * as the best `MAX_CALLERS_PER_SYMBOL` per symbol, so memory stays bounded by the number of symbols.
 */
async function gatherCandidates(options: SliceOptions, targets: ReadonlySet<string>): Promise<GatheredCandidates> {
  const paths = await options.workspace.listSourceFiles();
  const definitions: RelatedContextItem[] = [];
  const bestCallers = new Map<string, RelatedContextItem[]>();
  let skippedSensitive = 0;

  for (const path of paths) {
    if (isSensitivePath(path)) {
      skippedSensitive += 1;
      continue;
    }
    if (options.excludeMatcher(path)) {
      continue;
    }
    const content = await readSafely(options.workspace, path);
    if (content === null) {
      continue;
    }

    const lines = content.split(/\r?\n/);
    const extraction = extractSymbols(path, content);

    for (const definition of extraction.definedSymbols) {
      if (!targets.has(definition.name)) {
        continue;
      }
      definitions.push({
        file: path,
        startLine: definition.line,
        endLine: Math.min(lines.length, definition.line + DEFINITION_WINDOW_LINES - 1),
        symbol: definition.name,
        relation: 'definition',
        snippet: sliceLines(lines, definition.line, definition.line + DEFINITION_WINDOW_LINES - 1),
      });
    }

    for (const symbol of extraction.referencedSymbols) {
      if (!targets.has(symbol)) {
        continue;
      }
      const declarationLines = new Set(
        extraction.definedSymbols.filter((d) => d.name === symbol).map((d) => d.line),
      );
      const pattern = callPattern(symbol);
      lines.forEach((text, index) => {
        const lineNumber = index + 1;
        if (declarationLines.has(lineNumber) || !pattern.test(text)) {
          return;
        }
        const start = Math.max(1, lineNumber - CALLER_RADIUS_LINES);
        const end = Math.min(lines.length, lineNumber + CALLER_RADIUS_LINES);
        offerCaller(bestCallers, symbol, {
          file: path,
          startLine: start,
          endLine: end,
          symbol,
          relation: 'caller',
          snippet: sliceLines(lines, start, end),
        });
      });
    }
  }

  return {
    definitions,
    callers: [...bestCallers.values()].flat(),
    skippedSensitive,
  };
}

/** Reads a file and treats any reader failure as "not available" so one bad file cannot abort the scan. */
async function readSafely(workspace: WorkspaceReader, path: string): Promise<string | null> {
  try {
    return await workspace.readFile(path);
  } catch {
    return null;
  }
}

/** Regex matching a call to `symbol`: the identifier directly followed by `(`, not part of a longer name. */
function callPattern(symbol: string): RegExp {
  const escaped = symbol.replace(/\$/g, '\\$');
  return new RegExp(`(?<![\\w$])${escaped}\\s*\\(`);
}

/** Keeps the best `MAX_CALLERS_PER_SYMBOL` callers per symbol: source before tests, then path, then line. */
function offerCaller(
  bestCallers: Map<string, RelatedContextItem[]>,
  symbol: string,
  candidate: RelatedContextItem,
): void {
  const current = bestCallers.get(symbol) ?? [];
  const next = [...current, candidate].sort(compareCallers).slice(0, MAX_CALLERS_PER_SYMBOL);
  bestCallers.set(symbol, next);
}

function compareCallers(a: RelatedContextItem, b: RelatedContextItem): number {
  return (
    Number(isTestPath(a.file)) - Number(isTestPath(b.file))
    || compareStrings(a.file, b.file)
    || a.startLine - b.startLine
  );
}

/** Returns the inclusive 1-based line range joined back into text. Never cuts a line in half. */
function sliceLines(lines: readonly string[], start: number, end: number): string {
  return lines.slice(start - 1, end).join('\n');
}

function isTestPath(path: string): boolean {
  return TEST_PATH_PATTERN.test(path);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Total order: definitions before callers, source before tests, then file, line and symbol. */
function compareCandidates(a: RelatedContextItem, b: RelatedContextItem): number {
  return (
    RELATION_ORDER[a.relation] - RELATION_ORDER[b.relation]
    || Number(isTestPath(a.file)) - Number(isTestPath(b.file))
    || compareStrings(a.file, b.file)
    || a.startLine - b.startLine
    || compareStrings(a.symbol, b.symbol)
  );
}

/** Drops candidates whose new-side line range overlaps a hunk already shown in `filteredDiff`. */
function applyHunkDedup(
  candidates: readonly RelatedContextItem[],
  files: readonly DiffFile[],
): RelatedContextItem[] {
  const ranges = new Map<string, Array<{ start: number; end: number }>>();
  for (const file of files) {
    const fileRanges = ranges.get(file.path) ?? [];
    for (const hunk of file.hunks) {
      if (hunk.newCount <= 0) {
        continue;
      }
      fileRanges.push({ start: hunk.newStart, end: hunk.newStart + hunk.newCount - 1 });
    }
    ranges.set(file.path, fileRanges);
  }
  return candidates.filter((candidate) => {
    const fileRanges = ranges.get(candidate.file) ?? [];
    return !fileRanges.some((range) => candidate.startLine <= range.end && candidate.endLine >= range.start);
  });
}

/** Removes exact duplicates of the same `(file, startLine, endLine)` window, keeping the first. */
function dedupeCandidates(candidates: readonly RelatedContextItem[]): RelatedContextItem[] {
  const seen = new Set<string>();
  const unique: RelatedContextItem[] = [];
  for (const candidate of candidates) {
    const key = `${candidate.file}:${candidate.startLine}:${candidate.endLine}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(candidate);
    }
  }
  return unique;
}

/**
 * Accepts candidates in priority order while the serialized array still fits the budget. Each
 * candidate is redacted first, then the whole array is measured with `JSON.stringify`, so keys,
 * brackets and separators count exactly as they do in the `ApiClient` guard. Stops at the first
 * overflow without truncating the item.
 */
function packWithinBudget(
  candidates: readonly RelatedContextItem[],
  effectiveBudget: number,
  maxItems: number,
  redactor: Redactor,
): { accepted: RelatedContextItem[]; budgetExhausted: boolean } {
  const accepted: RelatedContextItem[] = [];
  for (const candidate of candidates) {
    if (accepted.length >= maxItems) {
      return { accepted, budgetExhausted: true };
    }
    const redacted: RelatedContextItem = {
      file: candidate.file,
      startLine: candidate.startLine,
      endLine: candidate.endLine,
      symbol: candidate.symbol,
      relation: candidate.relation,
      snippet: redactor.redact(candidate.snippet),
    };
    const size = JSON.stringify([...accepted, redacted]).length;
    if (size > effectiveBudget) {
      return { accepted, budgetExhausted: true };
    }
    accepted.push(redacted);
  }
  return { accepted, budgetExhausted: false };
}
