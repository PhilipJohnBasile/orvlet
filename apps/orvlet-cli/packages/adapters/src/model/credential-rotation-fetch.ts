// Credential pool rotation at the HTTP layer (specs/credential-pools.md, "Rotation (agent)").
//
// When a provider answers a request with a rate-limit, quota or invalid-key response and the request
// used a key of a credential pool, the identical request (same URL, body and headers) is sent again
// with the next key of the same provider. Only the credential header whose value is the key changes,
// so the provider, endpoint, protocol and model of the request can never change here.

import {
  ModelFailureReason as ModelFailureReasonValue,
  type Logger,
  type ModelCredentialRotation,
} from "@orvlet/contracts";
import { getProviderBusinessCodeMapping } from "./failure-provider-business-codes.js";

type ProviderFetch = typeof globalThis.fetch;

export type CredentialResponseOutcome = "rate_limited" | "invalid";

const MAX_ERROR_BODY_CHARS = 16_000;

/** Whether a response means the key is rate limited, out of quota or invalid; undefined otherwise. */
export async function classifyCredentialResponse(
  response: Response,
): Promise<CredentialResponseOutcome | undefined> {
  if (response.status === 429 || response.status === 402) return "rate_limited";
  if (response.status === 401) return "invalid";
  if (response.status !== 400 && response.status !== 403) return undefined;
  const code = await readErrorCode(response);
  if (!code) return undefined;
  if (code === "invalid_api_key") return "invalid";
  return getProviderBusinessCodeMapping(code)?.reason === ModelFailureReasonValue.RateLimited
    ? "rate_limited"
    : undefined;
}

/**
 * The longest cooldown the Host applies (specs/credential-pools.md, 1 h). Longer server values are
 * clamped here so the reported outcome always stays inside the protocol's bound.
 */
export const MAX_REPORTED_RETRY_AFTER_MS = 60 * 60 * 1_000;

/**
 * `retry-after-ms`, else `Retry-After` in seconds or as an HTTP date; undefined when absent.
 * The result is an integer within 0 – 1 h.
 */
export function parseRetryAfterMs(headers: Headers, now: number = Date.now()): number | undefined {
  const clamp = (value: number) => Math.min(MAX_REPORTED_RETRY_AFTER_MS, Math.max(0, Math.round(value)));
  const milliseconds = Number(headers.get("retry-after-ms"));
  if (headers.has("retry-after-ms") && Number.isFinite(milliseconds) && milliseconds >= 0) {
    return clamp(milliseconds);
  }
  const value = headers.get("retry-after")?.trim();
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?$/u.test(value)) return clamp(Number(value) * 1_000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : clamp(date - now);
}

async function readErrorCode(response: Response): Promise<string | undefined> {
  try {
    const text = (await response.clone().text()).slice(0, MAX_ERROR_BODY_CHARS);
    const body = JSON.parse(text) as unknown;
    const record = isRecord(body) ? body : undefined;
    const error = isRecord(record?.error) ? record.error : record;
    for (const candidate of [error?.code, error?.type, record?.code, record?.type]) {
      if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    }
  } catch {
    // A body that is not JSON carries no self-describing code.
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isReplayableBody(body: RequestInit["body"]): boolean {
  return (
    body === undefined ||
    body === null ||
    typeof body === "string" ||
    body instanceof Uint8Array ||
    body instanceof ArrayBuffer ||
    body instanceof URLSearchParams
  );
}

/** The headers every supported protocol sends the API key in (besides user-configured ones). */
const KNOWN_CREDENTIAL_HEADERS = ["authorization", "x-api-key", "api-key", "x-goog-api-key"] as const;

/**
 * Replaces the key only in credential headers whose whole value is the key, or `Bearer <key>`.
 * Other headers, and credential headers holding anything else, are sent unchanged, so a short key
 * that happens to occur inside another header value never alters it.
 */
export function withRotatedKey(
  headers: HeadersInit | undefined,
  fromKey: string,
  toKey: string,
  credentialHeaderNames: readonly string[] = [],
): Headers {
  const next = new Headers(headers);
  const names = new Set([...KNOWN_CREDENTIAL_HEADERS, ...credentialHeaderNames.map((name) => name.toLowerCase())]);
  for (const name of names) {
    const value = next.get(name);
    if (value === null) continue;
    if (value === fromKey) {
      next.set(name, toKey);
      continue;
    }
    const bearer = /^(Bearer)[ ]+(.*)$/iu.exec(value);
    if (bearer && bearer[2] === fromKey) next.set(name, `${bearer[1]} ${toKey}`);
  }
  return next;
}

export function createCredentialRotationFetch(
  fetch: ProviderFetch,
  options: {
    readonly providerId: string;
    /** The key the request was built with. */
    readonly apiKey: string;
    /** User-configured header names that may carry the key, besides the protocol's own. */
    readonly credentialHeaderNames?: readonly string[];
    readonly rotate: ModelCredentialRotation;
    /** Registers a rotated key with the request's credential redactor before it is sent. */
    readonly onKeyRotated?: (apiKey: string) => void;
    readonly logger?: Logger;
  },
): ProviderFetch {
  // An empty key cannot be told apart from an absent one; such a request is never rotated.
  if (!options.apiKey.trim()) return fetch;
  return async (input, init) => {
    // The key inside this request's headers; the SDK builds every request with the bound key.
    let currentKey = options.apiKey;
    const replay = input instanceof Request ? input.clone() : undefined;
    let response = await fetch(input, init);
    if (!isReplayableBody(init?.body)) return response;
    // The headers of the request as last sent; each rotation replaces only the key inside them.
    let initHeaders: HeadersInit | undefined = init?.headers;
    let requestHeaders: HeadersInit | undefined = replay?.headers;
    for (;;) {
      // A redirected response came from another URL, possibly another origin that received the
      // key's header. Never send further pool keys after it; it takes the normal failure path.
      if (response.redirected) return response;
      const outcome = await classifyCredentialResponse(response);
      if (!outcome) return response;
      const retryAfterMs = outcome === "rate_limited" ? parseRetryAfterMs(response.headers) : undefined;
      const next = await options.rotate({
        outcome,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      });
      // A pool never rotates to an empty key (the Host refuses to pool them as well).
      if (!next || !next.apiKey.trim()) return response;
      await response.body?.cancel().catch(() => undefined);
      options.onKeyRotated?.(next.apiKey);
      options.logger?.warn("Provider key was rate limited or rejected; sending the request with another key of the same provider", {
        event: "model.credential.rotated",
        module: "adapters.model",
        providerId: options.providerId,
        fromKeyId: next.fromKeyId,
        toKeyId: next.keyId,
        outcome,
        statusCode: response.status,
      });
      const fromKey = currentKey;
      currentKey = next.apiKey;
      initHeaders = init?.headers === undefined ? undefined : withRotatedKey(initHeaders, fromKey, currentKey, options.credentialHeaderNames);
      if (replay) {
        requestHeaders = withRotatedKey(requestHeaders, fromKey, currentKey, options.credentialHeaderNames);
        response = await fetch(
          new Request(replay.clone(), { headers: requestHeaders }),
          init === undefined ? undefined : { ...init, headers: initHeaders ?? requestHeaders },
        );
      } else {
        response = await fetch(input, { ...init, headers: initHeaders });
      }
    }
  };
}
