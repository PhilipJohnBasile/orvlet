import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { McpWebhookSinkManager, MilestoneHub } from "@orvlet/services/mcp-events";
import { MCP_EVENTS_EXTENSION, MCP_EVENTS_VERSION } from "@orvlet/shared/mcp-events-publisher";
import { RemoteMcpOAuth, pkceS256 } from "../src/main/remoteMcp/remoteMcpOAuth.js";
import { createRemoteMcpRouter } from "../src/main/remoteMcp/remoteMcpRouter.js";

const name = "task.run_settled";
const workspacePath = "/same/filesystem/path";
type Json = Record<string, any>;

async function listen(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function fixture(t: TestContext, receiver?: string, offerEvents = true) {
  const oauth = new RemoteMcpOAuth({ now: Date.now, persist: async () => {} }, null);
  const hub = new MilestoneHub(2);
  t.after(() => { oauth.abortAll(); hub.close(); });
  const hooks = new McpWebhookSinkManager(hub, { testLoopbackOrigin: receiver });
  let proofCalls = 0;
  const router = createRemoteMcpRouter({
    oauth: () => oauth,
    events: () => offerEvents ? { source: hub, webhooks: hooks } : null,
    devices: () => [],
    isAuthLocked: () => false,
    recordAuthFailure: () => {},
    spendPairingCode: async (code) => {
      proofCalls += 1;
      return code === "owner-code" ? { ok: true } : { ok: false, reason: "wrong" };
    },
    bridge: async () => { throw new Error("Events must not invoke a task tool."); },
    version: "row-3288-test",
  });
  const origin = await listen(t, (request, response) => {
    void router.handle(request, response, new URL(request.url!, origin), "127.0.0.1", new URL(origin).host)
      .then((handled) => { if (!handled) { response.statusCode = 404; response.end(); } });
  });
  const resource = `https://${new URL(origin).host}/mcp`;
  const redirect = "http://127.0.0.1:32988/callback";
  const register = oauth.register({ redirect_uris: [redirect], client_name: "<Test events client>" });
  assert.ok(register.ok);
  const verifier = "a".repeat(64);
  const { clientId } = register.client;
  const approval = oauth.authorize({
    client_id: clientId, redirect_uri: redirect, response_type: "code", state: null, scope: "mcp",
    code_challenge: pkceS256(verifier), code_challenge_method: "S256", resource,
  }, resource);
  assert.equal(approval.kind, "approval");
  const accepted = await oauth.answer(approval.pending.requestId, "approve", async () => ({ ok: true, approver: { kind: "pairingCode" } }));
  assert.ok(accepted.ok);
  await oauth.setAccess(accepted.grantId, { mode: "read", workspaces: ["ssh:one"] });
  const code = new URL(accepted.redirectTo).searchParams.get("code");
  const exchange = await oauth.exchangeCode({ code, clientId, redirectUri: redirect, codeVerifier: verifier, resource }, resource);
  assert.ok(exchange.ok);
  const token = exchange.answer.access_token;
  async function rpc(method: string, params: Json = {}, bearer: string | null = token, headerName = params.name) {
    return fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-method": method,
        "mcp-protocol-version": MCP_EVENTS_VERSION,
        ...(headerName === undefined ? {} : { "mcp-name": headerName }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 17, method, params: {
        ...params, _meta: { "io.modelcontextprotocol/protocolVersion": MCP_EVENTS_VERSION },
      } }),
    });
  }
  const json = async (...args: Parameters<typeof rpc>): Promise<Json> => (await rpc(...args)).json() as Promise<Json>;
  const decide = (url: string, code: string, decision = "approve") => fetch(new URL(url, origin), {
    method: "POST",
    body: new URLSearchParams({ code, decision }),
  });
  const revoke = () => fetch(`${origin}/oauth/revoke`, { method: "POST", body: new URLSearchParams({ token }) });
  const publish = (id: string, identity = "ssh:one", event: "task.run_settled" | "workflow.run_started" = name) =>
    hub.publish({ workspacePath, workspaceIdentity: identity }, event, {
      id, projectId: "project", taskId: "task", runId: id, child: false, occurredAt: new Date().toISOString(),
      ...(event === "task.run_settled" ? { outcome: "completed" } : { workflowRunId: id }),
    });
  return { oauth, grantId: accepted.grantId, origin, rpc, json, publish, token, decide, revoke, proofCalls: () => proofCalls };
}

