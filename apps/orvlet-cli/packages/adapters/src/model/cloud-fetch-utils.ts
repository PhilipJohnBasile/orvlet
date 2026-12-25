// Shared helpers of the Bedrock and Vertex AI request layers (specs/cloud-provider-credentials.md).

import { ModelErrorCode } from "@orvlet/contracts";
import { AiSdkModelAdapterError } from "./errors.js";

export type ProviderFetch = typeof globalThis.fetch;

export interface CapturedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: string | undefined;
  readonly init: RequestInit | undefined;
}

/** Reads a request the AI SDK built (URL string and init, or a Request) into plain parts. */
export async function readProviderRequest(
  input: Parameters<ProviderFetch>[0],
  init: RequestInit | undefined,
): Promise<CapturedRequest> {
  if (input instanceof Request) {
    const merged = new Request(input, init);
    const body = merged.body ? await merged.text() : undefined;
    return { url: merged.url, method: merged.method, headers: new Headers(merged.headers), body, init };
  }
  const url = typeof input === "string" ? input : input.href;
  const method = (init?.method ?? "GET").toUpperCase();
  const headers = new Headers(init?.headers);
  const raw = init?.body;
  let body: string | undefined;
  if (raw === undefined || raw === null) body = undefined;
  else if (typeof raw === "string") body = raw;
  else if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) body = new TextDecoder().decode(raw);
  else if (raw instanceof URLSearchParams) body = raw.toString();
  else {
    throw new AiSdkModelAdapterError(
      ModelErrorCode.InvalidModelRequest,
      "This provider needs the whole request body before it is sent; a streamed body is not supported.",
    );
  }
  return { url, method, headers, body, init };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function jsonResponse(status: number, body: unknown, headers?: HeadersInit): Response {
  const next = new Headers(headers);
  next.set("content-type", "application/json");
  next.delete("content-length");
  next.delete("content-encoding");
  return new Response(JSON.stringify(body), { status, headers: next });
}

/** `ThrottlingException` from `x-amzn-ErrorType: ThrottlingException:http://…` or a body `__type`. */
export function awsErrorName(headers: Headers, body: unknown): string | undefined {
  const header = headers.get("x-amzn-errortype")?.split(":")[0]?.trim();
  if (header) return header;
  const type = isRecord(body) ? body.__type ?? body.code : undefined;
  if (typeof type === "string" && type.trim()) return type.split("#").pop()!.split(":")[0]!.trim();
  return undefined;
}

export function awsErrorMessage(body: unknown, fallback: string): string {
  if (isRecord(body)) {
    for (const key of ["message", "Message"]) {
      const value = body[key];
      if (typeof value === "string" && value.trim()) return value.trim().slice(0, 2_000);
    }
  }
  return fallback;
}

/** An AWS error name or Google status as the Anthropic error type the failure classifier knows. */
export function anthropicErrorType(name: string | undefined, status: number): string {
  const value = (name ?? "").toLowerCase();
  if (value.includes("throttl") || value.includes("quota") || value === "resource_exhausted" || status === 429) {
    return "rate_limit_error";
  }
  if (value.includes("expiredtoken") || value.includes("unrecognizedclient") || value === "unauthenticated" || status === 401) {
    return "authentication_error";
  }
  if (value.includes("accessdenied") || value === "permission_denied" || status === 403) return "permission_error";
  if (value.includes("notfound") || value === "not_found" || status === 404) return "not_found_error";
  if (value.includes("serviceunavailable") || value.includes("modelnotready") || value === "unavailable" || status === 503) {
    return "overloaded_error";
  }
  if (value.includes("validation") || value === "invalid_argument" || status === 400) return "invalid_request_error";
  if (value.includes("timeout") || status === 408) return "timeout_error";
  return "api_error";
}

/** Rewrites an AWS error response so the SDK and the failure classifier read it like any provider's. */
export async function normalizeAwsErrorResponse(
  response: Response,
  dialect: "anthropic" | "openai",
): Promise<Response> {
  const text = await response.text().catch(() => "");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const name = awsErrorName(response.headers, body);
  const message = awsErrorMessage(body, `The provider returned HTTP ${response.status}.`);
  const type = anthropicErrorType(name, response.status);
  const normalized =
    dialect === "anthropic"
      ? { type: "error", error: { type, message } }
      : { error: { message, type, ...(name ? { code: name } : {}) } };
  return jsonResponse(response.status, normalized, response.headers);
}

/** Rewrites a Google API error (`{ error: { code, message, status } }`) into the Anthropic shape. */
export async function normalizeGoogleErrorResponse(response: Response): Promise<Response> {
  const text = await response.text().catch(() => "");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const record = Array.isArray(body) ? body[0] : body;
  const error = isRecord(record) && isRecord(record.error) ? record.error : undefined;
  // An Anthropic-shaped error from the model itself passes through unchanged.
  if (!error || typeof error.status !== "string") {
    return new Response(text, { status: response.status, headers: response.headers });
  }
  const message =
    typeof error.message === "string" && error.message.trim()
      ? error.message.trim().slice(0, 2_000)
      : `The provider returned HTTP ${response.status}.`;
  return jsonResponse(
    response.status,
    { type: "error", error: { type: anthropicErrorType(error.status.toLowerCase(), response.status), message } },
    response.headers,
  );
}

export function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/u, "");
}

/** Headers the Anthropic SDK adds for its own API that Bedrock and Vertex AI do not take. */
export const ANTHROPIC_DIRECT_ONLY_HEADERS = ["x-api-key", "anthropic-version"] as const;
