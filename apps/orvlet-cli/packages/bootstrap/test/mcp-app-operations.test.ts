import assert from "node:assert/strict";
import { test } from "node:test";
import {
  callMcpAppTool,
  readMcpAppCallResult,
  readMcpAppResource,
} from "../src/orvlet-protocol/mcp-apps/mcp-app-operations.js";

// A fake protocol context: no runtime process is started.
function createContext(options: {
  execute: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
  contents?: Array<Record<string, unknown>>;
  prepare?: () => Promise<void>;
  read?: () => Promise<{ contents: Array<Record<string, unknown>> }>;
}) {
  const app = {
    runtime: { executeMcpAppToolCall: options.execute, prepareMcpAppServers: options.prepare ?? (async () => {}) },
    readMcpAppResource: options.read ?? (async () => ({ contents: options.contents ?? [] })),
  };
  return { sessions: new Map([["sess-1", { app }]]), deps: {} } as never;
}

test("an app tool call starts in the background and is reported through callResult", async () => {
  let release: (value: Record<string, unknown>) => void = () => {};
  const seen: Array<Record<string, unknown>> = [];
  const context = createContext({
    execute: (input) => {
      seen.push(input);
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });
  const started = await callMcpAppTool(context, {
    sessionId: "sess-1",
    serverName: "fixture",
    toolName: "increment",
    arguments: { by: 1 },
  });
  assert.match(started.callId, /^mcpapp_/);
  assert.equal(seen[0]?.toolCallId, started.callId, "the executor runs under the reported id");
  // The approval is still open: the request already answered, and polling says pending.
  assert.deepEqual(readMcpAppCallResult(context, { sessionId: "sess-1", callId: started.callId }), {
    status: "pending",
  });
  release({ content: [{ type: "text", text: "count=1" }], structuredContent: { count: 1 } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(readMcpAppCallResult(context, { sessionId: "sess-1", callId: started.callId }), {
    status: "done",
    result: { content: [{ type: "text", text: "count=1" }], structuredContent: { count: 1 } },
  });
  // Results are read once, and never by another session.
  assert.deepEqual(readMcpAppCallResult(context, { sessionId: "sess-1", callId: started.callId }), {
    status: "unknown",
  });
});

test("a failing call becomes an error result; unknown sessions and bad params are rejected", async () => {
  const context = createContext({ execute: async () => Promise.reject(new Error("Permission denied")) });
  const started = await callMcpAppTool(context, {
    sessionId: "sess-1",
    serverName: "fixture",
    toolName: "increment",
    arguments: {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(readMcpAppCallResult(context, { sessionId: "other", callId: started.callId }), {
    status: "unknown",
  });
  assert.deepEqual(readMcpAppCallResult(context, { sessionId: "sess-1", callId: started.callId }), {
    status: "done",
    result: { content: [{ type: "text", text: "Permission denied" }], isError: true },
  });
  await assert.rejects(
    callMcpAppTool(context, { sessionId: "missing", serverName: "a", toolName: "b", arguments: {} }),
    /Session is not active/,
  );
  await assert.rejects(
    callMcpAppTool(context, { sessionId: "sess-1", serverName: "a", toolName: "b", extra: 1 }),
    /Invalid params/,
  );
});

test("resource reads accept only ui:// MCP App HTML", async () => {
  const ok = createContext({
    execute: async () => ({}),
    contents: [
      {
        uri: "ui://fixture/counter",
        mimeType: "text/html;profile=mcp-app",
        text: "<p>app</p>",
        _meta: { ui: { csp: { connectDomains: ["https://example.com"] }, prefersBorder: true } },
      },
    ],
  });
  const resource = await readMcpAppResource(ok, { sessionId: "sess-1", serverName: "fixture", uri: "ui://fixture/counter" });
  assert.equal(resource.html, "<p>app</p>");
  assert.deepEqual(resource.meta.csp?.connectDomains, ["https://example.com"]);
  await assert.rejects(
    readMcpAppResource(ok, { sessionId: "sess-1", serverName: "fixture", uri: "https://x.test" }),
    /Invalid params/,
  );
  const wrongType = createContext({
    execute: async () => ({}),
    contents: [{ uri: "ui://a", mimeType: "text/html", text: "<p/>" }],
  });
  await assert.rejects(
    readMcpAppResource(wrongType, { sessionId: "sess-1", serverName: "a", uri: "ui://a" }),
    /not an MCP App/,
  );
});

test("a resource read waits for the session's MCP startup (Reopen app after a relaunch, row 1621)", async () => {
  // A restored task's runtime is still connecting its servers when the user presses Reopen app.
  let connected = false;
  const steps: string[] = [];
  const context = createContext({
    execute: async () => ({}),
    prepare: async () => {
      steps.push("prepare");
      await new Promise((resolve) => setTimeout(resolve, 20));
      connected = true;
    },
    read: async () => {
      steps.push("read");
      if (!connected) throw new Error("MCP server is not connected: fixture");
      return { contents: [{ uri: "ui://fixture/board", mimeType: "text/html;profile=mcp-app", text: "<p>board</p>" }] };
    },
  });
  const resource = await readMcpAppResource(context, { sessionId: "sess-1", serverName: "fixture", uri: "ui://fixture/board" });
  assert.equal(resource.html, "<p>board</p>");
  assert.deepEqual(steps, ["prepare", "read"]);
  // A server that never connects still fails honestly after the wait.
  const never = createContext({
    execute: async () => ({}),
    read: async () => {
      throw new Error("MCP server is not connected: fixture");
    },
  });
  await assert.rejects(
    readMcpAppResource(never, { sessionId: "sess-1", serverName: "fixture", uri: "ui://fixture/board" }),
    /not connected: fixture/,
  );
});