async function* frames(response: Response): AsyncGenerator<Json> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      for (let split = buffer.indexOf("\n\n"); split >= 0; split = buffer.indexOf("\n\n")) {
        const frame = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        yield JSON.parse(frame.slice("data: ".length));
      }
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

test("OAuth authenticates discovery, scopes polling and SSE, and revokes the stream immediately", { timeout: 6000 }, async (t) => {
  const f = await fixture(t);
  assert.equal((await f.rpc("server/discover", {}, null)).status, 401);
  assert.equal((await f.rpc("events/poll", { name, cursor: null }, "wrong")).status, 401);
  const found = await f.json("server/discover");
  assert.deepEqual(found.result.capabilities.extensions, { [MCP_EVENTS_EXTENSION]: {} });
  const list = await f.json("events/list");
  const settled = list.result.events.find((descriptor: Json) => descriptor.name === name);
  assert.deepEqual(settled.delivery, ["poll", "push", "webhook"]);
  assert.equal(settled.payloadSchema.type, "object");
  for (const [eventName, field] of [
    ["task.guest_request", "requestId"], ["task.guest_request_resolved", "resolution"], ["pr.watch_wake", "reason"],
  ]) {
    const descriptor = list.result.events.find((item: Json) => item.name === eventName);
    assert.deepEqual(descriptor.delivery, ["poll", "push", "webhook"]);
    assert.ok(descriptor.payloadSchema.required.includes(field));
    const head = await f.json("events/poll", { name: eventName, cursor: null });
    assert.deepEqual(head.result.events, []);
  }
  const wrongHeader = await f.rpc("events/poll", { name, cursor: null }, f.token, "wrong");
  assert.equal(wrongHeader.status, 400);
  const otherWorkspace = await f.json("events/poll", { name, cursor: null, arguments: { workspaceKey: "ssh:two" } });
  assert.equal(otherWorkspace.error.code, -32024);

  const initial = (await f.json("events/poll", { name, cursor: null })).result;
  f.publish("outside", "ssh:two");
  f.publish("replay");
  const replay = (await f.json("events/poll", { name, cursor: initial.cursor })).result;
  assert.deepEqual(replay.events.map((event: Json) => event.data.id), ["replay"]);
  const stream = await f.rpc("events/stream", { name, cursor: initial.cursor, heartbeatMs: 1000 });
  assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);
  const iterator = frames(stream);
  assert.equal((await iterator.next()).value.params._meta["io.modelcontextprotocol/subscriptionId"], 17);
  assert.equal((await iterator.next()).value.params.eventId, replay.events[0].eventId);
  f.publish("live");
  assert.equal((await iterator.next()).value.params.data.id, "live");
  f.publish("purged", "ssh:two");
  assert.equal((await iterator.next()).value.method, "notifications/events/heartbeat");
  assert.equal((await f.revoke()).status, 200);
  assert.equal((await iterator.next()).value.method, "notifications/events/terminated");
  assert.equal((await iterator.next()).value.result.resultType, "complete");
  assert.equal((await iterator.next()).done, true);
  assert.equal((await f.rpc("events/list")).status, 401);
});

