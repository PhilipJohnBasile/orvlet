// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test tests/external-agent-oauth-row3262.test.ts
// Row 3262: external-agent OAuth PKCE authorization URL + ephemeral loopback callback round-trip
// over real 127.0.0.1 HTTP (specs/composer-and-thread-ergonomics.md).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import {
  createExternalAgentPkcePair,
  runExternalAgentOAuth,
  type ExternalAgentOAuthTokens,
} from "../packages/services/src/credential/externalAgentOAuth.ts";
import { createServiceLogger } from "../packages/services/src/logger/serviceLogger.ts";

interface Fixture {
  base: string;
  tokenRequests: URLSearchParams[];
  /** The S256 challenge seen on the last authorization request. */
  challenge: () => string;
}

function startFixture(t: TestContext, options: { tokenResponse?: (input: URLSearchParams) => unknown } = {}): Promise<Fixture> {
  const tokenRequests: URLSearchParams[] = [];
  let lastChallenge = "";
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/authorize") {
      lastChallenge = url.searchParams.get("code_challenge") ?? "";
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("authorize");
      return;
    }
    if (url.pathname === "/token" && request.method === "POST") {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        tokenRequests.push(body);
        const payload = options.tokenResponse
          ? options.tokenResponse(body)
          : {
              access_token: "access-token-secret",
              token_type: "Bearer",
              refresh_token: "refresh-token-secret",
              expires_in: 3600,
              scope: "mcp.read",
            };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      t.after(() => new Promise<void>((done) => server.close(() => done())));
      resolve({
        base: `http://127.0.0.1:${port}`,
        tokenRequests,
        challenge: () => lastChallenge,
      });
    });
  });
}

function capChallenge(value: string): string {
  return createHash("sha256").update(value, "ascii").digest("base64url");
}

function captureLogger(lines: string[]): ReturnType<typeof createServiceLogger> {
  return createServiceLogger("row3262-test", {
    pid: 0,
    sink: {
      log: (...args: unknown[]) => lines.push(args.map(String).join(" ")),
      warn: (...args: unknown[]) => lines.push(args.map(String).join(" ")),
      error: (...args: unknown[]) => lines.push(args.map(String).join(" ")),
      debug: (...args: unknown[]) => lines.push(args.map(String).join(" ")),
    },
  });
}

async function fetchOk(url: string): Promise<number> {
  const response = await fetch(url, { redirect: "manual" });
  return response.status;
}

async function callbackIsClosed(callbackUrl: string): Promise<boolean> {
  try {
    await fetch(callbackUrl, { signal: AbortSignal.timeout(750) });
    return false;
  } catch {
    return true;
  }
}

test("PKCE S256 round-trip over a real loopback redirect: challenge verified at the token endpoint, token handed off once, server shut down", async (t) => {
  const fixture = await startFixture(t);
  const logs: string[] = [];
  const handedOff: ExternalAgentOAuthTokens[] = [];
  let callbackUrl = "";
  let state = "";
  let authorizationUrl = "";

  const result = await runExternalAgentOAuth({
    config: {
      authorizationEndpoint: `${fixture.base}/authorize`,
      tokenEndpoint: `${fixture.base}/token`,
      clientId: "orvlet-desktop",
      scopes: ["mcp.read", "mcp.write"],
      agentKind: "claude-code",
      serverName: "linear",
    },
    logger: captureLogger(logs),
    onAuthorizationUrl: async (url) => {
      authorizationUrl = url;
      assert.equal(await fetchOk(url), 200);
      const parsed = new URL(url);
      state = parsed.searchParams.get("state") ?? "";
      const redirect = parsed.searchParams.get("redirect_uri") ?? "";
      callbackUrl = redirect;
      assert.equal(parsed.origin, fixture.base);
      assert.equal(parsed.searchParams.get("response_type"), "code");
      assert.equal(parsed.searchParams.get("client_id"), "orvlet-desktop");
      assert.equal(parsed.searchParams.get("code_challenge_method"), "S256");
      assert.equal(parsed.searchParams.get("code_challenge"), fixture.challenge());
      assert.deepEqual(parsed.searchParams.get("scope"), "mcp.read mcp.write");
      assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/u);
      // The browser-side redirect: only the exact state is accepted.
      assert.equal(await fetchOk(`${redirect}?code=authorization-code-secret&state=${encodeURIComponent(state)}`), 200);
    },
    handoff: (tokens) => {
      handedOff.push(tokens);
    },
  });

  assert.equal(result.status, "authorized", result.status === "authorized" ? "" : result.error);
  assert.equal(handedOff.length, 1);
  assert.deepEqual(handedOff[0], {
    accessToken: "access-token-secret",
    tokenType: "Bearer",
    refreshToken: "refresh-token-secret",
    expiresIn: 3600,
    scope: "mcp.read",
  });
  assert.equal("accessToken" in result, false, "the flow outcome never carries a token");

  // The token endpoint saw the exact redirect URI and the verifier that matches the challenge.
  assert.equal(fixture.tokenRequests.length, 1);
  const tokenBody = fixture.tokenRequests[0]!;
  assert.equal(tokenBody.get("grant_type"), "authorization_code");
  assert.equal(tokenBody.get("code"), "authorization-code-secret");
  assert.equal(tokenBody.get("client_id"), "orvlet-desktop");
  assert.equal(tokenBody.get("redirect_uri"), callbackUrl);
  const verifier = tokenBody.get("code_verifier") ?? "";
  assert.ok(verifier.length >= 43 && verifier.length <= 128);
  assert.equal(capChallenge(verifier), fixture.challenge());
  assert.equal(tokenBody.has("client_secret"), false);

  // Every secret stayed out of logs, including the authorization URL query.
  const joined = logs.join("\n");
  for (const secret of [state, verifier, fixture.challenge(), "authorization-code-secret", "access-token-secret", "refresh-token-secret"]) {
    assert.equal(joined.includes(secret), false, `log leaked ${secret.slice(0, 8)}…`);
  }
  assert.equal(joined.includes(authorizationUrl), false);

  // The ephemeral listener is closed once the transaction settles.
  assert.equal(await callbackIsClosed(`${callbackUrl}?code=late&state=${encodeURIComponent(state)}`), true);
});

