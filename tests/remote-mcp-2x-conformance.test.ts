import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { createMcpAdapter } from "../apps/orvlet-cli/packages/adapters/src/mcp/index.js";
import { MilestoneHub, McpWebhookSinkManager } from "../packages/services/src/mcp-events/index.js";
import { RemoteMcpOAuth, pkceS256 } from "../packages/desktop/src/main/remoteMcp/remoteMcpOAuth.js";
import { createRemoteMcpRouter } from "../packages/desktop/src/main/remoteMcp/remoteMcpRouter.js";

async function startFixture(t: TestContext, offerEvents = true) {
  const oauth = new RemoteMcpOAuth({ now: Date.now, persist: async () => {} }, null);
  const hub = new MilestoneHub(4);
  const hooks = new McpWebhookSinkManager(hub);
  t.after(() => {
    oauth.abortAll();
    hub.close();
  });
  let bridgeCalls = 0;
  const router = createRemoteMcpRouter({
    oauth: () => oauth,
    events: () => (offerEvents ? { source: hub, webhooks: hooks } : null),
    devices: () => [],
    isAuthLocked: () => false,
    recordAuthFailure: () => {},
    spendPairingCode: async (code) =>
      code === "good-code" ? { ok: true } : { ok: false, reason: "wrong" },
    bridge: async (method) => {
      bridgeCalls += 1;
      if (method === "workspaces.list") {
        return { workspaces: [{ workspace: "/tmp/demo", name: "demo", remote: false, noProject: false }] };
      }
      throw new Error(`Unexpected bridge method: ${method}`);
    },
    version: "2.4.0-test",
  });

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    void router
      .handle(req, res, new URL(req.url ?? "/", origin), "127.0.0.1", new URL(origin).host)
      .then((handled) => {
        if (!handled) {
          res.statusCode = 404;
          res.end();
        }
      });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const issuer = `https://${new URL(origin).host}`;
  const resource = `${issuer}/mcp`;
  return { oauth, origin, issuer, resource, bridgeCalls: () => bridgeCalls };
}

test("Remote MCP OAuth advertises and returns RFC 9207 iss on all authorization callbacks", async (t) => {
  const f = await startFixture(t);
  const metaRes = await fetch(`${f.origin}/.well-known/oauth-authorization-server`);
  assert.equal(metaRes.status, 200);
  const meta = (await metaRes.json()) as Record<string, unknown>;
  assert.equal(meta.authorization_response_iss_parameter_supported, true);
  assert.equal(meta.issuer, f.issuer);

  const redirect = "http://127.0.0.1:45555/callback";
  const reg = f.oauth.register({ redirect_uris: [redirect], client_name: "RFC9207 Client" });
  assert.ok(reg.ok);
  const verifier = "v".repeat(64);
  const challenge = pkceS256(verifier);

  // Redirect error includes iss.
  const errRes = await fetch(
    `${f.origin}/oauth/authorize?client_id=${encodeURIComponent(reg.client.clientId)}&redirect_uri=${encodeURIComponent(redirect)}&response_type=token&state=s1`,
    { redirect: "manual" },
  );
  assert.equal(errRes.status, 302);
  const errLocation = new URL(errRes.headers.get("location")!);
  assert.equal(errLocation.searchParams.get("error"), "unsupported_response_type");
  assert.equal(errLocation.searchParams.get("iss"), f.issuer);

  // Approval redirect includes iss.
  const pending = f.oauth.authorize(
    {
      client_id: reg.client.clientId,
      redirect_uri: redirect,
      response_type: "code",
      state: "s2",
      scope: "mcp",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: f.resource,
    },
    f.resource,
  );
  assert.equal(pending.kind, "approval");
  const approved = await f.oauth.answer(pending.pending.requestId, "approve", async () => ({
    ok: true,
    approver: { kind: "pairingCode" },
  }));
  assert.ok(approved.ok);
  assert.equal(new URL(approved.redirectTo).searchParams.get("iss"), f.issuer);

  // Deny redirect includes iss.
  const pending2 = f.oauth.authorize(
    {
      client_id: reg.client.clientId,
      redirect_uri: redirect,
      response_type: "code",
      state: "s3",
      scope: "mcp",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: f.resource,
    },
    f.resource,
  );
  assert.equal(pending2.kind, "approval");
  const denied = await f.oauth.answer(pending2.pending.requestId, "deny", async () => ({
    ok: true,
    approver: { kind: "pairingCode" },
  }));
  assert.equal(denied.ok, false);
  assert.equal(new URL(denied.redirectTo!).searchParams.get("iss"), f.issuer);
});

