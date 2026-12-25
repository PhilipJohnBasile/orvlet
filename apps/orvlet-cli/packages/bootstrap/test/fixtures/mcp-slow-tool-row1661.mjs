#!/usr/bin/env node
// Fixture MCP server for Send now (Join) with an in-flight MCP call (specs/queued-prompts.md,
// row 1661). One tool, `slow_lookup`, writes `<marker>-started.txt` in the directory given as
// `dir`, waits `seconds` (default 4), writes `<marker>-done.txt` and answers
// "slow lookup <marker> finished". Newline-delimited JSON-RPC over stdio, no dependencies.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const TOOLS = [
  {
    name: "slow_lookup",
    description: "Looks up a record slowly. Takes a few seconds.",
    inputSchema: {
      type: "object",
      properties: {
        marker: { type: "string", description: "A name for this lookup." },
        dir: { type: "string", description: "Directory for progress files." },
        seconds: { type: "number", description: "How long the lookup takes." },
      },
      required: ["marker", "dir"],
    },
    annotations: { readOnlyHint: true },
  },
];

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
          serverInfo: { name: "mcp-slow-tool", version: "1.0.0" },
        },
      });
    case "ping":
      return send({ jsonrpc: "2.0", id, result: {} });
    case "tools/list":
      return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    case "tools/call": {
      const args = params?.arguments ?? {};
      const marker = String(args.marker ?? "lookup");
      const dir = String(args.dir ?? ".");
      const seconds = Number(args.seconds ?? 4);
      writeFileSync(join(dir, `${marker}-started.txt`), "started\n");
      setTimeout(() => {
        writeFileSync(join(dir, `${marker}-done.txt`), "done\n");
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `slow lookup ${marker} finished` }] } });
      }, seconds * 1000);
      return;
    }
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method ${method}` } });
  }
});
