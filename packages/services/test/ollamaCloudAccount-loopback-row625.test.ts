// Run with: pnpm exec tsx --test packages/services/test/ollamaCloudAccount-loopback-row625.test.ts
// The Ollama Cloud account lifecycle over real HTTP against a scripted loopback server that speaks
// Ollama's account routes (specs/ollama-cloud-signin-v153-row-625.md). The server's sign-in state
// stands in for the browser handshake the user completes on ollama.com; nothing leaves 127.0.0.1.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import test from "node:test";
import type { ProviderSettingsFacade, ProviderSettingsView } from "@orvlet/provider";
import {
  createOllamaCloudAccountOperations,
  OllamaCloudAccountError,
} from "../src/model-provider/ollamaCloudAccount-v153-row-625.js";

const SIGN_IN_URL = "https://ollama.com/connect?name=fixture-host&key=c3NoLWVkMjU1MTkgZml4dHVyZQ";

interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  bodyBytes: number;
}

async function startOllamaAccountServer() {
  const state = { signedIn: false, meStatusOverride: undefined as number | undefined };
  const requests: RecordedRequest[] = [];
  const server = createServer(async (request, response) => {
    let bodyBytes = 0;
    for await (const chunk of request) bodyBytes += (chunk as Buffer).byteLength;
    requests.push({ method: request.method ?? "", path: request.url ?? "", headers: request.headers, bodyBytes });
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(body));
    };
    if (request.method !== "POST") return send(405, { error: "method not allowed" });
    if (request.url === "/api/me") {
      if (state.meStatusOverride) return send(state.meStatusOverride, { error: "upstream unavailable" });
      return state.signedIn
        ? send(200, { id: "u-1", email: "ada@example.test", name: "ada", plan: "pro" })
        : send(401, { error: "unauthorized", signin_url: SIGN_IN_URL });
    }
    if (request.url === "/api/signout") {
      // Verbatim from a real, signed-out Ollama 0.40.2 daemon (row 625 receipt).
      if (!state.signedIn) return send(401, { error: "you are not currently signed in" });
      state.signedIn = false;
      return send(200, {});
    }
    return send(404, { error: "404 page not found" });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The account server has no port.");
  return {
    port: address.port,
    state,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function facade(baseUrl: string): Pick<ProviderSettingsFacade, "getView"> {
  const view = {
    providers: [
      {
        providerId: "ollama-loopback",
        templateId: "ollama",
        effectiveConfig: { api: { baseUrl }, access: { type: "api-key", apiKey: "must-not-be-sent" } },
      },
    ],
  } as unknown as ProviderSettingsView;
  return { getView: () => view };
}

test("status, sign-in link, browser completion, recheck and sign-out run against a loopback Ollama server", async (t) => {
  const server = await startOllamaAccountServer();
  t.after(server.close);
  const operations = createOllamaCloudAccountOperations(
    facade(`http://127.0.0.1:${server.port}/v1`),
    async () => {},
  );

  assert.deepEqual(await operations.getOllamaCloudAccountStatus("ollama-loopback"), { state: "signed-out" });
  assert.equal(await operations.getOllamaCloudSignInUrl("ollama-loopback"), SIGN_IN_URL);

  // The user completes the handshake in the default browser; Orvlet learns it only by checking.
  server.state.signedIn = true;
  assert.deepEqual(await operations.getOllamaCloudAccountStatus("ollama-loopback"), {
    state: "signed-in",
    name: "ada",
    plan: "pro",
  });
  await assert.rejects(operations.getOllamaCloudSignInUrl("ollama-loopback"), (error: unknown) => {
    assert.ok(error instanceof OllamaCloudAccountError);
    assert.equal(error.code, "already-signed-in");
    return true;
  });

  await operations.signOutOllamaCloudAccount("ollama-loopback");
  assert.deepEqual(await operations.getOllamaCloudAccountStatus("ollama-loopback"), { state: "signed-out" });
  // Signing out an already signed-out server is complete, not an error.
  await operations.signOutOllamaCloudAccount("ollama-loopback");

  assert.deepEqual(
    server.requests.map((request) => `${request.method} ${request.path}`),
    [
      "POST /api/me",
      "POST /api/me",
      "POST /api/me",
      "POST /api/me",
      "POST /api/signout",
      "POST /api/me",
      "POST /api/signout",
    ],
  );
  for (const request of server.requests) {
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers.cookie, undefined);
    assert.equal(request.bodyBytes, 0);
  }
});

test("row 625 pre-flight: after sign-out the account check refuses plainly and no chat request is made", async (t) => {
  const server = await startOllamaAccountServer();
  t.after(server.close);
  const operations = createOllamaCloudAccountOperations(
    facade(`http://127.0.0.1:${server.port}/v1`),
    async () => {},
  );
  server.state.signedIn = true;
  assert.deepEqual(await operations.getOllamaCloudAccountStatus("ollama-loopback"), { state: "signed-in", name: "ada", plan: "pro" });
  await operations.signOutOllamaCloudAccount("ollama-loopback");
  const requestsAtSignOut = server.requests.length;

  // The strongest true pre-flight statement (row 625): the account-status check reports
  // signed-out and yields the sign-in action, and doing so sends no chat/inference request
  // anywhere — the only traffic is the account routes themselves. A ':cloud' turn itself
  // still reaches the local Ollama daemon once and is refused there (ollama-cloud-cli-row625).
  assert.deepEqual(await operations.getOllamaCloudAccountStatus("ollama-loopback"), { state: "signed-out" });
  assert.equal(await operations.getOllamaCloudSignInUrl("ollama-loopback"), SIGN_IN_URL);
  const afterSignOut = server.requests.slice(requestsAtSignOut);
  assert.deepEqual(afterSignOut.map((request) => `${request.method} ${request.path}`), ["POST /api/me", "POST /api/me"]);
  assert.equal(
    server.requests.filter((request) => request.path.includes("chat") || request.path.startsWith("/v1/")).length,
    0,
    "the pre-flight refusal sends zero chat/inference requests",
  );
});

test("an upstream failure from the loopback server stays an error and claims no account state", async (t) => {
  const server = await startOllamaAccountServer();
  t.after(server.close);
  server.state.meStatusOverride = 502;
  const operations = createOllamaCloudAccountOperations(
    facade(`http://127.0.0.1:${server.port}`),
    async () => {},
  );
  await assert.rejects(operations.getOllamaCloudAccountStatus("ollama-loopback"), (error: unknown) => {
    assert.ok(error instanceof OllamaCloudAccountError);
    assert.equal(error.code, "request-failed");
    assert.equal(error.statusCode, 502);
    assert.match(error.message, /HTTP 502.*upstream unavailable/u);
    return true;
  });
});

test("a stopped Ollama server is reported as unreachable", async () => {
  const server = await startOllamaAccountServer();
  const port = server.port;
  await server.close();
  const operations = createOllamaCloudAccountOperations(facade(`http://127.0.0.1:${port}/v1`), async () => {});
  await assert.rejects(operations.getOllamaCloudAccountStatus("ollama-loopback"), (error: unknown) => {
    assert.ok(error instanceof OllamaCloudAccountError);
    assert.equal(error.code, "request-failed");
    assert.match(error.message, /Could not reach the configured Ollama server/u);
    return true;
  });
});