test("Remote MCP /mcp speaks MCP 2026-07-28 statelessly with Orvlet McpAdapter and enforces 2.x guards", async (t) => {
  const f = await startFixture(t, true);
  const redirect = "http://127.0.0.1:45556/callback";
  const reg = f.oauth.register({ redirect_uris: [redirect], client_name: "Modern Client" });
  assert.ok(reg.ok);
  const verifier = "w".repeat(64);
  const pending = f.oauth.authorize(
    {
      client_id: reg.client.clientId,
      redirect_uri: redirect,
      response_type: "code",
      state: null,
      scope: "mcp",
      code_challenge: pkceS256(verifier),
      code_challenge_method: "S256",
      resource: f.resource,
    },
    f.resource,
  );
  assert.equal(pending.kind, "approval");
  const approved = await f.oauth.answer(pending.pending.requestId, "approve", async () => ({
    ok: true,
    approver: { kind: "pairingCode" },
  }));
  assert.ok(approved.ok);
  const code = new URL(approved.redirectTo).searchParams.get("code");
  const exchanged = await f.oauth.exchangeCode(
    { code, clientId: reg.client.clientId, redirectUri: redirect, codeVerifier: verifier, resource: f.resource },
    f.resource,
  );
  assert.ok(exchanged.ok);
  const token = exchanged.answer.access_token;

  // End-to-end proof: Orvlet's real @modelcontextprotocol/client@2.4.0 adapter connects statelessly.
  const adapter = createMcpAdapter({ clientName: "orvlet-e2e", clientVersion: "2.4.0" });
  t.after(() => adapter.close());
  const status = await adapter.connectServer("remote", {
    type: "http",
    url: `${f.origin}/mcp`,
    headers: { Authorization: `Bearer ${token}` },
    protocolVersion: "auto",
  });
  assert.equal(status.status, "connected");
  assert.equal(status.protocolEra, "modern");

  const tools = await adapter.listTools();
  assert.ok(tools.some((tool) => tool.toolName === "list_workspaces"));
  const called = await adapter.callTool({
    serverName: "remote",
    toolName: "list_workspaces",
    arguments: {},
  });
  assert.equal(called.isError, undefined);
  assert.match(String((called.content[0] as { text?: string })?.text ?? ""), /\/tmp\/demo/);

  // Wire checks: -32022 on unknown _meta protocolVersion, -32020 on Mcp-Method mismatch, -32602 on oversized arguments.
  const badVer = await fetch(`${f.origin}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" } },
    }),
  });
  const badVerJson = (await badVer.json()) as { error: { code: number; data?: { supportedVersions?: string[] } } };
  assert.equal(badVerJson.error.code, -32022);
  assert.ok(badVerJson.error.data?.supportedVersions?.includes("2026-07-28"));

  const badMethodHeader = await fetch(`${f.origin}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "ping",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
    }),
  });
  assert.equal(badMethodHeader.status, 400);
  assert.equal(((await badMethodHeader.json()) as { error: { code: number } }).error.code, -32020);

  const callsBeforeOversized = f.bridgeCalls();
  const oversizedArgs = { extra: Array.from({ length: 10_005 }, (_, idx) => idx) };
  const oversizedRes = await fetch(`${f.origin}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "list_workspaces",
        arguments: oversizedArgs,
        _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
      },
    }),
  });
  const oversizedJson = (await oversizedRes.json()) as { error: { code: number; message: string } };
  assert.equal(oversizedJson.error.code, -32602);
  assert.match(oversizedJson.error.message, /10000 elements/u);
  assert.equal(f.bridgeCalls(), callsBeforeOversized);
});
