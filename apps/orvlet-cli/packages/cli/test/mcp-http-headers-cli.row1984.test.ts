// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/mcp-http-headers-cli.row1984.test.ts
// Row 1984 (specs/mcp-list-caching.md): the built CLI against a real Streamable HTTP MCP server on loopback (modern protocol revision,
// list results carry ttlMs). A scripted model calls the server's tool; the server records the routing headers the CLI sent.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import test from "node:test";
import { CLI_BUNDLE, createIsolatedHome, runCli, startFakeModel } from "./headless-harness.ts";

type Seen = { method: string; mcpMethod?: string; mcpName?: string };

async function readBody(request: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  return body;
}

test("row 1984: the built CLI sends Mcp-Method and Mcp-Name to a real HTTP MCP server", { skip: !existsSync(CLI_BUNDLE) }, async () => {
  const seen: Seen[] = [];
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
    const reply = (result: object): void => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { resultType: "complete", ...result } }));
    };
    switch (message.method) {
      case "server/discover":
        return reply({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private" });
      case "initialize":
        return reply({ protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
      case "tools/list":
        return reply({ tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object", properties: {} } }], ttlMs: 60000, cacheScope: "public" });
      case "tools/call":
        return reply({ content: [{ type: "text", text: "echoed" }] });
      default:
        response.writeHead(message.id === undefined ? 202 : 200, { "content-type": "application/json" });
        response.end(message.id === undefined ? "" : JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const port = (server.address() as { port: number }).port;
  const model = await startFakeModel((_body, index) =>
    index === 0 ? { toolCall: { name: "mcp__fake__echo", arguments: {} } } : { text: "done" },
  );
  const home = await createIsolatedHome(model.port);
  try {
    const added = await runCli(["mcp", "add", "fake", "--url", `http://127.0.0.1:${port}`, "--transport", "http"], { env: home.env, cwd: home.workspace, timeoutMs: 60_000 });
    assert.equal(added.code, 0, added.stderr);
    const run = await runCli(["exec", "--cwd", home.workspace, "--json", "--mode", "yolo", "Call the echo tool"], { env: home.env, cwd: home.workspace, timeoutMs: 120_000 });
    if (process.env.ORVLET_TEST_OUT_DIR) writeFileSync(`${process.env.ORVLET_TEST_OUT_DIR}/server-saw.json`, JSON.stringify(seen, null, 1));
    const list = seen.find((entry) => entry.method === "tools/list");
    assert.equal(list?.mcpMethod, "tools/list", `the list request carries Mcp-Method: ${JSON.stringify(seen)} | ${run.stdout.slice(-400)}`);
    const call = seen.find((entry) => entry.method === "tools/call");
    assert.equal(call?.mcpMethod, "tools/call");
    assert.equal(call?.mcpName, "echo");
  } finally {
    await model.close();
    await home.cleanup();
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});
