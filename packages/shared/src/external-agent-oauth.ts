// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// External-agent OAuth PKCE authorization-code URL builder and strict redirect validation
// (specs/composer-and-thread-ergonomics.md). Pure, adapter-agnostic and secret-free: it never
// generates or stores a verifier, token, authorization code or state value.

export const EXTERNAL_AGENT_OAUTH_CALLBACK_PATH = "/oauth/callback";
export const EXTERNAL_AGENT_OAUTH_MAX_URL_LENGTH = 2048;
export const EXTERNAL_AGENT_OAUTH_MAX_STATE_LENGTH = 512;
export const EXTERNAL_AGENT_OAUTH_MIN_STATE_LENGTH = 16;
export const EXTERNAL_AGENT_OAUTH_MAX_TTL_MS = 5 * 60_000;

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
// Control characters and raw whitespace can never appear in a value we build or compare.
// eslint-disable-next-line no-control-regex
const CONTROL_OR_SPACE_RE = /[\u0000-\u001f\u007f\s]/u;
const STATE_RE = /^[A-Za-z0-9._~-]+$/u;
// RFC 7636 S256: base64url(sha256(verifier)) is always 43 characters.
const S256_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/u;
const SCOPE_RE = /^[\u0021-\u007e]+$/u;
const RESERVED_AUTHORIZATION_PARAMS = new Set([
  "response_type",
  "client_id",
  "redirect_uri",
  "state",
  "code_challenge",
  "code_challenge_method",
  "scope",
  "resource",
  "prompt",
]);

export interface ExternalAgentOAuthUrlCheck {
  ok: boolean;
  url?: string;
  origin?: string;
  hostname?: string;
  isLoopback?: boolean;
  reason?: string;
}

export interface ExternalAgentOAuthAuthorizationInput {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scopes?: readonly string[];
  resource?: string;
  prompt?: "consent" | "none" | "select_account";
  /** Extra non-reserved query parameters (for example a vendor tenant hint). */
  extraParams?: Readonly<Record<string, string>>;
}

export interface ExternalAgentOAuthAuthorizationResult {
  ok: boolean;
  url?: string;
  origin?: string;
  reason?: string;
}

export function isLoopbackOAuthHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname.toLowerCase());
}

function checkAbsoluteUrl(rawUrl: string, label: string): ExternalAgentOAuthUrlCheck {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, reason: `${label} is empty.` };
  if (trimmed.length > EXTERNAL_AGENT_OAUTH_MAX_URL_LENGTH) {
    return { ok: false, reason: `${label} exceeds the maximum length.` };
  }
  if (CONTROL_OR_SPACE_RE.test(trimmed)) {
    return { ok: false, reason: `${label} contains invalid whitespace or control characters.` };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: `${label} is malformed.` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: `${label} must not embed credentials.` };
  }
  if (parsed.hash) {
    return { ok: false, reason: `${label} must not contain a fragment.` };
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) return { ok: false, reason: `${label} is missing a hostname.` };
  const isLoopback = isLoopbackOAuthHostname(hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    return { ok: false, reason: `${label} must use https:// or an explicit loopback http:// address.` };
  }
  return { ok: true, url: parsed.toString(), origin: parsed.origin, hostname, isLoopback };
}

/** Validates an OAuth authorization or token endpoint (https, or loopback http for a local server). */
export function validateExternalAgentOAuthEndpoint(rawUrl: string): ExternalAgentOAuthUrlCheck {
  return checkAbsoluteUrl(rawUrl, "The OAuth endpoint");
}

/**
 * Validates a loopback redirect URI: `http://127.0.0.1:<port>/<path>` (or localhost / IPv6
 * loopback), with an explicit port, no query, no fragment, and no `..` path segment.
 */
export function validateExternalAgentOAuthRedirectUri(rawUrl: string): ExternalAgentOAuthUrlCheck {
  const trimmed = rawUrl.trim();
  // URL normalization would collapse `/../`, so refuse the raw form before parsing.
  if (/(?:^|\/)\.\.(?:\/|$)/u.test(trimmed) || /%2e%2e/iu.test(trimmed)) {
    return { ok: false, reason: "The OAuth redirect URI must not contain relative path segments." };
  }
  const base = checkAbsoluteUrl(trimmed, "The OAuth redirect URI");
  if (!base.ok) return base;
  const parsed = new URL(base.url!);
  if (parsed.protocol !== "http:") {
    return { ok: false, reason: "The OAuth redirect URI must use loopback http://." };
  }
  if (!base.isLoopback) {
    return { ok: false, reason: "The OAuth redirect URI must point at 127.0.0.1, localhost or [::1]." };
  }
  if (!parsed.port) {
    return { ok: false, reason: "The OAuth redirect URI must carry the ephemeral callback port." };
  }
  if (parsed.search) {
    return { ok: false, reason: "The OAuth redirect URI must not contain a query string." };
  }
  const pathname = parsed.pathname;
  if (!pathname.startsWith("/") || pathname.length > 512) {
    return { ok: false, reason: "The OAuth redirect URI must carry a bounded absolute path." };
  }
  if (pathname.split("/").some((segment) => segment === ".." || segment === ".")) {
    return { ok: false, reason: "The OAuth redirect URI must not contain relative path segments." };
  }
  return base;
}

function validateState(state: string): string | null {
  if (state.length < EXTERNAL_AGENT_OAUTH_MIN_STATE_LENGTH || state.length > EXTERNAL_AGENT_OAUTH_MAX_STATE_LENGTH) {
    return `The OAuth state value must be ${EXTERNAL_AGENT_OAUTH_MIN_STATE_LENGTH}–${EXTERNAL_AGENT_OAUTH_MAX_STATE_LENGTH} characters.`;
  }
  if (!STATE_RE.test(state)) return "The OAuth state value contains unsupported characters.";
  return null;
}

