/**
 * Classified error codes used across the action.
 * Messages must never interpolate raw input values, diffs or secrets.
 */
export enum ActionErrorCode {
  INVALID_INPUT = 'INVALID_INPUT',
  BYOK_PARTIAL = 'BYOK_PARTIAL',
  INSECURE_URL = 'INSECURE_URL',
  MISSING_SHAS = 'MISSING_SHAS',
  GIT_SHALLOW_CLONE = 'GIT_SHALLOW_CLONE',
  PAYLOAD_BUDGET_EXCEEDED = 'PAYLOAD_BUDGET_EXCEEDED',
  VALIDATION = 'VALIDATION',
  PAYLOAD_TOO_LARGE = 'PAYLOAD_TOO_LARGE',
  /** Non-blocking diagnostic: the context slice reached its character budget. Never used with `setFailed`. */
  CONTEXT_BUDGET = 'CONTEXT_BUDGET',
  AUTH_FORBIDDEN = 'AUTH_FORBIDDEN',
  LLM_OVERRIDE_REJECTED = 'LLM_OVERRIDE_REJECTED',
  QUOTA_EXCEEDED = 'QUOTA_EXCEEDED',
  API_TRANSIENT_EXHAUSTED = 'API_TRANSIENT_EXHAUSTED',
  POLLING_DEADLINE = 'POLLING_DEADLINE',
  ANALYSIS_RESULT_UNAVAILABLE = 'ANALYSIS_RESULT_UNAVAILABLE',
  /** Terminal analysis failure mapped from a known `errorCode` (Fase 05). */
  ANALYSIS_FAILED = 'ANALYSIS_FAILED',
  /** Terminal analysis failure caused by a truncated response (e.g. `MCP_RESPONSE_TRUNCATED`). */
  ANALYSIS_RESPONSE_TRUNCATED = 'ANALYSIS_RESPONSE_TRUNCATED',
  /**
   * Non-blocking diagnostic: existing review threads could not be read, so inline comments and
   * thread resolution were skipped. Never used with `setFailed` on its own.
   */
  THREAD_READ_UNAVAILABLE = 'THREAD_READ_UNAVAILABLE',
}

/** Error with a stable, classified `code`. The message is kept safe for logs by callers. */
export class ActionError extends Error {
  readonly code: ActionErrorCode;

  constructor(code: ActionErrorCode, message: string) {
    super(message);
    this.name = 'ActionError';
    this.code = code;
  }
}

/**
 * Failure while reading existing review threads.
 * Carries only a safe HTTP status (when known) and a retryability flag; never a raw error body,
 * headers, login or token. `undefined` status is treated as transient (network/timeout).
 */
export class ThreadReadError extends Error {
  readonly status: number | undefined;
  readonly retryable: boolean;
  constructor(status?: number) {
    super(status === undefined ? 'Thread read failed.' : `Thread read failed (status ${status}).`);
    this.name = 'ThreadReadError';
    this.status = status;
    this.retryable = status === undefined || status === 408 || status === 429 || status >= 500;
  }
}
