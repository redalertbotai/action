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
