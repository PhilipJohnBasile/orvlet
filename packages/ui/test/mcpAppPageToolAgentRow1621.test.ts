// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpAppPageToolAgentRow1621.test.ts
// Row 1621 CLI seam, renderer leg (specs/mcp-apps.md, "Agent-side owner"): the production
// page-tools source wired to the real bridge through `createMcpAppNegotiatedPorts`, against a
// fake agent service. Registration publishes descriptors to the task's session, an invoke
// request from the agent reaches the page only after the bridge's own approval, and teardown
// publishes the empty set and answers a waiting invoke honestly.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OrvletMcpAppInvokePageToolParams, OrvletMcpAppPageToolResult } from "@orvlet/shared";
import {
  McpAppBridgeHost,
  type JsonRpcMessage,
  type McpAppPromptAnswer,
} from "../src/artifacts/mcpAppBridge.js";
import { createMcpAppNegotiatedPorts } from "../src/artifacts/mcpAppNegotiatedPorts.js";
import {
  mcpAppPageToolsSourceForTask,
  type McpAppPageToolAgent,
} from "../src/artifacts/mcpAppPageToolAgentSource.js";
import { MCP_APP_PAGE_TOOL_METHODS } from "../src/artifacts/mcpAppPageTools.js";

const MOUNT = "mount-1";
const EXPOSED = "mcpapp__fixture__ping";
const TARGET = { workspacePath: "/tmp/project", sessionId: "task-1" };

type SetCall = { mountId: string; serverName: string; tools: Array<{ name: string }> };
type RespondCall = { requestId: string; result: OrvletMcpAppPageToolResult };

function createFixture(answer: McpAppPromptAnswer = "allowed") {
  const posted: JsonRpcMessage[] = [];
  const setCalls: SetCall[] = [];
  const respondCalls: RespondCall[] = [];
  const listeners = new Set<(request: OrvletMcpAppInvokePageToolParams) => void>();
  const agent = {
    setMcpAppPageTools: async (params: SetCall & Record<string, unknown>) => {
      setCalls.push({
        mountId: params.mountId,
        serverName: params.serverName,
        tools: params.tools,
      });
      return { registered: params.tools.map((tool) => tool.name) };
    },
    onDynamicMcpAppPageToolInvoke:
      () => (listener: (request: OrvletMcpAppInvokePageToolParams) => void) => {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      },
    respondMcpAppPageToolInvoke: async (params: RespondCall & Record<string, unknown>) => {
      respondCalls.push({ requestId: params.requestId, result: params.result });
      return true;
    },
  } as unknown as McpAppPageToolAgent;

  const source = mcpAppPageToolsSourceForTask({
    agent,
    target: TARGET,
    serverName: "fixture",
    log: () => {},
  });
  assert.ok(source, "the source exists when the agent offers the page-tool methods");

  const negotiated = createMcpAppNegotiatedPorts({
    stateful: {
      instance: {
        workspaceKey: TARGET.workspacePath,
        remoteSessionId: null,
        taskId: TARGET.sessionId,
        toolCallId: "call-1",
        serverName: "fixture",
        resourceUri: "ui://fixture/counter",
      },
      modelContextWorkspacePath: null,
      pageTools: source,
    },
    mountId: MOUNT,
    serverName: "fixture",
    confirm: async () => answer,
    applyDisplayMode: () => {},
    notice: () => {},
    store: {
      isCurrent: () => true,
      readState: () => null,
      writeState: () => true,
      stageContext: () => true,
    } as never,
  });
  const host = new McpAppBridgeHost(
    {
      serverName: "fixture",
      toolName: "show_counter",
      hostVersion: "test",
      theme: "light",
      isAppCallableTool: () => false,
      callTool: async () => ({ content: [], isError: true }),
      readResource: async () => ({ contents: [] }),
      confirmOpenLink: async () => false,
      openLink: () => {},
      suggestMessage: () => {},
      onSizeChanged: () => {},
      log: () => {},
      post: (message) => posted.push(message),
      negotiated,
      now: () => 0,
    },
    { input: {}, result: { content: [{ type: "text", text: "ready" }] } },
  );
  // What McpAppFrame does with a live connection.
  const disposeInvokes = source.subscribeInvokes!(MOUNT, (name, args) =>
    host.invokePageTool(name, args),
  );

  const send = (message: Record<string, unknown>) =>
    host.receive(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const pageCalls = () =>
    posted.filter((message) => message.method === MCP_APP_PAGE_TOOL_METHODS.call);
  const tick = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 2));
  };
  const invokeFromAgent = (
    requestId: string,
    args: Record<string, unknown> = { text: "hello" },
  ) => {
    const request: OrvletMcpAppInvokePageToolParams = {
      requestId,
      sessionId: TARGET.sessionId,
      workspace: { workspacePath: TARGET.workspacePath, workspaceKey: TARGET.workspacePath },
      mountId: MOUNT,
      serverName: "fixture",
      exposedName: EXPOSED,
      arguments: args,
    };
    for (const listener of listeners) listener(request);
  };
  return {
    host,
    posted,
    setCalls,
    respondCalls,
    listeners,
    disposeInvokes,
    send,
    pageCalls,
    tick,
    invokeFromAgent,
  };
}

