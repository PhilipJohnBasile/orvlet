import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { verifyChatGptPlanIdToken } from "./chatgptPlanOAuthIdentity.js";
import { closeServer, listenLoopback } from "./chatgptPlanOAuthLoopback.js";
import {
  constantTimeTextEqual,
  exactlyOne,
  finitePositiveNumber,
  readOAuthJson,
  requireString,
  scopeList,
  validateCallbackUrl,
  validateHostId,
  validateLoopbackRedirectUri,
} from "./chatgptPlanOAuthUtils.js";
import {
  CHATGPT_PLAN_AUTHORIZATION_ENDPOINT,
  CHATGPT_PLAN_CALLBACK_PATH,
  CHATGPT_PLAN_CALLBACK_TIMEOUT_MS,
  CHATGPT_PLAN_DYNAMIC_CLIENT_ID,
  CHATGPT_PLAN_RESOURCE,
  CHATGPT_PLAN_SCOPES,
  CHATGPT_PLAN_TOKEN_ENDPOINT,
  ChatGptPlanAuthError,
  type BeginChatGptPlanSignIn,
  type ChatGptPlanAuthAttempt,
  type ChatGptPlanCallbackListener,
  type ChatGptPlanRegistration,
  type ChatGptPlanSignInResult,
} from "./chatgptPlanOAuthTypes.js";

export * from "./chatgptPlanOAuthIdentity.js";
export * from "./chatgptPlanOAuthTokens.js";
export * from "./chatgptPlanOAuthTypes.js";

/** The persisted identifier belongs to one Local Host and carries no account information. */
export function createChatGptPlanHostId(uuid = randomUUID()): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(uuid)) {
    throw new ChatGptPlanAuthError("invalid-host-id", "A UUIDv4 is required for this local host.");
  }
  return `urn:uuid:${uuid}`;
}

/**
 * Binds an OAuth attempt to one loopback callback and creates the official OSS authorization URL.
 * The PKCE verifier stays in the Host-owned attempt; only the authorization URL is opened in the
 * system browser.
 */
export async function beginChatGptPlanSignIn(options: {
  hostId: string;
  appName: string;
  registration?: ChatGptPlanRegistration;
  now?: number;
  timeoutMs?: number;
}): Promise<BeginChatGptPlanSignIn> {
  validateHostId(options.hostId);
  const appName = options.appName.trim();
  if (!appName || appName.length > 80) {
    throw new ChatGptPlanAuthError("invalid-app-name", "Use the app's real name for ChatGPT registration.");
  }
  const registration = options.registration;
  if (registration && (
    registration.issuer !== "https://auth.openai.com" ||
    typeof registration.subject !== "string" || !registration.subject.trim() ||
    typeof registration.clientId !== "string" || !registration.clientId.trim() ||
    registration.clientId === CHATGPT_PLAN_DYNAMIC_CLIENT_ID
  )) {
    throw new ChatGptPlanAuthError("invalid-registration", "The saved ChatGPT account registration is invalid.");
  }
  const now = options.now ?? Date.now();
  const codeVerifier = randomBytes(48).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  const nonce = randomBytes(32).toString("base64url");
  const clientId = registration?.clientId ?? CHATGPT_PLAN_DYNAMIC_CLIENT_ID;
  const listener = await startChatGptPlanCallbackListener({
    expectedState: state,
    timeoutMs: options.timeoutMs ?? CHATGPT_PLAN_CALLBACK_TIMEOUT_MS,
  });
  try {
    const attempt: ChatGptPlanAuthAttempt = {
      state,
      nonce,
      codeVerifier,
      redirectUri: listener.redirectUri,
      clientId,
      ...(registration
        ? { profileId: registration.profileId, expectedSubject: registration.subject }
        : {}),
      isNewRegistration: registration === undefined,
      startedAt: now,
      expiresAt: now + (options.timeoutMs ?? CHATGPT_PLAN_CALLBACK_TIMEOUT_MS),
    };
    const authorizeUrl = buildChatGptPlanAuthorizationUrl({ attempt, hostId: options.hostId, appName });
    return {
      authorizeUrl,
      attempt,
      callback: listener.callback,
      close: () => listener.close(),
    };
  } catch (error) {
    listener.close();
    throw error;
  }
}

