// Failures of account connector calls (specs/account-connectors.md, "Failure semantics"): a stable
// code the tools and Settings branch on, and English text that never carries a secret.
import type { AccountErrorCode, AccountFailure } from "@orvlet/shared/account-connectors";

export class AccountConnectorError extends Error {
  readonly outcomeUncertain: boolean | undefined;

  constructor(
    readonly code: AccountErrorCode,
    message: string,
    options?: { outcomeUncertain?: boolean },
  ) {
    super(message);
    this.name = "AccountConnectorError";
    this.outcomeUncertain = options?.outcomeUncertain;
  }
}

export const accountError = (
  code: AccountErrorCode,
  message: string,
  options?: { outcomeUncertain?: boolean },
): AccountConnectorError => new AccountConnectorError(code, message, options);

/** Replaces every secret (and its base64 and URL-encoded forms) with `[redacted]`. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue;
    for (const form of new Set([secret, Buffer.from(secret, "utf8").toString("base64"), encodeURIComponent(secret)])) {
      result = result.split(form).join("[redacted]");
    }
  }
  return result;
}

function rawErrorCode(error: unknown): string | undefined {
  const direct = (error as { code?: unknown } | null)?.code;
  if (typeof direct === "string") return direct;
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof cause === "string" ? cause : undefined;
}

export function isPreConnectTransportError(error: unknown): boolean {
  const code = rawErrorCode(error);
  if (!code) return false;
  if (code === "EOFFLINE") return true;
  if (/^(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EADDRNOTAVAIL)$/u.test(code)) return true;
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/u.test(code)) return true;
  return false;
}

/**
 * Wraps an outbound HTTP write POST whose bytes may have reached the service. Explicit 3xx/4xx/auth/scope
 * rejections and pre-connect socket errors stay retryable; timeouts, mid-flight drops, 5xx and malformed 2xx
 * answers mark `outcomeUncertain: true`.
 */
export async function withUncertainWriteOutcome<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AccountConnectorError) {
      if (error.outcomeUncertain !== undefined) throw error;
      if (error.code === "network" || error.code === "malformed") {
        throw new AccountConnectorError(error.code, error.message, { outcomeUncertain: true });
      }
      throw error;
    }
    if (isPreConnectTransportError(error)) throw error;
    const base = toAccountFailure(error, []);
    throw new AccountConnectorError(base.code, base.message, { outcomeUncertain: true });
  }
}

/** A failure answer from any error; unknown errors become `network` with a fixed text. */
export function toAccountFailure(error: unknown, secrets: readonly string[]): AccountFailure {
  if (error instanceof AccountConnectorError) {
    return {
      ok: false,
      code: error.code,
      message: redactSecrets(error.message, secrets).slice(0, 1_000),
      ...(error.outcomeUncertain ? { outcomeUncertain: true } : {}),
    };
  }
  const code = rawErrorCode(error);
  if (code === "EOFFLINE") {
    return { ok: false, code: "offline", message: "Work offline is on, so Orvlet does not connect to this account. Turn off Work offline to use it." };
  }
  if (typeof code === "string" && /^(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE)$/u.test(code)) {
    return { ok: false, code: "network", message: `The service could not be reached (${code}).` };
  }
  if (typeof code === "string" && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/u.test(code)) {
    return { ok: false, code: "network", message: "The server's TLS certificate could not be verified, so nothing was sent." };
  }
  if ((error as { name?: unknown } | null)?.name === "AbortError" || (error as { name?: unknown } | null)?.name === "TimeoutError") {
    return { ok: false, code: "network", message: "The service did not answer within 30 seconds." };
  }
  const text = error instanceof Error ? error.message : String(error);
  return { ok: false, code: "network", message: redactSecrets(`The request failed: ${text}`, secrets).slice(0, 1_000) };
}
