// Google sign-in for the account connectors (specs/account-connectors.md, "Microsoft 365 and
// Google sign-in"): authorization code with PKCE (S256) and a random state, the system browser,
// a one-time loopback listener on 127.0.0.1 owned by the Host, the code exchanged at Google's
// token endpoint, and refreshes that fail closed on `invalid_grant`. Only the user's own OAuth
// client (ID and installed-app secret) is ever used; Orvlet registers nothing with Google.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { accountError } from "./accountErrors.js";
import { boundedRequest, optionalString, parseJsonObject, stringField, type BoundedHttpOptions } from "./boundedHttp.js";

export const GOOGLE_AUTHORIZATION_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export const GOOGLE_USERINFO_ENDPOINT = "https://openidconnect.googleapis.com/v1/userinfo";
export const GOOGLE_SIGN_IN_TIMEOUT_MS = 10 * 60_000;

export interface GoogleOAuthEndpoints {
  authorization: string;
  token: string;
  userinfo: string;
}

export const GOOGLE_ENDPOINTS: GoogleOAuthEndpoints = {
  authorization: GOOGLE_AUTHORIZATION_ENDPOINT,
  token: GOOGLE_TOKEN_ENDPOINT,
  userinfo: GOOGLE_USERINFO_ENDPOINT,
};

export interface PkcePair {
  verifier: string;
  challenge: string;
}

export function createPkcePair(): PkcePair {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function buildGoogleAuthorizationUrl(params: {
  endpoint: string;
  clientId: string;
  redirectUri: string;
  scopes: readonly string[];
  state: string;
  codeChallenge: string;
  loginHint?: string;
}): string {
  const url = new URL(params.endpoint);
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", params.scopes.join(" "));
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  if (params.loginHint) url.searchParams.set("login_hint", params.loginHint);
  return url.toString();
}

export interface LoopbackListener {
  redirectUri: string;
  /** Resolves with the code of the one callback whose state matches; rejects on mismatch, error or timeout. */
  code: Promise<string>;
  close(): void;
}

const CALLBACK_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Orvlet</title></head>
<body style="font-family:system-ui;margin:3rem"><h1>Signed in</h1><p>You can close this window and return to Orvlet.</p></body></html>`;
const CALLBACK_ERROR_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Orvlet</title></head>
<body style="font-family:system-ui;margin:3rem"><h1>Sign-in not completed</h1><p>Orvlet did not accept this answer. Return to Orvlet and try again.</p></body></html>`;

/** One-time loopback listener (`http://127.0.0.1:<port>/callback`), one code, then closed. */
export function startLoopbackListener(options: { state: string; timeoutMs?: number }): Promise<LoopbackListener> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let resolveCode: (code: string) => void = () => undefined;
    let rejectCode: (error: Error) => void = () => undefined;
    const code = new Promise<string>((resolveInner, rejectInner) => {
      resolveCode = resolveInner;
      rejectCode = rejectInner;
    });
    const server: Server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/callback" || settled) {
        response.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
        return;
      }
      settled = true;
      const state = url.searchParams.get("state");
      const received = url.searchParams.get("code");
      const error = url.searchParams.get("error");
      if (state !== options.state || !received || error) {
        response.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(CALLBACK_ERROR_PAGE);
        rejectCode(accountError("auth", error ? `Google answered the sign-in with an error (${error.slice(0, 80)}).` : "The sign-in answer did not match the request Orvlet sent."));
      } else {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(CALLBACK_PAGE);
        resolveCode(received);
      }
      setTimeout(() => server.close(), 50).unref?.();
    });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        rejectCode(accountError("network", "The sign-in was not completed within 10 minutes."));
      }
      server.close();
    }, options.timeoutMs ?? GOOGLE_SIGN_IN_TIMEOUT_MS);
    timer.unref?.();
    server.once("error", (error) => reject(error));
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        redirectUri: `http://127.0.0.1:${address.port}/callback`,
        code,
        close() {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            rejectCode(accountError("network", "The sign-in was cancelled."));
          }
          server.close();
        },
      });
    });
  });
}

export interface GoogleTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scopes: string[];
}

async function tokenRequest(http: BoundedHttpOptions, endpoint: string, params: Record<string, string>, now: number): Promise<GoogleTokens> {
  const response = await boundedRequest(http, endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(params).toString(),
  });
  const body = parseJsonObject(response.body, "Google's token endpoint");
  if (response.status !== 200) {
    const error = optionalString(body.error) ?? `HTTP ${response.status}`;
    if (error === "invalid_grant") throw Object.assign(accountError("auth", "Google no longer accepts this sign-in (invalid_grant): the access was revoked, the password changed or the grant expired. Sign in again."), { revoked: true });
    if (error === "invalid_client" || error === "unauthorized_client") throw accountError("auth", `Google rejected the OAuth client (${error}). Check the client ID and secret.`);
    if (error === "invalid_scope" || error === "access_denied") throw accountError("scope", `Google refused the requested scopes (${error}).`);
    throw accountError("network", `Google's token endpoint answered ${error}.`);
  }
  const accessToken = stringField(body, "access_token", "Google's token answer");
  const expiresIn = typeof body.expires_in === "number" ? body.expires_in : 3600;
  return {
    accessToken,
    ...(typeof body.refresh_token === "string" ? { refreshToken: body.refresh_token } : {}),
    expiresAt: now + expiresIn * 1000,
    scopes: (optionalString(body.scope) ?? "").split(" ").filter(Boolean),
  };
}

export async function exchangeGoogleCode(params: {
  http: BoundedHttpOptions;
  endpoint: string;
  clientId: string;
  clientSecret: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  now?: number;
}): Promise<GoogleTokens> {
  return tokenRequest(
    params.http,
    params.endpoint,
    {
      grant_type: "authorization_code",
      client_id: params.clientId,
      client_secret: params.clientSecret,
      code: params.code,
      code_verifier: params.codeVerifier,
      redirect_uri: params.redirectUri,
    },
    params.now ?? Date.now(),
  );
}

export async function refreshGoogleToken(params: {
  http: BoundedHttpOptions;
  endpoint: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  now?: number;
}): Promise<GoogleTokens> {
  return tokenRequest(
    params.http,
    params.endpoint,
    { grant_type: "refresh_token", client_id: params.clientId, client_secret: params.clientSecret, refresh_token: params.refreshToken },
    params.now ?? Date.now(),
  );
}

/** The signed-in account's email, from the OpenID userinfo endpoint. */
export async function fetchGoogleIdentity(http: BoundedHttpOptions, endpoint: string, accessToken: string): Promise<string> {
  const response = await boundedRequest(http, endpoint, { headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" } });
  if (response.status === 401) throw accountError("auth", "Google rejected the sign-in when reading the account's identity.");
  if (response.status !== 200) throw accountError("network", `Google's userinfo endpoint answered HTTP ${response.status}.`);
  const body = parseJsonObject(response.body, "Google's userinfo endpoint");
  return stringField(body, "email", "Google's userinfo answer").slice(0, 320);
}
