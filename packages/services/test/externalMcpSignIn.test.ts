// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/services/test/externalMcpSignIn.test.ts

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { detectExternalMcpSignInPrompt } from "@orvlet/shared/external-mcp-signin";
import { createExternalMcpSignInController } from "../src/credential/externalMcpSignIn.js";
import type { ExternalAgentOAuthTokens } from "../src/credential/externalAgentOAuth.js";
import type { ServiceLogger } from "../src/logger/serviceLogger.js";

function createTestLogger() {
  const entries: unknown[][] = [];
  const logger: ServiceLogger = {
    debug: (_traceId, ...args) => entries.push(args),
    info: (_traceId, ...args) => entries.push(args),
    warn: (_traceId, ...args) => entries.push(args),
    error: (_traceId, ...args) => entries.push(args),
  };
  return { logger, entries };
}

test("signIn launches validated browser URL, updates live status, and never logs query secrets", async () => {
  const opened: string[] = [];
  const { logger, entries } = createTestLogger();
  const observedStatuses: string[] = [];

  const prompt = detectExternalMcpSignInPrompt({
    toolName: "mcp__linear__list_issues",
    errorMessage:
      "Unauthorized. Please open https://auth.linear.app/oauth/authorize?code=TOP_SECRET_CODE&state=SECRET_STATE",
  });
  assert.ok(prompt);

  const controller = createExternalMcpSignInController({
    openExternal: async (url) => {
      opened.push(url);
      return { opened: true };
    },
    logger,
  });

  controller.subscribe(() => {
    const status = controller.getState(prompt.fingerprint)?.status;
    if (status) observedStatuses.push(status);
  });

  const result = await controller.signIn(prompt);
  assert.equal(result.status, "completed");
  assert.deepEqual(opened, [
    "https://auth.linear.app/oauth/authorize?code=TOP_SECRET_CODE&state=SECRET_STATE",
  ]);
  assert.deepEqual(observedStatuses, ["pending", "completed"]);

  const serializedLogs = JSON.stringify(entries);
  assert.doesNotMatch(serializedLogs, /TOP_SECRET_CODE/u);
  assert.doesNotMatch(serializedLogs, /SECRET_STATE/u);
  assert.match(serializedLogs, /https:\/\/auth\.linear\.app/u);
});

test("cancel fences in-flight sign-in attempts so stale resolutions cannot overwrite state", async () => {
  let resolveOpen!: (value: { opened: boolean }) => void;
  const prompt = detectExternalMcpSignInPrompt({
    structured: {
      serverName: "github",
      authUrl: "https://github.com/login/oauth/authorize?state=1",
      agentKind: "codex",
    },
  });
  assert.ok(prompt);

  const controller = createExternalMcpSignInController({
    openExternal: () =>
      new Promise<{ opened: boolean }>((resolve) => {
        resolveOpen = resolve;
      }),
    logger: createTestLogger().logger,
  });

  const pendingPromise = controller.signIn(prompt);
  assert.equal(controller.getState(prompt.fingerprint)?.status, "pending");

  controller.cancel(prompt.fingerprint);
  assert.equal(controller.getState(prompt.fingerprint)?.status, "cancelled");

  resolveOpen({ opened: true });
  await pendingPromise;
  assert.equal(controller.getState(prompt.fingerprint)?.status, "cancelled");
});

