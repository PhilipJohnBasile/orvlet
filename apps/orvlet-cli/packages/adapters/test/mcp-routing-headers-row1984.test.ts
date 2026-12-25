// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcp-routing-headers-row1984.test.ts
// specs/mcp-list-caching.md "Headers": a modern-revision Streamable HTTP server sees Mcp-Method (and
// Mcp-Name on tools/call); a legacy-era connection sends neither. Loopback fake server only.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createMcpAdapter } from "../src/mcp/index.js";

type Seen = { method: string; mcpMethod?: string; mcpName?: string };

async function readBody(request: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  return body;
}

function startServer(modern: boolean, seen: Seen[]): Promise<Server> {
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const message = JSON.parse(await readBody(request)) as { id?: number; method: string; params?: { protocolVersion?: string } };
    seen.push({
      method: message.method,
      ...(typeof request.headers["mcp-method"] === "string" ? { mcpMethod: request.headers["mcp-method"] } : {}),
      ...(typeof request.headers["mcp-name"] === "string" ? { mcpName: request.headers["mcp-name"] } : {}),
    });
    const reply = (result: unknown): void => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: modern ? { resultType: "complete", ...(result as object) } : result }));
    };
    const tools = { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
    switch (message.method) {
      case "server/discover":
        if (!modern) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }));
          return;
        }
        return reply({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private" });
      case "initialize":
        return reply({ protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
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

async function run(modern: boolean): Promise<Seen[]> {
  const seen: Seen[] = [];
  const server = await startServer(modern, seen);
  const adapter = createMcpAdapter({ clientVersion: "test" });
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    const status = await adapter.connectServer("fake", {
      type: "http",
      url,
      headers: { "Mcp-Method": "forged" },
      ...(modern ? { protocolVersion: "2026-07-28" } : { protocolVersion: "legacy" }),
    } as never);
    assert.equal(status.status, "connected", JSON.stringify(status));
    await adapter.callTool({ serverName: "fake", toolName: "echo", arguments: {} });
  } finally {
    await adapter.close();
    server.close();
  }
  return seen;
}

test("modern HTTP requests carry Mcp-Method and Mcp-Name; user headers cannot forge them", async () => {
  const seen = await run(true);
  const list = seen.find((entry) => entry.method === "tools/list");
  assert.equal(list?.mcpMethod, "tools/list");
  const call = seen.find((entry) => entry.method === "tools/call");
  assert.equal(call?.mcpMethod, "tools/call");
  assert.equal(call?.mcpName, "echo");
});

test("a legacy-era HTTP connection sends no Mcp-Name header", async () => {
  const seen = await run(false);
  assert.ok(seen.some((entry) => entry.method === "tools/call"));
  assert.ok(seen.every((entry) => entry.mcpName === undefined));
  assert.ok(seen.every((entry) => entry.mcpMethod === undefined || entry.mcpMethod === "forged"));
});
