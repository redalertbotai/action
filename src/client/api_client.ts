/**
 * Resilient HTTP client for `POST /v1/analyses/pr` and the polling endpoint.
 * Transport is injected (`FetchLike`) and time is injected (`Clock`), so tests run fully offline.
 * Logs never include raw response bodies, headers, diffs or credentials.
 */
import { randomUUID } from 'node:crypto';
import { ActionError, ActionErrorCode } from '../domain/errors';
import type { AnalysisCoverage } from '../domain/analysis_coverage';
import { mapTerminalErrorCode } from '../domain/analysis_errors';
import {
  computeHighestSeverity,
  type AnalysisFinding,
  type AnalysisPolicy,
  type AnalysisRequest,
  type AnalysisResponse,
  type AnalysisStatus,
  type FailOn,
  type Finding,
  type FindingsCounts,
  type Severity,
} from '../domain/models';
import { realClock, type Clock } from '../util/clock';
import { parseAnalysisCoverage } from './analysis_coverage';
import {
  MAX_API_ATTEMPTS,
  QUOTA_EXCEEDED_MESSAGE,
  isQuotaExceededSignal,
  isTransientRetryableSignal,
  logRetry,
  parseRetrySignal,
  planRetry,
  retryFailureMessage,
  type RetrySignal,
} from './retry_policy';

/** Minimal transport contract; matches the global `fetch` signature. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Logger that receives only sanitized, non-sensitive messages. */
export interface Logger {
  info(message: string): void;
  warn(message: string): void;
}

/** Polling backoff schedule in milliseconds; the last value is the cap. */
export const POLL_BACKOFF_MS: readonly number[] = [2_000, 4_000, 8_000, 10_000];

/** Client-side deadline for a single analysis, aligned with the backend worker timeout. */
export const POLLING_DEADLINE_MS = 305_000;

/**
 * Maximum consecutive transient retries during polling. Polling is bounded by this retry budget
 * and the 305s deadline; POST retries only on transient 429/503 responses (bounded by
 * `MAX_API_ATTEMPTS`).
 */
export const MAX_TRANSIENT_RETRIES = 2;

const TERMINAL_STATUSES: ReadonlySet<AnalysisStatus> = new Set<AnalysisStatus>([
  'COMPLETED',
  'FAILED',
  'LLM_OVERRIDE_REJECTED',
]);

/** Outcome of classifying a non-2xx HTTP response. */
export interface ResponseClassification {
  readonly code: ActionErrorCode;
  /** `true` only for 502/503/504, which polling may retry. */
  readonly retryable: boolean;
}

/**
 * Pure mapping from HTTP status to an `ActionErrorCode`. The response body is never
 * inspected or echoed, so it cannot leak into logs or error messages.
 */
export function classifyResponse(status: number): ResponseClassification {
  switch (status) {
    case 400:
      return { code: ActionErrorCode.VALIDATION, retryable: false };
    case 413:
      return { code: ActionErrorCode.PAYLOAD_TOO_LARGE, retryable: false };
    case 401:
    case 403:
      return { code: ActionErrorCode.AUTH_FORBIDDEN, retryable: false };
    case 422:
      return { code: ActionErrorCode.LLM_OVERRIDE_REJECTED, retryable: false };
    case 429:
      return { code: ActionErrorCode.QUOTA_EXCEEDED, retryable: false };
    case 502:
    case 503:
    case 504:
      return { code: ActionErrorCode.API_TRANSIENT_EXHAUSTED, retryable: true };
    default:
      return status >= 500
        ? { code: ActionErrorCode.API_TRANSIENT_EXHAUSTED, retryable: false }
        : { code: ActionErrorCode.VALIDATION, retryable: false };
  }
}

/** Analysis result after a terminal status, normalized to the action's `Finding` model. */
export interface AnalysisResult {
  readonly analysisUuid: string;
  readonly status: AnalysisStatus;
  readonly findings: readonly Finding[];
  readonly highestSeverity: Severity;
  /** Web-configured minimum blocking severity returned by the API, when present. */
  readonly minSeverityToBlock?: FailOn;
  /** API-supplied blocking count, used when the response omits a severity threshold. */
  readonly blockingFindingsCount?: number;
  /** Optional analysis coverage/diagnostics block (Fase 05); absent for legacy responses. */
  readonly coverage?: AnalysisCoverage;
}

const FAIL_ON_VALUES: readonly FailOn[] = ['critical', 'high', 'medium', 'low', 'none'];

function normalizePolicyThreshold(value: unknown): FailOn | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  return (FAIL_ON_VALUES as readonly string[]).includes(normalized)
    ? (normalized as FailOn)
    : undefined;
}

