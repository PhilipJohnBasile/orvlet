// Row 1621 CLI seam (specs/mcp-apps.md, "Agent-side owner"): the `session/mcpApp/setPageTools`
// operation publishes one mount's descriptors into the live session's runtime, and the invoke
// port it hands the runtime calls back to the owning Host over
// `interaction/mcpAppInvokePageTool` naming the runtime's own workspace.
import assert from "node:assert/strict";
import { test } from "node:test";
import { orvletProtocolMethods } from "@orvlet/shared";
import {
  createMcpAppPageToolInvokePort,
  setMcpAppPageTools,
} from "../src/orvlet-protocol/mcp-apps/mcp-app-page-tools.js";
import { ProtocolRequestError } from "../src/orvlet-protocol/server-types.js";

const WORKSPACE = {
  workspacePath: "/tmp/project",
  workspaceKey: "/tmp/project",
};
const TOOLS = [
  {
    name: "mcpapp__fixture__ping",
    description: "Ping the page.",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
  },
];

function createContext(options: {
  set?: (input: Record<string, unknown>) => { registered: string[] };
  requestClient?: (method: string, params: unknown) => Promise<unknown>;
}) {
  const seen: Array<Record<string, unknown>> = [];
  const app = {
    runtime: {
      setMcpAppPageTools: (input: Record<string, unknown>) => {
        seen.push(input);
        return options.set ? options.set(input) : { registered: ["mcpapp__fixture__ping"] };
      },
    },
  };
  const context = {
    sessions: new Map([["sess-1", { app, workspace: WORKSPACE }]]),
    deps: {},
    requestClient:
      options.requestClient ?? (async () => ({ content: [{ type: "text", text: "pong" }] })),
  };
  return { context: context as never, seen };
}

test("setPageTools publishes into the named live session with a working invoke port", async () => {
  const clientCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const { context, seen } = createContext({
    requestClient: async (method, params) => {
      clientCalls.push({ method, params: params as Record<string, unknown> });
      return { content: [{ type: "text", text: "pong" }] };
    },
  });
  const result = setMcpAppPageTools(context, {
    sessionId: "sess-1",
    mountId: "mount-1",
    serverName: "fixture",
    tools: TOOLS,
  });
  assert.deepEqual(result, { registered: ["mcpapp__fixture__ping"] });
  assert.equal(seen[0]?.mountId, "mount-1");
  assert.equal(seen[0]?.serverName, "fixture");
  assert.deepEqual(seen[0]?.tools, TOOLS);

  // The invoke port the runtime received routes back to the owning Host, naming this
  // session's own workspace (never one from the request).
  const invoke = seen[0]?.invoke as {
    invoke(call: Record<string, unknown>): Promise<{ content: Array<{ text: string }> }>;
  };
  const answered = await invoke.invoke({
    mountId: "mount-1",
    serverName: "fixture",
    exposedName: "mcpapp__fixture__ping",
    arguments: { text: "hello" },
  });
  assert.equal(answered.content[0]?.text, "pong");
  assert.equal(clientCalls[0]?.method, orvletProtocolMethods.interactionMcpAppInvokePageTool);
  assert.equal(clientCalls[0]?.params.sessionId, "sess-1");
  assert.equal(clientCalls[0]?.params.mountId, "mount-1");
  assert.equal(clientCalls[0]?.params.exposedName, "mcpapp__fixture__ping");
  assert.deepEqual(clientCalls[0]?.params.arguments, { text: "hello" });
  assert.deepEqual(clientCalls[0]?.params.workspace, WORKSPACE);
  assert.match(String(clientCalls[0]?.params.requestId), /^sess-1:page-tool:/);
});

test("an empty publish (unmount) reaches the runtime; unknown sessions and bad params are rejected", () => {
  const { context, seen } = createContext({ set: () => ({ registered: [] }) });
  assert.deepEqual(
    setMcpAppPageTools(context, {
      sessionId: "sess-1",
      mountId: "mount-1",
      serverName: "fixture",
      tools: [],
    }),
    { registered: [] },
  );
  assert.deepEqual(seen[0]?.tools, []);
  assert.throws(
    () =>
      setMcpAppPageTools(context, {
        sessionId: "missing",
        mountId: "m",
        serverName: "a",
        tools: [],
      }),
    /Session is not active/,
  );
  assert.throws(
    () =>
      setMcpAppPageTools(context, {
        sessionId: "sess-1",
        mountId: "m",
        serverName: "a",
        tools: [{ name: "Bash", inputSchema: { type: "object" } }],
      }),
    /Invalid params/,
    "a non-namespaced name never reaches the runtime",
  );
  assert.throws(
    () =>
      setMcpAppPageTools(context, {
        sessionId: "sess-1",
        mountId: "m",
        serverName: "a",
        tools: TOOLS,
        extra: 1,
      }),
    /Invalid params/,
  );
});

test("a runtime refusal is a plain error; an old Host answers invokes with an honest error result", async () => {
  const refusing = createContext({
    set: () => {
      throw new Error('Page tool "mcpapp__fixture__ping" collides with an existing tool');
    },
  });
  assert.throws(
    () =>
      setMcpAppPageTools(refusing.context, {
        sessionId: "sess-1",
        mountId: "mount-1",
        serverName: "fixture",
        tools: TOOLS,
      }),
    /collides with an existing tool/,
  );

  const port = createMcpAppPageToolInvokePort({
    context: {
      requestClient: async () => {
        throw new ProtocolRequestError(
          -32601,
          "Method not found: interaction/mcpAppInvokePageTool",
        );
      },
    } as never,
    sessionId: "sess-1",
    workspace: WORKSPACE as never,
  });
  const result = await port.invoke({
    mountId: "mount-1",
    serverName: "fixture",
    exposedName: "mcpapp__fixture__ping",
    arguments: {},
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? "", /cannot run app-registered tools/);
});
