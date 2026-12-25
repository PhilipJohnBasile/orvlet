// OAuth for the user's own Google Cloud "Desktop app" client: authorization code with PKCE (S256),
// the system browser and a one-time loopback listener (specs/google-docs-slides-export.md).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import { GOOGLE_WORKSPACE_AUTHORIZE_URL, GOOGLE_WORKSPACE_SCOPE, GOOGLE_WORKSPACE_TEST_BASE_URL_ENV, GOOGLE_WORKSPACE_TOKEN_URL } from "@orvlet/shared";
import type { GoogleEndpoints } from "@orvlet/shared/google-workspace-export";

export const GOOGLE_CALLBACK_PATH = "/callback";
export const GOOGLE_CALLBACK_TIMEOUT_MS = 10 * 60_000;

export interface GoogleWorkspaceEndpoints extends GoogleEndpoints {
  authorize: string;
  token: string;
  /** Sheets v4 (in-place edits, specs/google-workspace-in-place-edit.md). */
  sheets: string;
  /** Google's Picker loader (or the loopback stub's). */
  pickerScript: string;
  /** Set when a loopback test base URL replaced Google. */
  testOrigin?: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The test-only base URL is honoured only on loopback over http; anything else is ignored. */
export function resolveGoogleWorkspaceEndpoints(env: NodeJS.ProcessEnv = process.env, warn: (message: string) => void = () => undefined): GoogleWorkspaceEndpoints {
  const raw = env[GOOGLE_WORKSPACE_TEST_BASE_URL_ENV]?.trim();
  if (raw) {
    try {
      const url = new URL(raw);
      if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) {
        const base = `${url.origin}`;
        return {
          authorize: `${base}/auth`,
          token: `${base}/token`,
          drive: `${base}/drive/v3`,
          docs: `${base}/docs/v1`,
          slides: `${base}/slides/v1`,
          sheets: `${base}/sheets/v4`,
          pickerScript: `${base}/picker/api.js`,
          testOrigin: base,
        };
      }
    } catch {
      // fall through to the warning
    }
    warn(`${GOOGLE_WORKSPACE_TEST_BASE_URL_ENV} is not an http loopback URL and was ignored.`);
  }
  return {
    authorize: GOOGLE_WORKSPACE_AUTHORIZE_URL,
    token: GOOGLE_WORKSPACE_TOKEN_URL,
    drive: "https://www.googleapis.com/drive/v3",
    docs: "https://docs.googleapis.com/v1",
    slides: "https://slides.googleapis.com/v1",
    sheets: "https://sheets.googleapis.com/v4",
    pickerScript: "https://apis.google.com/js/api.js",
  };
}

export class GoogleAuthError extends Error {
  constructor(readonly code: "signInNeeded" | "network" | "rejected", message: string) {
    super(message);
    this.name = "GoogleAuthError";
  }
}

const base64Url = (buffer: Buffer) => buffer.toString("base64url");

export interface GoogleSignInAttempt {
  state: string;
  verifier: string;
  challenge: string;
}
export function newGoogleSignInAttempt(): GoogleSignInAttempt {
  const verifier = base64Url(randomBytes(48));
  return { state: base64Url(randomBytes(24)), verifier, challenge: base64Url(createHash("sha256").update(verifier).digest()) };
}

export function buildGoogleAuthorizationUrl(options: { authorize: string; clientId: string; redirectUri: string; attempt: GoogleSignInAttempt }): string {
  const url = new URL(options.authorize);
  url.searchParams.set("client_id", options.clientId);
  url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GOOGLE_WORKSPACE_SCOPE);
  url.searchParams.set("state", options.attempt.state);
  url.searchParams.set("code_challenge", options.attempt.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  return url.toString();
}

export interface GoogleCallbackListener {
  redirectUri: string;
  /** Resolves with the authorization code; rejects on an error answer, a bad state or the timeout. */
  code: Promise<string>;
  close(): void;
}

