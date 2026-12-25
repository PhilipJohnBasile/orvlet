// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcp-list-cache-http-row1984.test.ts
// specs/mcp-list-caching.md over real Streamable HTTP (loopback server, modern revision): a prompts/list
// result with ttlMs is served from cache on the second call; resources/list without ttlMs asks the server
// every time; a reconnect starts empty; each request that does reach the server carries Mcp-Method.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createMcpAdapter } from "../src/mcp/index.js";

type Seen = { method: string; mcpMethod?: string };

async function readBody(request: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  return body;
}

function startServer(seen: Seen[]): Promise<Server> {
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const message = JSON.parse(await readBody(request)) as { id?: number; method: string; params?: { protocolVersion?: string } };
    seen.push({ method: message.method, ...(typeof request.headers["mcp-method"] === "string" ? { mcpMethod: request.headers["mcp-method"] } : {}) });
    const reply = (result: object): void => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { resultType: "complete", ...result } }));
    };
    switch (message.method) {
      case "server/discover":
        return reply({ supportedVersions: ["2026-07-28"], capabilities: { tools: {}, prompts: {}, resources: {} }, ttlMs: 0, cacheScope: "private" });
      case "tools/list":
        return reply({ tools: [{ name: "echo", inputSchema: { type: "object" } }], ttlMs: 0, cacheScope: "private" });
      case "prompts/list":
        return reply({ prompts: [{ name: "hello", description: "Say hello" }], ttlMs: 60000, cacheScope: "public" });
      case "resources/list":
        return reply({ resources: [{ uri: "notes://a", name: "a" }] });
      case "resources/templates/list":
        return reply({ resourceTemplates: [] });
      default:
        response.writeHead(message.id === undefined ? 202 : 200, { "content-type": "application/json" });
        response.end(message.id === undefined ? "" : JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
    }
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done(server)));
}

const count = (seen: Seen[], method: string): number => seen.filter((entry) => entry.method === method).length;

test("ttlMs is honoured over Streamable HTTP: cached, uncached and after a reconnect", async () => {
  const seen: Seen[] = [];
  const server = await startServer(seen);
  const adapter = createMcpAdapter({ clientVersion: "test" });
  const config = { type: "http" as const, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, protocolVersion: "2026-07-28" };
  try {
    assert.equal((await adapter.connectServer("remote", config as never)).status, "connected");
    await adapter.listPrompts!({ serverName: "remote" });
    await adapter.listPrompts!({ serverName: "remote" });
    assert.equal(count(seen, "prompts/list"), 1, "the fresh ttlMs entry is served from cache");
    await adapter.listResources!({ serverName: "remote" });
    await adapter.listResources!({ serverName: "remote" });
    assert.equal(count(seen, "resources/list"), 2, "no ttlMs means every call reaches the server");
    await adapter.disconnectServer("remote");
    assert.equal((await adapter.connectServer("remote", config as never)).status, "connected");
    await adapter.listPrompts!({ serverName: "remote" });
    assert.equal(count(seen, "prompts/list"), 2, "a reconnect starts with an empty cache");
    for (const method of ["prompts/list", "resources/list"]) {
      assert.ok(seen.filter((entry) => entry.method === method).every((entry) => entry.mcpMethod === method), `${method} carries Mcp-Method`);
    }
  } finally {
    await adapter.close();
    server.close();
  }
});
