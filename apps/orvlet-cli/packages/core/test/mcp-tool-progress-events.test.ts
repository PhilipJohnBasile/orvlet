// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/mcp-tool-progress-events.test.ts
// The core MCP tool handler and progress (specs/mcp-tool-progress.md): it passes the idle and hard
// limits to the port, the executor limit is the hard limit plus grace, and server reports become
// throttled, validated `tool_call_progress` events.
import assert from "node:assert/strict";
import test from "node:test";
import {
  MCP_TOOL_MAX_TOTAL_TIMEOUT_MS,
  SessionEventType,
  type McpCallToolOptions,
  type McpPort,
  type SessionEvent,
  type ToolCallProgressPayload,
} from "@orvlet/contracts";
import { registerMcpTools } from "../src/mcp/index.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { resolveTimeoutMs } from "../src/tool/executor/timeout.js";

function setup(callTool: (request: unknown, options: McpCallToolOptions) => Promise<unknown>) {
  const registry = createToolRegistry();
  registerMcpTools(registry, { callTool } as unknown as McpPort, [
    { serverName: "fixture", toolName: "build", inputSchema: {}, timeoutMs: 1_000 },
  ]);
  return registry.get("mcp__fixture__build")!;
}

function contextWith(events: SessionEvent[]) {
  return {
    toolCallId: "call-1",
    sessionId: "session-1",
    turnId: "turn-1",
    traceId: "trace-1",
    workingDirectory: "/tmp",
    emitEvent: async (event: SessionEvent) => {
      events.push(event);
    },
  } as never;
}

const RESULT = { content: [{ type: "text", text: "done" }] };

test("the handler passes the idle timeout, the hard limit and a progress listener", async () => {
  let seen: McpCallToolOptions | undefined;
  const entry = setup(async (_request, options) => {
    seen = options;
    return RESULT;
  });
  await entry.handler({}, contextWith([]));
  assert.equal(seen?.timeoutMs, 1_000);
  assert.equal(seen?.maxTotalTimeoutMs, MCP_TOOL_MAX_TOTAL_TIMEOUT_MS);
  assert.equal(typeof seen?.onProgress, "function");
});

test("the executor limit of an MCP tool is the hard limit plus cleanup grace", () => {
  const entry = setup(async () => RESULT);
  const limit = resolveTimeoutMs(entry, {}, 30_000);
  assert.equal(limit, MCP_TOOL_MAX_TOTAL_TIMEOUT_MS + 5_000);
});

test("progress reports become throttled tool_call_progress events", async () => {
  const events: SessionEvent[] = [];
  const entry = setup(async (_request, options) => {
    options.onProgress?.({ progress: 1, total: 4, message: "  compiling  " });
    options.onProgress?.({ progress: 2, total: 4 }); // throttled
    options.onProgress?.({ progress: 4, total: 4, message: "x".repeat(500) }); // reaches total: sent
    return RESULT;
  });
  await entry.handler({}, contextWith(events));
  await new Promise((resolve) => setImmediate(resolve));
  const progress = events.filter((event) => event.type === SessionEventType.ToolCallProgress);
  assert.equal(progress.length, 2);
  const first = progress[0]!.payload as ToolCallProgressPayload;
  assert.equal(first.toolCallId, "call-1");
  assert.equal(first.toolName, "mcp__fixture__build");
  assert.deepEqual(first.mcpProgress, { progress: 1, total: 4, message: "compiling" });
  const last = progress[1]!.payload as ToolCallProgressPayload;
  assert.equal(last.mcpProgress?.progress, 4);
  assert.equal(last.mcpProgress?.message?.length, 200);
});

test("a failing event sink never fails the tool call", async () => {
  const entry = setup(async (_request, options) => {
    options.onProgress?.({ progress: 1 });
    return RESULT;
  });
  const context = {
    toolCallId: "call-2",
    workingDirectory: "/tmp",
    emitEvent: async () => {
      throw new Error("sink closed");
    },
  } as never;
  const output = await entry.handler({}, context);
  assert.deepEqual(output, RESULT);
  await new Promise((resolve) => setImmediate(resolve));
});

test("completing reports bypass the throttle only once, so progress >= total cannot flood", async () => {
  const events: SessionEvent[] = [];
  const entry = setup(async (_request, options) => {
    for (let index = 0; index < 1_000; index += 1) options.onProgress?.({ progress: 1, total: 1 });
    return RESULT;
  });
  await entry.handler({}, contextWith(events));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.filter((event) => event.type === SessionEventType.ToolCallProgress).length, 1);
});

test("a long astral message is cut to 200 UTF-16 units and stays valid for the row schema", async () => {
  const events: SessionEvent[] = [];
  const entry = setup(async (_request, options) => {
    // The odd prefix puts a high surrogate at unit 199: the cut must not keep half a pair.
    options.onProgress?.({ progress: 1, message: `a${"\u{1F600}".repeat(300)}` });
    return RESULT;
  });
  await entry.handler({}, contextWith(events));
  await new Promise((resolve) => setImmediate(resolve));
  const message = (events[0]!.payload as ToolCallProgressPayload).mcpProgress?.message ?? "";
  assert.equal(message, `a${"\u{1F600}".repeat(99)}`);
  assert.ok(message.length <= 200);
});
