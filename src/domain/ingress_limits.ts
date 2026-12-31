/**
 * Pure resolution of effective ingress limits.
 * The values returned by `GET /v1/analysis/ingress-limits` are an absolute ceiling over the
 * configured inputs; the server payload cap includes a safety margin for the request envelope.
 * Zero I/O and no imports from adapters or HTTP modules.
 */

/** Runtime ingress limits reported by `GET /v1/analysis/ingress-limits`. */
export interface IngressLimits {
  readonly maxDiffChars: number;
  readonly maxPayloadChars: number;
  readonly maxRelatedContextItems: number;
  readonly maxRelatedContextChars: number;
}

/** Character budgets configured through action inputs. */
export interface ConfiguredIngressLimits {
  readonly maxDiffChars: number;
  readonly maxContextChars: number;
  readonly maxContextItems: number;
  readonly maxTotalChars?: number;
}

/** Effective budgets applied to diff filtering and related-context slicing. */
export interface EffectiveIngressLimits {
  readonly maxDiffChars: number;
  readonly maxContextChars: number;
  readonly maxContextItems: number;
  readonly maxTotalChars?: number;
}

/**
 * Margin reserved for the JSON envelope outside `filteredDiff` and `relatedContext`:
 * PR title/description (bounded to 4000 chars each), repo/commit metadata, existing threads and
 * request structure. Keeping it out of the payload budget prevents `413` responses from the API.
 */
export const PAYLOAD_ENVELOPE_SAFETY_MARGIN_CHARS = 20_000;

/**
 * Clamps configured limits against the server limits. The server values are ceilings: they can
 * only reduce the configured budgets, never raise them. `maxPayloadChars` also bounds the combined
 * diff + context budget after reserving the envelope safety margin.
 */
export function resolveIngressLimits(
  configured: ConfiguredIngressLimits,
  server?: IngressLimits,
): EffectiveIngressLimits {
  if (server === undefined) {
    return {
      maxDiffChars: configured.maxDiffChars,
      maxContextChars: configured.maxContextChars,
      maxContextItems: configured.maxContextItems,
      ...(configured.maxTotalChars !== undefined
        ? { maxTotalChars: configured.maxTotalChars }
        : {}),
    };
  }

  const payloadBudget = Math.max(0, server.maxPayloadChars - PAYLOAD_ENVELOPE_SAFETY_MARGIN_CHARS);
  const maxDiffChars = Math.min(configured.maxDiffChars, server.maxDiffChars, payloadBudget);
  const maxContextChars = Math.min(
    configured.maxContextChars,
    server.maxRelatedContextChars,
    Math.max(0, payloadBudget - maxDiffChars),
  );
  const maxContextItems = Math.min(configured.maxContextItems, server.maxRelatedContextItems);
  const combinedCeiling = maxDiffChars + maxContextChars;
  const maxTotalChars =
    configured.maxTotalChars === undefined
      ? undefined
      : Math.min(configured.maxTotalChars, combinedCeiling);

  return {
    maxDiffChars,
    maxContextChars,
    maxContextItems,
    ...(maxTotalChars !== undefined ? { maxTotalChars } : {}),
  };
}

/**
 * Effective related-context character budget after the combined cap: `maxContextChars`, further
 * capped by `maxTotalChars - filteredDiffChars` (never below `0`) when a combined cap is set.
 * Shared by the code slicer, the manifest collector, the README collector and `main.ts`.
 */
export function effectiveContextBudgetChars(
  maxContextChars: number,
  maxTotalChars: number | undefined,
  filteredDiffChars: number,
): number {
  return maxTotalChars === undefined
    ? maxContextChars
    : Math.min(maxContextChars, Math.max(0, maxTotalChars - filteredDiffChars));
}
