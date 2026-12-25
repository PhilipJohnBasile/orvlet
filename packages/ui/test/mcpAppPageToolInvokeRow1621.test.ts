// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpAppPageToolInvokeRow1621.test.ts
// Row 1621 (specs/mcp-apps.md, "Sampling and page-registered tools"): the tools/call wire from the
// agent side to the page — registration publishing, then `McpAppBridgeHost.invokePageTool` through
// the real bridge and negotiated handlers with a fake page (posted JSON-RPC) and a fake prompt
// port. The page is never called unapproved; every failure is an honest `isError` result.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MCP_APP_ERRORS,
  McpAppBridgeHost,
  type JsonRpcMessage,
  type McpAppNegotiatedPorts,
  type McpAppPageTool,
  type McpAppPromptAnswer,
} from "../src/artifacts/mcpAppBridge.js";
import {
  MCP_APP_PAGE_TOOL_METHODS,
  mcpAppPageToolDescriptors,
} from "../src/artifacts/mcpAppPageTools.js";

const EXPOSED = "mcpapp__fixture__ping";

interface FixtureOptions {
  answer?: McpAppPromptAnswer;
  wired?: boolean;
  callTimeoutMs?: number;
}

function createFixture(options: FixtureOptions = {}) {
  const posted: JsonRpcMessage[] = [];
  const published: Array<readonly McpAppPageTool[]> = [];
  const asked: Array<{ title: string; description: string }> = [];
  const notices: string[] = [];
  let answer: McpAppPromptAnswer = options.answer ?? "allowed";
  const negotiated: McpAppNegotiatedPorts = {
    ...(options.wired === false
      ? {}
      : {
          pageTools: {
            confirm: async (summary) => {
              asked.push({ title: summary.title, description: summary.description });
              return answer;
            },
            onToolsChanged: (tools) => published.push(tools),
            callTimeoutMs: options.callTimeoutMs ?? 50,
          },
        }),
    notice: (notice) => notices.push(notice.message),
  };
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
  const send = (message: Record<string, unknown>) =>
    host.receive(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const pageCalls = () =>
    posted.filter((message) => message.method === MCP_APP_PAGE_TOOL_METHODS.call);
  /** The fake page answers the one pending host request with this result or error. */
  const answerPage = async (payload: {
    result?: unknown;
    error?: { code: number; message: string };
  }) => {
    const call = pageCalls().at(-1);
    assert.ok(call, "a page-tool call is pending");
    await send({ id: call.id, ...payload });
  };
  const registerPing = async () => {
    await send({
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
    });
  };
  return {
    host,
    posted,
    published,
    asked,
    notices,
    send,
    pageCalls,
    answerPage,
    registerPing,
    setAnswer: (next: McpAppPromptAnswer) => {
      answer = next;
    },
  };
}

test("announcement and methods exist only when wired; an unwired invoke is an honest error", async () => {
  const wired = createFixture();
  await wired.send({ id: 1, method: "ui/initialize", params: { protocolVersion: "2025-06-18" } });
  const initResult = wired.posted[0]?.result as { hostCapabilities: Record<string, unknown> };
  const experimental = initResult.hostCapabilities.experimental as Record<string, unknown>;
  assert.deepEqual(experimental["orvlet/page-tools"], {
    version: 1,
    maxTools: 16,
    namespace: "mcpapp__fixture__",
  });

  const unwired = createFixture({ wired: false });
  await unwired.send({ id: 1, method: "ui/initialize", params: { protocolVersion: "2025-06-18" } });
  const plainInit = unwired.posted[0]?.result as { hostCapabilities: Record<string, unknown> };
  assert.equal(plainInit.hostCapabilities.experimental, undefined);
  await unwired.send({ id: 2, method: MCP_APP_PAGE_TOOL_METHODS.register, params: { tools: [] } });
  assert.equal(unwired.posted.at(-1)?.error?.code, MCP_APP_ERRORS.methodNotFound);
  assert.deepEqual(unwired.host.listPageTools(), []);
  const result = await unwired.host.invokePageTool(EXPOSED, {});
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? "", /no page-registered tools/);
});

test("registration publishes the live set and its model-visible descriptors", async () => {
  const fixture = createFixture();
  await fixture.registerPing();
  const reply = fixture.posted.at(-1)?.result as {
    tools: Array<{ name: string; exposedName: string }>;
  };
  assert.deepEqual(reply.tools, [{ name: "ping", exposedName: EXPOSED }]);
  assert.equal(fixture.published.length, 1);
  assert.deepEqual(mcpAppPageToolDescriptors(fixture.host.listPageTools()), [
    {
      name: EXPOSED,
      description: "Ping the page.",
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
    },
  ]);
  assert.ok(fixture.notices.some((notice) => notice.includes(EXPOSED)));

  await fixture.send({ id: "unreg", method: MCP_APP_PAGE_TOOL_METHODS.unregister, params: {} });
  assert.deepEqual(fixture.host.listPageTools(), []);
  assert.deepEqual(fixture.published.at(-1), []);
});

