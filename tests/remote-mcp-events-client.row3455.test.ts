// The automation transport permits only local HTTP. Mount the product OAuth and Events router
// directly on an ephemeral loopback socket. The test fetch wrapper adds only a real bearer.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { RemoteControlPairing, RemoteControlRateLimiter } from "../packages/desktop/src/main/remoteControl/remoteControlAuth.js";
import { RemoteMcpOAuth, pkceS256 } from "../packages/desktop/src/main/remoteMcp/remoteMcpOAuth.js";
import { createRemoteMcpRouter } from "../packages/desktop/src/main/remoteMcp/remoteMcpRouter.js";
import { McpWebhookSinkManager, MilestoneHub } from "../packages/services/src/mcp-events/index.js";
import { createMcpEventsClient, McpEventsClientError, MCP_EVENTS_PROTOCOL_VERSION } from "../packages/services/src/session/automationMcpEventsClient.js";

const name = "task.run_settled";
const input = { name, arguments: { taskIds: ["task"] } };
const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

async function fixture(t: TestContext) {
  const oauth = new RemoteMcpOAuth({ now: Date.now, persist: async () => {} }, null);
  const limiter = new RemoteControlRateLimiter();
  const pairing = new RemoteControlPairing();
  const source = new MilestoneHub(5);
  const webhooks = new McpWebhookSinkManager(source);
  const router = createRemoteMcpRouter({
    oauth: () => oauth, events: () => ({ source, webhooks }), devices: () => [], version: "row3455",
    spendPairingCode: async (code, peer) => pairing.attempt(code, peer, Date.now()),
    isAuthLocked: (peer) => limiter.isAuthLocked(peer, Date.now()),
    recordAuthFailure: (peer) => limiter.recordAuthFailure(peer, Date.now()),
    bridge: async () => assert.fail("The Events client cannot run tools"),
  });
  const seen: Array<{ method?: string; name?: string; trace?: string; tenant?: string }> = [];
  let origin = "";
  const server = createServer((req, res) => {
    if (req.url === "/mcp") {
      const headers = req.headers;
      seen.push({
        method: headers["mcp-method"] as string, name: headers["mcp-name"] as string,
        trace: headers.traceparent as string, tenant: headers["x-mcp-tenant"] as string,
      });
    }
    void router.handle(req, res, new URL(req.url!, origin), "127.0.0.1", new URL(origin).host)
      .then((handled) => { if (!handled) res.writeHead(404).end(); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    oauth.abortAll();
    source.close();
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  origin = `http://127.0.0.1:${address.port}`;
  const endpoint = `${origin}/mcp`;
  const issuer = `https://${new URL(origin).host}`;
  const resource = `${issuer}/mcp`;
  const redirectUri = `${origin}/callback`;
  const verifier = randomBytes(32).toString("base64url");
  const registration = oauth.register({ client_name: "Automation reader", redirect_uris: [redirectUri] });
  assert.ok(registration.ok);
  const { clientId } = registration.client;
  const pending = oauth.authorize({
    client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: "mcp", state: null,
    resource, code_challenge: pkceS256(verifier), code_challenge_method: "S256",
  }, resource);
  assert.equal(pending.kind, "approval");
  const approved = await fetch(`${origin}/oauth/approve`, {
    method: "POST", redirect: "error", headers: { origin: issuer, "content-type": "application/json" },
    body: JSON.stringify({ requestId: pending.pending.requestId, pairingCode: pairing.start(Date.now()).code, decision: "approve" }),
  });
  assert.equal(approved.status, 200);
  const { redirectTo } = await approved.json() as { redirectTo: string };
  const code = new URL(redirectTo).searchParams.get("code");
  const tokens = await oauth.exchangeCode({ code, clientId, redirectUri, codeVerifier: verifier, resource }, resource);
  assert.ok(tokens.ok);
  const grant = oauth.listGrants()[0]!;
  assert.ok(await oauth.setAccess(grant.grantId, { mode: "read", workspaces: ["ssh:one"] }));
  const authenticatedFetch: typeof fetch = async (url, init) => {
    const request = new Request(url, init);
    assert.equal(request.url, endpoint);
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "manual");
    request.headers.set("authorization", `Bearer ${tokens.answer.access_token}`);
    return fetch(request);
  };
  const client = createMcpEventsClient(endpoint, {
    traceparent, mcpHeaders: { "X-MCP-Tenant": "local" }, fetch: authenticatedFetch,
  });
  t.after(() => client.close());
  const publish = (id: string, workspaceIdentity = "ssh:one") => assert.ok(source.publish(
    { workspaceIdentity, workspacePath: "/same/path" }, name,
    { id, projectId: "project", taskId: "task", runId: id, outcome: "completed", child: false, occurredAt: new Date().toISOString() },
  ));
  return { client, seen, publish, endpoint, authenticatedFetch, revoke: () => oauth.revoke(grant.grantId) };
}

test("the authenticated product publisher negotiates, pages, streams live and resumes without replay", { timeout: 12000 }, async (t) => {
  const { client, seen, publish } = await fixture(t);
  assert.ok((await client.listEvents()).some((item) => item.name === name));
  const head = await client.pollEvents(input);
  assert.deepEqual(head.events, []);
  assert.ok(head.nextCursor);
  publish("hidden", "ssh:two");
  publish("first");
  publish("second");
  const first = await client.pollEvents({ ...input, cursor: head.nextCursor, maxEvents: 1 });
  assert.equal(first.hasMore, true);
  assert.equal(first.events.length, 1);
  assert.equal((first.events[0]!.payload as { id: string }).id, "first");
  const second = await client.pollEvents({ ...input, cursor: first.nextCursor });
  assert.equal(second.hasMore, false);
  assert.equal(second.events.length, 1);
  const ids: string[] = [];
  const result = await client.streamEvents({
    ...input, cursor: first.nextCursor, maxEvents: 2,
    onEvent(event) {
      ids.push(event.id);
      if (ids.length === 1) publish("live");
    },
  });
  assert.equal(result.received, 2);
  assert.equal(ids[0], second.events[0]!.id);
  assert.notEqual(ids[0], ids[1]);
  assert.ok(result.cursor);
  publish("later");
  const resumed = await client.pollEvents({ ...input, cursor: result.cursor });
  assert.deepEqual(resumed.events.map(({ payload }) => (payload as { id: string }).id), ["later"]);
  assert.equal((await client.pollEvents({ ...input, cursor: "previous-epoch.0" })).truncated, true);
  assert.equal(seen.filter((request) => request.method === "events/stream").length, 1);
  for (const request of seen) {
    assert.equal(request.trace, traceparent);
    assert.equal(request.tenant, "local");
    assert.equal(request.name, ["events/poll", "events/stream"].includes(request.method!) ? name : undefined);
  }
});

test("header failures are -32020 before transport and on a mismatched authenticated MCP request", async (t) => {
  const { endpoint, authenticatedFetch, seen } = await fixture(t);
  const invalid: Array<Parameters<typeof createMcpEventsClient>[1]> = [
    { traceparent: traceparent.replace("4bf92f3577b34da6a3ce929d0e0e4736", "0".repeat(32)) },
    { traceparent: traceparent.replace("00f067aa0ba902b7", "0".repeat(16)) },
    { mcpHeaders: { "X-Mcp-Tenant": "first", "x-mcp-tenant": "second" } },
    { mcpHeaders: { authorization: "invalid" } },
    { mcpHeaders: { "x-mcp-test": "bad\nvalue" } },
  ];
  for (const options of invalid) {
    assert.throws(() => createMcpEventsClient(endpoint, options),
      (error: unknown) => error instanceof McpEventsClientError && error.status === -32020);
  }
  assert.equal(seen.length, 0);
  const response = await authenticatedFetch(endpoint, {
    method: "POST", redirect: "manual",
    headers: {
      "content-type": "application/json", "Mcp-Method": "events/poll", "Mcp-Name": "wrong",
      "Mcp-Protocol-Version": MCP_EVENTS_PROTOCOL_VERSION,
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 3, method: "events/poll",
      params: { name, cursor: null, _meta: { "io.modelcontextprotocol/protocolVersion": MCP_EVENTS_PROTOCOL_VERSION } },
    }),
  });
  assert.equal(response.status, 400);
  assert.equal(((await response.json()) as { error: { code: number } }).error.code, -32020);
  assert.equal(seen.length, 1);
});

test("revoking a grant ends the client stream with the server error and no retry", { timeout: 6000 }, async (t) => {
  const { client, publish, seen, revoke } = await fixture(t);
  const head = await client.pollEvents(input);
  publish("first");
  const operation = client.streamEvents({ ...input, cursor: head.nextCursor, onEvent() { void revoke(); } });
  await assert.rejects(operation, (error: unknown) => error instanceof McpEventsClientError && error.status === -32024);
  assert.equal(seen.filter((request) => request.method === "events/stream").length, 1);
});

test("standalone stream rejects a denied workspace before any delivery or fallback", async (t) => {
  const { client, seen } = await fixture(t);
  await assert.rejects(
    client.streamEvents({ name, arguments: { workspaceKey: "ssh:two" }, onEvent() { assert.fail("Denied event"); } }),
    (error: unknown) => error instanceof McpEventsClientError && error.status === -32024 && !error.message.includes("ssh:two"),
  );
  assert.deepEqual(seen.map((request) => request.method), ["events/stream"]);
});

test("the automation client sends no implicit credentials or retries to an authentication challenge", async (t) => {
  const { endpoint, seen } = await fixture(t);
  const anonymous = createMcpEventsClient(endpoint);
  t.after(() => anonymous.close());
  await assert.rejects(
    anonymous.streamEvents({ ...input, onEvent() { assert.fail("Anonymous event"); } }),
    (error: unknown) => error instanceof McpEventsClientError && error.status === 401,
  );
  assert.deepEqual(seen.map((request) => request.method), ["events/stream"]);
});
