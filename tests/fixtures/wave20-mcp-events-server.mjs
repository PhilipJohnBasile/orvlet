import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

const VERSION = "2026-07-28";
const SOURCE = "row1365 local loopback fixture";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const eventDescriptor = {
  name: "issue.created",
  description: "Local fixture issue created",
  delivery: ["webhook"],
  inputSchema: {
    type: "object",
    properties: { repository: { const: "row1365-local-fixture" } },
    required: ["repository"],
    additionalProperties: false,
  },
  payloadSchema: {
    type: "object",
    properties: { marker: { type: "string", minLength: 1 }, source: { const: SOURCE } },
    required: ["marker", "source"],
    additionalProperties: false,
  },
};

function responseJson(response, status, value) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

function identity(params) {
  const args = Object.fromEntries(Object.entries(params.arguments).sort(([a], [b]) => a.localeCompare(b)));
  return JSON.stringify([params.delivery.url, params.name, args]);
}

async function signedPost(subscription, webhookId, payload) {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", Buffer.from(subscription.secret.slice(6), "base64"))
    .update(`${webhookId}.${timestamp}.`).update(body).digest("base64");
  const response = await fetch(subscription.url, {
    method: "POST", body, redirect: "manual", signal: AbortSignal.timeout(10_000),
    headers: {
      "content-type": "application/json", "x-mcp-subscription-id": subscription.id,
      "webhook-id": webhookId, "webhook-timestamp": timestamp, "webhook-signature": `v1,${signature}`,
    },
  });
  return { status: response.status, body: await response.json() };
}

function occurrence(subscription, eventId, cursor, marker) {
  return { eventId, name: subscription.name, timestamp: new Date().toISOString(), data: { marker, source: SOURCE }, cursor };
}

