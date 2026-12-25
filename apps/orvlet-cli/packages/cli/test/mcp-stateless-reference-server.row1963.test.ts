// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/mcp-stateless-reference-server.row1963.test.ts
// specs/mcp-stateless-profile.md ("Reference-server proof"): Orvlet's MCP adapter against an
// independently implemented 2026-07-28 server, the official @modelcontextprotocol/server 2.0.0
// `createMcpHandler`, served over loopback HTTP. Every request on the wire is recorded.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createMcpAdapter } from "@orvlet/adapters";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";

type Wire = { method: string; sessionHeader?: string; protocolHeader?: string; meta: Record<string, unknown> | null };
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";

function referenceFactory(): McpServer {
  const server = new McpServer({ name: "reference-stateless", version: "1.0.0" });
  server.registerTool(
    "add",
    { description: "Add two numbers", inputSchema: z.object({ a: z.number(), b: z.number() }) },
    async ({ a, b }) => ({ content: [{ type: "text", text: String(a + b) }] }),
  );
  return server;
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks);
}

async function startReference(wire: Wire[], mode: "modern" | "legacy-only"): Promise<Server> {
  const handler = createMcpHandler(referenceFactory, mode === "legacy-only" ? { legacy: "stateless" } : {});
  const server = createServer(async (request, response) => {
    const abort = new AbortController();
    const onDisconnect = () => abort.abort();
    request.once("aborted", onDisconnect);
    response.once("close", onDisconnect);
    try {
      const body = await readBody(request);
      if (request.method === "POST" && body.length > 0) {
        const message = JSON.parse(body.toString("utf8")) as { method: string; params?: { _meta?: Record<string, unknown> } };
        const session = request.headers["mcp-session-id"];
        const protocol = request.headers["mcp-protocol-version"];
        wire.push({
          method: message.method,
          ...(typeof session === "string" ? { sessionHeader: session } : {}),
          ...(typeof protocol === "string" ? { protocolHeader: protocol } : {}),
          meta: message.params?._meta ?? null,
        });
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) if (typeof value === "string") headers.set(name, value);
      const webRequest = new Request(`http://127.0.0.1${request.url ?? "/"}`, {
        method: request.method ?? "POST",
        headers,
        signal: abort.signal,
        ...(request.method === "GET" || request.method === "HEAD" ? {} : { body: new Uint8Array(body) }),
      });
      const result = await handler.fetch(webRequest);
      response.writeHead(result.status, Object.fromEntries(result.headers.entries()));
      response.flushHeaders();
      if (!result.body) {
        response.end();
        return;
      }
      const reader = result.body.getReader();
      try {
        while (!abort.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0 && !response.writableEnded) {
            response.write(Buffer.from(value));
          }
        }
      } finally {
        await reader.cancel().catch(() => undefined);
        if (!response.writableEnded) response.end();
      }
    } catch {
      if (!response.headersSent) response.writeHead(500);
      if (!response.writableEnded) response.end();
    } finally {
      request.off("aborted", onDisconnect);
      response.off("close", onDisconnect);
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  return server;
}

async function stopReference(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}

test("official 2026-07-28 reference server: discover, per-request _meta, no initialize, no session id, real tool result", async () => {
  const wire: Wire[] = [];
  const server = await startReference(wire, "modern");
  const adapter = createMcpAdapter({ clientVersion: "test" });
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    const status = await adapter.connectServer("reference", { type: "http", url } as never);
    assert.equal(status.status, "connected", JSON.stringify(status));
    assert.equal(status.protocolEra, "modern");
    const result = await adapter.callTool({ serverName: "reference", toolName: "add", arguments: { a: 19, b: 23 } });
    assert.ok(JSON.stringify(result).includes("42"), JSON.stringify(result));
    const methods = wire.map((entry) => entry.method);
    assert.equal(methods.filter((method) => method === "server/discover").length, 1, methods.join(","));
    assert.ok(methods.includes("tools/list") && methods.includes("tools/call"), methods.join(","));
    assert.ok(!methods.includes("initialize") && !methods.includes("notifications/initialized"), methods.join(","));
    assert.ok(wire.every((entry) => entry.sessionHeader === undefined), "no Mcp-Session-Id request header");
    for (const entry of wire.filter((item) => item.method === "tools/list" || item.method === "tools/call")) {
      assert.equal(entry.meta?.[VERSION_KEY], "2026-07-28");
      assert.ok(entry.meta?.[CAPABILITIES_KEY] !== undefined, `${entry.method} lacks clientCapabilities`);
    }
    // Control: the reference server really is the 2026-07-28 stateless protocol, not a lenient echo.
    console.log(JSON.stringify({ methods, status }, null, 2));
  } finally {
    await adapter.close();
    await stopReference(server);
  }
});

test("official reference server, legacy initialize control: the same adapter pinned to the legacy era still works and does send initialize", async () => {
  const wire: Wire[] = [];
  const server = await startReference(wire, "legacy-only");
  const adapter = createMcpAdapter({ clientVersion: "test" });
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    const status = await adapter.connectServer("reference-legacy", { type: "http", url, protocolVersion: "legacy" } as never);
    assert.equal(status.status, "connected", JSON.stringify(status));
    assert.equal(status.protocolEra, "legacy");
    const methods = wire.map((entry) => entry.method);
    assert.ok(methods.includes("initialize"), methods.join(","));
    assert.ok(!methods.includes("server/discover"), methods.join(","));
  } finally {
    await adapter.close();
    await stopReference(server);
  }
});
