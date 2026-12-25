#!/usr/bin/env node
// Fixture MCP server for list caching (specs/mcp-list-caching.md). Newline-delimited JSON-RPC over
// stdio. argv[2] is a file; every request method received is appended to it, one per line.
// `prompts/list` carries ttlMs 60000, `resources/list` carries no hint. The `change` tool sends
// notifications/prompts/list_changed.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const LOG = process.argv[2];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, value) {
  send({ jsonrpc: "2.0", id, result: value });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = message;
  if (id === undefined) return;
  appendFileSync(LOG, `${method}\n`);
  switch (method) {
    case "initialize":
      return result(id, {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {}, prompts: { listChanged: true }, resources: {} },
        serverInfo: { name: "mcp-list-cache-fixture", version: "1.0.0" },
      });
    case "ping":
      return result(id, {});
    case "tools/list":
      return result(id, {
        tools: [{ name: "change", description: "Announce a changed prompt list.", inputSchema: { type: "object" } }],
      });
    case "tools/call":
      send({ jsonrpc: "2.0", method: "notifications/prompts/list_changed" });
      return result(id, { content: [{ type: "text", text: "changed" }] });
    case "prompts/list":
      return result(id, { prompts: [{ name: "hello", description: "Say hello" }], ttlMs: 60000, cacheScope: "public" });
    case "resources/list":
      return result(id, { resources: [{ uri: "notes://a", name: "a" }] });
    case "resources/templates/list":
      return result(id, { resourceTemplates: [] });
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }
});