/** Independent strict modern MCP2 server; secrets and challenge values never enter reports. */
export async function startRow1365McpEventsServer() {
  const calls = [];
  const subscriptions = [];
  const failures = [];
  const server = createServer((request, response) => {
    let stage = "HTTP request validation";
    void (async () => {
      assert.equal(request.method, "POST", "modern MCP uses POST");
      assert.equal(request.url, "/mcp", "one configured MCP endpoint");
      assert.equal(request.headers["mcp-session-id"], undefined, "modern MCP has no protocol session");
      assert.equal(request.headers["mcp-protocol-version"], VERSION);
      assert.match(request.headers["content-type"] ?? "", /^application\/json/u);
      assert.match(request.headers.accept ?? "", /application\/json/u);
      assert.match(request.headers.accept ?? "", /text\/event-stream/u);
      const chunks = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        assert.ok(bytes <= 64 * 1024, "MCP fixture request is bounded to 64 KiB");
        chunks.push(Buffer.from(chunk));
      }
      const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      stage = "JSON-RPC and request metadata validation";
      assert.equal(message.jsonrpc, "2.0");
      assert.ok(typeof message.id === "string" || Number.isSafeInteger(message.id), "a request has an RPC id");
      assert.equal(request.headers["mcp-method"], message.method);
      assert.ok(["server/discover", "events/list", "events/subscribe", "events/unsubscribe"].includes(message.method), "only current discovery and Events methods are accepted");
      const params = message.params;
      assert.ok(params && typeof params === "object" && !Array.isArray(params));
      const meta = params._meta;
      assert.equal(meta?.["io.modelcontextprotocol/protocolVersion"], VERSION);
      assert.deepEqual(meta["io.modelcontextprotocol/clientCapabilities"], {});
      assert.equal(meta["io.modelcontextprotocol/clientInfo"]?.name, "orvlet-automations");
      const call = {
        sequence: calls.length + 1, method: message.method, params, requestId: message.id,
        protocolVersion: request.headers["mcp-protocol-version"],
        methodHeader: request.headers["mcp-method"], metadataVersion: meta["io.modelcontextprotocol/protocolVersion"],
        clientCapabilitiesPresent: true, sessionHeaderAbsent: true,
      };
      calls.push(call);
      const complete = (result) => {
        call.responseResultType = "complete";
        responseJson(response, 200, { jsonrpc: "2.0", id: message.id, result: { resultType: "complete", ...result } });
      };
      if (message.method === "server/discover") {
        return complete({ supportedVersions: [VERSION], capabilities: { events: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "row1365-loopback", version: "2" } } });
      }
      if (message.method === "events/list") {
        assert.equal(params.cursor, undefined, "the single descriptor fits one page");
        return complete({ events: [eventDescriptor] });
      }
      assert.equal(params.name, eventDescriptor.name);
      assert.deepEqual(params.arguments, { repository: "row1365-local-fixture" });
      assert.equal(params.delivery.mode, "webhook");
      assert.match(params.delivery.url, /^http:\/\/127\.0\.0\.1:\d+\/automations\/[^/]+\/mcp-event$/u);
      if (message.method === "events/subscribe") {
        stage = "subscribe envelope validation";
        assert.equal(params.ttlMs, null, "no-expiration result must be requested explicitly");
        assert.ok(params.cursor === null || typeof params.cursor === "string");
        assert.match(params.delivery.secret, /^whsec_[A-Za-z0-9+/=]+$/u);
        const secretBytes = Buffer.from(params.delivery.secret.slice(6), "base64");
        assert.ok(secretBytes.length >= 24 && secretBytes.length <= 64);
        const key = identity(params);
        const subscription = {
          id: `row1365-sub-${sha256(key).slice(0, 20)}`, key,
          url: params.delivery.url, secret: params.delivery.secret, name: params.name,
          arguments: params.arguments, cursor: params.cursor, generation: subscriptions.length + 1,
          subscribeSequence: call.sequence, active: false, phase: "verifying",
        };
        subscriptions.push(subscription);
        call.subscriptionGeneration = subscription.generation;
        const challenge = randomBytes(24).toString("base64url");
        const verificationId = `msg_verification_${subscription.generation}_${randomBytes(6).toString("hex")}`;
        stage = "signed callback verification before subscribe result";
        const verification = await signedPost(subscription, verificationId, { type: "verification", challenge });
        subscription.verification = {
          status: verification.status, echoedCorrectly: verification.body?.challenge === challenge,
          beforeSubscribeResponse: !response.headersSent,
        };
        assert.equal(verification.status, 200, "pending signed verification succeeds");
        assert.deepEqual(verification.body, { challenge }, "verification returns the exact challenge only");
        assert.equal(response.headersSent, false, "verification finishes before subscribe result");
        const pendingId = `row1365-pending-${subscription.generation}`;
        stage = "normal delivery while subscribe is pending";
        const pending = await signedPost(subscription, pendingId, occurrence(subscription, pendingId, `pending-${subscription.generation}`, "ROW1365_PENDING_MUST_NOT_DISPATCH"));
        subscription.pendingDelivery = { webhookId: pendingId, status: pending.status, beforeSubscribeResponse: !response.headersSent };
        assert.equal(pending.status, 425, "a normal event cannot dispatch before subscribe result");
        assert.equal(response.headersSent, false);
        for (const prior of subscriptions) if (prior !== subscription && prior.key === key) prior.active = false;
        subscription.active = true;
        subscription.phase = "active";
        call.responseResultType = "complete";
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`: modern request-scoped response\n\nevent: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0", id: message.id,
          result: { resultType: "complete", id: subscription.id, refreshBefore: null, cursor: params.cursor ?? "row1365-baseline", truncated: false },
        })}\n\n`);
        return;
      }
      const subscription = [...subscriptions].reverse().find((entry) => entry.key === identity(params));
      stage = "unsubscribe generation resolution";
      if (subscription) {
        call.subscriptionGeneration = subscription.generation;
        subscription.active = false;
        subscription.phase = "unsubscribed";
        subscription.unsubscribeSequence = call.sequence;
      }
      assert.equal(params.delivery.secret, undefined, "unsubscribe does not transmit a secret");
      return complete({});
    })().catch((error) => {
      // Assertion actual/expected values can contain secrets. Retain only a bounded assertion name.
      failures.push({ stage, name: error.name, code: error.code ?? "FIXTURE_PROTOCOL_FAILURE" });
      if (!response.headersSent) responseJson(response, 500, { error: "The strict MCP fixture rejected this request." });
      else response.end();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`, calls, subscriptions,
    latestActive() { return [...subscriptions].reverse().find((entry) => entry.active); },
    summary() {
      return {
        profile: "MCP 2026-07-28 Events webhook with explicit local HTTP callback deployment",
        failures,
        calls: calls.map(({ method, sequence, requestId, protocolVersion, methodHeader, metadataVersion, clientCapabilitiesPresent, sessionHeaderAbsent, responseResultType, subscriptionGeneration }) => ({ method, sequence, requestId, protocolVersion, methodHeader, metadataVersion, clientCapabilitiesPresent, sessionHeaderAbsent, responseResultType, subscriptionGeneration })),
        subscriptions: subscriptions.map((entry) => ({
          id: entry.id, callbackUrl: entry.url, name: entry.name, cursor: entry.cursor,
          active: entry.active, phase: entry.phase, generation: entry.generation,
          subscribeSequence: entry.subscribeSequence, unsubscribeSequence: entry.unsubscribeSequence,
          verification: entry.verification, pendingDelivery: entry.pendingDelivery,
        })),
      };
    },
    async emitUsing(subscription, eventId, cursor, marker) {
      assert.ok(subscription, "an app-owned MCP Events subscription exists");
      return signedPost(subscription, eventId, occurrence(subscription, eventId, cursor, marker));
    },
    async emitPayloadUsing(subscription, eventId, payload) { return signedPost(subscription, eventId, payload); },
    async verifyUsing(subscription) {
      const challenge = randomBytes(24).toString("base64url");
      const result = await signedPost(subscription, `msg_late_verification_${randomBytes(6).toString("hex")}`, { type: "verification", challenge });
      return { status: result.status, echoedCorrectly: result.body?.challenge === challenge };
    },
    async emit(eventId, cursor, marker) {
      const subscription = this.latestActive();
      assert.ok(subscription, "an active app-owned MCP Events subscription exists");
      return this.emitUsing(subscription, eventId, cursor, marker);
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolveClose) => server.close(resolveClose));
    },
  };
}

export function assertRow1365CurrentProtocol(eventServer, subscription, afterSequence = 0) {
  const calls = eventServer.calls.filter(
    (call) => call.sequence > afterSequence && call.sequence <= subscription.subscribeSequence,
  );
  assert.deepEqual(calls.map((call) => call.method), [
    "server/discover", "server/discover", "events/list", "events/subscribe",
  ], "the pinned SDK negotiates, checks the Events capability, lists the descriptor, and subscribes");
  assert.ok(calls.every((call) => call.protocolVersion === "2026-07-28" &&
    call.metadataVersion === "2026-07-28" && call.methodHeader === call.method &&
    call.clientCapabilitiesPresent && call.sessionHeaderAbsent && call.responseResultType === "complete"));
  assert.deepEqual(subscription.verification, {
    status: 200, echoedCorrectly: true, beforeSubscribeResponse: true,
  });
  assert.equal(subscription.pendingDelivery?.status, 425);
  assert.equal(subscription.pendingDelivery?.beforeSubscribeResponse, true);
  return {
    generation: subscription.generation,
    methods: calls.map((call) => call.method),
    allRequestMetadataMatched: true,
    sessionHeadersAbsent: true,
    verification: subscription.verification,
    pendingDelivery: subscription.pendingDelivery,
  };
}
