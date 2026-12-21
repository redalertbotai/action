const REDACTED = '***';
const MIN_SECRET_LENGTH = 4;

/**
 * Replaces exact occurrences of known secrets with `***`.
 * Empty or very short values are ignored to avoid masking unrelated text.
 */
export class Redactor {
  private readonly secrets: readonly string[];

  constructor(secrets: readonly string[]) {
    const unique = new Set(secrets.filter((s) => s.length >= MIN_SECRET_LENGTH));
    // Longest first so a secret that contains another one is fully masked.
    this.secrets = [...unique].sort((a, b) => b.length - a.length);
  }

  redact(input: string): string {
    let output = input;
    for (const secret of this.secrets) {
      output = output.split(secret).join(REDACTED);
    }
    return output;
  }
}

/** Returns the error message and stack with every known secret redacted. Never throws. */
export function redactError(error: unknown, redactor: Redactor): string {
  if (error instanceof Error) {
    const stack = error.stack ?? '';
    return redactor.redact(stack.length > 0 ? stack : error.message);
  }
  return redactor.redact(String(error));
}
