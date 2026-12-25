// specs/mcp-events-current-compatibility.md: current MCP2 metadata, responses and schemas.
import assert from "node:assert/strict";
import test from "node:test";
import { createMcpEventsClient } from "../src/session/automationMcpEventsClient.js";
import { compileMcpEventSchema } from "../src/session/automationMcpEventSchemas.js";

const VERSION = "2026-07-28";
const descriptor = { name: "issue.created", delivery: ["webhook"], inputSchema: { type: "object" }, payloadSchema: { type: "object", properties: { count: { type: "integer" } }, required: ["count"], additionalProperties: false } };
type Rpc = { jsonrpc: string; id: number; method: string; params: Record<string, unknown> };
function fixture(reply?: (rpc: Rpc) => Response | Record<string, unknown>) {
  const calls: Rpc[] = [];
  const client = createMcpEventsClient("http://127.0.0.1:8123/mcp", { fetch: async (input, init) => {
    const req = new Request(input, init);
    const rpc = await req.json() as Rpc;
    calls.push(rpc);
    assert.equal(req.url, "http://127.0.0.1:8123/mcp");
    assert.equal(req.method, "POST");
    assert.equal(req.redirect, "manual");
    assert.equal(req.headers.get("mcp-session-id"), null);
    assert.equal(req.headers.get("mcp-method"), rpc.method);
    assert.equal(req.headers.get("mcp-protocol-version"), VERSION);
    assert.match(req.headers.get("accept")!, /application\/json/u);
    assert.match(req.headers.get("accept")!, /text\/event-stream/u);
    const meta = rpc.params._meta as Record<string, unknown>;
    assert.equal(meta["io.modelcontextprotocol/protocolVersion"], VERSION);
    assert.deepEqual(meta["io.modelcontextprotocol/clientCapabilities"], {});
    const custom = reply?.(rpc);
    if (custom instanceof Response) return custom;
    const result = custom ?? (rpc.method === "server/discover"
      ? { resultType: "complete", supportedVersions: [VERSION], capabilities: { events: {} } }
      : rpc.method === "events/list" ? { events: [descriptor] }
      : rpc.method === "events/subscribe" ? { id: "sub", refreshBefore: null, cursor: null, truncated: false }
      : {});
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { resultType: "complete", ...result } });
  } });
  return { client, calls };
}

test("public SDK negotiates current metadata and discovers Events before list and subscribe", async (t) => {
  const f = fixture(); t.after(() => f.client.close());
  assert.deepEqual(await f.client.listEvents(), [descriptor]);
  assert.deepEqual(await f.client.subscribe({ name: descriptor.name, arguments: {}, deliveryUrl: "http://127.0.0.1:9123/callback", secret: "secret" }), { id: "sub", refreshBefore: null, cursor: null, truncated: false });
  assert.deepEqual(f.calls.map((call) => call.method), ["server/discover", "server/discover", "events/list", "events/subscribe"]);
  assert.equal(f.calls.at(-1)!.params.ttlMs, null);
  assert.equal(f.calls.at(-1)!.params.cursor, null);
});

test("request-scoped SSE accepts comments and notifications before a split final response", async (t) => {
  let cancelled = false;
  const f = fixture((rpc) => {
    if (rpc.method !== "events/list") return undefined!;
    const chunks = [": keepalive\r\n\r\n", `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: 1, progress: 1 } })}\n\n`, `data: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { resultType: "complete", events: [descriptor] } })}\n\n`];
    return new Response(new ReadableStream({
      start(controller) { for (const chunk of chunks) { const bytes = new TextEncoder().encode(chunk); controller.enqueue(bytes.slice(0, 7)); controller.enqueue(bytes.slice(7)); } },
      cancel() { cancelled = true; },
    }), { headers: { "content-type": "text/event-stream" } });
  });
  t.after(() => f.client.close());
  assert.deepEqual(await f.client.listEvents(), [descriptor]);
  await f.client.close();
  assert.equal(cancelled, true);
});

