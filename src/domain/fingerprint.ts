/**
 * Pure parser/formatter for the hidden anchors used to identify bot comments:
 * `<!-- rca-finding: <fingerprint> -->` and `<!-- rca-summary -->`.
 * Zero I/O: no `@actions/*`, no `picomatch`, no HTTP.
 *
 * The hidden marker in the comment body is the single source of truth for
 * "bot vs. human". Author logins are never consulted, because they change
 * when the client runs under a different GitHub App identity.
 */

/** Name of the hidden finding anchor (`<!-- rca-finding: <fingerprint> -->`). */
export const FINDING_MARKER = 'rca-finding';

/** Name of the hidden summary anchor (`<!-- rca-summary -->`). */
export const SUMMARY_MARKER = 'rca-summary';

/** Characters allowed in a fingerprint. Anything else is stripped when formatting. */
const FINGERPRINT_CHARSET = /[^A-Za-z0-9:_-]/g;

/**
 * Returns a fresh global regex that captures every fingerprint in a body.
 * A new literal is built on each call so `lastIndex` is never shared between calls.
 */
function findingMarkerPattern(): RegExp {
  return /<!--\s*rca-finding:\s*([A-Za-z0-9:_-]+)\s*-->/g;
}

/** Collects all fingerprints in body order, without de-duplication. */
function collectFingerprints(body: string | undefined): string[] {
  if (typeof body !== 'string' || body.length === 0) {
    return [];
  }
  const found: string[] = [];
  for (const match of body.matchAll(findingMarkerPattern())) {
    const fingerprint = match[1];
    if (fingerprint !== undefined) {
      found.push(fingerprint);
    }
  }
  return found;
}

/**
 * Returns the first fingerprint found in a comment body, or `undefined` when no
 * finding marker is present. Never throws.
 */
export function parseFingerprint(body: string | undefined): string | undefined {
  return collectFingerprints(body)[0];
}

/**
 * Returns every distinct fingerprint in a comment body, in body order. The first
 * occurrence wins when a fingerprint repeats. A review body may aggregate several
 * findings. Returns `[]` when no marker is present. Never throws.
 */
export function parseFingerprints(body: string | undefined): readonly string[] {
  return [...new Set(collectFingerprints(body))];
}

/**
 * Formats the hidden anchor for an inline finding comment. The fingerprint is
 * stripped to `[A-Za-z0-9:_-]` so it can never contain `>`, `<` or whitespace.
 * Without `>` the sequence `-->` cannot be produced, so the HTML comment is never
 * closed early. Never throws.
 */
export function formatFindingMarker(fingerprint: string): string {
  const safe = String(fingerprint ?? '').replace(FINGERPRINT_CHARSET, '');
  return `<!-- ${FINDING_MARKER}: ${safe} -->`;
}

/** Returns `true` when the body carries the summary anchor `<!-- rca-summary -->`. */
export function isSummaryComment(body: string | undefined): boolean {
  if (typeof body !== 'string') {
    return false;
  }
  return /<!--\s*rca-summary\s*-->/.test(body);
}

/**
 * Returns `true` when the body carries any Red Alert hidden anchor, either a finding
 * or the summary. The result depends only on the body, never on the author.
 */
export function isBotComment(body: string | undefined): boolean {
  if (typeof body !== 'string' || body.length === 0) {
    return false;
  }
  return /<!--\s*rca-finding:/.test(body) || isSummaryComment(body);
}
