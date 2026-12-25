// HTTP requests of the account connectors' Slack and Google clients (specs/account-connectors.md,
// "Bounds"): one request to exactly the expected origin, no redirect followed, the answer read up
// to a byte bound, JSON parsed strictly. Nothing here retries.
import { ACCOUNT_LIMITS } from "@orvlet/shared/account-connectors";
import { accountError } from "./accountErrors.js";

export interface BoundedHttpOptions {
  fetch: typeof fetch;
  signal: AbortSignal;
  /** The only origin a request may go to; anything else is refused before it is sent. */
  origin: string;
  maxBytes?: number;
}

export interface BoundedHttpResponse {
  status: number;
  headers: Headers;
  body: Buffer;
}

export async function boundedRequest(
  options: BoundedHttpOptions,
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {},
): Promise<BoundedHttpResponse> {
  const target = new URL(url);
  if (target.origin !== options.origin) {
    throw accountError("invalid", `Orvlet only sends this account's requests to ${options.origin}.`);
  }
  const maxBytes = options.maxBytes ?? ACCOUNT_LIMITS.responseBytes;
  const response = await options.fetch(target, {
    method: init.method ?? "GET",
    headers: init.headers,
    body: init.body,
    redirect: "manual",
    signal: options.signal,
  });
  if (response.status >= 300 && response.status < 400) {
    throw accountError("network", `The service answered with a redirect (${response.status}), which Orvlet does not follow.`, { outcomeUncertain: false });
  }
  const chunks: Buffer[] = [];
  let total = 0;
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw accountError("malformed", `The service sent more than ${Math.round(maxBytes / 1_048_576)} MiB; nothing from it was used.`);
      }
      chunks.push(Buffer.from(value));
    }
  }
  return { status: response.status, headers: response.headers, body: Buffer.concat(chunks) };
}

/** Parses a JSON object body; anything else is `malformed`. */
export function parseJsonObject(body: Buffer, what: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    throw accountError("malformed", `${what} answered with something that is not JSON; nothing from it was used.`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw accountError("malformed", `${what} answered with JSON that is not an object; nothing from it was used.`);
  }
  return parsed as Record<string, unknown>;
}

export function stringField(record: Record<string, unknown>, key: string, what: string): string {
  const value = record[key];
  if (typeof value !== "string") throw accountError("malformed", `${what} is missing "${key}"; nothing from it was used.`);
  return value;
}

export function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function arrayField(record: Record<string, unknown>, key: string, what: string): unknown[] {
  const value = record[key];
  if (!Array.isArray(value)) throw accountError("malformed", `${what} is missing the "${key}" list; nothing from it was used.`);
  return value;
}

export function recordItem(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw accountError("malformed", `${what} contains an item that is not an object; nothing from it was used.`);
  }
  return value as Record<string, unknown>;
}

/** HTTP status → failure code for Slack-, Gmail- and Drive-style APIs (specs/account-connectors.md, "Failure semantics"). */
export function failureForStatus(status: number, what: string, detail: string): never {
  const text = detail.replace(/\s+/gu, " ").trim().slice(0, 200);
  if (status === 401) throw accountError("auth", `${what} rejected the saved sign-in (HTTP 401).`);
  if (status === 403) throw accountError("scope", `${what} refused the operation for missing permission (HTTP 403${text ? `: ${text}` : ""}).`);
  if (status === 404) throw accountError("notFound", `${what} has no such item (HTTP 404).`);
  if (status === 400 || status === 422) throw accountError("malformed", `${what} refused the request (HTTP ${status}${text ? `: ${text}` : ""}).`, { outcomeUncertain: false });
  if (status === 429) throw accountError("network", `${what} is rate limiting requests (HTTP 429); try again later.`, { outcomeUncertain: false });
  throw accountError("network", `${what} answered HTTP ${status}${text ? `: ${text}` : ""}.`, {
    outcomeUncertain: (status >= 200 && status < 300) || status >= 500,
  });
}
