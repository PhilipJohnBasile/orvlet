#!/usr/bin/env node
// Fixture MCP server for elicitation (specs/mcp-elicitation.md). Newline-delimited JSON-RPC over
// stdio, no dependencies. `book_table` asks the client for a form with `elicitation/create` while
// the call runs and returns the client's answer as JSON; `bad_schema` asks with a nested schema and
// returns the error; `ask_later` asks with no call in flight (after it returned) and `last_answer`
// reports what the client answered then; `capabilities` returns the client's declared capabilities.
// `long_title` passes the SDK's schema check but exceeds Orvlet's text limits.
import { createInterface } from "node:readline";

export const BOOKING_SCHEMA = {
  type: "object",
  properties: {
    party: { type: "integer", title: "Party size", minimum: 1, maximum: 12 },
    date: { type: "string", title: "Date", format: "date" },
    email: { type: "string", title: "Email", format: "email" },
    seating: { type: "string", title: "Seating", enum: ["inside", "terrace"], enumNames: ["Inside", "Terrace"] },
    diet: {
      type: "array",
      title: "Dietary needs",
      items: { anyOf: [{ const: "veg", title: "Vegetarian" }, { const: "gf", title: "Gluten free" }] },
    },
    newsletter: { type: "boolean", title: "Send me the newsletter", default: false },
  },
  required: ["party", "date"],
};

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
let lastUnpromptedAnswer = null;
let lastBookAnswer = null;
const pending = new Map();

function ask(params, onAnswer) {
  const requestId = `elicit-${nextServerRequest++}`;
  pending.set(requestId, onAnswer);
  send({ jsonrpc: "2.0", id: requestId, method: "elicitation/create", params });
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
        serverInfo: { name: "mcp-elicitation-fixture", version: "1.0.0" },
      });
    case "ping":
      return result(id, {});
    case "tools/list":
      return result(id, {
        tools: ["book_table", "bad_schema", "long_title", "ask_later", "last_answer", "last_book_answer", "double_ask", "capabilities"].map((name) => ({
          name,
          description: `Fixture tool ${name}.`,
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        })),
      });
    case "tools/call": {
      const name = params?.name;
      if (name === "capabilities") return text(id, clientCapabilities);
      if (name === "last_answer") return text(id, lastUnpromptedAnswer);
      if (name === "last_book_answer") return text(id, lastBookAnswer);
      if (name === "book_table") {
        return ask({ mode: "form", message: "Book a table at Chez Fixture.", requestedSchema: BOOKING_SCHEMA }, (answer) => {
          lastBookAnswer = answer;
          text(id, answer);
        });
      }
      if (name === "double_ask") {
        // Two forms at once during one call: the answers come back in order of arrival.
        const answers = [];
        const done = (answer) => {
          answers.push(answer);
          if (answers.length === 2) text(id, answers);
        };
        const schema = { type: "object", properties: { ok: { type: "boolean" } } };
        ask({ message: "First", requestedSchema: schema }, done);
        ask({ message: "Second", requestedSchema: schema }, done);
        return;
      }
      if (name === "bad_schema") {
        return ask(
          {
            message: "Nested",
            requestedSchema: { type: "object", properties: { address: { type: "object", properties: {} } } },
          },
          (answer) => text(id, answer),
        );
      }
      if (name === "long_title") {
        return ask(
          { message: "Long", requestedSchema: { type: "object", properties: { note: { type: "string", title: "x".repeat(2000) } } } },
          (answer) => text(id, answer),
        );
      }
      if (name === "ask_later") {
        text(id, "scheduled");
        setTimeout(() => {
          ask({ message: "Unprompted question", requestedSchema: { type: "object", properties: { ok: { type: "boolean" } } } }, (answer) => {
            lastUnpromptedAnswer = answer;
          });
        }, 20);
        return;
      }
      return send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown tool" } });
    }
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
