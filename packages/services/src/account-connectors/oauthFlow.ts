// Authorization code with PKCE for the user's own Microsoft or Google app
// (specs/account-connectors.md, "The flow"): a random `state`, an S256 challenge, the system
// browser (opened by the renderer), and a one-time loopback listener on 127.0.0.1 owned by the
// Host. The code is exchanged at the service's token endpoint; a refresh answered `invalid_grant`
// is reported as `auth` so the caller fails closed. Nothing here stores anything.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { OAuthAccountKind } from "@orvlet/shared/account-connectors";
import { accountError } from "./accountErrors.js";
import { expectOk, httpRequest, parseJsonObject, str, type FetchLike } from "./httpJson.js";
import type { OAuthServiceEndpoints } from "./oauthEndpoints.js";

export const OAUTH_CALLBACK_PATH = "/callback";
export const OAUTH_SIGN_IN_TIMEOUT_MS = 10 * 60_000;
/** A token is refreshed when it is within this of expiry. */
export const OAUTH_REFRESH_MARGIN_MS = 60_000;

export interface OAuthClient {
  kind: OAuthAccountKind;
  clientId: string;
  /** Google issues one for Desktop-app clients; Microsoft public clients have none. */
  clientSecret?: string;
  scopes: readonly string[];
  loginHint?: string;
  endpoints: OAuthServiceEndpoints;
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  /** The scopes the service granted, as it reported them. */
  scope: string[];
}

export interface PendingSignIn {
  authorizeUrl: string;
  redirectUri: string;
  startedAt: number;
  expiresAt: number;
  /** Resolves with the authorization code once; rejects on a mismatch, an error answer, a timeout or cancel. */
  code: Promise<string>;
  /** The PKCE verifier of this attempt, used once for the code exchange. */
  codeVerifier: string;
  cancel(): void;
}

const CLOSE_PAGE = (text: string) =>
  `<!doctype html><meta charset="utf-8"><title>Orvlet</title><body style="font-family:system-ui;margin:3rem"><p>${text}</p><p>You can close this window.</p></body>`;

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("The sign-in listener has no port."));
        return;
      }
      resolve(address.port);
    });
  });
}

/** Starts the loopback listener and builds the authorization URL; the browser is opened by the caller. */
export async function startSignIn(client: OAuthClient, options: { now?: () => number; timeoutMs?: number } = {}): Promise<PendingSignIn> {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? OAUTH_SIGN_IN_TIMEOUT_MS;
  const codeVerifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const state = randomBytes(32).toString("base64url");
  const server = createServer();
  server.on("connection", (socket) => socket.setTimeout(30_000, () => socket.destroy()));
  const port = await listen(server);
  const redirectUri = `http://127.0.0.1:${port}${OAUTH_CALLBACK_PATH}`;
  const url = new URL(client.endpoints.authorization);
  url.searchParams.set("client_id", client.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", client.scopes.join(" "));
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (client.loginHint) url.searchParams.set("login_hint", client.loginHint);
  if (client.kind === "google") {
    // Google issues a refresh token only with offline access and an explicit consent prompt.
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
  } else {
    url.searchParams.set("prompt", "select_account");
  }
  const startedAt = now();
  let settled = false;
  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const code = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  code.catch(() => undefined);
  const finish = (outcome: { code: string } | { error: Error }) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    server.close();
    server.closeAllConnections?.();
    if ("code" in outcome) resolveCode(outcome.code);
    else rejectCode(outcome.error);
  };
  const timer = setTimeout(() => finish({ error: accountError("auth", "The sign-in was not completed within 10 minutes. Nothing was saved.") }), timeoutMs);
  timer.unref?.();
  server.on("request", (request, response) => {
    const requestUrl = new URL(request.url ?? "/", redirectUri);
    if (request.method !== "GET" || requestUrl.pathname !== OAUTH_CALLBACK_PATH || settled) {
      response.writeHead(404, { "content-type": "text/html; charset=utf-8" }).end(CLOSE_PAGE("Nothing to see here."));
      return;
    }
    const states = requestUrl.searchParams.getAll("state");
    if (states.length !== 1 || !constantTimeEqual(states[0]!, state)) {
      response.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(CLOSE_PAGE("This sign-in response did not match the request Orvlet started."));
      finish({ error: accountError("auth", "The sign-in response did not match the request Orvlet started (state mismatch). Nothing was saved.") });
      return;
    }
    const error = requestUrl.searchParams.get("error");
    if (error) {
      const description = requestUrl.searchParams.get("error_description") ?? "";
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(CLOSE_PAGE("The sign-in was not completed."));
      finish({ error: accountError("auth", `The service answered "${error.slice(0, 80)}"${description ? `: ${description.slice(0, 200)}` : ""}. Nothing was saved.`) });
      return;
    }
    const codes = requestUrl.searchParams.getAll("code");
    if (codes.length !== 1 || !codes[0]) {
      response.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(CLOSE_PAGE("The sign-in response is incomplete."));
      finish({ error: accountError("malformed", "The sign-in response had no authorization code. Nothing was saved.") });
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(CLOSE_PAGE("Orvlet is signed in."));
    finish({ code: codes[0] });
  });
  return {
    authorizeUrl: url.toString(),
    redirectUri,
    startedAt,
    expiresAt: startedAt + timeoutMs,
    code,
    codeVerifier,
    cancel: () => finish({ error: accountError("auth", "The sign-in was cancelled. Nothing was saved.") }),
  };
}

function parseTokens(body: Record<string, unknown>, now: number): OAuthTokens {
  const accessToken = str(body.access_token, 16_384);
  if (!accessToken) throw accountError("malformed", "The token answer had no access token. Nothing was saved.");
  const expiresIn = typeof body.expires_in === "number" ? body.expires_in : Number(body.expires_in);
  const refreshToken = str(body.refresh_token, 16_384);
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    expiresAt: now + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3_600) * 1_000,
    scope: str(body.scope, 4_000).split(/\s+/u).filter(Boolean),
  };
}