function validateClientId(clientId: string): string | null {
  if (!clientId || clientId.length > 512 || CONTROL_OR_SPACE_RE.test(clientId)) {
    return "The OAuth client id is missing or malformed.";
  }
  return null;
}

function validateScopes(scopes: readonly string[] | undefined): string | null {
  if (!scopes) return null;
  if (scopes.length > 64) return "The OAuth scope list is too long.";
  for (const scope of scopes) {
    if (!scope || scope.length > 256 || !SCOPE_RE.test(scope)) return "The OAuth scope list contains an invalid entry.";
  }
  return null;
}

/** Builds a strict RFC 6749 + RFC 7636 S256 authorization URL. */
export function buildExternalAgentOAuthAuthorizationUrl(
  input: ExternalAgentOAuthAuthorizationInput,
): ExternalAgentOAuthAuthorizationResult {
  const endpoint = validateExternalAgentOAuthEndpoint(input.authorizationEndpoint);
  if (!endpoint.ok) return { ok: false, reason: endpoint.reason };
  const redirect = validateExternalAgentOAuthRedirectUri(input.redirectUri);
  if (!redirect.ok) return { ok: false, reason: redirect.reason };
  const stateError = validateState(input.state);
  if (stateError) return { ok: false, reason: stateError };
  const clientError = validateClientId(input.clientId);
  if (clientError) return { ok: false, reason: clientError };
  if (!S256_CHALLENGE_RE.test(input.codeChallenge)) {
    return { ok: false, reason: "The OAuth PKCE challenge must be a 43-character S256 base64url value." };
  }
  const scopeError = validateScopes(input.scopes);
  if (scopeError) return { ok: false, reason: scopeError };
  let resource: string | undefined;
  if (input.resource) {
    const checked = checkAbsoluteUrl(input.resource, "The OAuth resource");
    if (!checked.ok) return { ok: false, reason: checked.reason };
    resource = checked.url;
  }

  const params = new URLSearchParams();
  params.set("response_type", "code");
  params.set("client_id", input.clientId);
  params.set("redirect_uri", redirect.url!);
  params.set("state", input.state);
  params.set("code_challenge", input.codeChallenge);
  params.set("code_challenge_method", "S256");
  if (input.scopes && input.scopes.length > 0) params.set("scope", input.scopes.join(" "));
  if (input.prompt) params.set("prompt", input.prompt);
  if (resource) params.set("resource", resource);

  for (const [key, value] of Object.entries(input.extraParams ?? {})) {
    if (RESERVED_AUTHORIZATION_PARAMS.has(key)) {
      return { ok: false, reason: `The OAuth extra parameter "${key}" may not override a reserved parameter.` };
    }
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u.test(key)) {
      return { ok: false, reason: "The OAuth extra parameter name is malformed." };
    }
    if (typeof value !== "string" || value.length > 1024 || CONTROL_OR_SPACE_RE.test(value)) {
      return { ok: false, reason: `The OAuth extra parameter "${key}" is malformed.` };
    }
    params.set(key, value);
  }

  const built = new URL(endpoint.url!);
  for (const [key, value] of params) built.searchParams.set(key, value);
  if (built.toString().length > EXTERNAL_AGENT_OAUTH_MAX_URL_LENGTH) {
    return { ok: false, reason: "The OAuth authorization URL exceeds the maximum length." };
  }
  return { ok: true, url: built.toString(), origin: endpoint.origin };
}

/** True only when a callback request lands on the exact redirect this transaction registered. */
export function isExactExternalAgentOAuthCallback(candidateUrl: string, expectedRedirectUri: string): boolean {
  const expected = validateExternalAgentOAuthRedirectUri(expectedRedirectUri);
  if (!expected.ok || !expected.url) return false;
  let candidate: URL;
  try {
    candidate = new URL(candidateUrl);
  } catch {
    return false;
  }
  const target = new URL(expected.url);
  return (
    candidate.protocol === target.protocol &&
    candidate.hostname.toLowerCase() === target.hostname.toLowerCase() &&
    candidate.port === target.port &&
    candidate.pathname === target.pathname &&
    !candidate.username &&
    !candidate.password
  );
}

const KNOWN_OAUTH_ERRORS: Readonly<Record<string, string>> = {
  access_denied: "Sign-in was denied in the browser.",
  invalid_client: "The authorization server rejected this app's client id.",
  invalid_grant: "The authorization response was not valid for this sign-in. Start it again.",
  invalid_request: "The authorization server rejected the sign-in request.",
  invalid_scope: "The authorization server rejected the requested permissions.",
  server_error: "The authorization server failed. Try again later.",
  temporarily_unavailable: "The authorization server is temporarily unavailable. Try again later.",
  unauthorized_client: "The authorization server does not allow this app to sign in.",
  unsupported_response_type: "The authorization server does not support this sign-in flow.",
};

/** Fixed, sanitized user-facing text; never reflects server descriptions or URLs. */
export function externalAgentOAuthFailureText(rawErrorCode: string | undefined): string {
  const code = typeof rawErrorCode === "string" && /^[a-z_]{1,64}$/u.test(rawErrorCode) ? rawErrorCode : "";
  return KNOWN_OAUTH_ERRORS[code] ?? (code ? `The authorization server refused the sign-in (${code}).` : "The authorization server refused the sign-in.");
}
