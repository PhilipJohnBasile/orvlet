// Pure rules of the remote MCP OAuth owner (specs/remote-mcp-oauth.md): limits, token and client-id
// formats, redirect URI and client-name validation, PKCE S256 and the shared result types.
import { createHash, timingSafeEqual } from "node:crypto";
import type { McpAccessGrant } from "@orvlet/shared/mcp-access";
import type { RemoteMcpPersistedState } from "./remoteMcpGrantStore.js";

export const REMOTE_MCP_GRANT_TTL_MS = 30 * 24 * 60 * 60_000;
export const REMOTE_MCP_ACCESS_TOKEN_TTL_MS = 60 * 60_000;
export const REMOTE_MCP_CODE_TTL_MS = 60_000;
export const REMOTE_MCP_APPROVAL_TTL_MS = 10 * 60_000;
export const REMOTE_MCP_MAX_PENDING_APPROVALS = 32;
export const REMOTE_MCP_MAX_GRANTS = 100;
export const REMOTE_MCP_MAX_REDIRECT_URIS = 5;
export const REMOTE_MCP_MAX_REDIRECT_URI_LENGTH = 512;
export const REMOTE_MCP_MAX_CLIENT_NAME = 80;
export const REMOTE_MCP_SCOPE = "mcp";
/** Rotated refresh token hashes remembered per grant, for reuse detection. */
export const MAX_RETIRED_REFRESH = 8;
export const CLIENT_ID_PREFIX = "orvmcpc1";
export const ACCESS_PREFIX = "orvmcp1";
export const REFRESH_PREFIX = "orvmcpr1";
export const UNNAMED_CLIENT = "Unnamed MCP client";

export type RemoteMcpApprover = { kind: "pairingCode" } | { kind: "browserSession"; deviceName: string };

export interface RemoteMcpClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  issuedAt: number;
}

export interface RemoteMcpRegistrationInput {
  scope?: unknown;
  redirect_uris?: unknown;
  client_name?: unknown;
  grant_types?: unknown;
  response_types?: unknown;
  token_endpoint_auth_method?: unknown;
}

export type RemoteMcpRegistrationResult =
  | { ok: true; client: RemoteMcpClient }
  | { ok: false; error: "invalid_redirect_uri" | "invalid_client_metadata"; description: string };

export interface RemoteMcpAuthorizeInput {
  response_type: string | null;
  client_id: string | null;
  redirect_uri: string | null;
  code_challenge: string | null;
  code_challenge_method: string | null;
  state: string | null;
  scope: string | null;
  resource: string | null;
}

export interface RemoteMcpPendingApproval {
  requestId: string;
  client: RemoteMcpClient;
  redirectUri: string;
  /** scheme://host:port the authorization returns to. */
  returnOrigin: string;
  state: string | null;
  codeChallenge: string;
  resource: string;
  expiresAt: number;
}

export type RemoteMcpAuthorizeResult =
  /** Never redirected: the client or its redirect URI cannot be trusted. */
  | { kind: "page-error"; message: string }
  /** Redirected back to the client with an OAuth error. */
  | { kind: "redirect-error"; redirectUri: string; error: string; description: string; state: string | null }
  | { kind: "approval"; pending: RemoteMcpPendingApproval };

export type RemoteMcpApprovalResult =
  | { ok: true; redirectTo: string; grantId: string }
  | { ok: false; reason: "unknownRequest" | "expired" | "proofRefused"; message: string; redirectTo?: string };

export interface RemoteMcpTokenAnswer {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export type RemoteMcpTokenResult =
  | { ok: true; answer: RemoteMcpTokenAnswer }
  | { ok: false; status: 400 | 401; error: "invalid_request" | "invalid_grant" | "invalid_client" | "unsupported_grant_type"; description: string };

export interface RemoteMcpGrantView {
  grantId: string;
  clientName: string;
  clientId: string;
  redirectUri: string;
  returnOrigin: string;
  approvedBy: RemoteMcpApprover;
  approvedAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
  /** Access mode and scope (row 3061). */
  access: McpAccessGrant;
}

export interface RemoteMcpAuthorizedGrant {
  grantId: string;
  clientName: string;
  expiresAt: number;
  accessExpiresAt: number;
  /** Aborts when the grant is revoked or expires, so its in-flight calls end. */
  signal: AbortSignal;
}

export interface RemoteMcpOAuthDeps {
  now(): number;
  random?(bytes: number): Buffer;
  /** Called after every change with the complete new state; serialized by the caller. */
  persist(state: RemoteMcpPersistedState): Promise<void>;
  onChange?(): void;
}

export interface PendingCode {
  codeHash: string;
  grantId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  expiresAt: number;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function sameHex(leftHex: string, rightHex: string): boolean {
  if (!/^[0-9a-f]{64}$/u.test(leftHex) || !/^[0-9a-f]{64}$/u.test(rightHex)) return false;
  return timingSafeEqual(Buffer.from(leftHex, "hex"), Buffer.from(rightHex, "hex"));
}

/** Removes control and bidi-override characters, collapses whitespace, caps the length. */
export function normalizeRemoteMcpClientName(raw: unknown): string {
  if (typeof raw !== "string") return UNNAMED_CLIENT;
  // eslint-disable-next-line no-control-regex -- removing control characters is the point.
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/gu, " ").replace(/\s+/gu, " ").trim();
  const capped = [...cleaned].slice(0, REMOTE_MCP_MAX_CLIENT_NAME).join("");
  return capped.length > 0 ? capped : UNNAMED_CLIENT;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** https with a host, or http on a loopback host with an explicit port; no fragment, no user info. */
export function validateRemoteMcpRedirectUri(raw: unknown): { ok: true; uri: string; origin: string } | { ok: false; message: string } {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > REMOTE_MCP_MAX_REDIRECT_URI_LENGTH) {
    return { ok: false, message: "A redirect URI must be a non-empty string of at most 512 characters." };
  }
  // eslint-disable-next-line no-control-regex -- refuse control characters and spaces outright.
  if (/[\u0000- \u007f]/u.test(raw)) return { ok: false, message: "A redirect URI must not contain spaces or control characters." };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, message: "A redirect URI must be an absolute URL." };
  }
  if (raw.includes("#") || url.hash) return { ok: false, message: "A redirect URI must not contain a fragment." };
  if (url.username || url.password) return { ok: false, message: "A redirect URI must not contain user information." };
  if (url.protocol === "https:") {
    if (!url.hostname) return { ok: false, message: "An https redirect URI must name a host." };
    return { ok: true, uri: raw, origin: url.origin };
  }
  if (url.protocol === "http:") {
    if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
      return { ok: false, message: "Plain http is allowed only for a loopback redirect (127.0.0.1, [::1] or localhost)." };
    }
    if (!url.port) return { ok: false, message: "A loopback redirect URI must name its port." };
    return { ok: true, uri: raw, origin: url.origin };
  }
  return { ok: false, message: "A redirect URI must use https, or http on a loopback address." };
}

export const PKCE_VALUE = /^[A-Za-z0-9._~-]{43,128}$/u;

export function pkceS256(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export function parseToken(prefix: string, token: string): { grantId: string } | null {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== prefix) return null;
  const [, grantId, secret] = parts as [string, string, string];
  if (!/^[A-Za-z0-9_-]{22}$/u.test(grantId) || !/^[A-Za-z0-9_-]{43}$/u.test(secret)) return null;
  return { grantId };
}

export function appendQuery(uri: string, params: Record<string, string | null>): string {
  const url = new URL(uri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== null) url.searchParams.set(key, value);
  }
  return url.toString();
}
