#!/usr/bin/env node
// Fixture MCP server for channels (specs/mcp-channels.md). Newline-delimited JSON-RPC over stdio, no
// dependencies. Env: CHANNEL_CAP=0 omits the channel capability, PERMISSION_CAP=0 omits the permission
// capability. Tools: `emit` {content, meta} sends notifications/claude/channel; `reply`
// {request_id, behavior} sends notifications/claude/channel/permission; `requests` returns the
// permission_request params received so far.
import { createInterface } from "node:readline";

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const result = (id, value) => send({ jsonrpc: "2.0", id, result: value });
const text = (id, value) => result(id, { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] });
const experimental = {};
if (process.env.CHANNEL_CAP !== "0") experimental["claude/channel"] = {};
if (process.env.PERMISSION_CAP !== "0") experimental["claude/channel/permission"] = {};
const requests = [];

createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params } = message;
  if (method === "notifications/claude/channel/permission_request") {
    requests.push(params);
    return;
  }
  if (id === undefined) return;
  switch (method) {
    case "initialize":
      return result(id, {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {}, experimental },
        serverInfo: { name: "mcp-channel-fixture", version: "1.0.0" },
      });
    case "ping":
      return result(id, {});
    case "tools/list":
      return result(id, {
        tools: ["emit", "reply", "requests"].map((name) => ({
          name, description: `Fixture tool ${name}.`, inputSchema: { type: "object", additionalProperties: true },
        })),
      });
    case "tools/call": {
      const args = params?.arguments ?? {};
      if (params?.name === "emit") {
        send({ jsonrpc: "2.0", method: "notifications/claude/channel", params: { content: args.content, ...(args.meta ? { meta: args.meta } : {}) } });
        return text(id, "emitted");
      }
      if (params?.name === "reply") {
        send({ jsonrpc: "2.0", method: "notifications/claude/channel/permission", params: { request_id: args.request_id, behavior: args.behavior } });
        return text(id, "replied");
      }
      if (params?.name === "requests") return text(id, requests);
      return text(id, "unknown");
    }
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }
});