test("managed sign-in bridge delegates without inline URL and blocks unsafe returned URLs", async () => {
  const prompt = detectExternalMcpSignInPrompt({
    structured: {
      serverName: "notion",
      errorCode: "oauth_consent_required",
      agentKind: "acp",
    },
  });
  assert.ok(prompt);

  const opened: string[] = [];
  const controller = createExternalMcpSignInController({
    openExternal: async (url) => {
      opened.push(url);
      return { opened: true };
    },
    startManagedSignIn: async () => ({
      status: "opened",
      authUrl: "http://evil.example.com/phish",
    }),
    logger: createTestLogger().logger,
  });

  const res = await controller.signIn(prompt);
  assert.equal(res.status, "error");
  assert.equal(opened.length, 0);
  assert.match(res.error ?? "", /Insecure http:\/\//u);
});

test("managed sign-in wires runExternalAgentOAuth for loopback PKCE S256 round-trip and hands tokens off once", async (t) => {
  const tokenRequests: URLSearchParams[] = [];
  let seenChallenge = "";
  const authServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/authorize") {
      seenChallenge = url.searchParams.get("code_challenge") ?? "";
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        tokenRequests.push(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "pkce-access-secret",
            token_type: "Bearer",
            refresh_token: "pkce-refresh-secret",
            expires_in: 1800,
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => authServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((done) => authServer.close(() => done())));
  const base = `http://127.0.0.1:${(authServer.address() as AddressInfo).port}`;

  const prompt = detectExternalMcpSignInPrompt({
    structured: {
      serverName: "linear",
      errorCode: "oauth_consent_required",
      agentKind: "claude-code",
    },
  });
  assert.ok(prompt);

  const { logger, entries } = createTestLogger();
  const handedOff: ExternalAgentOAuthTokens[] = [];
  const controller = createExternalMcpSignInController({
    openExternal: async (url) => {
      const parsed = new URL(url);
      assert.equal((await fetch(url)).status, 200);
      const redirectUri = parsed.searchParams.get("redirect_uri") ?? "";
      const state = parsed.searchParams.get("state") ?? "";
      assert.equal(
        (await fetch(`${redirectUri}?code=pkce-auth-code&state=${encodeURIComponent(state)}`)).status,
        200,
      );
      return { opened: true };
    },
    startManagedSignIn: async () => ({
      status: "oauth",
      oauth: {
        config: {
          authorizationEndpoint: `${base}/authorize`,
          tokenEndpoint: `${base}/token`,
          clientId: "orvlet-desktop",
          scopes: ["mcp.read"],
        },
        handoff: (tokens) => {
          handedOff.push(tokens);
        },
      },
    }),
    logger,
  });

  const outcome = await controller.signIn(prompt);
  assert.equal(outcome.status, "completed");
  assert.equal(handedOff.length, 1);
  assert.equal(handedOff[0]?.accessToken, "pkce-access-secret");
  assert.equal(tokenRequests.length, 1);
  const verifier = tokenRequests[0]!.get("code_verifier") ?? "";
  assert.equal(createHash("sha256").update(verifier, "ascii").digest("base64url"), seenChallenge);
  const logs = JSON.stringify(entries);
  assert.doesNotMatch(logs, /pkce-access-secret|pkce-refresh-secret|pkce-auth-code/u);
});

test("cancelling controller aborts in-flight runExternalAgentOAuth and shuts down its loopback listener", async (t) => {
  const authServer = createServer((_req, res) => {
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise<void>((resolve) => authServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((done) => authServer.close(() => done())));
  const base = `http://127.0.0.1:${(authServer.address() as AddressInfo).port}`;

  const prompt = detectExternalMcpSignInPrompt({
    structured: {
      serverName: "github",
      errorCode: "oauth_consent_required",
      agentKind: "codex",
    },
  });
  assert.ok(prompt);

  let callbackUrl = "";
  let signalReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    signalReady = resolve;
  });

  const controller = createExternalMcpSignInController({
    openExternal: async (url) => {
      callbackUrl = new URL(url).searchParams.get("redirect_uri") ?? "";
      signalReady();
      return { opened: true };
    },
    resolveOAuthConfig: () => ({
      config: {
        authorizationEndpoint: `${base}/authorize`,
        tokenEndpoint: `${base}/token`,
        clientId: "orvlet-desktop",
      },
      timeoutMs: 30_000,
    }),
    logger: createTestLogger().logger,
  });

  const pending = controller.signIn(prompt);
  await ready;
  controller.cancel(prompt.fingerprint);
  const finalState = await pending;
  assert.equal(finalState.status, "cancelled");
  assert.equal(controller.getState(prompt.fingerprint)?.status, "cancelled");

  // Confirm callback listener was actually closed.
  let closed = false;
  try {
    await fetch(callbackUrl, { signal: AbortSignal.timeout(500) });
  } catch {
    closed = true;
  }
  assert.equal(closed, true, "expected loopback callback server to close on cancel");
});