test("changing the grant's workspace selection fences the existing stream", { timeout: 5000 }, async (t) => {
  const f = await fixture(t);
  const stream = frames(await f.rpc("events/stream", { name, cursor: null }));
  assert.equal((await stream.next()).value.method, "notifications/events/active");
  await f.oauth.setAccess(f.grantId, { mode: "read", workspaces: ["ssh:two"] });
  assert.equal((await stream.next()).value.method, "notifications/events/terminated");
  await stream.return(undefined);
  const initial = (await f.json("events/poll", { name, cursor: null })).result;
  f.publish("old-workspace");
  f.publish("new-workspace", "ssh:two");
  const next = (await f.json("events/poll", { name, cursor: initial.cursor })).result;
  assert.deepEqual(next.events.map((item: Json) => item.data.id), ["new-workspace"]);
});

test("without a publisher the endpoint exposes no Events capability", { timeout: 5000 }, async (t) => {
  const f = await fixture(t, undefined, false);
  const discovered = await f.json("server/discover");
  assert.equal(discovered.result.capabilities.extensions, undefined);
  assert.deepEqual(discovered.result.capabilities.tools, { listChanged: false });
  assert.equal((await f.json("events/list")).error.code, -32601);
});

test("pairing approval enables signed loopback delivery, bounded renewal and immediate revocation", { timeout: 8000 }, async (t) => {
  const secret = randomBytes(32);
  const current = { value: secret };
  const deliveries: { headers: IncomingMessage["headers"]; text: string; body: Json }[] = [];
  const waiters = new Map<number, () => void>();
  const waitFor = async (count: number) => {
    if (deliveries.length < count) await new Promise<void>((resolve) => waiters.set(count, resolve));
    return deliveries[count - 1]!;
  };
  const receiver = await listen(t, async (request, response) => {
    let text = "";
    for await (const chunk of request) text += String(chunk);
    const { headers } = request;
    const body = JSON.parse(text);
    const hmac = createHmac("sha256", current.value).update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${text}`).digest("base64");
    assert.equal(headers["webhook-signature"], `v1,${hmac}`);
    deliveries.push({ headers, text, body });
    if (body.type === "verification") response.end(JSON.stringify({ challenge: body.challenge }));
    else response.end();
    waiters.get(deliveries.length)?.();
  });
  const f = await fixture(t, receiver);
  const delivery = { url: `${receiver}/hook`, secret: `whsec_${secret.toString("base64")}` };
  const sub = (extra: Json = {}) => f.json("events/subscribe", { name, cursor: null, delivery, ttlMs: 60_000, ...extra });
  const pending = await sub();
  assert.equal(pending.error.code, -32024);
  const approval = pending.error.data.approvalUrl;
  const page = await fetch(new URL(approval, f.origin));
  assert.match(await page.text(), /&#60;Test events client&#62;/u);
  f.publish("before-approval");
  assert.equal((await f.decide(approval, "wrong-code")).status, 403);
  assert.equal((await sub()).error.code, -32024);
  assert.equal(deliveries.length, 0);
  assert.equal((await f.decide(approval, "owner-code")).status, 200);
  const active = (await sub()).result;
  assert.ok(Date.parse(active.refreshBefore) > Date.now() + 50_000);
  assert.equal((await waitFor(1)).body.type, "verification");

  f.publish("first");
  const event = await waitFor(2);
  assert.equal(event.body.data.id, "first");
  assert.equal(event.headers["x-mcp-subscription-id"], active.id);
  assert.match(String(event.headers["webhook-id"]), /^msg_event_[A-Za-z0-9_-]+$/u);
  assert.notEqual(event.headers["webhook-id"], event.body.eventId);

  const rotated = randomBytes(32);
  const renewed = (await sub({ delivery: { ...delivery, secret: `whsec_${rotated.toString("base64")}` }, ttlMs: null })).result;
  assert.equal(renewed.id, active.id);
  assert.ok(Date.parse(renewed.refreshBefore) > Date.parse(active.refreshBefore));
  assert.ok(Date.parse(renewed.refreshBefore) <= Date.now() + 3_600_000);
  current.value = rotated;
  f.publish("different-one", "ssh:one", "workflow.run_started");
  f.publish("different-two", "ssh:one", "workflow.run_started");
  assert.ok(f.publish("first"), "the source allows a transition after its retained dedupe window");
  const gap = await waitFor(3);
  assert.equal(gap.body.type, "gap");
  const repeat = await waitFor(4);
  assert.equal(repeat.headers["webhook-id"], event.headers["webhook-id"]);
  assert.equal(repeat.body.eventId, event.body.eventId);

  const external = await sub({ delivery: { ...delivery, url: `${receiver}/different` } });
  assert.equal(external.error.code, -32024);
  const revoke = await f.revoke();
  assert.equal(revoke.status, 200);
  assert.equal((await f.decide(external.error.data.approvalUrl, "owner-code")).status, 410);
  assert.equal(f.proofCalls(), 2);
  f.publish("after-revoke");
  assert.match(String((await f.rpc("events/subscribe", { name, cursor: null, delivery })).status), /401/u);
  assert.equal(deliveries.length, 4);
});

test("webhook rejects unsafe URLs, refuses redirects and never verifies before approval", { timeout: 5000 }, async (t) => {
  let requests = 0;
  function countRequest(request: IncomingMessage, response: ServerResponse) {
    requests += 1;
    assert.equal(request.url, "/redirect");
    response.writeHead(302, { Location: "/disallowed" });
    response.end();
  }
  const receiver = await listen(t, countRequest);
  const f = await fixture(t, receiver);
  const secret = `whsec_${randomBytes(32).toString("base64")}`;
  const subscribe = (url: string) => f.json("events/subscribe", { name, cursor: null, delivery: { secret, url } });
  for (const url of ["https://127.0.0.1/x", "https://[::1]/x", "https://[::ffff:127.0.0.1]/x", "http://example.com/x", "https://a:b@example.com/x", "https://example.com/x#fragment", "https://example.local/x"]) {
    assert.equal((await subscribe(url)).error.code, -32602, url);
  }
  const pending = await subscribe(`${receiver}/redirect`);
  assert.equal(requests, 0);
  await f.decide(pending.error.data.approvalUrl, "owner-code");
  assert.equal((await subscribe(`${receiver}/redirect`)).error.code, -32027);
  assert.equal(requests, 1);
});

test("unsubscribe and OAuth revocation abort an in-flight webhook POST", { timeout: 6000 }, async (t) => {
  const started = new Map<string, () => void>();
  const closed = new Map<string, () => void>();
  const receiver = await listen(t, async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += String(chunk);
    const body = JSON.parse(raw);
    if (body.type === "verification") {
      response.end(JSON.stringify({ challenge: body.challenge }));
      return;
    }
    response.once("close", () => closed.get(body.data.id)?.());
    started.get(body.data.id)?.();
  });
  const f = await fixture(t, receiver);
  const delivery = { url: `${receiver}/hook`, secret: `whsec_${randomBytes(32).toString("base64")}` };
  for (const action of ["unsubscribe", "revoke"]) {
    const params = { name, delivery, cursor: null };
    const pending = await f.json("events/subscribe", params);
    const decision = await f.decide(pending.error.data.approvalUrl, "owner-code");
    assert.equal(decision.status, 200);
    assert.equal((await f.json("events/subscribe", params)).result.resultType, "complete");
    const received = new Promise<void>((resolve) => started.set(action, resolve));
    const disconnected = new Promise<void>((resolve) => closed.set(action, resolve));
    f.publish(action);
    await received;
    if (action === "unsubscribe") {
      const cancelled = await f.json("events/unsubscribe", { name, delivery: { url: delivery.url } });
      assert.equal(cancelled.result.resultType, "complete");
    } else {
      assert.equal((await f.revoke()).status, 200);
    }
    await disconnected;
  }
});
