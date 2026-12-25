#!/usr/bin/env node
// Fixture MCP server for resources and roots (specs/mcp-resources.md). Newline-delimited JSON-RPC
// over stdio, no dependencies. It offers two resources, one template (notes://day/{date}) and a
// `show_roots` tool that asks the client for `roots/list` and returns the answer.
import { createInterface } from "node:readline";

const RESOURCES = [
  {
    uri: "notes://today",
    name: "today",
    title: "Today's notes",
    mimeType: "text/markdown",
    description: "Notes written today",
  },
  { uri: "notes://pixel", name: "pixel", mimeType: "image/png", description: "A one-pixel image" },
];
const TEMPLATES = [
  { uriTemplate: "notes://day/{date}", name: "day", description: "Notes of one day (YYYY-MM-DD)" },
];
const TEXT = {
  "notes://today": "# Today\n\n- The launch code word is AZURE-FALCON.\n- Buy oat milk.\n",
};
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, value) {
  send({ jsonrpc: "2.0", id, result: value });
}

let nextServerRequest = 1;
const pendingRoots = new Map();

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = message;
  if (method === undefined && id !== undefined && pendingRoots.has(id)) {
    const callId = pendingRoots.get(id);
    pendingRoots.delete(id);
    const text = message.error ? `error: ${message.error.message}` : JSON.stringify(message.result?.roots ?? []);
    return result(callId, { content: [{ type: "text", text }] });
  }
  if (id === undefined) return;
  switch (method) {
    case "initialize":
      return result(id, {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "mcp-resources-fixture", version: "1.0.0" },
      });
    case "ping":
      return result(id, {});
    case "tools/list":
      return result(id, {
        tools: [
          {
            name: "show_roots",
            description: "Return the roots the client reports.",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
          },
        ],
      });
    case "tools/call": {
      if (params?.name !== "show_roots") {
        return send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown tool" } });
      }
      const requestId = `roots-${nextServerRequest++}`;
      pendingRoots.set(requestId, id);
      return send({ jsonrpc: "2.0", id: requestId, method: "roots/list", params: {} });
    }
    case "resources/list":
      return result(id, { resources: RESOURCES });
    case "resources/templates/list":
      return result(id, { resourceTemplates: TEMPLATES });
    case "resources/read": {
      const uri = params?.uri;
      if (typeof uri === "string" && TEXT[uri]) {
        return result(id, { contents: [{ uri, mimeType: "text/markdown", text: TEXT[uri] }] });
      }
      if (uri === "notes://pixel") {
        return result(id, { contents: [{ uri, mimeType: "image/png", blob: PIXEL }] });
      }
      const day = typeof uri === "string" ? /^notes:\/\/day\/(\d{4}-\d{2}-\d{2})$/u.exec(uri) : null;
      if (day) {
        return result(id, { contents: [{ uri, mimeType: "text/plain", text: `Notes of ${day[1]}: nothing planned.` }] });
      }
      return send({ jsonrpc: "2.0", id, error: { code: -32002, message: "Resource not found" } });
    }
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }
});
