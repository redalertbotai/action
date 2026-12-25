/**
 * Pure sanitization/truncation of finding text fields (`title`, `description`, `recommendation`,
 * `impact`). Centralizes the treatment used by inline comments, the review body and out-of-diff
 * summaries so field content can never break markdown or inject HTML/control characters.
 * Zero I/O and no imports from adapters, HTTP modules or `@actions/*`.
 */

/** Maximum length (in characters) of a rendered finding text field. */
export const MAX_FINDING_FIELD_CHARS = 1_000;

/** Number of characters kept when truncating so the trailing `...` fits the limit. */
const TRUNCATE_PREFIX_CHARS = MAX_FINDING_FIELD_CHARS - 3;

/** Unicode control characters (category `Cc`), including C0, DEL and C1 ranges. */
const CONTROL_CHARS = /\p{Cc}/gu;

/** Backtick, neutralized to a single quote to avoid opening inline code spans. */
const BACKTICKS = /`/g;

/** HTML comment openers/closers, neutralized to avoid hidden anchors or malformed HTML. */
const HTML_COMMENT_DELIMITERS = /<!--|-->/g;

/**
 * Sanitizes a finding text field deterministically:
 * 1. removes Unicode control characters (`\p{Cc}`);
 * 2. replaces every backtick with an apostrophe;
 * 3. removes the `<!--` and `-->` HTML comment delimiters;
 * 4. truncates to `MAX_FINDING_FIELD_CHARS`, appending `...` when the text is longer.
 *
 * Order matters: backticks and comment delimiters are neutralized before truncation so a cut can
 * never recombine an injected marker. No extra trimming is applied; normal text (accents, emojis,
 * punctuation, harmless markdown) is preserved and the function is idempotent for already
 * sanitized text within the limit.
 */
export function sanitizeFindingField(text: string): string {
  const sanitized = text
    .replace(CONTROL_CHARS, '')
    .replace(BACKTICKS, "'")
    .replace(HTML_COMMENT_DELIMITERS, '');

  if (sanitized.length > MAX_FINDING_FIELD_CHARS) {
    return `${sanitized.slice(0, TRUNCATE_PREFIX_CHARS)}...`;
  }

  return sanitized;
}
