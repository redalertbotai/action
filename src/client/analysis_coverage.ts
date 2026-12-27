/**
 * Tolerant parser for the optional additive `analysisCoverage` block returned by the polling API.
 *
 * The parser validates the raw payload field by field, discards malformed sections/fields with a
 * fixed, content-free warning, and never fails the analysis or polling. Absent/`null` blocks (legacy
 * APIs/MCP) are simply ignored. No raw value, path, symbol, HTML or secret is ever logged.
 */

import {
  MAX_COVERAGE_LIST_ITEMS,
  type AnalysisCoverage,
  type CoverageChecklists,
  type CoverageDiagnostics,
  type KnowledgeCoverage,
  type ScaCoverage,
  type ScaCoverageStatus,
} from '../domain/analysis_coverage.js';

/** Minimal logger contract; matches the relevant subset of `Logger` in `api_client`. */
export interface CoverageLogger {
  warn(message: string): void;
}

/** Fixed warning emitted when the whole block cannot be parsed as a simple object. */
export const MALFORMED_BLOCK_WARNING = 'analysis coverage ignored: malformed block';

type SectionName = 'knowledge' | 'sca' | 'diagnostics';

/** Safe token accepted in coverage lists and timestamps: no paths, spaces, HTML or symbols. */
const SAFE_TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;

/** Allowed SCA lifecycle statuses. */
const SCA_STATUSES: readonly ScaCoverageStatus[] = ['ok', 'disabled', 'degraded', 'skipped'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStrictBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isSafeToken(value: unknown): value is string {
  return typeof value === 'string' && SAFE_TOKEN.test(value);
}

function isScaStatus(value: unknown): value is ScaCoverageStatus {
  return typeof value === 'string' && (SCA_STATUSES as readonly string[]).includes(value);
}

/** Parses a token list: drops invalid items, dedupes (first wins) and caps at the display limit. */
function parseTokenList(value: unknown, onMalformed?: () => void): readonly string[] {
  if (value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    onMalformed?.();
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (!isSafeToken(item) || seen.has(item)) {
      continue;
    }
    seen.add(item);
    result.push(item);
    if (result.length >= MAX_COVERAGE_LIST_ITEMS) {
      break;
    }
  }
  return result;
}

/** Optional `checklists` block; invalid blocks are omitted (keeping the rest of `knowledge`). */
function parseChecklists(value: unknown): CoverageChecklists | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const { contexts, stackItems } = value;
  const stackIdsRaw = value['stackIds'];
  if (
    !isNonNegativeInteger(contexts) ||
    !isNonNegativeInteger(stackItems) ||
    !Array.isArray(stackIdsRaw)
  ) {
    return undefined;
  }
  return { contexts, stackItems, stackIds: parseTokenList(stackIdsRaw) };
}

function parseKnowledge(
  value: unknown,
  onMalformed: () => void,
): KnowledgeCoverage | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const { enabled, degraded, queries, chunks } = value;
  if (
    !isStrictBoolean(enabled) ||
    !isStrictBoolean(degraded) ||
    !isNonNegativeInteger(queries) ||
    !isNonNegativeInteger(chunks)
  ) {
    return undefined;
  }
  const surfaceCategories = parseTokenList(value['surfaceCategories'], onMalformed);
  let checklists: CoverageChecklists | undefined;
  const checklistsRaw = value['checklists'];
  if (checklistsRaw !== undefined && checklistsRaw !== null) {
    checklists = parseChecklists(checklistsRaw);
    if (checklists === undefined) {
      onMalformed();
    }
  }
  return {
    enabled,
    degraded,
    queries,
    chunks,
    surfaceCategories,
    ...(checklists !== undefined ? { checklists } : {}),
  };
}