const sameText = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export async function startGoogleCallbackListener(options: { expectedState: string; timeoutMs?: number }): Promise<GoogleCallbackListener> {
  const server: Server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new GoogleAuthError("rejected", "The sign-in callback listener did not start.");
  }
  const redirectUri = `http://127.0.0.1:${address.port}${GOOGLE_CALLBACK_PATH}`;
  const expected = new URL(redirectUri);
  let settled = false;
  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const code = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  code.catch(() => undefined);
  const timer = setTimeout(() => finish(undefined, new GoogleAuthError("rejected", "Google sign-in timed out. Start it again to retry.")), options.timeoutMs ?? GOOGLE_CALLBACK_TIMEOUT_MS);
  timer.unref?.();
  function finish(value?: string, error?: Error) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    server.close();
    server.closeAllConnections?.();
    if (error) rejectCode(error);
    else resolveCode(value!);
  }
  server.on("request", (request, response) => {
    const page = (status: number, title: string, message: string) => {
      response.writeHead(status, { "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'", "content-type": "text/html; charset=utf-8", "x-content-type-options": "nosniff" });
      response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><body><h1>${title}</h1><p>${message}</p></body></html>`);
    };
    let received: URL;
    try {
      received = new URL(request.url ?? "/", expected);
    } catch {
      page(400, "Sign-in response rejected", "Return to Orvlet and start the sign-in again.");
      return;
    }
    if (request.method !== "GET" || received.pathname !== expected.pathname || request.headers.host !== `${expected.hostname}:${expected.port}`) {
      page(404, "Sign-in response rejected", "Return to Orvlet and start the sign-in again.");
      return;
    }
    const states = received.searchParams.getAll("state");
    if (states.length !== 1 || !sameText(states[0]!, options.expectedState)) {
      page(400, "Sign-in response rejected", "Return to Orvlet and finish the sign-in you started.");
      return;
    }
    const error = received.searchParams.get("error");
    const codes = received.searchParams.getAll("code");
    if (error) {
      page(200, "Sign-in not completed", "You can close this page and return to Orvlet.");
      finish(undefined, new GoogleAuthError("rejected", error === "access_denied" ? "Google sign-in was declined." : `Google sign-in was not completed (${error.slice(0, 60)}).`));
      return;
    }
    if (codes.length !== 1 || !codes[0]) {
      page(400, "Sign-in response rejected", "Return to Orvlet and start the sign-in again.");
      return;
    }
    page(200, "Return to Orvlet", "You can close this page and return to Orvlet.");
    finish(codes[0]);
  });
  server.on("error", () => finish(undefined, new GoogleAuthError("rejected", "The sign-in callback listener stopped unexpectedly.")));
  return { redirectUri, code, close: () => finish(undefined, new GoogleAuthError("rejected", "Google sign-in was cancelled.")) };
}

export interface GoogleTokenSet {
  accessToken: string;
  expiresAt: number;
  refreshToken?: string;
  scope: string;
}

async function tokenRequest(fetchImpl: typeof fetch, url: string, form: Record<string, string>, now: number): Promise<GoogleTokenSet> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new GoogleAuthError("network", "Google could not be reached.");
  }
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await response.text());
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    // handled below
  }
  if (!response.ok) {
    if (body.error === "invalid_grant") throw new GoogleAuthError("signInNeeded", "Google no longer accepts the saved sign-in. Sign in again.");
    throw new GoogleAuthError("rejected", `Google refused the sign-in request (${typeof body.error === "string" ? body.error.slice(0, 60) : `HTTP ${response.status}`}).`);
  }
  const accessToken = typeof body.access_token === "string" ? body.access_token : "";
  const expiresIn = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 0;
  if (!accessToken || !expiresIn) throw new GoogleAuthError("rejected", "Google answered with an unusable token response.");
  return {
    accessToken,
    expiresAt: now + expiresIn * 1000,
    ...(typeof body.refresh_token === "string" && body.refresh_token ? { refreshToken: body.refresh_token } : {}),
    scope: typeof body.scope === "string" ? body.scope : "",
  };
}

export const exchangeGoogleCode = (fetchImpl: typeof fetch, tokenUrl: string, input: { clientId: string; clientSecret: string; code: string; verifier: string; redirectUri: string }, now: number) =>
  tokenRequest(fetchImpl, tokenUrl, { grant_type: "authorization_code", client_id: input.clientId, client_secret: input.clientSecret, code: input.code, code_verifier: input.verifier, redirect_uri: input.redirectUri }, now);

export const refreshGoogleToken = (fetchImpl: typeof fetch, tokenUrl: string, input: { clientId: string; clientSecret: string; refreshToken: string }, now: number) =>
  tokenRequest(fetchImpl, tokenUrl, { grant_type: "refresh_token", client_id: input.clientId, client_secret: input.clientSecret, refresh_token: input.refreshToken }, now);
