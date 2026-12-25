import { timingSafeEqual } from "node:crypto";
import {
  CHATGPT_PLAN_CALLBACK_PATH,
  CHATGPT_PLAN_JWKS_ENDPOINT,
  ChatGptPlanAuthError,
} from "./chatgptPlanOAuthTypes.js";

export { closeServer, listenLoopback } from "./chatgptPlanOAuthLoopback.js";

export function validateHostId(hostId: string): void {
  if (!/^(?:urn:uuid:[0-9a-f-]{36}|urn:ietf:params:oauth:jwk-thumbprint:[A-Za-z0-9_-]+|did:key:z[1-9A-HJ-NP-Za-km-z]+)$/u.test(hostId)) {
    throw new ChatGptPlanAuthError("invalid-host-id", "The ChatGPT host identifier is invalid.");
  }
}

export function validateLoopbackRedirectUri(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ChatGptPlanAuthError("invalid-redirect-uri", "ChatGPT sign-in requires a loopback callback on this device.");
  }
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== CHATGPT_PLAN_CALLBACK_PATH
  ) {
    throw new ChatGptPlanAuthError("invalid-redirect-uri", "ChatGPT sign-in requires the exact 127.0.0.1 callback path.");
  }
  return url;
}

export function validateCallbackUrl(value: string, redirectUri: string, expectedState: string): { url: URL; error: boolean } {
  const redirect = validateLoopbackRedirectUri(redirectUri);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ChatGptPlanAuthError("invalid-callback", "The ChatGPT sign-in response is invalid.");
  }
  if (url.origin !== redirect.origin || url.pathname !== redirect.pathname || url.hash) {
    throw new ChatGptPlanAuthError("invalid-callback", "The ChatGPT sign-in response did not use the original callback.");
  }
  const states = url.searchParams.getAll("state");
  if (states.length !== 1 || !constantTimeTextEqual(states[0]!, expectedState)) {
    throw new ChatGptPlanAuthError("state-mismatch", "The ChatGPT sign-in response did not match the request you started.");
  }
  const errors = url.searchParams.getAll("error");
  if (errors.length > 1) throw new ChatGptPlanAuthError("invalid-callback", "The ChatGPT sign-in response is invalid.");
  return { url, error: errors.length === 1 };
}

export function exactlyOne(url: URL, name: string, required = true): string | undefined {
  const values = url.searchParams.getAll(name);
  if (!required && values.length === 0) return undefined;
  if (values.length !== 1 || !values[0]) {
    throw new ChatGptPlanAuthError("invalid-callback", "The ChatGPT sign-in response is incomplete or ambiguous.");
  }
  return values[0];
}

export async function readOAuthJson(response: Response, fallback: string): Promise<Record<string, unknown>> {
  if (!response.ok) {
    let code = "request-failed";
    try {
      const body = await response.json() as unknown;
      if (isRecord(body) && typeof body.error === "string" && /^[a-zA-Z0-9_.-]{1,80}$/u.test(body.error)) code = body.error;
    } catch {
      // OAuth error bodies can contain request details; expose only a safe error code.
    }
    throw new ChatGptPlanAuthError(code, fallback);
  }
  try {
    const body = await response.json() as unknown;
    if (isRecord(body)) return body;
  } catch {
    // Do not forward raw provider output.
  }
  throw new ChatGptPlanAuthError("invalid-response", fallback);
}

export async function loadChatGptPlanJwks(fetchImpl: typeof fetch): Promise<readonly Record<string, unknown>[]> {
  const response = await fetchImpl(CHATGPT_PLAN_JWKS_ENDPOINT, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new ChatGptPlanAuthError("jwks-unavailable", "OpenAI's ID token signing keys are unavailable.");
  const body = await response.json() as unknown;
  if (!isRecord(body) || !Array.isArray(body.keys) || !body.keys.every(isRecord)) {
    throw new ChatGptPlanAuthError("invalid-jwks", "OpenAI returned an invalid ID token key set.");
  }
  return body.keys;
}

export function parseJwtPart(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
    if (isRecord(parsed)) return parsed;
  } catch {
    // The token is untrusted input; never forward its contents.
  }
  throw new ChatGptPlanAuthError("invalid-id-token", "ChatGPT returned an invalid ID token.");
}

export function requireString(value: unknown, message: string): string {
  if (typeof value !== "string" || !value.trim()) throw new ChatGptPlanAuthError("invalid-token-response", message);
  return value;
}

export function finitePositiveNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new ChatGptPlanAuthError("invalid-token-expiry", "ChatGPT returned an invalid token expiry.");
  }
  return value;
}

export function scopeList(scope: string): string[] {
  return [...new Set(scope.split(/\s+/u).map((part) => part.trim()).filter(Boolean))].sort();
}

export function constantTimeTextEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