test("an approved invocation asks first, round-trips to the page and returns its result", async () => {
  const fixture = createFixture();
  await fixture.registerPing();
  const pending = fixture.host.invokePageTool(EXPOSED, { text: "hello" });
  // Approval resolves before the page is called; wait until the host request is posted.
  for (let i = 0; i < 20 && fixture.pageCalls().length === 0; i++)
    await new Promise((r) => setTimeout(r, 5));
  assert.equal(fixture.asked.length, 1);
  assert.match(fixture.asked[0]?.title ?? "", new RegExp(EXPOSED));
  assert.match(fixture.asked[0]?.description ?? "", /hello/);
  const call = fixture.pageCalls()[0];
  assert.deepEqual(call?.params, { name: "ping", arguments: { text: "hello" } });
  await fixture.answerPage({ result: { content: [{ type: "text", text: "pong: hello" }] } });
  assert.deepEqual(await pending, { content: [{ type: "text", text: "pong: hello" }] });
});

test("a declined or busy invocation never calls the page", async () => {
  const declined = createFixture({ answer: "declined" });
  await declined.registerPing();
  const declinedResult = await declined.host.invokePageTool(EXPOSED, {});
  assert.equal(declinedResult.isError, true);
  assert.match(declinedResult.content[0]?.text ?? "", /did not allow/);
  assert.equal(declined.pageCalls().length, 0);

  const busy = createFixture({ answer: "busy" });
  await busy.registerPing();
  const busyResult = await busy.host.invokePageTool(EXPOSED, {});
  assert.equal(busyResult.isError, true);
  assert.match(busyResult.content[0]?.text ?? "", /was not asked/);
  assert.equal(busy.pageCalls().length, 0);
});

test("an unregistered name and oversized arguments fail before anything is asked", async () => {
  const fixture = createFixture();
  await fixture.registerPing();
  const unknown = await fixture.host.invokePageTool("mcpapp__fixture__nope", {});
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0]?.text ?? "", /No tool named mcpapp__fixture__nope/);

  const oversized = await fixture.host.invokePageTool(EXPOSED, { big: "x".repeat(65_537) });
  assert.equal(oversized.isError, true);
  assert.match(oversized.content[0]?.text ?? "", /65536/);

  const nonObject = await fixture.host.invokePageTool(EXPOSED, "hello");
  assert.equal(nonObject.isError, true);
  assert.equal(fixture.asked.length, 0);
  assert.equal(fixture.pageCalls().length, 0);
});

test("page errors and malformed or oversized results return honest errors, never the raw payload", async () => {
  const fixture = createFixture();
  await fixture.registerPing();

  const errorPending = fixture.host.invokePageTool(EXPOSED, {});
  await new Promise((r) => setTimeout(r, 10));
  await fixture.answerPage({ error: { code: -32000, message: "widget exploded" } });
  const errorResult = await errorPending;
  assert.equal(errorResult.isError, true);
  assert.match(errorResult.content[0]?.text ?? "", /widget exploded/);

  const oversizePending = fixture.host.invokePageTool(EXPOSED, {});
  await new Promise((r) => setTimeout(r, 10));
  await fixture.answerPage({ result: { content: [{ type: "text", text: "x".repeat(32_001) }] } });
  const oversizeResult = await oversizePending;
  assert.equal(oversizeResult.isError, true);
  assert.match(oversizeResult.content[0]?.text ?? "", /32000/);

  const malformedPending = fixture.host.invokePageTool(EXPOSED, {});
  await new Promise((r) => setTimeout(r, 10));
  await fixture.answerPage({ result: { content: [{ type: "image", data: "…" }] } });
  const malformedResult = await malformedPending;
  assert.equal(malformedResult.isError, true);
  assert.match(malformedResult.content[0]?.text ?? "", /not text/);
});

test("a page that never answers times out honestly; a concurrent second call is refused at once", async () => {
  const fixture = createFixture({ callTimeoutMs: 40 });
  await fixture.registerPing();
  const first = fixture.host.invokePageTool(EXPOSED, {});
  const second = await fixture.host.invokePageTool(EXPOSED, {});
  assert.equal(second.isError, true);
  assert.match(second.content[0]?.text ?? "", /still running/);
  const timedOut = await first;
  assert.equal(timedOut.isError, true);
  assert.match(timedOut.content[0]?.text ?? "", /did not answer/);
  assert.equal(fixture.pageCalls().length, 1);
});

test("teardown kills registrations and fails a waiting invocation; a closed app refuses new calls", async () => {
  const fixture = createFixture({ callTimeoutMs: 5_000 });
  await fixture.registerPing();
  const pending = fixture.host.invokePageTool(EXPOSED, {});
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fixture.pageCalls().length, 1);
  fixture.host.teardown("tab closed");
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? "", /closed before its tool answered/);
  assert.deepEqual(fixture.host.listPageTools(), []);
  assert.deepEqual(fixture.published.at(-1), []);

  const afterClose = await fixture.host.invokePageTool(EXPOSED, {});
  assert.equal(afterClose.isError, true);
  assert.match(afterClose.content[0]?.text ?? "", /app is closed/);
});