function policyThresholdOf(response: AnalysisResponse): FailOn | undefined {
  const policy = response.policy;
  const values: readonly unknown[] = [
    policy?.minSeverityToBlock,
    policy?.min_severity_to_block,
    response.minSeverityToBlock,
    response.min_severity_to_block,
  ];
  for (const value of values) {
    const threshold = normalizePolicyThreshold(value);
    if (threshold !== undefined) {
      return threshold;
    }
  }
  return undefined;
}

function normalizeBlockingCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function policyBlockingCountOf(response: AnalysisResponse): number | undefined {
  const policy: AnalysisPolicy | null | undefined = response.policy;
  const findings: FindingsCounts | undefined =
    response.findings !== undefined && !Array.isArray(response.findings)
      ? (response.findings as FindingsCounts)
      : undefined;
  const values: readonly unknown[] = [
    policy?.blockingFindingsCount,
    policy?.blockingCount,
    policy?.blocking_findings_count,
    response.blockingFindingsCount,
    response.blockingCount,
    response.blocking_count,
    findings?.blocking,
    findings?.blockingCount,
  ];
  for (const value of values) {
    const count = normalizeBlockingCount(value);
    if (count !== undefined) {
      return count;
    }
  }
  return undefined;
}

/**
 * Maps the API response to the action's internal findings. The current API returns
 * detailed findings in `items[]`; an inline `findings[]` array is still accepted for
 * compatibility with older responses and fixtures.
 */
function toFindings(response: AnalysisResponse): readonly Finding[] {
  if (response.status === 'COMPLETED' && response.resultAvailable === false) {
    throw new ActionError(
      ActionErrorCode.ANALYSIS_RESULT_UNAVAILABLE,
      'The analysis completed but its detailed result is no longer available.',
    );
  }
  if (Array.isArray(response.items)) {
    return response.items.map(toFinding);
  }
  if (Array.isArray(response.findings)) {
    return response.findings as readonly Finding[];
  }
  if (response.status === 'COMPLETED' && response.resultAvailable === true) {
    throw new ActionError(
      ActionErrorCode.VALIDATION,
      'The analysis response is missing the detailed items array.',
    );
  }
  if (response.status === 'COMPLETED' && response.findings !== undefined) {
    throw new ActionError(
      ActionErrorCode.VALIDATION,
      'The analysis response has counters but no detailed items array.',
    );
  }
  return [];
}

/** Maps one API `items[]` entry. Only `OPEN` findings are actionable. */
function toFinding(item: AnalysisFinding): Finding {
  const status = item.status ?? 'OPEN';
  return {
    fingerprint: item.fingerprint,
    severity: item.severity,
    title: item.title,
    active: status === 'OPEN',
    ...(nonEmpty(item.filePath) ? { file: item.filePath } : {}),
    ...(isPositiveLine(item.startLine) ? { line: item.startLine } : {}),
    ...(nonEmpty(item.ruleId) ? { ruleId: item.ruleId } : {}),
    ...(item.description !== null && item.description !== undefined
      ? { description: item.description }
      : {}),
    ...(item.recommendation !== null && item.recommendation !== undefined
      ? { recommendation: item.recommendation }
      : {}),
    ...(nonEmpty(item.impact) ? { impact: item.impact } : {}),
  };
}

function nonEmpty(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveLine(value: number | null | undefined): value is number {
  return typeof value === 'number' && value > 0;
}

/** Optional per-call behavior for an analysis submission. */
export interface AnalyzeOptions {
  /** Appends `?forceReanalyze=true` so the backend creates a new attempt for the commit. */
  readonly forceReanalyze?: boolean;
}

export interface ApiClientConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly fetch: FetchLike;
  readonly clock?: Clock;
  readonly logger: Logger;
  /** Stable per-analysis identifier reused on every POST and poll. Defaults to a UUID v4. */
  readonly requestId?: string;
  readonly maxDiffChars: number;
  readonly maxContextChars: number;
}

