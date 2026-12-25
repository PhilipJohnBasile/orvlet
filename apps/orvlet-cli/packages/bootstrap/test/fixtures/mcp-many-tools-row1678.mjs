#!/usr/bin/env node
// Fixture MCP server for always-loaded tools (specs/mcp-always-loaded-tools.md): 40 tools named
// tool_00 … tool_39; tool_03 carries `_meta.alwaysLoad: true`. Newline-delimited JSON-RPC over
// stdio, no dependencies.
import { createInterface } from "node:readline";

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const TOOLS = Array.from({ length: 40 }, (_, index) => ({
  name: `tool_${String(index).padStart(2, "0")}`,
  description: `Fixture tool number ${index}. It looks up one record by id.`,
  inputSchema: { type: "object", properties: { id: { type: "string", description: "The record id." } } },
  ...(index === 3 ? { _meta: { alwaysLoad: true } } : {}),
}));

createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = message;
  if (id === undefined) return;
  switch (method) {
    case "initialize":
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "mcp-many-tools", version: "1.0.0" },
        },
      });
    case "ping":
      return send({ jsonrpc: "2.0", id, result: {} });
    case "tools/list":
      return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    case "tools/call":
      return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `record ${params?.arguments?.id ?? ""}` }] } });
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method ${method}` } });
  }
});