function parseSca(value: unknown, onMalformed: () => void): ScaCoverage | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const { status, manifests, dependenciesExtracted, dependenciesQueried } = value;
  if (
    !isScaStatus(status) ||
    !isNonNegativeInteger(manifests) ||
    !isNonNegativeInteger(dependenciesExtracted) ||
    !isNonNegativeInteger(dependenciesQueried)
  ) {
    return undefined;
  }
  const advisoryDbIngestedAtRaw = value['advisoryDbIngestedAt'];
  let advisoryDbIngestedAt: string | undefined;
  if (advisoryDbIngestedAtRaw !== undefined && advisoryDbIngestedAtRaw !== null) {
    if (isSafeToken(advisoryDbIngestedAtRaw)) {
      advisoryDbIngestedAt = advisoryDbIngestedAtRaw;
    } else {
      onMalformed();
    }
  }
  return {
    status,
    manifests,
    dependenciesExtracted,
    dependenciesQueried,
    ...(advisoryDbIngestedAt !== undefined ? { advisoryDbIngestedAt } : {}),
    coveredEcosystems: parseTokenList(value['coveredEcosystems'], onMalformed),
    observedEcosystems: parseTokenList(value['observedEcosystems'], onMalformed),
    uncoveredEcosystems: parseTokenList(value['uncoveredEcosystems'], onMalformed),
  };
}

function parseDiagnostics(value: unknown): CoverageDiagnostics | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const { candidatesParsed, candidatesDropped, lineRangesAdjusted } = value;
  if (
    !isNonNegativeInteger(candidatesParsed) ||
    !isNonNegativeInteger(candidatesDropped) ||
    !isNonNegativeInteger(lineRangesAdjusted)
  ) {
    return undefined;
  }
  return { candidatesParsed, candidatesDropped, lineRangesAdjusted };
}

/**
 * Parses the optional `analysisCoverage` block of the polling response.
 *
 * Returns `undefined` for absent/`null` blocks (no warning), for non-object roots (generic warning)
 * and whenever no sub-block is valid. Never throws and never logs raw content.
 */
export function parseAnalysisCoverage(
  raw: unknown,
  logger?: CoverageLogger,
): AnalysisCoverage | undefined {
  try {
    if (raw === undefined || raw === null) {
      return undefined;
    }
    if (!isPlainObject(raw)) {
      warn(logger, MALFORMED_BLOCK_WARNING);
      return undefined;
    }

    const valid = new Set<SectionName>();
    const knowledge = parseSection('knowledge', raw['knowledge'], valid, parseKnowledge, logger);
    const sca = parseSection('sca', raw['sca'], valid, parseSca, logger);
    const diagnostics = parseSection(
      'diagnostics',
      raw['diagnostics'],
      valid,
      parseDiagnostics,
      logger,
    );

    if (valid.size === 0) {
      return undefined;
    }
    return {
      ...(knowledge !== undefined ? { knowledge } : {}),
      ...(sca !== undefined ? { sca } : {}),
      ...(diagnostics !== undefined ? { diagnostics } : {}),
    };
  } catch {
    // Defensive: unexpected accessors that throw must never fail the analysis.
    warn(logger, MALFORMED_BLOCK_WARNING);
    return undefined;
  }
}

function parseSection<T>(
  section: SectionName,
  raw: unknown,
  valid: Set<SectionName>,
  parser: (value: unknown, onMalformed: () => void) => T | undefined,
  logger: CoverageLogger | undefined,
): T | undefined {
  // Absent/`null` sections are optional; only a present section can be malformed.
  if (raw === undefined || raw === null) {
    return undefined;
  }
  let warned = false;
  const onMalformed = (): void => {
    if (warned) {
      return;
    }
    warned = true;
    warn(logger, `analysis coverage ignored: malformed ${section} block`);
  };
  const parsed = parser(raw, onMalformed);
  if (parsed === undefined) {
    onMalformed();
    return undefined;
  }
  valid.add(section);
  return parsed;
}

function warn(logger: CoverageLogger | undefined, message: string): void {
  try {
    logger?.warn(message);
  } catch {
    // A faulty logger must not break parsing.
  }
}