async function tokenRequest(client: OAuthClient, form: Record<string, string>, fetchImpl: FetchLike | undefined, now: number): Promise<OAuthTokens> {
  const params = new URLSearchParams({ client_id: client.clientId, ...form });
  if (client.clientSecret) params.set("client_secret", client.clientSecret);
  const result = await httpRequest(
    client.endpoints.token,
    { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: params.toString() },
    { allowedHosts: client.endpoints.hosts, ...(fetchImpl ? { fetch: fetchImpl } : {}) },
  );
  if (result.status === 400 || result.status === 401) {
    const body = parseJsonObject(result.text, "The token answer");
    const error = str(body.error, 80);
    const description = str(body.error_description, 300);
    if (error === "invalid_grant") {
      throw accountError("auth", `The service no longer accepts this sign-in (invalid_grant${description ? `: ${description}` : ""}). Sign in again in Settings → Connectors → Accounts.`);
    }
    throw accountError("auth", `The token request was refused (${error || `HTTP ${result.status}`}${description ? `: ${description}` : ""}).`);
  }
  expectOk(result, "The token endpoint");
  return parseTokens(parseJsonObject(result.text, "The token answer"), now);
}

/** Exchanges the code; the answer must carry a refresh token and every chosen scope. */
export async function exchangeCode(
  client: OAuthClient,
  input: { code: string; codeVerifier: string; redirectUri: string; fetch?: FetchLike; now?: number },
): Promise<OAuthTokens & { refreshToken: string }> {
  const tokens = await tokenRequest(
    client,
    { grant_type: "authorization_code", code: input.code, code_verifier: input.codeVerifier, redirect_uri: input.redirectUri },
    input.fetch,
    input.now ?? Date.now(),
  );
  if (!tokens.refreshToken) {
    throw accountError("auth", "The service did not issue a refresh token, so the sign-in cannot be kept. For Google, the OAuth client must be a Desktop app; for Microsoft, offline_access must be among the scopes. Nothing was saved.");
  }
  const missing = missingScopes(client, tokens.scope);
  if (missing.length > 0) {
    throw accountError("scope", `The service did not grant ${missing.join(", ")}. Nothing was saved.`);
  }
  return { ...tokens, refreshToken: tokens.refreshToken };
}

export async function refreshTokens(client: OAuthClient, input: { refreshToken: string; fetch?: FetchLike; now?: number }): Promise<OAuthTokens> {
  return tokenRequest(client, { grant_type: "refresh_token", refresh_token: input.refreshToken }, input.fetch, input.now ?? Date.now());
}

/** Chosen scopes the service's answer does not list; `openid`/`email`/`offline_access` are reported by neither service reliably and are not required. */
export function missingScopes(client: OAuthClient, granted: readonly string[]): string[] {
  if (granted.length === 0) return [];
  const have = new Set(granted.map((scope) => scope.toLowerCase()));
  return client.scopes.filter((scope) => !["openid", "email", "offline_access", "profile"].includes(scope) && !have.has(scope.toLowerCase()) && !have.has(`https://graph.microsoft.com/${scope.toLowerCase()}`));
}
