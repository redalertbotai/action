/**
 * Shared text truncation helpers for context snippets (README, manifests). Pure and I/O-free.
 */

/**
 * Bounds `text` to `maxChars`, preferring the last newline inside the window so the cut happens on
 * a clean line boundary; falls back to a hard cut (with trailing whitespace trimmed) when no late
 * newline is available. Returns an empty string when no characters are allowed.
 */
export function truncateOnLineBoundary(text: string, maxChars: number): string {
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
