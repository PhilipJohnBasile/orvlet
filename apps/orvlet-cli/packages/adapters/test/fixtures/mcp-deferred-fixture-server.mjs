#!/usr/bin/env node
// Fixture MCP server for connect-on-first-call (specs/resident-memory.md). argv[2] is a file; one line
// "start <pid>" is appended when the process starts, so a test can count real spawns.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

appendFileSync(process.argv[2], `start ${process.pid}\n`);

const TOOLS = [
  {
    name: "js",
    description: "Run JavaScript.",
    inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
  },
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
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
  const reply = (result) => send({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "mcp-deferred-fixture", version: "1.0.0" },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call":
      return setTimeout(() => reply({ content: [{ type: "text", text: `ran ${params?.arguments?.code}` }] }), 50);
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: "unknown" } });
  }
});
