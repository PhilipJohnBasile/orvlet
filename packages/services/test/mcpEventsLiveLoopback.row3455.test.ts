// Run: pnpm exec tsx --test packages/services/test/mcpEventsLiveLoopback.row3455.test.ts
// Row #3455: SEP-3415 events/stream and SEP-414 header propagation against a REAL loopback HTTP server (real sockets,
// the client's real fetch), not an injected fetch stub.
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createMcpEventsClient, McpEventsClientError } from "../src/session/automationMcpEventsClient.js";

interface Seen { method?: string; headers: http.IncomingHttpHeaders; body: any }

async function startServer(handler: (req: http.IncomingMessage, res: http.ServerResponse, seen: Seen) => void) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body: any = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* non-json */ }
      const entry = { method: req.method, headers: req.headers, body };
      seen.push(entry);
      handler(req, res, entry);
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  return { url, seen, close: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); }) };
}

const TRACE = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

test("row #3455: events/stream over a real socket delivers events in order, carries traceparent and x-mcp headers, returns the last cursor", async () => {
  const srv = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"cursor":"c1","event":{"id":"e1","name":"build.done","payload":{"n":1}}}\n\n');
    setTimeout(() => {
      res.write('data: {"cursor":"c2","event":{"id":"e2","name":"build.done","payload":{"n":2}}}\n\n');
      res.end('data: {"cursor":"c3"}\n\n');
    }, 50);
  });
  try {
    const client = createMcpEventsClient(srv.url, { traceparent: TRACE, mcpHeaders: { "X-MCP-Tenant": "local-dev" } });
    const events: string[] = [];
    const out = await client.streamEvents({ name: "build.done", arguments: { repo: "x" }, cursor: "c0", onEvent: (e) => events.push(e.id) });
    assert.deepEqual(events, ["e1", "e2"]);
    assert.equal(out.received, 2);
    assert.equal(out.cursor, "c3");
    const [req] = srv.seen;
    assert.equal(req!.method, "POST");
    assert.equal(req!.headers.traceparent, TRACE);
    assert.equal(req!.headers["x-mcp-tenant"], "local-dev");
    assert.equal(req!.headers.accept, "text/event-stream");
    assert.equal(req!.body.method, "events/stream");
    assert.equal(req!.headers["mcp-name"], "build.done");
    assert.equal(req!.headers["mcp-method"], "events/stream");
    assert.equal(req!.headers["mcp-protocol-version"], "2026-07-28");
    assert.deepEqual(req!.body.params, {
      name: "build.done", arguments: { repo: "x" }, cursor: "c0", heartbeatMs: 2500,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    });
    await client.close();
  } finally { await srv.close(); }
});

test("row #3455: a stream larger than 1 MiB is refused, a redirect is refused, an HTTP error surfaces its status", async () => {
  const big = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const filler = "x".repeat(64 * 1024);
    let sent = 0;
    const timer = setInterval(() => {
      if (res.destroyed || sent > 40) { clearInterval(timer); return res.end(); }
      res.write(`: ${filler}\n\n`); sent += 1;
    }, 2);
    res.on("close", () => clearInterval(timer));
  });
  const redirect = await startServer((_req, res) => { res.writeHead(302, { location: "http://127.0.0.1:1/x" }); res.end(); });
  const failing = await startServer((_req, res) => { res.writeHead(503); res.end("busy"); });
  try {
    await assert.rejects(createMcpEventsClient(big.url).streamEvents({ name: "n", arguments: {}, onEvent: () => {} }), /larger than 1 MiB/u);
    await assert.rejects(createMcpEventsClient(redirect.url).streamEvents({ name: "n", arguments: {}, onEvent: () => {} }), (e: unknown) => e instanceof McpEventsClientError && e.status === 302);
    await assert.rejects(createMcpEventsClient(failing.url).streamEvents({ name: "n", arguments: {}, onEvent: () => {} }), (e: unknown) => e instanceof McpEventsClientError && e.status === 503);
  } finally { await big.close(); await redirect.close(); await failing.close(); }
});

test("row #3455: malformed traceparent / x-mcp-header never reach the network and report -32020", async () => {
  const srv = await startServer((_req, res) => { res.writeHead(200); res.end(); });
  try {
    const invalid: Array<Parameters<typeof createMcpEventsClient>[1]> = [
      { traceparent: "not-a-trace" }, { mcpHeaders: { authorization: "secret" } }, { mcpHeaders: { "X-MCP-A": "line\nbreak" } },
    ];
    for (const options of invalid) {
      assert.throws(() => createMcpEventsClient(srv.url, options), (e: unknown) => e instanceof McpEventsClientError && e.status === -32020);
    }
    assert.equal(srv.seen.length, 0);
  } finally { await srv.close(); }
});

test("row #3455: a non-loopback MCP server URL is refused before any connection", () => {
  assert.throws(() => createMcpEventsClient("http://example.com/mcp"), /on this computer/u);
});

const selection = { name: "build.done", arguments: { repo: "x" } };
const legacyEvent = { id: "one", name: selection.name, payload: { build: "ready" } };
const data = (value: unknown) => `data: ${JSON.stringify(value)}\r\n\r\n`;
const subscription = { "io.modelcontextprotocol/subscriptionId": "events-stream" };
const notify = (kind: string, params: object) => data({
  jsonrpc: "2.0", method: `notifications/events/${kind}`, params: { _meta: subscription, ...params },
});
const active = notify("active", { cursor: "start", truncated: true });
const occurrence = {
  eventId: "two", name: selection.name, cursor: "next", data: { build: "résumé" }, timestamp: "2026-12-14T00:00:00Z",
};

