/**
 * Pure projection of internal related-context snippets to the `POST /v1/analyses/pr` wire shape,
 * plus the exact serialized-size metric used for wire budget decisions.
 *
 * Zero I/O: no `@actions/*`, no HTTP, no `picomatch`. `serializedRelatedContextChars` measures the
 * final wire payload (`JSON.stringify` including keys, brackets and commas), matching the
 * `ApiClient` guard, and must be used for wire budget/reserve decisions — not `SliceResult.chars`,
 * which is an internal summary measure.
 */
import type { AnalysisRelatedContextItem, RelatedContextItem } from './models.js';

/** Hard cap on the number of items sent in `relatedContext[]`. */
export const MAX_RELATED_CONTEXT_ITEMS = 100;
/** Hard cap on the combined `content` characters across `relatedContext[]`. */
export const MAX_RELATED_CONTEXT_TOTAL_CHARS = 100_000;
/** Hard cap on `content` characters per item. */
export const MAX_RELATED_CONTEXT_ITEM_CHARS = 15_000;
/** Hard cap on `filePath` characters per item. */
export const MAX_RELATED_CONTEXT_FILE_PATH_CHARS = 500;
/** Hard cap on `symbol` characters per item. */
export const MAX_RELATED_CONTEXT_SYMBOL_CHARS = 256;

/** Limits applied when mapping internal snippets to the API wire shape. */
export interface RelatedContextMappingLimits {
  readonly maxItems: number;
  readonly maxTotalChars: number;
  readonly maxItemChars?: number;
}

/**
 * Projects one internal snippet to its wire shape (`filePath`, optional `symbol`/`startLine`,
 * `content`). Returns `null` when the file path is empty or the content is blank. Optional fields
 * are omitted when empty so the payload matches the API contract exactly.
 */
export function toAnalysisRelatedContextItem(
  item: RelatedContextItem,
  maxItemChars: number = MAX_RELATED_CONTEXT_ITEM_CHARS,
): AnalysisRelatedContextItem | null {
  const filePath = item.file.trim().slice(0, MAX_RELATED_CONTEXT_FILE_PATH_CHARS);
  const symbol = item.symbol.trim().slice(0, MAX_RELATED_CONTEXT_SYMBOL_CHARS);
  const content = item.snippet.slice(0, maxItemChars);
  if (filePath.length === 0 || content.trim().length === 0) {
    return null;
  }
  return {
    filePath,
    ...(symbol.length > 0 ? { symbol } : {}),
    ...(item.startLine > 0 ? { startLine: item.startLine } : {}),
    content,
  };
}

/**
 * Maps internal context snippets to the API's `relatedContext[]` contract and limits: caps the item
 * count, stops before exceeding the combined `content` character budget, skips empty snippets and
 * spreads optional fields conditionally.
 */
export function toAnalysisRelatedContext(
  relatedContext: readonly RelatedContextItem[],
  limits: Partial<RelatedContextMappingLimits> = {},
): AnalysisRelatedContextItem[] {
  const maxItems = limits.maxItems ?? MAX_RELATED_CONTEXT_ITEMS;
  const maxTotalChars = limits.maxTotalChars ?? MAX_RELATED_CONTEXT_TOTAL_CHARS;
  const maxItemChars = limits.maxItemChars ?? MAX_RELATED_CONTEXT_ITEM_CHARS;
  const result: AnalysisRelatedContextItem[] = [];
  let totalChars = 0;
  for (const item of relatedContext) {
    if (result.length >= maxItems) {
      break;
    }
    const mapped = toAnalysisRelatedContextItem(item, maxItemChars);
    if (mapped === null) {
      continue;
    }
    if (totalChars + mapped.content.length > maxTotalChars) {
      break;
    }
    result.push(mapped);
    totalChars += mapped.content.length;
  }
  return result;
}

/**
 * Exact serialized size of the wire `relatedContext[]` array: `0` for an empty list, otherwise
 * `JSON.stringify(mappedItems).length` (keys, brackets and commas included). Items that do not map
 * to a valid wire item are dropped before measuring.
 */
export function serializedRelatedContextChars(items: readonly RelatedContextItem[]): number {
  const wireItems = items
    .map((item) => toAnalysisRelatedContextItem(item))
    .filter((item): item is AnalysisRelatedContextItem => item !== null);
  return wireItems.length === 0 ? 0 : JSON.stringify(wireItems).length;
}
