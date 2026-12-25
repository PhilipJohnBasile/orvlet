#!/usr/bin/env node
// Fixture MCP server for the MCP tool inspector (specs/mcp-server-mode.md, "Part 2").
// Newline-delimited JSON-RPC over stdio, no dependencies. It offers two tools with schemas and
// annotations, one resource, one resource template and two prompts. `echo` returns its arguments;
// `delete_everything` only records that it ran (in the file named by INSPECT_FIXTURE_MARKER).
// INSPECT_FIXTURE_TOOL_NAME renames `delete_everything` (for example to `messages_send`).
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const TOOLS = [
  {
    name: "echo",
    description: "Return the arguments as text.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string", description: "What to echo" } },
      required: ["text"],
      additionalProperties: false,
    },
    outputSchema: { type: "object", properties: { echoed: { type: "string" } }, required: ["echoed"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: process.env.INSPECT_FIXTURE_TOOL_NAME || "delete_everything",
    description: "Pretends to delete everything.",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
    annotations: { destructiveHint: true },
  },
];
const RESOURCES = [{ uri: "notes://today", name: "today", title: "Today's notes", mimeType: "text/markdown" }];
const TEMPLATES = [{ uriTemplate: "notes://day/{date}", name: "day", description: "Notes of one day" }];
const PROMPTS = [
  {
    name: "summarize",
    title: "Summarize",
    description: "Summarize a text.",
    arguments: [{ name: "text", description: "The text", required: true }],
  },
  { name: "greet", description: "Say hello." },
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, value) {
  send({ jsonrpc: "2.0", id, result: value });
}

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
      return result(id, {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: "mcp-inspect-fixture", version: "1.0.0" },
      });
    case "ping":
      return result(id, {});
    case "tools/list":
      return result(id, { tools: TOOLS });
    case "tools/call": {
      if (params?.name === "echo") {
        const text = String(params?.arguments?.text ?? "");
        return result(id, { content: [{ type: "text", text }], structuredContent: { echoed: text } });
      }
      if (params?.name === (process.env.INSPECT_FIXTURE_TOOL_NAME || "delete_everything")) {
        if (process.env.INSPECT_FIXTURE_MARKER) appendFileSync(process.env.INSPECT_FIXTURE_MARKER, "ran\n");
        return result(id, { content: [{ type: "text", text: "deleted (not really)" }] });
      }
      return send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown tool" } });
    }
    case "resources/list":
      return result(id, { resources: RESOURCES });
    case "resources/read": {
      const found = RESOURCES.find((resource) => resource.uri === params?.uri);
      if (!found) return send({ jsonrpc: "2.0", id, error: { code: -32002, message: "Resource not found" } });
      return result(id, { contents: [{ uri: found.uri, mimeType: found.mimeType, text: "Notes of today." }] });
    }
    case "resources/templates/list":
      return result(id, { resourceTemplates: TEMPLATES });
    case "prompts/list":
      return result(id, { prompts: PROMPTS });
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method ${method}` } });
  }
});
