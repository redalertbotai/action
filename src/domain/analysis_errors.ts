/**
 * Allowlist mapping a known terminal `errorCode` from the analysis API to a classified
 * `ActionErrorCode` and a fixed, actionable message.
 *
 * The `errorCode` received from the API is untrusted data: it is only ever used as a lookup key,
 * never interpolated into the returned message. Messages are static constants so a raw API
 * `message`, stack trace or response body can never leak into `ActionError` or logs.
 *
 * `LLM_OVERRIDE_REJECTED` is intentionally absent: it is handled explicitly before this mapping in
 * `ApiClient.finish` to preserve its existing contract.
 *
 * Zero I/O and no imports from adapters, HTTP modules or `@actions/*`.
 */
import { ActionErrorCode } from './errors';

/** Safe, fixed mapping for a known terminal analysis `errorCode`. */
export interface TerminalErrorMapping {
  readonly code: ActionErrorCode;
  readonly message: string;
}

/**
 * Fixed allowlist (Tech Spec §5.4). A `Map` is used instead of a plain object so prototype keys
 * such as `__proto__`, `constructor`, `toString` or `hasOwnProperty` can never resolve to a value.
 * Each message is a constant and never contains the received `errorCode` or any other input.
 */
const TERMINAL_ERRORS: ReadonlyMap<string, TerminalErrorMapping> = new Map<
  string,
  TerminalErrorMapping
>([
  [
    'MCP_RESPONSE_TRUNCATED',
    {
      code: ActionErrorCode.ANALYSIS_RESPONSE_TRUNCATED,
      message: 'Analysis response was truncated. Reduce the diff/context scope and try again.',
    },
  ],
  [
    'MCP_TIMEOUT',
    {
      code: ActionErrorCode.ANALYSIS_FAILED,
      message: 'The analysis timed out. Reduce the diff/context scope and try again.',
    },
  ],
  [
    'JOB_TIMEOUT',
    {
      code: ActionErrorCode.ANALYSIS_FAILED,
      message: 'The analysis timed out. Reduce the diff/context scope and try again.',
    },
  ],
  [
    'MCP_UNAVAILABLE',
    {
      code: ActionErrorCode.ANALYSIS_FAILED,
      message: 'The analysis service is temporarily unavailable. Try again later.',
    },
  ],
  [
    'MCP_INVALID_RESPONSE',
    {
      code: ActionErrorCode.ANALYSIS_FAILED,
      message: 'The analysis service returned an invalid response. Try again or contact support.',
    },
  ],
  [
    'MCP_REJECTED',
    {
      code: ActionErrorCode.ANALYSIS_FAILED,
      message: 'The analysis request was rejected. Review the action inputs and try again.',
    },
  ],
  [
    'JOB_LOST',
    {
      code: ActionErrorCode.ANALYSIS_FAILED,
      message: 'The analysis job was lost or interrupted. Try again.',
    },
  ],
  [
    'JOB_INTERRUPTED',
    {
      code: ActionErrorCode.ANALYSIS_FAILED,
      message: 'The analysis job was lost or interrupted. Try again.',
    },
  ],
  [
    'INTERNAL_ERROR',
    {
      code: ActionErrorCode.ANALYSIS_FAILED,
      message: 'The analysis failed due to an internal error. Try again or contact support.',
    },
  ],
]);

/**
 * Maps a terminal analysis `errorCode` to a safe `{ code, message }` pair.
 *
 * Returns `undefined` for `null`, `undefined`, an empty string, any unknown code and any prototype
 * key. The returned message is a fixed constant: it never echoes the received `errorCode`, the API
 * `message` or a stack trace.
 */
export function mapTerminalErrorCode(
  errorCode: string | null | undefined,
): TerminalErrorMapping | undefined {
  if (typeof errorCode !== 'string' || errorCode.length === 0) {
    return undefined;
  }

  return TERMINAL_ERRORS.get(errorCode);
}
