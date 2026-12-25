// Stateless public-client registration of the remote MCP endpoint (specs/remote-mcp-oauth.md,
// "Registration"): nothing is stored; the client id carries its own metadata authenticated with
// HMAC-SHA-256 under the registration key the OAuth owner keeps sealed. Pure apart from crypto.
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  CLIENT_ID_PREFIX,
  REMOTE_MCP_SCOPE,
  REMOTE_MCP_MAX_REDIRECT_URIS,
  normalizeRemoteMcpClientName,
  validateRemoteMcpRedirectUri,
  type RemoteMcpClient,
  type RemoteMcpRegistrationInput,
  type RemoteMcpRegistrationResult,
} from "./remoteMcpOAuthRules.js";

export function registerRemoteMcpClient(input: RemoteMcpRegistrationInput, key: Buffer, now: number): RemoteMcpRegistrationResult {
  if (input.scope !== undefined && input.scope !== REMOTE_MCP_SCOPE) {
    return { ok: false, error: "invalid_client_metadata", description: "Only the mcp scope is offered." };
  }
  const uris = input.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > REMOTE_MCP_MAX_REDIRECT_URIS) {
    return { ok: false, error: "invalid_redirect_uri", description: "Register 1 to 5 redirect_uris." };
  }
  const accepted: string[] = [];
  for (const raw of uris) {
    const checked = validateRemoteMcpRedirectUri(raw);
    if (!checked.ok) return { ok: false, error: "invalid_redirect_uri", description: checked.message };
    if (!accepted.includes(checked.uri)) accepted.push(checked.uri);
  }
  const grantTypes = input.grant_types;
  if (grantTypes !== undefined && (!Array.isArray(grantTypes) || grantTypes.some((type) => type !== "authorization_code" && type !== "refresh_token"))) {
    return { ok: false, error: "invalid_client_metadata", description: "Only the authorization_code and refresh_token grants are supported." };
  }
  const responseTypes = input.response_types;
  if (responseTypes !== undefined && (!Array.isArray(responseTypes) || responseTypes.some((type) => type !== "code"))) {
    return { ok: false, error: "invalid_client_metadata", description: "Only the code response type is supported." };
  }
  const clientName = normalizeRemoteMcpClientName(input.client_name);
  const issuedAt = Math.floor(now / 1000);
  const payload = Buffer.from(JSON.stringify({ v: 1, n: clientName, r: accepted, t: issuedAt }), "utf8").toString("base64url");
  const mac = createHmac("sha256", key).update(`${CLIENT_ID_PREFIX}.${payload}`).digest("base64url");
  return { ok: true, client: { clientId: `${CLIENT_ID_PREFIX}.${payload}.${mac}`, clientName, redirectUris: accepted, issuedAt } };
}

/** The registration a client id carries, or null when it was not issued by this Orvlet. */
export function resolveRemoteMcpClient(clientId: string | null | undefined, key: Buffer): RemoteMcpClient | null {
  if (typeof clientId !== "string" || clientId.length > 4096) return null;
  const parts = clientId.split(".");
  if (parts.length !== 3 || parts[0] !== CLIENT_ID_PREFIX) return null;
  const [, payload, mac] = parts as [string, string, string];
  const expected = createHmac("sha256", key).update(`${CLIENT_ID_PREFIX}.${payload}`).digest();
  let actual: Buffer;
  try {
    actual = Buffer.from(mac, "base64url");
  } catch {
    return null;
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { v?: unknown; n?: unknown; r?: unknown; t?: unknown };
    if (parsed.v !== 1 || typeof parsed.n !== "string" || !Array.isArray(parsed.r) || typeof parsed.t !== "number") return null;
    const redirectUris = parsed.r.filter((uri): uri is string => typeof uri === "string" && validateRemoteMcpRedirectUri(uri).ok);
    if (redirectUris.length !== parsed.r.length || redirectUris.length === 0) return null;
    return { clientId, clientName: normalizeRemoteMcpClientName(parsed.n), redirectUris, issuedAt: parsed.t };
  } catch {
    return null;
  }
}
