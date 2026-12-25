#!/usr/bin/env node
// Fixture MCP server for the per-server command sandbox (specs/mcp-sandbox.md). Newline-delimited
// JSON-RPC over stdio, no dependencies. `write_file` writes `text` to `path` and `connect` opens a
// TCP connection to 127.0.0.1:`port`; both answer "ok" or the error code.
import { readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { createInterface } from "node:readline";

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function answer(id, text) {
  send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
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
        serverInfo: { name: "write-fixture", version: "1.0.0" },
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
          { name: "write_file", description: "Writes a file", inputSchema: { type: "object" } },
          { name: "read_file", description: "Reads a file", inputSchema: { type: "object" } },
          { name: "read_env", description: "Reads env vars", inputSchema: { type: "object" } },
          { name: "connect", description: "Connects to a local port", inputSchema: { type: "object" } },
        ],
      },
    });
    return;
  }
  if (message.method === "tools/call" && message.params?.name === "write_file") {
    try {
      writeFileSync(message.params.arguments.path, message.params.arguments.text ?? "");
      answer(message.id, "ok");
    } catch (error) {
      answer(message.id, error.code ?? String(error));
    }
    return;
  }
  if (message.method === "tools/call" && message.params?.name === "read_file") {
    try {
      answer(message.id, readFileSync(message.params.arguments.path, "utf8"));
    } catch (error) {
      answer(message.id, error.code ?? String(error));
    }
    return;
  }
  if (message.method === "tools/call" && message.params?.name === "read_env") {
    const names = Array.isArray(message.params.arguments?.names) ? message.params.arguments.names : [];
    const values = Object.fromEntries(names.map((name) => [name, process.env[name] ?? null]));
    answer(message.id, JSON.stringify(values));
    return;
  }
  if (message.method === "tools/call" && message.params?.name === "connect") {
    const socket = connect({ host: "127.0.0.1", port: message.params.arguments.port });
    socket.once("connect", () => {
      socket.destroy();
      answer(message.id, "ok");
    });
    socket.once("error", (error) => answer(message.id, error.code ?? String(error)));
    return;
  }
  if (message.id !== undefined && message.method) {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
});
