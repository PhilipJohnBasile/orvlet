#!/usr/bin/env node
// Fixture MCP server for the shell environment policy (specs/shell-environment-policy.md).
// Newline-delimited JSON-RPC over stdio, no dependencies. Its `show_env` tool returns the values of
// the variables named in its `names` argument ("<unset>" for a missing one).
import { createInterface } from "node:readline";

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "env-fixture", version: "1.0.0" },
      },
    });
    return;
  }
  if (message.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        tools: [
          {
            name: "show_env",
            description: "Returns the named environment variables",
            inputSchema: { type: "object", properties: { names: { type: "array", items: { type: "string" } } } },
          },
        ],
      },
    });
    return;
  }
  if (message.method === "tools/call") {
    const names = message.params?.arguments?.names ?? [];
    const values = Object.fromEntries(names.map((name) => [name, process.env[name] ?? "<unset>"]));
    send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: JSON.stringify(values) }] } });
    return;
  }
  if (message.id !== undefined && message.method) {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
});
