// Bounded HTTPS requests for account connectors (specs/account-connectors.md, "Bounds"): 30 s per
// call, at most 8 MiB read, no redirect followed, only hosts the caller allowed, no retry. The
// caller passes its own `fetch` in tests; Work offline is enforced by the process guard, whose
// refusals surface as EOFFLINE and become the `offline` failure.
import { ACCOUNT_LIMITS, type AccountErrorCode } from "@orvlet/shared/account-connectors";
import { accountError } from "./accountErrors.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface HttpJsonOptions {
  fetch?: FetchLike;
  /** Hosts a request may go to; anything else is refused before any connection. */
  allowedHosts: readonly string[];
  timeoutMs?: number;
  maxBytes?: number;
}

export interface HttpResult {
  status: number;
  headers: Headers;
  /** The body, decoded as UTF-8 (lossy), at most `maxBytes`. */
  text: string;
  /** The raw body, for content whose encoding must be checked. */
  bodyBytes: Uint8Array;
  bytes: number;
}

function hostAllowed(url: URL, allowed: readonly string[]): boolean {
  const host = url.hostname.toLowerCase();
  return allowed.some((entry) => {
    const candidate = entry.toLowerCase();
    return host === candidate || host.endsWith(`.${candidate}`);
  });
}

async function readBounded(response: Response, maxBytes: number): Promise<{ text: string; bodyBytes: Uint8Array; bytes: number }> {
  const reader = response.body?.getReader();
  if (!reader) return { text: "", bodyBytes: new Uint8Array(0), bytes: 0 };
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw accountError("malformed", `The service answered with more than ${Math.round(maxBytes / 1_048_576)} MiB, so nothing from it was used.`);
    }
    chunks.push(value);
  }
  const bodyBytes = Buffer.concat(chunks);
  return { text: bodyBytes.toString("utf8"), bodyBytes: new Uint8Array(bodyBytes), bytes: total };
}

/** One request; the caller interprets the status. Throws an `AccountConnectorError` for transport problems. */
export async function httpRequest(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array; signal?: AbortSignal },
  options: HttpJsonOptions,
): Promise<HttpResult> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && /^(?:127\.0\.0\.1|localhost|\[::1\])$/u.test(parsed.hostname))) {
    throw accountError("resource", "Account connectors only contact https:// services.");
  }
  if (!hostAllowed(parsed, options.allowedHosts)) {
    throw accountError("resource", `This account does not use the host ${parsed.hostname}, so nothing was sent.`);
  }
  const timeout = AbortSignal.timeout(options.timeoutMs ?? ACCOUNT_LIMITS.callTimeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const fetchImpl = options.fetch ?? fetch;
  const response = await fetchImpl(parsed.toString(), {
    method: init.method ?? "GET",
    headers: init.headers,
    ...(init.body !== undefined ? { body: init.body } : {}),
    redirect: "manual",
    signal,
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw accountError("malformed", "The service answered with a redirect, which Orvlet does not follow.", { outcomeUncertain: false });
  }
  const body = await readBounded(response, options.maxBytes ?? ACCOUNT_LIMITS.responseBytes);
  return { status: response.status, headers: response.headers, ...body };
}

/** Parses a JSON object body; anything else is `malformed`. */
export function parseJsonObject(text: string, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw accountError("malformed", `${what} was not valid JSON, so nothing from it was used.`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw accountError("malformed", `${what} was not a JSON object, so nothing from it was used.`);
  }
  return value as Record<string, unknown>;
}

/** Maps an HTTP status of a service answer to the failure code the spec names. */
export function statusFailure(status: number, text: string, what: string): never {
  const code: AccountErrorCode = status === 401 ? "auth" : status === 403 ? "scope" : status === 404 ? "notFound" : "network";
  let detail = "";
  try {
    const body = JSON.parse(text) as { error?: { message?: unknown; code?: unknown } | string; error_description?: unknown };
    const message = typeof body.error === "object" && body.error ? body.error.message : body.error_description ?? body.error;
    if (typeof message === "string") detail = `: ${message.slice(0, 200)}`;
  } catch {
    detail = "";
  }
  const base =
    code === "auth"
      ? `${what} rejected the saved sign-in (HTTP 401)${detail}. Sign in again in Settings → Connectors → Accounts.`
      : code === "scope"
        ? `${what} refused the operation for missing permission (HTTP 403)${detail}.`
        : code === "notFound"
          ? `${what} has no such item (HTTP 404)${detail}.`
          : `${what} answered HTTP ${status}${detail}.`;
  throw accountError(code, base, { outcomeUncertain: (status >= 200 && status < 300) || status >= 500 });
}

export function expectOk(result: HttpResult, what: string): HttpResult {
  if (result.status < 200 || result.status >= 300) statusFailure(result.status, result.text, what);
  return result;
}

export function str(value: unknown, max = 4_000): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

export function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}
