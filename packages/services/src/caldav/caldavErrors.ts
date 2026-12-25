// CalDAV failures and redaction (specs/caldav-calendar-accounts.md, "Failure semantics"): a code the
// Settings surface can show, and a message that never carries a password or an authorization value.
import type { CalDavFailureCode } from "@orvlet/shared/caldav";

export class CalDavError extends Error {
  readonly code: CalDavFailureCode;
  readonly status?: number;

  constructor(code: CalDavFailureCode, message: string, status?: number) {
    super(message);
    this.name = "CalDavError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export function redactCalDavText(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret.length >= 3) result = result.split(secret).join("[redacted]");
  }
  return result.replace(/Basic\s+[A-Za-z0-9+/=]+/gu, "Basic [redacted]").slice(0, 1_000);
}

export function toCalDavFailure(
  error: unknown,
  secrets: readonly string[],
): { code: CalDavFailureCode; message: string } {
  if (error instanceof CalDavError)
    return { code: error.code, message: redactCalDavText(error.message, secrets) };
  const message = error instanceof Error ? error.message : String(error);
  return {
    code: "network",
    message: redactCalDavText(message || "The CalDAV request failed.", secrets),
  };
}
