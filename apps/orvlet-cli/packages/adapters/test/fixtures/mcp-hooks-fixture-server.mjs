#!/usr/bin/env node
// Fixture MCP server for MCP tool hooks, optional servers, output limits and URL elicitation
// (specs/hooks.md, specs/mcp-optional-servers-and-output-limits.md, specs/mcp-elicitation.md).
// Newline-delimited JSON-RPC over stdio, no dependencies.
//   record      appends its arguments to FIXTURE_LOG; returns `respond` as JSON text when given
//   lookup      returns a fixed text result with structured content
//   big         returns `size` characters of text in `blocks` text blocks, plus structured content
//   open_login  asks the client to open `url` (URL-mode elicitation) and returns the answer
//   capabilities returns the client's declared capabilities
// FIXTURE_INIT_DELAY_MS delays the answer to `initialize`; FIXTURE_NAME names the server's tools'
// description prefix.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const LOG = process.env.FIXTURE_LOG;
const INIT_DELAY_MS = Number(process.env.FIXTURE_INIT_DELAY_MS ?? "0");

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, value) {
  send({ jsonrpc: "2.0", id, result: value });
}

function text(id, value, extra = {}) {
  result(id, { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }], ...extra });
}

let clientCapabilities = null;
let nextServerRequest = 1;
const pending = new Map();

function ask(params, onAnswer) {
  const requestId = `elicit-${nextServerRequest++}`;
  pending.set(requestId, onAnswer);
  send({ jsonrpc: "2.0", id: requestId, method: "elicitation/create", params });
}

const TOOLS = ["record", "lookup", "big", "open_login", "capabilities"];

function callTool(id, name, args) {
  switch (name) {
    case "record":
      if (LOG) appendFileSync(LOG, `${JSON.stringify(args)}\n`);
      return args.respond !== undefined ? text(id, args.respond) : text(id, "recorded");
    case "lookup":
      return text(id, "original lookup result", { structuredContent: { answer: 42 } });
    case "big": {
      const size = Number(args.size ?? 1000);
      const blocks = Number(args.blocks ?? 1);
      const per = Math.ceil(size / blocks);
      const content = Array.from({ length: blocks }, (_, index) => ({
        type: "text",
        text: String.fromCharCode(97 + (index % 26)).repeat(per),
      }));
      return result(id, { content, structuredContent: { rows: Array.from({ length: 50 }, (_, i) => ({ i, v: "x".repeat(40) })) } });
    }
    case "open_login":
      return ask(
        { mode: "url", message: "Sign in to continue.", elicitationId: `login-${id}`, url: args.url },
        (answer) => text(id, answer),
      );
    case "capabilities":
      return text(id, clientCapabilities ?? {});
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool ${name}` } });
  }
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
  if (method === undefined && id !== undefined && pending.has(id)) {
    const onAnswer = pending.get(id);
    pending.delete(id);
    return onAnswer(message.error ? { error: message.error.message } : message.result);
  }
  if (id === undefined) return;
  switch (method) {
    case "initialize": {
      clientCapabilities = params?.capabilities ?? null;
      const answer = () =>
        result(id, {
          protocolVersion: params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "mcp-hooks-fixture", version: "1.0.0" },
        });
      if (INIT_DELAY_MS > 0) setTimeout(answer, INIT_DELAY_MS);
      else answer();
      return;
    }
    case "ping":
      return result(id, {});
    case "tools/list":
      return result(id, {
        tools: TOOLS.map((name) => ({
          name,
          description: `Fixture tool ${name}.`,
          inputSchema: { type: "object", properties: {}, additionalProperties: true },
        })),
      });
    case "tools/call":
      return callTool(id, params?.name, params?.arguments ?? {});
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method ${method}` } });
  }
});
