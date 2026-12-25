// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcp-stateless-profile-row1963.test.ts
// specs/mcp-stateless-profile.md: stateless era (per-request _meta, server/discover, no session id)
// with the legacy handshake as fallback. Loopback and stdio fixtures only.
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createMcpAdapter } from "../src/mcp/index.js";

type Seen = { method: string; sessionHeader?: string; meta: Record<string, unknown> | null };
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";

async function readBody(request: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  return body;
}

function startServer(modern: boolean, seen: Seen[]): Promise<Server> {
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") return void response.writeHead(405).end();
    const message = JSON.parse(await readBody(request)) as { id?: number; method: string; params?: { _meta?: Record<string, unknown>; protocolVersion?: string } };
    const session = request.headers["mcp-session-id"];
    seen.push({ method: message.method, ...(typeof session === "string" ? { sessionHeader: session } : {}), meta: message.params?._meta ?? null });
    const json = (body: unknown, headers: Record<string, string> = {}): void => {
      response.writeHead(200, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify(body));
    };
    const reply = (result: object): void =>
      json({ jsonrpc: "2.0", id: message.id, result: modern ? { resultType: "complete", ...result } : result });
    const tools = { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
    switch (message.method) {
      case "server/discover":
        if (modern) return reply({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private" });
        return json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
      case "initialize":
        return json(
          { jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } },
          { "mcp-session-id": "session-1" },
        );
      case "tools/list":
        return reply(modern ? { ...tools, ttlMs: 0, cacheScope: "private" } : tools);
      case "tools/call":
        return reply({ content: [{ type: "text", text: "ok" }] });
      default:
        response.writeHead(message.id === undefined ? 202 : 200, { "content-type": "application/json" });
        response.end(message.id === undefined ? "" : JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
    }
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done(server)));
}

async function connectHttp(modern: boolean, protocolVersion?: string) {
  const seen: Seen[] = [];
  const server = await startServer(modern, seen);
  const adapter = createMcpAdapter({ clientVersion: "test" });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  const status = await adapter.connectServer("fake", { type: "http", url, ...(protocolVersion ? { protocolVersion } : {}) } as never);
  return { adapter, seen, server, status };
}

test("modern HTTP server in auto mode: discover, per-request _meta, no initialize, no session id", async () => {
  const { adapter, seen, server, status } = await connectHttp(true);
  try {
    assert.equal(status.status, "connected", JSON.stringify(status));
    assert.equal(status.protocolEra, "modern");
    await adapter.callTool({ serverName: "fake", toolName: "echo", arguments: {} });
    const methods = seen.map((entry) => entry.method);
    assert.equal(methods.filter((method) => method === "server/discover").length, 1);
    assert.ok(methods.includes("tools/list") && methods.includes("tools/call"));
    assert.ok(!methods.includes("initialize") && !methods.includes("notifications/initialized"));
    assert.ok(seen.every((entry) => entry.sessionHeader === undefined));
    for (const entry of seen.filter((item) => item.method === "tools/list" || item.method === "tools/call")) {
      assert.equal(entry.meta?.[VERSION_KEY], "2026-07-28");
      assert.ok(entry.meta?.[CAPABILITIES_KEY] !== undefined, `${entry.method} lacks clientCapabilities`);
    }
  } finally {
    await adapter.close();
    server.close();
  }
});

test("stateless era over stdio sends the same envelope and no initialize", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-stateless-"));
  const log = join(dir, "requests.jsonl");
  const adapter = createMcpAdapter({ clientVersion: "test" });
  try {
    const fixture = fileURLToPath(new URL("./fixtures/mcp-stateless-stdio-row1963.mjs", import.meta.url));
    const status = await adapter.connectServer("fake", { type: "stdio", command: process.execPath, args: [fixture, log] } as never);
    assert.equal(status.status, "connected", JSON.stringify(status));
    assert.equal(status.protocolEra, "modern");
    await adapter.callTool({ serverName: "fake", toolName: "echo", arguments: {} });
    const lines = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { method: string; meta: Record<string, unknown> | null });
    const methods = lines.map((line) => line.method);
    assert.ok(methods.includes("server/discover") && !methods.includes("initialize"));
    const call = lines.find((line) => line.method === "tools/call");
    assert.equal(call?.meta?.[VERSION_KEY], "2026-07-28");
  } finally {
    await adapter.close();
  }
});

test("legacy server in auto mode falls back to initialize and echoes the session id", async () => {
  const { adapter, seen, server, status } = await connectHttp(false);
  try {
    assert.equal(status.status, "connected", JSON.stringify(status));
    assert.equal(status.protocolEra, "legacy");
    await adapter.callTool({ serverName: "fake", toolName: "echo", arguments: {} });
    const methods = seen.map((entry) => entry.method);
    assert.ok(methods.indexOf("server/discover") < methods.indexOf("initialize"));
    assert.equal(seen.find((entry) => entry.method === "tools/call")?.sessionHeader, "session-1");
  } finally {
    await adapter.close();
    server.close();
  }
});

test("pinned stateless era against a legacy server fails without falling back", async () => {
  const { adapter, seen, server, status } = await connectHttp(false, "2026-07-28");
  try {
    assert.notEqual(status.status, "connected");
    assert.equal(status.failureKind, "protocol_negotiation_failed");
    assert.ok(!seen.some((entry) => entry.method === "initialize"));
  } finally {
    await adapter.close();
    server.close();
  }
});
