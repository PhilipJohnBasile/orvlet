#!/usr/bin/env node
// Minimal MCP server over stdio (newline-delimited JSON-RPC 2.0) with no dependencies.
// It exists only as an Orvlet test fixture for MCP Bundle (.mcpb) installation
// (specs/mcp-bundles.md). It exposes one tool, `orvlet_fixture_word_stats`, that counts the
// words and characters of a text and echoes the configured greeting.

"use strict";

const readline = require("node:readline");

const greeting = process.env.FIXTURE_GREETING || "Hello";
const tokenConfigured = Boolean(process.env.FIXTURE_TOKEN);

const tools = [
  {
    name: "orvlet_fixture_word_stats",
    description:
      "Count the words and characters in a text. Returns the configured greeting, the counts and whether an access token was configured.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string", description: "The text to analyze" } },
      required: ["text"],
    },
    annotations: { readOnlyHint: true },
  },
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function handle(request) {
  const { id, method, params } = request;
  if (method === "initialize") {
    return {
      protocolVersion: params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "orvlet-fixture", version: "1.0.0" },
    };
  }
  if (method === "ping") return {};
  if (method === "tools/list") return { tools };
  if (method === "tools/call") {
    if (params?.name !== "orvlet_fixture_word_stats") {
      throw Object.assign(new Error(`Unknown tool: ${params?.name}`), { code: -32602 });
    }
    const text = String(params?.arguments?.text ?? "");
    const words = text.trim() ? text.trim().split(/\s+/u).length : 0;
    return {
      content: [
        {
          type: "text",
          text: `${greeting}! words=${words} characters=${text.length} token_configured=${tokenConfigured}`,
        },
      ],
    };
  }
  if (id === undefined) return undefined;
  throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
}

const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (!line.trim()) return;
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  if (request.id === undefined) return; // notification
  try {
    const result = handle(request);
    send({ jsonrpc: "2.0", id: request.id, result: result ?? {} });
  } catch (error) {
    send({
      jsonrpc: "2.0",
      id: request.id,
      error: { code: error.code ?? -32603, message: error.message },
    });
  }
});
lines.on("close", () => process.exit(0));
