/**
 * Pure parser/formatter for the hidden anchors used to identify bot comments:
 * `<!-- rca-finding: <fingerprint> -->` and `<!-- rca-summary -->`.
 * Zero I/O: no `@actions/*`, no `picomatch`, no HTTP.
 *
 * These helpers identify Red Alert anchors by the hidden marker in the comment body only.
 * Platform adapters may additionally require the configured bot/app author login before
 * trusting a thread root or classifying comments as bot-authored.
 */

/** Name of the hidden finding anchor (`<!-- rca-finding: <fingerprint> -->`). */
export const FINDING_MARKER = 'rca-finding';

/** Name of the hidden summary anchor used by issue/note summaries (`<!-- rca-summary -->`). */
export const SUMMARY_MARKER = 'rca-summary';

/** Hidden anchor carried by the consolidated PR review body. */
export const REVIEW_SUMMARY_MARKER = '<!-- red-alert-bot-summary -->';

/** Characters allowed in a marker value. Anything else is stripped when formatting. */
const MARKER_VALUE_CHARSET = /[^A-Za-z0-9:_-]/g;

/** Metadata parsed from one finding marker. */
export interface FindingMarker {
  readonly fingerprint: string;
  readonly ruleId?: string;
}

/**
 * Returns a fresh global regex that captures every finding marker in a body.
 * The optional `ruleId` token keeps markers written by older action versions readable.
 * A new literal is built on each call so `lastIndex` is never shared between calls.
 */
function findingMarkerPattern(): RegExp {
  return /<!--\s*rca-finding:\s*([A-Za-z0-9:_-]+)(?:\s+ruleId=([A-Za-z0-9:_-]+))?\s*-->/g;
}

/** Collects every marker in body order, keeping the first occurrence of each fingerprint. */
function collectMarkers(body: string | undefined): FindingMarker[] {
  if (typeof body !== 'string' || body.length === 0) {
    return [];
  }
  const byFingerprint = new Map<string, FindingMarker>();
  for (const match of body.matchAll(findingMarkerPattern())) {
    const fingerprint = match[1];
    if (fingerprint === undefined) {
      continue;
    }
    const ruleId = match[2];
    const existing = byFingerprint.get(fingerprint);
    if (existing === undefined) {
      byFingerprint.set(fingerprint, ruleId === undefined ? { fingerprint } : { fingerprint, ruleId });
    } else if (existing.ruleId === undefined && ruleId !== undefined) {
      byFingerprint.set(fingerprint, { fingerprint, ruleId });
    }
  }
  return [...byFingerprint.values()];
}

/**
 * Returns every finding marker in body order. A repeated fingerprint keeps the
 * first occurrence, preferring a later `ruleId` when the first marker omitted it.
 * Never throws.
 */
export function parseFindingMarkers(body: string | undefined): readonly FindingMarker[] {
  return collectMarkers(body);
}

/**
 * Returns the first fingerprint found in a comment body, or `undefined` when no
 * finding marker is present. Never throws.
 */
export function parseFingerprint(body: string | undefined): string | undefined {
  return collectMarkers(body)[0]?.fingerprint;
}

/**
 * Returns every distinct fingerprint in a comment body, in body order. The first
 * occurrence wins when a fingerprint repeats. A review body may aggregate several
 * findings. Returns `[]` when no marker is present. Never throws.
 */
export function parseFingerprints(body: string | undefined): readonly string[] {
  return collectMarkers(body).map((marker) => marker.fingerprint);
}

/**
 * Formats the hidden anchor for a finding comment. The optional `ruleId` is persisted
 * for the next run's `existingThreads[]`, while older markers without it remain valid.
 * Values are stripped to `[A-Za-z0-9:_-]` so they can never contain `>`, `<` or
 * whitespace. Without `>` the sequence `-->` cannot be produced, so the HTML comment
 * is never closed early. Never throws.
 */
export function formatFindingMarker(fingerprint: string, ruleId?: string): string {
  const safeFingerprint = String(fingerprint ?? '').replace(MARKER_VALUE_CHARSET, '');
  const safeRuleId = String(ruleId ?? '')
    .replace(MARKER_VALUE_CHARSET, '')
    .slice(0, 64);
  if (safeRuleId.length === 0) {
    return `<!-- ${FINDING_MARKER}: ${safeFingerprint} -->`;
  }
  return `<!-- ${FINDING_MARKER}: ${safeFingerprint} ruleId=${safeRuleId} -->`;
}

/** Returns `true` when the body carries a summary anchor (legacy or consolidated review). */
export function isSummaryComment(body: string | undefined): boolean {
  if (typeof body !== 'string') {
    return false;
  }
  return /<!--\s*(?:rca-summary|red-alert-bot-summary)\s*-->/.test(body);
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