export async function startChatGptPlanCallbackListener(options: {
  expectedState: string;
  timeoutMs?: number;
  createServerImpl?: typeof createServer;
}): Promise<ChatGptPlanCallbackListener> {
  const timeoutMs = options.timeoutMs ?? CHATGPT_PLAN_CALLBACK_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > CHATGPT_PLAN_CALLBACK_TIMEOUT_MS) {
    throw new ChatGptPlanAuthError("invalid-timeout", "The ChatGPT sign-in timeout is invalid.");
  }
  if (!/^[A-Za-z0-9_-]{32,128}$/u.test(options.expectedState)) {
    throw new ChatGptPlanAuthError("invalid-state", "The ChatGPT sign-in state is invalid.");
  }
  const server = (options.createServerImpl ?? createServer)();
  await listenLoopback(server);
  const address = server.address();
  if (!address || typeof address === "string") {
    await closeServer(server);
    throw new ChatGptPlanAuthError("callback-listener-failed", "The ChatGPT sign-in callback listener did not start.");
  }
  const redirectUri = `http://127.0.0.1:${address.port}${CHATGPT_PLAN_CALLBACK_PATH}`;
  const expected = new URL(redirectUri);
  let resolveCallback!: (value: string) => void;
  let rejectCallback!: (reason: Error) => void;
  let settled = false;
  const callback = new Promise<string>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });
  const finish = (url?: string, error?: Error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    void closeServer(server);
    if (error) rejectCallback(error);
    else resolveCallback(url!);
  };
  const timer = setTimeout(() => {
    finish(undefined, new ChatGptPlanAuthError("callback-timeout", "ChatGPT sign-in timed out. Start it again to retry."));
  }, timeoutMs);
  timer.unref?.();
  server.on("request", (request, response) => {
    const sendPage = (status: number, title: string, message: string) => {
      response.writeHead(status, {
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
        "content-type": "text/html; charset=utf-8",
        "x-content-type-options": "nosniff",
      });
      response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><body><h1>${title}</h1><p>${message}</p></body></html>`);
    };
    const hostHeader = request.headers.host;
    if (request.method !== "GET" || typeof request.url !== "string" || request.url.length > 8_192) {
      sendPage(400, "Sign-in response rejected", "Return to Orvlet and start sign-in again.");
      return;
    }
    let received: URL;
    try {
      received = new URL(request.url, expected);
    } catch {
      sendPage(400, "Sign-in response rejected", "Return to Orvlet and start sign-in again.");
      return;
    }
    if (
      received.origin !== expected.origin ||
      received.pathname !== expected.pathname ||
      received.hash ||
      hostHeader !== `${expected.hostname}:${expected.port}`
    ) {
      sendPage(404, "Sign-in response rejected", "Return to Orvlet and start sign-in again.");
      return;
    }
    const states = received.searchParams.getAll("state");
    if (states.length !== 1 || !constantTimeTextEqual(states[0]!, options.expectedState)) {
      sendPage(400, "Sign-in response rejected", "Return to Orvlet and finish the sign-in request you started.");
      return;
    }
    sendPage(200, "Return to Orvlet", "You can close this page and return to Orvlet.");
    finish(received.href);
  });
  server.on("error", (error) => {
    finish(undefined, new ChatGptPlanAuthError("callback-listener-failed", "The ChatGPT sign-in callback listener stopped unexpectedly."));
    void error;
  });
  return {
    redirectUri,
    callback,
    close: () => finish(undefined, new ChatGptPlanAuthError("callback-cancelled", "ChatGPT sign-in was cancelled.")),
  };
}

export function buildChatGptPlanAuthorizationUrl(options: {
  attempt: ChatGptPlanAuthAttempt;
  hostId: string;
  appName: string;
}): string {
  validateHostId(options.hostId);
  const redirect = validateLoopbackRedirectUri(options.attempt.redirectUri);
  if (!options.attempt.state || !options.attempt.nonce || !options.attempt.codeVerifier || !options.attempt.clientId) {
    throw new ChatGptPlanAuthError("invalid-attempt", "The ChatGPT sign-in attempt is incomplete.");
  }
  const codeChallenge = createHash("sha256").update(options.attempt.codeVerifier).digest("base64url");
  const url = new URL(CHATGPT_PLAN_AUTHORIZATION_ENDPOINT);
  url.searchParams.set("client_id", options.attempt.clientId);
  if (options.attempt.isNewRegistration) {
    const appName = options.appName.trim();
    if (!appName || appName.length > 80) {
      throw new ChatGptPlanAuthError("invalid-app-name", "Use the app's real name for ChatGPT registration.");
    }
    url.searchParams.set("agent_name_hint", appName);
  }
  url.searchParams.set("ext_agent_host_id", options.hostId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", redirect.href);
  url.searchParams.set("scope", CHATGPT_PLAN_SCOPES.join(" "));
  url.searchParams.set("resource", CHATGPT_PLAN_RESOURCE);
  url.searchParams.set("state", options.attempt.state);
  url.searchParams.set("nonce", options.attempt.nonce);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("code_challenge", codeChallenge);
  return url.href;
}

/** Exchanges a one-time callback and saves nothing; callers persist only this fully validated result. */
export async function completeChatGptPlanSignIn(options: {
  callbackUrl: string;
  attempt: ChatGptPlanAuthAttempt;
  hostId: string;
  now?: number;
  fetchImpl?: typeof fetch;
  loadJwks?: (fetchImpl: typeof fetch) => Promise<readonly Record<string, unknown>[]>;
}): Promise<ChatGptPlanSignInResult> {
  validateHostId(options.hostId);
  const now = options.now ?? Date.now();
  if (now > options.attempt.expiresAt || now < options.attempt.startedAt) {
    throw new ChatGptPlanAuthError("attempt-expired", "ChatGPT sign-in expired. Start it again to retry.");
  }
  const callback = validateCallbackUrl(options.callbackUrl, options.attempt.redirectUri, options.attempt.state);
  if (callback.error) throw new ChatGptPlanAuthError("authorization-denied", "ChatGPT sign-in was not approved.");
  const code = exactlyOne(callback.url, "code");
  if (!code) throw new ChatGptPlanAuthError("missing-code", "The ChatGPT sign-in response did not include an authorization code.");
  const callbackClientId = exactlyOne(callback.url, "client_id", false);
  if (options.attempt.isNewRegistration && (!callbackClientId || callbackClientId === CHATGPT_PLAN_DYNAMIC_CLIENT_ID)) {
    throw new ChatGptPlanAuthError("missing-client-registration", "OpenAI did not return the new ChatGPT client registration.");
  }
  if (!options.attempt.isNewRegistration && callbackClientId && callbackClientId !== options.attempt.clientId) {
    throw new ChatGptPlanAuthError("client-registration-mismatch", "The ChatGPT sign-in returned a different client registration.");
  }
  const clientId = options.attempt.isNewRegistration ? callbackClientId! : options.attempt.clientId;
  const fetchImpl = options.fetchImpl ?? fetch;
  const tokenResponse = await fetchImpl(CHATGPT_PLAN_TOKEN_ENDPOINT, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: options.attempt.codeVerifier,
      redirect_uri: options.attempt.redirectUri,
      resource: CHATGPT_PLAN_RESOURCE,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const token = await readOAuthJson(tokenResponse, "ChatGPT authorization code exchange failed.");
  const idToken = requireString(token.id_token, "The ChatGPT sign-in response did not include an ID token.");
  const identity = await verifyChatGptPlanIdToken({
    idToken,
    clientId,
    nonce: options.attempt.nonce,
    now: Math.floor(now / 1_000),
    fetchImpl,
    loadJwks: options.loadJwks,
  });
  if (options.attempt.expectedSubject && identity.subject !== options.attempt.expectedSubject) {
    throw new ChatGptPlanAuthError("identity-mismatch", "The ChatGPT sign-in returned a different account.");
  }
  const grantedScopes = scopeList(typeof token.scope === "string" ? token.scope : "");
  if (!grantedScopes.includes("openid")) {
    throw new ChatGptPlanAuthError("identity-scope-missing", "ChatGPT did not grant the sign-in permission.");
  }
  const accessToken = requireString(token.access_token, "The ChatGPT sign-in response did not include an access token.");
  const refreshToken = requireString(token.refresh_token, "ChatGPT did not grant a renewable session. Sign in again and allow offline access.");
  const tokenType = requireString(token.token_type, "The ChatGPT sign-in response did not include a token type.");
  if (tokenType.toLowerCase() !== "bearer") {
    throw new ChatGptPlanAuthError("unsupported-token-type", "ChatGPT returned an unsupported token type.");
  }
  const expiresIn = finitePositiveNumber(token.expires_in);
  const credential = {
    schemaVersion: 1 as const,
    profileId: options.attempt.profileId ?? randomUUID(),
    hostId: options.hostId,
    clientId,
    issuer: identity.issuer,
    subject: identity.subject,
    ...(identity.email ? { email: identity.email } : {}),
    idToken,
    accessToken,
    refreshToken,
    tokenType: "Bearer" as const,
    expiresAt: Math.floor(now / 1_000) + expiresIn,
    scopes: grantedScopes,
  };
  return {
    credential,
    identity,
    planUsageEnabled: grantedScopes.includes("chatgpt.tokens.use.direct") && grantedScopes.includes("resource.invoke"),
  };
}