const REGISTER = {
  id: "reg",
  method: MCP_APP_PAGE_TOOL_METHODS.register,
  params: {
    tools: [
      {
        name: "ping",
        description: "Ping the page.",
        inputSchema: { type: "object", properties: { text: { type: "string" } } },
      },
    ],
  },
};

test("registration publishes descriptors to the task session; an approved agent call reaches the page", async () => {
  const fixture = createFixture();
  await fixture.send(REGISTER);
  await fixture.tick();
  assert.deepEqual(fixture.setCalls, [
    {
      mountId: MOUNT,
      serverName: "fixture",
      tools: [
        {
          name: EXPOSED,
          description: "Ping the page.",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
        },
      ],
    },
  ]);

  fixture.invokeFromAgent("req-1");
  await fixture.tick();
  assert.equal(fixture.pageCalls().length, 1, "the approved call reached the page");
  const call = fixture.pageCalls()[0];
  assert.deepEqual(call?.params, { name: "ping", arguments: { text: "hello" } });
  await fixture.send({
    id: call!.id,
    result: { content: [{ type: "text", text: "pong: hello" }] },
  });
  await fixture.tick();
  assert.deepEqual(fixture.respondCalls, [
    { requestId: "req-1", result: { content: [{ type: "text", text: "pong: hello" }] } },
  ]);

  // An invoke for another mount of the same session is not ours to answer.
  fixture.disposeInvokes();
  assert.equal(fixture.listeners.size, 0);
  fixture.host.teardown("done");
});

test("a declined bridge approval answers honestly and never calls the page", async () => {
  const fixture = createFixture("declined");
  await fixture.send(REGISTER);
  await fixture.tick();
  fixture.invokeFromAgent("req-2");
  await fixture.tick();
  assert.equal(fixture.pageCalls().length, 0);
  assert.equal(fixture.respondCalls[0]?.requestId, "req-2");
  assert.equal(fixture.respondCalls[0]?.result.isError, true);
  assert.match(fixture.respondCalls[0]?.result.content[0]?.text ?? "", /did not allow/);
  fixture.host.teardown("done");
});

test("teardown publishes the empty set and answers a waiting invoke honestly", async () => {
  const fixture = createFixture();
  await fixture.send(REGISTER);
  await fixture.tick();
  fixture.invokeFromAgent("req-3");
  await fixture.tick();
  assert.equal(fixture.pageCalls().length, 1);

  fixture.host.teardown("tab closed");
  await fixture.tick();
  assert.deepEqual(
    fixture.setCalls.at(-1),
    { mountId: MOUNT, serverName: "fixture", tools: [] },
    "unmount removes the mount's tools from the session",
  );
  assert.equal(fixture.respondCalls[0]?.requestId, "req-3");
  assert.equal(fixture.respondCalls[0]?.result.isError, true);
  assert.match(
    fixture.respondCalls[0]?.result.content[0]?.text ?? "",
    /closed before its tool answered/,
  );
  fixture.disposeInvokes();
});

test("without the agent page-tool methods there is no source, so nothing is announced", () => {
  const source = mcpAppPageToolsSourceForTask({
    agent: {} as McpAppPageToolAgent,
    target: TARGET,
    serverName: "fixture",
    log: () => {},
  });
  assert.equal(source, undefined);
});