test("an older Events capability retains its poll page and stream parameters", async (t) => {
  const srv = await startServer((_req, res, { body }) => {
    if (body.method === "events/stream") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.end(data({ event: legacyEvent, cursor: "two" }));
    }
    const result = body.method === "server/discover"
      ? { supportedVersions: ["2026-07-28"], capabilities: { events: {} } }
      : { events: [legacyEvent], nextCursor: "one", hasMore: true };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { resultType: "complete", ...result } }));
  });
  const client = createMcpEventsClient(srv.url);
  t.after(async () => { await client.close(); await srv.close(); });
  const page = await client.pollEvents(selection);
  assert.deepEqual(page, { events: [legacyEvent], nextCursor: "one", hasMore: true });
  const stream = await client.streamEvents({ ...selection, cursor: page.nextCursor, onEvent: (event) => assert.deepEqual(event, legacyEvent) });
  assert.deepEqual(stream, { cursor: "two", received: 1 });
  assert.deepEqual(srv.seen.at(-1)!.body.params, { ...selection, cursor: "one", maxEvents: 100 });
});

test("split UTF-8 frames, active and heartbeat cursors and a correlated result complete without HTTP EOF", { timeout: 3000 }, async (t) => {
  const srv = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    const chunk = Buffer.from(active + notify("event", occurrence));
    const split = chunk.indexOf("é") + 1;
    res.write(chunk.subarray(0, split));
    setImmediate(() => {
      res.write(chunk.subarray(split));
      res.write(notify("heartbeat", { cursor: "latest" }));
      res.write(data({ jsonrpc: "2.0", id: "events-stream", result: { resultType: "complete", _meta: subscription } }));
    });
  });
  const client = createMcpEventsClient(srv.url);
  t.after(async () => { await client.close(); await srv.close(); });
  const events: unknown[] = [];
  const result = await client.streamEvents({ ...selection, onEvent: (event) => events.push(event.payload) });
  assert.deepEqual(result, { received: 1, cursor: "latest", truncated: true });
  assert.deepEqual(events, [occurrence.data]);
});

test("an invalid subscription, event name, completion, protocol switch or incomplete frame fails closed", async (t) => {
  const invalid = [
    notify("active", { cursor: "start", truncated: false, _meta: {} }),
    notify("event", occurrence),
    active + notify("event", { ...occurrence, name: "other" }),
    active + notify("event", { ...occurrence, _meta: { "io.modelcontextprotocol/subscriptionId": "other" } }),
    active + data({ jsonrpc: "2.0", id: "events-stream", error: { code: -32024 },
      result: { resultType: "complete", _meta: subscription } }),
    active + data({ jsonrpc: "2.0", id: "other", result: { resultType: "complete", _meta: subscription } }),
    active + data({ event: legacyEvent }),
    active,
    active + "data: {",
  ];
  const srv = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(invalid.shift());
  });
  const client = createMcpEventsClient(srv.url);
  t.after(async () => { await client.close(); await srv.close(); });
  const events: unknown[] = [];
  const count = invalid.length;
  for (let i = 0; i < count; i++) {
    await assert.rejects(client.streamEvents({ ...selection, onEvent: (event) => events.push(event) }), McpEventsClientError);
  }
  assert.deepEqual(events, []);
  assert.equal(srv.seen.length, count);
});

for (const mode of ["abort", "close"] as const) {
  test(`${mode} cancels an open response and suppresses buffered events`, { timeout: 3000 }, async (t) => {
    const disconnected = Promise.withResolvers<void>();
    const srv = await startServer((_req, res) => {
      res.once("close", () => disconnected.resolve());
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(active + notify("event", occurrence) + notify("event", { ...occurrence, eventId: "later" }));
    });
    const client = createMcpEventsClient(srv.url);
    t.after(async () => { await client.close(); await srv.close(); });
    const controller = new AbortController();
    const ids: string[] = [];
    const operation = client.streamEvents({
      ...selection, signal: controller.signal,
      onEvent(event) {
        ids.push(event.id);
        if (mode === "abort") controller.abort(new Error("caller cancelled"));
        else void client.close();
      },
    });
    await assert.rejects(operation, mode === "abort" ? /caller cancelled/u : /client is closed/u);
    await disconnected.promise;
    assert.deepEqual(ids, ["two"]);
    assert.equal(srv.seen.length, 1);
  });
}

test("an idle stream times out while heartbeats extend a live read beyond ten seconds", { timeout: 16000 }, async (t) => {
  const srv = await startServer((_req, res, { body }) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(active);
    if (body.params.cursor !== "live") return;
    const heartbeats = setInterval(() => res.write(notify("heartbeat", { cursor: "latest" })), 2000);
    const event = setTimeout(() => res.write(notify("event", occurrence)), 10600);
    res.once("close", () => { clearInterval(heartbeats); clearTimeout(event); });
  });
  const client = createMcpEventsClient(srv.url);
  t.after(async () => { await client.close(); await srv.close(); });
  const read = { ...selection, maxEvents: 1, onEvent: () => {} };
  const [live] = await Promise.all([
    client.streamEvents({ ...read, cursor: "live" }),
    assert.rejects(client.streamEvents({ ...read, cursor: "idle" }), /timed out/u),
  ]);
  assert.deepEqual(live, { received: 1, cursor: "next", truncated: true });
  assert.equal(srv.seen.length, 2);
});
