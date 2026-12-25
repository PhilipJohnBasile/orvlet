import { validateHeaderName, validateHeaderValue } from "node:http";
import { ModelErrorCode, ModelProtocolError } from "@orvlet/contracts";

interface ModelCredentialValues {
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Native validators may include the invalid value in their errors; never propagate those errors. */
export function validateModelCredentialHeaders(credentials: ModelCredentialValues): void {
  try {
    if (credentials.apiKey !== undefined) {
      if (typeof credentials.apiKey !== "string") throw new Error();
      validateHeaderValue("Authorization", credentials.apiKey);
    }
    for (const [name, value] of Object.entries(credentials.headers ?? {})) {
      if (typeof value !== "string") throw new Error();
      validateHeaderName(name);
      validateHeaderValue(name, value);
    }
  } catch {
    throw new ModelProtocolError(
      ModelErrorCode.InvalidModelRequest,
      "Provider credentials contain an invalid HTTP header name or value. Review the API key and custom headers in Settings.",
    );
  }
}

/**
 * Headers that describe the client or the request, never a credential. Their values are not
 * redacted from diagnostics: redacting "Orvlet/1.0" or an X-Title would blank every occurrence of
 * that text and hide what was actually sent (specs/request-inspector.md).
 */
const NON_CREDENTIAL_HEADERS = new Set([
  "user-agent",
  "x-title",
  "content-type",
  "accept",
  "anthropic-version",
  "anthropic-beta",
  "openai-beta",
]);

/** The request-local closure is safe to copy with the resolved model; its secrets are not serializable. */
export function createModelCredentialDiagnosticRedactor(
  credentials: ModelCredentialValues,
): ((value: string) => string) | undefined {
  const values = new Set<string>();
  const add = (value: string | undefined) => {
    if (!value) return;
    for (const candidate of [value, value.trim()]) {
      if (!candidate) continue;
      values.add(candidate);
      values.add(JSON.stringify(candidate).slice(1, -1));
      values.add(encodeURIComponent(candidate));
    }
  };
  add(credentials.apiKey);
  for (const [name, value] of Object.entries(credentials.headers ?? {})) {
    if (NON_CREDENTIAL_HEADERS.has(name.toLowerCase())) continue;
    add(value);
    if (/^(?:proxy-)?authorization$/i.test(name)) {
      add(/^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(value.trim())?.[1]);
    }
  }
  if (values.size === 0) return undefined;
  const matcher = new RegExp(
    [...values].sort((left, right) => right.length - left.length)
      .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
    "g",
  );
  return (value) => value.replace(matcher, "[redacted]");
}