test("A wrong state is refused with 400 while the transaction stays pending until the exact state arrives", async (t) => {
  const fixture = await startFixture(t);
  let callbackUrl = "";
  let state = "";

  const result = await runExternalAgentOAuth({
    config: {
      authorizationEndpoint: `${fixture.base}/authorize`,
      tokenEndpoint: `${fixture.base}/token`,
      clientId: "orvlet-desktop",
      agentKind: "codex",
      serverName: "github",
    },
    logger: captureLogger([]),
    onAuthorizationUrl: async (url) => {
      const parsed = new URL(url);
      state = parsed.searchParams.get("state") ?? "";
      callbackUrl = parsed.searchParams.get("redirect_uri") ?? "";
      assert.equal(await fetchOk(`${callbackUrl}?code=stale-code&state=attacker-state`), 400);
      assert.equal(await fetchOk(`${callbackUrl}?code=stale-code`), 400);
      assert.equal(await fetchOk(`${callbackUrl.replace("/oauth/callback", "/wrong")}?code=stale-code&state=${state}`), 404);
      // Still pending: the correct state completes it.
      assert.equal(await fetchOk(`${callbackUrl}?code=good-code&state=${encodeURIComponent(state)}`), 200);
    },
  });

  assert.equal(result.status, "authorized", result.status === "authorized" ? "" : result.error);
  assert.equal(fixture.tokenRequests[0]?.get("code"), "good-code");
});

test("A denied authorization fails immediately without a token exchange and closes the listener", async (t) => {
  const fixture = await startFixture(t);
  let callbackUrl = "";

  const result = await runExternalAgentOAuth({
    config: {
      authorizationEndpoint: `${fixture.base}/authorize`,
      tokenEndpoint: `${fixture.base}/token`,
      clientId: "orvlet-desktop",
      agentKind: "acp",
      serverName: "notion",
    },
    logger: captureLogger([]),
    onAuthorizationUrl: async (url) => {
      const parsed = new URL(url);
      callbackUrl = parsed.searchParams.get("redirect_uri") ?? "";
      const state = parsed.searchParams.get("state") ?? "";
      assert.equal(await fetchOk(`${callbackUrl}?error=access_denied&state=${encodeURIComponent(state)}`), 400);
    },
  });

  assert.equal(result.status, "denied");
  assert.equal(result.status === "denied" ? result.error : "", "Sign-in was denied in the browser.");
  assert.equal(fixture.tokenRequests.length, 0, "a denied sign-in never reaches the token endpoint");
  assert.equal(await callbackIsClosed(callbackUrl), true);
});

