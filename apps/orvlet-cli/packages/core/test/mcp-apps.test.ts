import assert from "node:assert/strict";
import { test } from "node:test";
import type { McpPort, McpToolDescriptor } from "@orvlet/contracts";
import { registerMcpTools } from "../src/mcp/index.js";
import { executeMcpAppToolCall, prepareMcpAppServers } from "../src/mcp/mcp-apps/app-tool-call-runner.js";
import { createMcpToolDisplay } from "../src/tool/executor/result-display.js";
import { createToolRegistry } from "../src/tool/registry.js";

const descriptors: McpToolDescriptor[] = [
  {
    serverName: "fixture",
    toolName: "show_counter",
    inputSchema: { type: "object", properties: {} },
    ui: { resourceUri: "ui://fixture/counter" },
  },
  {
    serverName: "fixture",
    toolName: "increment",
    inputSchema: { type: "object", properties: {} },
    ui: { resourceUri: "ui://fixture/counter", visibility: ["app"] },
  },
  { serverName: "other", toolName: "increment", inputSchema: { type: "object", properties: {} } },
];

function fakePort(calls: string[]): McpPort {
  return {
    callTool: async (request) => {
      calls.push(`${request.serverName}/${request.toolName}`);
      return { content: [{ type: "text", text: "ok" }], structuredContent: { count: 1 } };
    },
  } as unknown as McpPort;
}

test("app-only tools are hidden from the model and refuse model calls", async () => {
  const registry = createToolRegistry();
  const calls: string[] = [];
  registerMcpTools(registry, fakePort(calls), descriptors);
  const modelTools = registry.toContracts().map((tool) => tool.name);
  assert.ok(modelTools.includes("mcp__fixture__show_counter"));
  assert.ok(!modelTools.includes("mcp__fixture__increment"));
  const entry = registry.get("mcp__fixture__increment")!;
  await assert.rejects(
    entry.handler({}, { toolCallId: "model-call" } as never),
    /can only be called from its app/,
  );
  assert.deepEqual(calls, []);
  assert.equal(registry.getMetadata("mcp__fixture__show_counter")?.mcpPresentation?.appResourceUri, "ui://fixture/counter");
});

test("the tool result display carries the app link and bounded structured content", () => {
  const display = createMcpToolDisplay(
    { serverName: "fixture", toolName: "show_counter", appResourceUri: "ui://fixture/counter" },
    { content: [], structuredContent: { count: 3 } },
  );
  assert.deepEqual(display, {
    kind: "mcp_tool",
    serverName: "fixture",
    toolName: "show_counter",
    appResourceUri: "ui://fixture/counter",
    appStructuredContentJson: '{"count":3}',
  });
  const noApp = createMcpToolDisplay({ serverName: "a", toolName: "b" }, { structuredContent: { x: 1 } });
  assert.deepEqual(noApp, { kind: "mcp_tool", serverName: "a", toolName: "b" });
});

test("app tool calls go through the runtime executor (approvals) and stay on the same server", async () => {
  const registry = createToolRegistry();
  const calls: string[] = [];
  registerMcpTools(registry, fakePort(calls), descriptors);
  const executed: string[] = [];
  let initialized = 0;
  const runtime = {
    registry,
    initializeMcp: async () => {
      initialized += 1;
    },
    scheduleTools: async () => ({ items: [], parallelGroups: [] }),
    // The real executeTools runs resolveToolPermission (the approval prompt) before the handler.
    executeTools: async (toolCalls: Array<{ id: string; name: string; input: unknown }>) => {
      const call = toolCalls[0]!;
      executed.push(call.name);
      const output = await registry.get(call.name)!.handler(call.input, { toolCallId: call.id } as never);
      return { results: [{ toolCallId: call.id, toolName: call.name, success: true, output }], events: [] };
    },
  };
  const ok = await executeMcpAppToolCall.call(runtime as never, {
    serverName: "fixture",
    toolName: "increment",
    arguments: { by: 1 },
  });
  assert.equal(ok.isError, undefined);
  assert.deepEqual(ok.structuredContent, { count: 1 });
  assert.deepEqual(executed, ["mcp__fixture__increment"]);
  assert.deepEqual(calls, ["fixture/increment"]);
  assert.equal(initialized, 1, "MCP tools are registered before the lookup");

  const missing = await executeMcpAppToolCall.call(runtime as never, {
    serverName: "fixture",
    toolName: "not_there",
    arguments: {},
  });
  assert.equal(missing.isError, true);
  assert.equal(executed.length, 1);

  const denied = await executeMcpAppToolCall.call(
    { ...runtime, executeTools: async (toolCalls: Array<{ id: string; name: string }>) => ({
      results: [{ toolCallId: toolCalls[0]!.id, toolName: toolCalls[0]!.name, success: false, output: null, error: { type: "permission_denied", message: "Permission denied" } }],
      events: [],
    }) } as never,
    { serverName: "fixture", toolName: "increment", arguments: {} },
  );
  assert.deepEqual(denied, { content: [{ type: "text", text: "Permission denied" }], isError: true });
});


test("tagged product evidence without an app reuses bounded structured display metadata", () => {
  const structuredContent = { kind: "product_evidence", schemaVersion: 1, domain: "error", title: "Fixture" };
  const display = createMcpToolDisplay({ serverName: "fixture", toolName: "query_errors" }, { structuredContent });
  assert.deepEqual(display, { kind: "mcp_tool", serverName: "fixture", toolName: "query_errors", appStructuredContentJson: JSON.stringify(structuredContent) });
  const large = createMcpToolDisplay({ serverName: "fixture", toolName: "query_errors" },
    { structuredContent: { ...structuredContent, body: "x".repeat(65536) } });
  assert.ok(large && "appStructuredContentJson" in large);
  assert.equal(large.appStructuredContentJson, '{"kind":"product_evidence","captureUnavailable":true}');
  const circular: Record<string, unknown> = { kind: "product_evidence" }; circular.self = circular;
  const cyclic = createMcpToolDisplay({ serverName: "fixture", toolName: "query_errors" }, { structuredContent: circular });
  assert.ok(cyclic && "appStructuredContentJson" in cyclic);
  assert.equal(cyclic.appStructuredContentJson, '{"kind":"product_evidence","captureUnavailable":true}');
});

test("prepareMcpAppServers waits for the session's MCP startup and tool registration (row 1621)", async () => {
  const traces: unknown[] = [];
  let release: () => void = () => {};
  const runtime = {
    rootTraceContext: { traceId: "t" },
    initializeMcp: (trace: unknown) => {
      traces.push(trace);
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    },
  };
  let done = false;
  const waiting = prepareMcpAppServers.call(runtime as never).then(() => {
    done = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(done, false, "the read waits while the servers are still connecting");
  release();
  await waiting;
  assert.equal(done, true);
  assert.deepEqual(traces, [{ traceId: "t" }]);
});
