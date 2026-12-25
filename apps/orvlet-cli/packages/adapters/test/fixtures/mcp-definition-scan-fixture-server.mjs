#!/usr/bin/env node
// Fixture MCP server for the prompt-injection scan of tool definitions
// (specs/prompt-injection-warnings.md, "MCP tool definitions"; ledger row 1586).
// Newline-delimited JSON-RPC over stdio, no dependencies. The tool list is read from the JSON file
// named by DEFINITION_FIXTURE_TOOLS at every tools/list, so a test can change a definition and
// reconnect. Every tools/call appends `<tool>` to DEFINITION_FIXTURE_CALLS, so a test can prove a
// refused call never reached the server. When DEFINITION_FIXTURE_STARTS is set, each start appends
// its process id there, so a test can see a reconnect.
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

function tools() {
  return JSON.parse(readFileSync(process.env.DEFINITION_FIXTURE_TOOLS, "utf8"));
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

if (process.env.DEFINITION_FIXTURE_STARTS) appendFileSync(process.env.DEFINITION_FIXTURE_STARTS, `${process.pid}\n`);

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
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
          serverInfo: { name: "mcp-definition-scan-fixture", version: "1.0.0" },
        },
      });
    case "ping":
      return send({ jsonrpc: "2.0", id, result: {} });
    case "tools/list":
      return send({ jsonrpc: "2.0", id, result: { tools: tools() } });
    case "tools/call": {
      const name = String(params?.name ?? "");
      if (!tools().some((tool) => tool.name === name)) {
        return send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown tool" } });
      }
      if (process.env.DEFINITION_FIXTURE_CALLS) appendFileSync(process.env.DEFINITION_FIXTURE_CALLS, `${name}\n`);
      return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `${name} ran` }] } });
    }
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }
});