/** Client for the asynchronous Red Alert Bot analysis API. */
export class ApiClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly requestId: string;
  private readonly maxDiffChars: number;
  private readonly maxContextChars: number;

  constructor(config: ApiClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.fetchImpl = config.fetch;
    this.clock = config.clock ?? realClock;
    this.logger = config.logger;
    this.requestId = config.requestId ?? randomUUID();
    this.maxDiffChars = config.maxDiffChars;
    this.maxContextChars = config.maxContextChars;
  }

  /**
   * Submits the analysis and polls until a terminal status or the 305s deadline.
   * Throws `ActionError` with a classified code on every failure path.
   */
  async analyze(request: AnalysisRequest, options: AnalyzeOptions = {}): Promise<AnalysisResult> {
    this.assertPayloadBudget(request);
    const startedAt = this.clock.now();

    const submitted = await this.submit(request, options);
    this.logger.info(`analysis submitted (status=${submitted.status})`);
    if (TERMINAL_STATUSES.has(submitted.status)) {
      return this.finish(submitted);
    }

    const response = await this.poll(submitted.analysisUuid, startedAt);
    return this.finish(response);
  }

  private assertPayloadBudget(request: AnalysisRequest): void {
    const budget = this.maxDiffChars + this.maxContextChars;
    const relatedContextChars = JSON.stringify(request.relatedContext).length;
    if (request.filteredDiff.length + relatedContextChars > budget) {
      throw new ActionError(
        ActionErrorCode.PAYLOAD_BUDGET_EXCEEDED,
        'Analysis payload exceeds the configured character budget; nothing was sent.',
      );
    }
  }

  /**
   * POSTs the analysis and retries only transient 429 (non-quota) and 503 responses within the
   * bounded retry policy. The same request id and body are reused on every attempt.
   */
  private async submit(request: AnalysisRequest, options: AnalyzeOptions): Promise<AnalysisResponse> {
    const query = options.forceReanalyze === true ? '?forceReanalyze=true' : '';
    const url = `${this.baseUrl}/v1/analyses/pr${query}`;
    const body = JSON.stringify(request);
    let totalWaitedMs = 0;

    for (let attempt = 1; attempt <= MAX_API_ATTEMPTS; attempt += 1) {
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: 'POST',
          headers: this.headers({ 'Content-Type': 'application/json' }),
          body,
        });
      } catch {
        throw new ActionError(
          ActionErrorCode.API_TRANSIENT_EXHAUSTED,
          'Network error while submitting the analysis; it was not retried.',
        );
      }

      const text = await response.text();
      if (response.ok) {
        return parseAnalysisBody(text);
      }

      const signal = parseRetrySignal(response.status, text, response.headers, this.clock.now());
      if (isQuotaExceededSignal(signal)) {
        throw new ActionError(ActionErrorCode.QUOTA_EXCEEDED, QUOTA_EXCEEDED_MESSAGE);
      }
      const decision = planRetry(signal, attempt, totalWaitedMs);
      if (decision.retry && decision.waitMs !== undefined) {
        logRetry(
          this.logger,
          'analysis submission',
          signal,
          attempt + 1,
          MAX_API_ATTEMPTS,
          decision.waitMs,
        );
        await this.clock.sleep(decision.waitMs);
        totalWaitedMs += decision.waitMs;
        continue;
      }
      if (isTransientRetryableSignal(signal)) {
        throw new ActionError(
          ActionErrorCode.API_TRANSIENT_EXHAUSTED,
          retryFailureMessage('submitting the analysis', signal, decision, MAX_API_ATTEMPTS),
        );
      }
      throw this.httpError(response.status, 'submitting the analysis');
    }

    // Unreachable: every iteration returns, continues or throws.
    throw new ActionError(
      ActionErrorCode.API_TRANSIENT_EXHAUSTED,
      'Analysis submission failed after the maximum number of attempts.',
    );
  }

  /** Polls with backoff until a terminal status, the deadline, or retry exhaustion. */
  private async poll(analysisUuid: string, startedAt: number): Promise<AnalysisResponse> {
    let attempt = 0;
    let transientRetries = 0;
    let totalRetryWaitMs = 0;
    let pendingDelayMs: number | undefined;

    for (;;) {
      const elapsed = this.clock.now() - startedAt;
      if (elapsed >= POLLING_DEADLINE_MS) {
        throw new ActionError(
          ActionErrorCode.POLLING_DEADLINE,
          'Analysis did not reach a terminal status within the 305s deadline.',
        );
      }

      const delay = pendingDelayMs ?? backoffDelay(attempt);
      pendingDelayMs = undefined;
      attempt += 1;
      await this.clock.sleep(Math.min(delay, POLLING_DEADLINE_MS - elapsed));

      const outcome = await this.pollOnce(analysisUuid);
      if (outcome.kind === 'transient') {
        transientRetries += 1;
        if (transientRetries > MAX_TRANSIENT_RETRIES) {
          throw new ActionError(
            ActionErrorCode.API_TRANSIENT_EXHAUSTED,
            'Analysis polling failed after the maximum number of transient retries.',
          );
        }
        this.logger.warn(`transient polling failure, retry ${transientRetries}/${MAX_TRANSIENT_RETRIES}`);
        continue;
      }
      if (outcome.kind === 'retryable') {
        transientRetries += 1;
        const maxAttempts = MAX_TRANSIENT_RETRIES + 1;
        if (transientRetries > MAX_TRANSIENT_RETRIES) {
          throw new ActionError(
            ActionErrorCode.API_TRANSIENT_EXHAUSTED,
            retryFailureMessage(
              'polling the analysis',
              outcome.signal,
              { retry: false, failReason: 'attempts' },
              maxAttempts,
            ),
          );
        }
        const decision = planRetry(outcome.signal, transientRetries, totalRetryWaitMs, maxAttempts);
        if (!decision.retry || decision.waitMs === undefined) {
          throw new ActionError(
            ActionErrorCode.API_TRANSIENT_EXHAUSTED,
            retryFailureMessage('polling the analysis', outcome.signal, decision, maxAttempts),
          );
        }
        logRetry(
          this.logger,
          'analysis polling',
          outcome.signal,
          transientRetries + 1,
          maxAttempts,
          decision.waitMs,
        );
        totalRetryWaitMs += decision.waitMs;
        pendingDelayMs = decision.waitMs;
        continue;
      }

      transientRetries = 0;
      if (TERMINAL_STATUSES.has(outcome.response.status)) {
        return outcome.response;
      }
      this.logger.info(`analysis poll ${attempt} (status=${outcome.response.status})`);
    }
  }

  private async pollOnce(analysisUuid: string): Promise<
    | { kind: 'ok'; response: AnalysisResponse }
    | { kind: 'transient' }
    | { kind: 'retryable'; signal: RetrySignal }
  > {
    let response: Response;
    try {
      response = await this.fetchImpl(
        `${this.baseUrl}/v1/analyses/${encodeURIComponent(analysisUuid)}`,
        { method: 'GET', headers: this.headers() },
      );
    } catch {
      return { kind: 'transient' };
    }

    const text = await response.text();
    if (response.ok) {
      return { kind: 'ok', response: parseAnalysisBody(text) };
    }
    if (response.status === 429) {
      const signal = parseRetrySignal(429, text, response.headers, this.clock.now());
      if (isQuotaExceededSignal(signal)) {
        throw new ActionError(ActionErrorCode.QUOTA_EXCEEDED, QUOTA_EXCEEDED_MESSAGE);
      }
      return { kind: 'retryable', signal };
    }
    if (response.status === 503) {
      const signal = parseRetrySignal(503, text, response.headers, this.clock.now());
      return { kind: 'retryable', signal };
    }
    const classification = classifyResponse(response.status);
    if (classification.retryable) {
      return { kind: 'transient' };
    }
    throw this.httpError(response.status, 'polling the analysis');
  }

  private finish(response: AnalysisResponse): AnalysisResult {
    // Preserved first: the BYOK rejection keeps its existing code regardless of `errorCode`.
    if (response.status === 'LLM_OVERRIDE_REJECTED') {
      throw new ActionError(
        ActionErrorCode.LLM_OVERRIDE_REJECTED,
        'The BYOK LLM override was rejected by the analysis service.',
      );
    }
    if (response.status === 'FAILED') {
      const mapping = mapTerminalErrorCode(response.errorCode);
      if (mapping !== undefined) {
        // Fixed, allowlisted message only; `response.message`/body are never echoed or logged.
        this.logger.warn(`analysis failed (status=FAILED, errorCode=${response.errorCode ?? ''})`);
        throw new ActionError(mapping.code, mapping.message);
      }
    }
    const findings = toFindings(response);
    const minSeverityToBlock = policyThresholdOf(response);
    const blockingFindingsCount = policyBlockingCountOf(response);
    const coverage = parseAnalysisCoverage(response.analysisCoverage, this.logger);
    return {
      analysisUuid: response.analysisUuid,
      status: response.status,
      findings,
      highestSeverity: response.highestSeverity ?? computeHighestSeverity(findings),
      ...(minSeverityToBlock !== undefined ? { minSeverityToBlock } : {}),
      ...(blockingFindingsCount !== undefined ? { blockingFindingsCount } : {}),
      ...(coverage !== undefined ? { coverage } : {}),
    };
  }

  private httpError(status: number, operation: string): ActionError {
    const { code } = classifyResponse(status);
    return new ActionError(code, `HTTP ${status} while ${operation}.`);
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      'X-Request-Id': this.requestId,
      Accept: 'application/json',
      ...extra,
    };
  }
}

/** Backoff for the Nth poll (0-based): 2s, 4s, 8s, then capped at 10s. */
function backoffDelay(attempt: number): number {
  const index = Math.min(attempt, POLL_BACKOFF_MS.length - 1);
  return POLL_BACKOFF_MS[index] ?? POLL_BACKOFF_MS[POLL_BACKOFF_MS.length - 1] ?? 10_000;
}

function parseAnalysisBody(text: string): AnalysisResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ActionError(ActionErrorCode.VALIDATION, 'Analysis service returned a non-JSON response.');
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof (parsed as { analysisUuid?: unknown }).analysisUuid !== 'string' ||
    typeof (parsed as { status?: unknown }).status !== 'string'
  ) {
    throw new ActionError(ActionErrorCode.VALIDATION, 'Analysis service returned an unexpected response shape.');
  }
  return parsed as AnalysisResponse;
}