test("Timeout closes the loopback listener and reports timeout", async (t) => {
  const fixture = await startFixture(t);
  let callbackUrl = "";
  const startedAt = Date.now();
  const result = await runExternalAgentOAuth({
    config: {
      authorizationEndpoint: `${fixture.base}/authorize`,
      tokenEndpoint: `${fixture.base}/token`,
      clientId: "orvlet-desktop",
      agentKind: "generic",
      serverName: "slow-server",
    },
    timeoutMs: 120,
    logger: captureLogger([]),
    onAuthorizationUrl: (url) => {
      callbackUrl = new URL(url).searchParams.get("redirect_uri") ?? "";
    },
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(result.status, "timeout");
  assert.ok(elapsed < 5_000, `timeout must be bounded (took ${elapsed} ms)`);
  assert.equal(fixture.tokenRequests.length, 0);
  assert.equal(await callbackIsClosed(callbackUrl), true);
});

test("Cancellation cleans up the listener exactly once", async (t) => {
  const fixture = await startFixture(t);
  const controller = new AbortController();
  let callbackUrl = "";
  const result = await runExternalAgentOAuth({
    config: {
      authorizationEndpoint: `${fixture.base}/authorize`,
      tokenEndpoint: `${fixture.base}/token`,
      clientId: "orvlet-desktop",
      agentKind: "claude-code",
      serverName: "cancelled-server",
    },
    signal: controller.signal,
    logger: captureLogger([]),
    onAuthorizationUrl: (url) => {
      callbackUrl = new URL(url).searchParams.get("redirect_uri") ?? "";
      controller.abort();
    },
  });
  assert.equal(result.status, "cancelled");
  assert.equal(result.status === "cancelled" ? result.error : "", "Sign-in was cancelled.");
  assert.equal(fixture.tokenRequests.length, 0);
  assert.equal(await callbackIsClosed(callbackUrl), true);
});

test("A token endpoint error is reported with fixed text and never leaks the code", async (t) => {
  const fixture = await startFixture(t, { tokenResponse: () => ({ error: "invalid_grant" }) });
  let callbackUrl = "";
  const logs: string[] = [];
  const result = await runExternalAgentOAuth({
    config: {
      authorizationEndpoint: `${fixture.base}/authorize`,
      tokenEndpoint: `${fixture.base}/token`,
      clientId: "orvlet-desktop",
      agentKind: "codex",
      serverName: "revoked-server",
    },
    logger: captureLogger(logs),
    onAuthorizationUrl: async (url) => {
      const parsed = new URL(url);
      callbackUrl = parsed.searchParams.get("redirect_uri") ?? "";
      const state = parsed.searchParams.get("state") ?? "";
      assert.equal(await fetchOk(`${callbackUrl}?code=secret-code&state=${encodeURIComponent(state)}`), 200);
    },
  });
  assert.equal(result.status, "failed");
  assert.equal(
    result.status === "failed" ? result.error : "",
    "The authorization response was not valid for this sign-in. Start it again.",
  );
  assert.equal(logs.join("\n").includes("secret-code"), false);
  assert.equal(await callbackIsClosed(callbackUrl), true);
});

test("The PKCE pair is a valid RFC 7636 S256 verifier and challenge", () => {
  const pair = createExternalAgentPkcePair();
  assert.equal(pair.method, "S256");
  assert.match(pair.verifier, /^[A-Za-z0-9_-]{43,128}$/u);
  assert.equal(pair.challenge, capChallenge(pair.verifier));
  assert.equal(pair.challenge.length, 43);
});

function rawLoopbackRequest(options: {
  port: number;
  method?: string;
  path: string;
  hostHeader: string;
}): Promise<{ status: number; allow?: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method ?? "GET",
        path: options.path,
        headers: { host: options.hostHeader },
      },
      (res) => {
        res.resume();
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            ...(typeof res.headers.allow === "string" ? { allow: res.headers.allow } : {}),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("Callback listener rejects non-GET (405), wrong Host (DNS rebinding), and raw path-traversal while staying pending", async (t) => {
  const fixture = await startFixture(t);
  let callbackUrl = "";

  const result = await runExternalAgentOAuth({
    config: {
      authorizationEndpoint: `${fixture.base}/authorize`,
      tokenEndpoint: `${fixture.base}/token`,
      clientId: "orvlet-desktop",
      agentKind: "claude-code",
      serverName: "hardened-callback",
    },
    logger: captureLogger([]),
    onAuthorizationUrl: async (url) => {
      const parsed = new URL(url);
      const state = parsed.searchParams.get("state") ?? "";
      callbackUrl = parsed.searchParams.get("redirect_uri") ?? "";
      const cb = new URL(callbackUrl);
      const port = Number(cb.port);
      const validHost = `127.0.0.1:${port}`;
      const query = `?code=good-code&state=${encodeURIComponent(state)}`;

      // Non-GET HTTP methods are refused with 405 Method Not Allowed.
      const postRes = await rawLoopbackRequest({ port, method: "POST", path: `/oauth/callback${query}`, hostHeader: validHost });
      assert.equal(postRes.status, 405);
      assert.equal(postRes.allow, "GET");
      const putRes = await rawLoopbackRequest({ port, method: "PUT", path: `/oauth/callback${query}`, hostHeader: validHost });
      assert.equal(putRes.status, 405);

      // DNS-rebinding Host headers are refused with 400.
      const rebindRes = await rawLoopbackRequest({ port, path: `/oauth/callback${query}`, hostHeader: `evil.test:${port}` });
      assert.equal(rebindRes.status, 400);
      const localhostRes = await rawLoopbackRequest({ port, path: `/oauth/callback${query}`, hostHeader: `localhost:${port}` });
      assert.equal(localhostRes.status, 400);

      // Raw path-traversal, encoded dot-dot, backslashes, and double leading slashes are rejected BEFORE URL normalization.
      for (const badPath of [
        `/../oauth/callback${query}`,
        `/%2e%2e/oauth/callback${query}`,
        `/oauth/callback/..${query}`,
        `//oauth/callback${query}`,
        `/oauth\\callback${query}`,
        `/oauth%5ccallback${query}`,
      ]) {
        const res = await rawLoopbackRequest({ port, path: badPath, hostHeader: validHost });
        assert.equal(res.status, 400, `expected 400 for raw path ${badPath}, got ${res.status}`);
      }

      // Transaction is still live: exact GET + Host + raw path completes sign-in.
      const okRes = await rawLoopbackRequest({ port, path: `/oauth/callback${query}`, hostHeader: validHost });
      assert.equal(okRes.status, 200);
    },
  });

  assert.equal(result.status, "authorized", result.status === "authorized" ? "" : result.error);
  assert.equal(fixture.tokenRequests[0]?.get("code"), "good-code");
  assert.equal(await callbackIsClosed(callbackUrl), true);
});

test("Throwing onAuthorizationUrl or failing openExternal never emits UnhandledPromiseRejection and closes the listener", async (t) => {
  const fixture = await startFixture(t);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  let firstCallbackUrl = "";
  const abort1 = new AbortController();
  const thrownResult = await runExternalAgentOAuth({
    config: {
      authorizationEndpoint: `${fixture.base}/authorize`,
      tokenEndpoint: `${fixture.base}/token`,
      clientId: "orvlet-desktop",
      agentKind: "codex",
      serverName: "throw-test",
    },
    timeoutMs: 25,
    signal: abort1.signal,
    logger: captureLogger([]),
    onAuthorizationUrl: async (url) => {
      firstCallbackUrl = new URL(url).searchParams.get("redirect_uri") ?? "";
      await new Promise((resolve) => setTimeout(resolve, 40));
      throw new Error("boom in onAuthorizationUrl");
    },
  });
  assert.equal(thrownResult.status, "failed");
  assert.equal(await callbackIsClosed(firstCallbackUrl), true);

  let secondCallbackUrl = "";
  const abort2 = new AbortController();
  const openFailedResult = await runExternalAgentOAuth({
    config: {
      authorizationEndpoint: `${fixture.base}/authorize`,
      tokenEndpoint: `${fixture.base}/token`,
      clientId: "orvlet-desktop",
      agentKind: "claude-code",
      serverName: "open-false-test",
    },
    timeoutMs: 25,
    signal: abort2.signal,
    logger: captureLogger([]),
    onAuthorizationUrl: (url) => {
      secondCallbackUrl = new URL(url).searchParams.get("redirect_uri") ?? "";
    },
    openExternal: async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { opened: false };
    },
  });
  assert.equal(openFailedResult.status, "failed");
  assert.equal(await callbackIsClosed(secondCallbackUrl), true);

  // Give microtasks/timers a chance to flush any stray rejection.
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(unhandled, [], `expected zero unhandled rejections, saw: ${JSON.stringify(unhandled)}`);
});

test("Aborting during openExternal/startup settles immediately as cancelled without hanging for timeoutMs", async (t) => {
  const fixture = await startFixture(t);
  const controller = new AbortController();
  let callbackUrl = "";
  const startedAt = Date.now();

  const result = await runExternalAgentOAuth({
    config: {
      authorizationEndpoint: `${fixture.base}/authorize`,
      tokenEndpoint: `${fixture.base}/token`,
      clientId: "orvlet-desktop",
      agentKind: "acp",
      serverName: "abort-race",
    },
    timeoutMs: 60_000,
    signal: controller.signal,
    logger: captureLogger([]),
    onAuthorizationUrl: (url) => {
      callbackUrl = new URL(url).searchParams.get("redirect_uri") ?? "";
    },
    openExternal: async () => {
      controller.abort();
      return { opened: true };
    },
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(result.status, "cancelled");
  assert.ok(elapsed < 5_000, `expected immediate cancellation, took ${elapsed} ms`);
  assert.equal(await callbackIsClosed(callbackUrl), true);
});