for (const [label, modify] of [
  ["missing events capability", (rpc: Rpc) => rpc.method === "server/discover" ? { resultType: "complete", supportedVersions: [VERSION], capabilities: {} } : undefined],
  ["wrong version", (rpc: Rpc) => rpc.method === "server/discover" ? { resultType: "complete", supportedVersions: ["2025-11-25"], capabilities: { events: {} } } : undefined],
  ["unsupported result type", (rpc: Rpc) => rpc.method === "events/list" ? { resultType: "unknown", events: [descriptor] } : undefined],
  ["duplicate event names", (rpc: Rpc) => rpc.method === "events/list" ? { events: [descriptor, descriptor] } : undefined],
  ["repeated cursor", (rpc: Rpc) => rpc.method === "events/list" ? { events: [], nextCursor: "repeat" } : undefined],
  ["unfinished 20th page", (rpc: Rpc) => rpc.method === "events/list" ? { events: [], nextCursor: `page-${rpc.id}` } : undefined],
  ["invalid descriptor", (rpc: Rpc) => rpc.method === "events/list" ? { events: [{ name: "issue.created" }] } : undefined],
] as const) {
  test(`discovery/list refuses ${label}`, async (t) => {
    const f = fixture(modify as (rpc: Rpc) => Record<string, unknown>); t.after(() => f.client.close());
    await assert.rejects(f.client.listEvents());
    assert.equal(f.calls.some((call) => call.method === "events/subscribe"), false);
  });
}

for (const [label, response] of [
  ["redirect", () => new Response(null, { status: 302, headers: { location: "https://example.com" } })],
  ["HTTP 404", () => Response.json({ jsonrpc: "2.0", id: null, error: { code: -32601, message: "Unavailable" } }, { status: 404 })],
  ["oversized response", () => Response.json({ extra: "x".repeat(1024 * 1024) })],
] as const) {
  test(`transport rejects ${label} with one request and no fallback`, async (t) => {
    const f = fixture(() => response()); t.after(() => f.client.close());
    await assert.rejects(f.client.listEvents());
    assert.equal(f.calls.length, 1);
  });
}

for (const result of [
  { id: "sub", refreshBefore: null, cursor: null },
  { id: "sub", cursor: null, truncated: false },
  { id: "sub", refreshBefore: "2026-02-30T00:00:00Z", cursor: null, truncated: false },
  { id: "sub", refreshBefore: null, cursor: 9, truncated: false },
]) {
  test(`invalid subscribe result is rejected: ${JSON.stringify(result)}`, async (t) => {
    const f = fixture((rpc) => rpc.method === "events/subscribe" ? result : undefined!); t.after(() => f.client.close());
    await assert.rejects(f.client.subscribe({ name: "issue.created", arguments: {}, deliveryUrl: "http://127.0.0.1:9000/callback", secret: "secret" }));
  });
}

test("2020-12 validates payloads without mutating data", () => {
  const validate = compileMcpEventSchema({ type: "object", properties: { count: { type: "integer", default: 1 } }, required: ["count"], unevaluatedProperties: false });
  assert.equal(validate({ count: 1 }), true);
  const missing = {};
  assert.equal(validate(missing), false); assert.deepEqual(missing, {});
  assert.equal(validate({ count: "1" }), false);
  assert.equal(validate({ count: 1, other: true }), false);
});

for (const [label, schema] of [
  ["invalid schema", { type: "object", required: "bad" }],
  ["unsupported dialect", { $schema: "http://json-schema.org/draft-07/schema#", type: "object" }],
  ["external reference", { $ref: "https://example.com/untrusted.json" }],
  ["asynchronous schema", { $async: true, type: "object" }],
  ["oversized schema", { description: "x".repeat(64 * 1024) }],
  ["excessive nodes", { enum: Array.from({ length: 2049 }, (_, i) => i) }],
  ["excessive depth", Array.from({ length: 34 }).reduce<Record<string, unknown>>((nested) => ({ properties: { x: nested } }), { type: "object" })],
] as const) test(`schema compilation refuses ${label}`, () => assert.throws(() => compileMcpEventSchema(schema)));

test("negotiated modern result must include resultType", async (t) => {
  const f = fixture((rpc) => rpc.method === "events/list" ? Response.json({ jsonrpc: "2.0", id: rpc.id, result: { events: [descriptor] } }) : undefined!);
  t.after(() => f.client.close());
  await assert.rejects(f.client.listEvents(), /resultType/u);
});

test("uncorrelated discovery response reaches the bounded timeout without retry", async (t) => {
  const f = fixture((rpc) => Response.json({ jsonrpc: "2.0", id: rpc.id + 10_000, result: { resultType: "complete", supportedVersions: [VERSION], capabilities: { events: {} } } }));
  t.after(() => f.client.close());
  await assert.rejects(f.client.listEvents(), /timed out|timeout/iu);
  assert.equal(f.calls.length, 1);
});
