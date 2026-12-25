#!/usr/bin/env node
// Fixture MCP server for tool progress (specs/mcp-tool-progress.md). Newline-delimited JSON-RPC over
// stdio, no dependencies. `slow` waits `steps` x `intervalMs` and, only when the request carries a
// `progressToken`, reports progress after every step; it returns whether a token arrived.
// `endless` reports progress forever and never returns. `bad_progress` sends invalid reports and
// then one valid one before returning.
import { createInterface } from "node:readline";

// `slow` sends its result this long after its last progress report. Root cause of a flake: written
// in the same tick, the report and the result could reach the client in one stdout chunk. The SDK
// handles a progress notification in a later microtask but settles the response at once, removing
// the call's progress handler first, so the last report was dropped under load.
const RESULT_AFTER_LAST_PROGRESS_MS = 50;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, value) {
  send({ jsonrpc: "2.0", id, result: value });
}

function progress(progressToken, params) {
  send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, ...params } });
}

const timers = new Map();

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = message;
  if (method === "notifications/cancelled") {
    const timer = timers.get(params?.requestId);
    if (timer) clearInterval(timer);
    timers.delete(params?.requestId);
    return;
  }
  if (id === undefined) return;
  switch (method) {
    case "initialize":
      return result(id, {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "mcp-progress-fixture", version: "1.0.0" },
      });
    case "ping":
      return result(id, {});
    case "tools/list":
      return result(id, {
        tools: ["slow", "endless", "bad_progress"].map((name) => ({
          name,
          description: `Fixture tool ${name}.`,
          inputSchema: { type: "object", properties: {}, additionalProperties: true },
        })),
      });
    case "tools/call": {
      const name = params?.name;
      const args = params?.arguments ?? {};
      const token = params?._meta?.progressToken;
      const intervalMs = Number(args.intervalMs ?? 100);
      if (name === "slow") {
        const steps = Number(args.steps ?? 5);
        let step = 0;
        const timer = setInterval(() => {
          step += 1;
          if (token !== undefined && !args.silent) progress(token, { progress: step, total: steps, message: `step ${step}` });
          if (step >= steps) {
            clearInterval(timer);
            // The pending result stays cancellable through the same map.
            timers.set(
              id,
              setTimeout(() => {
                timers.delete(id);
                result(id, { content: [{ type: "text", text: JSON.stringify({ gotToken: token !== undefined }) }] });
              }, RESULT_AFTER_LAST_PROGRESS_MS),
            );
          }
        }, intervalMs);
        timers.set(id, timer);
        return;
      }
      if (name === "endless") {
        let step = 0;
        const timer = setInterval(() => {
          step += 1;
          if (token !== undefined) progress(token, { progress: step });
        }, intervalMs);
        timers.set(id, timer);
        return;
      }
      if (name === "bad_progress") {
        if (token !== undefined) {
          progress(token, { progress: "lots" });
          progress(token, { progress: 1, total: 2, message: { nested: true } });
          progress(token, { progress: 2, total: 2, message: "done" });
        }
        setTimeout(() => result(id, { content: [{ type: "text", text: "ok" }] }), 50);
        return;
      }
      return send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown tool" } });
    }
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
