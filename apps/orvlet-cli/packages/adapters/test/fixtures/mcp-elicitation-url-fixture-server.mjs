#!/usr/bin/env node
// Fixture MCP server for URL-mode elicitation (specs/mcp-elicitation.md). Newline-delimited
// JSON-RPC over stdio, no dependencies. It requests a URL only while a tool call is active, records
// the response action for assertions, and never receives URL-mode content from the client.
import { createInterface } from "node:readline";

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, value) {
  send({ jsonrpc: "2.0", id, result: value });
}

function text(id, value) {
  result(id, { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] });
}

let clientCapabilities = null;
let nextServerRequest = 1;
let lastAnswer = null;
const pending = new Map();

function ask(params, onAnswer) {
  const requestId = `url-elicit-${nextServerRequest++}`;
  pending.set(requestId, onAnswer);
  send({ jsonrpc: "2.0", id: requestId, method: "elicitation/create", params });
}

function askUrl(id, args, onAnswer) {
  ask(
    {
      mode: "url",
      elicitationId: typeof args?.elicitationId === "string" ? args.elicitationId : `opaque-${id}`,
      message: typeof args?.message === "string" ? args.message : "Authorize the account in your browser.",
      url: typeof args?.url === "string" ? args.url : "https://login.example.test/authorize?code=one-time",
    },
    (answer) => {
      lastAnswer = answer;
      onAnswer(answer);
    },
  );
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
    case "initialize":
      clientCapabilities = params?.capabilities ?? null;
      return result(id, {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "mcp-url-elicitation-fixture", version: "1.0.0" },
      });
    case "ping":
      return result(id, {});
    case "tools/list":
      return result(id, {
        tools: ["capabilities", "open_url", "ask_later", "last_answer", "double_url"].map((name) => ({
          name,
          description: `Fixture tool ${name}.`,
          inputSchema: { type: "object", properties: {}, additionalProperties: true },
        })),
      });
    case "tools/call": {
      const name = params?.name;
      if (name === "capabilities") return text(id, clientCapabilities);
      if (name === "last_answer") return text(id, lastAnswer);
      if (name === "open_url") return askUrl(id, params?.arguments, (answer) => text(id, answer));
      if (name === "double_url") {
        const answers = [];
        const done = (answer) => {
          answers.push(answer);
          if (answers.length === 2) text(id, answers);
        };
        askUrl(`${id}-first`, {}, done);
        askUrl(`${id}-second`, {}, done);
        return;
      }
      if (name === "ask_later") {
        text(id, "scheduled");
        setTimeout(() => askUrl(`${id}-later`, {}, () => undefined), 20);
        return;
      }
      return send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown tool" } });
    }
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
