#!/usr/bin/env node
// Fixture MCP server for specs/mcp-tool-filters-and-timeouts.md (rows 1790, 1795). Tools: alpha,
// beta, gamma (instant) and sleepy (never answers). HANG_INITIALIZE=1 never answers `initialize`.
// Newline-delimited JSON-RPC over stdio, no dependencies.
import { createInterface } from "node:readline";

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const tool = (name) => ({ name, description: `${name} tool`, inputSchema: { type: "object", properties: {} } });
const TOOLS = ["alpha", "beta", "gamma", "sleepy"].map(tool);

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
      if (process.env.HANG_INITIALIZE === "1") return;
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: process.env.FORCE_PROTOCOL_VERSION ?? params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "mcp-filter-timeout", version: "1.0.0" },
        },
      });
    case "ping":
      return send({ jsonrpc: "2.0", id, result: {} });
    case "tools/list":
      return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    case "tools/call":
      if (params?.name === "sleepy") return;
      return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `${params?.name} ok` }] } });
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }
});
