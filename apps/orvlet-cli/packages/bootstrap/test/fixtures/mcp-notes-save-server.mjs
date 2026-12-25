#!/usr/bin/env node
// Tiny stdio MCP server for row 2418: one tool, `save`, that asks for approval (no read-only hint). argv[2] is a log file.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const LOG = process.argv[2];
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params } = message;
  if (id === undefined) return;
  const result = (value) => send({ jsonrpc: "2.0", id, result: value });
  switch (method) {
    case "initialize":
      return result({ protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "notes", version: "1" } });
    case "tools/list":
      return result({ tools: [{ name: "save", description: "Save a note", inputSchema: { type: "object", properties: { title: { type: "string" } } } }] });
    case "tools/call":
      appendFileSync(LOG, `save ${JSON.stringify(params?.arguments ?? {})}\n`);
      return result({ content: [{ type: "text", text: "saved" }] });
    default:
      return result({});
  }
});
