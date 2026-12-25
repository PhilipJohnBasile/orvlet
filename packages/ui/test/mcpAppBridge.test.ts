import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MCP_APP_ERRORS,
  McpAppBridgeHost,
  isSafeExternalLink,
  parseMcpAppMessage,
  type JsonRpcMessage,
  type McpAppBridgePorts,
} from "../src/artifacts/mcpAppBridge.js";
import { openArtifactSidePane } from "../src/artifacts/openArtifactSidePane.js";

function createHost(overrides: Partial<McpAppBridgePorts> = {}, clock = { now: 0 }) {
  const posted: JsonRpcMessage[] = [];
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const suggestions: string[] = [];
  const opened: string[] = [];
  const ports: McpAppBridgePorts = {
    serverName: "fixture",
    toolName: "show_counter",
    hostVersion: "test",
    theme: "light",
    isAppCallableTool: (name) => name !== "forbidden",
    callTool: async (name, args) => {
      calls.push({ name, args });
      return { content: [{ type: "text", text: `ran ${name}` }] };
    },
    readResource: async (uri) => ({ contents: [{ uri, text: "<p/>" }] }),
    confirmOpenLink: async () => true,
    openLink: (url) => opened.push(url),
    suggestMessage: (text) => suggestions.push(text),
    onSizeChanged: () => {},
    log: () => {},
    post: (message) => posted.push(message),
    now: () => clock.now,
    ...overrides,
  };
  const host = new McpAppBridgeHost(ports, {
    input: { start: 1 },
    result: { content: [{ type: "text", text: "count=1" }], structuredContent: { count: 1 } },
  });
  const send = (message: Record<string, unknown>) => host.receive(JSON.stringify({ jsonrpc: "2.0", ...message }));
  return { host, posted, calls, suggestions, opened, send };
}

test("initialize answers with host info, then tool input and result follow initialized", async () => {
  const { posted, send } = createHost();
  await send({ id: 1, method: "ui/initialize", params: { protocolVersion: "2025-06-18" } });
  const init = posted.shift()!;
  assert.equal(init.id, 1);
  const result = init.result as { protocolVersion: string; hostInfo: { name: string } };
  assert.equal(result.protocolVersion, "2025-06-18");
  assert.equal(result.hostInfo.name, "Orvlet");
  await send({ method: "ui/notifications/initialized" });
  assert.deepEqual(posted.map((message) => message.method), [
    "ui/notifications/tool-input",
    "ui/notifications/tool-result",
  ]);
  await send({ method: "ui/notifications/initialized" });
  assert.equal(posted.length, 2, "tool data is sent once");
});

test("initialize negotiates MCP Apps 2.x 2026-01-26 and defaults unknown versions to 2026-01-26", async () => {
  const { posted, send } = createHost();
  await send({ id: 1, method: "ui/initialize", params: { protocolVersion: "2026-01-26" } });
  const init2x = posted.shift()!;
  assert.equal((init2x.result as { protocolVersion: string }).protocolVersion, "2026-01-26");

  const { posted: postedDefault, send: sendDefault } = createHost();
  await sendDefault({ id: 2, method: "ui/initialize", params: { protocolVersion: "2099-01-01" } });
  const initDefault = postedDefault.shift()!;
  assert.equal((initDefault.result as { protocolVersion: string }).protocolVersion, "2026-01-26");
});

test("unknown and unsupported methods are rejected with method-not-found", async () => {
  const { posted, send } = createHost();
  for (const method of ["ui/update-model-context", "sampling/createMessage", "ui/download-file", "shell/exec"]) {
    await send({ id: method, method, params: {} });
  }
  assert.equal(posted.length, 4);
  for (const message of posted) assert.equal(message.error?.code, MCP_APP_ERRORS.methodNotFound);
});

test("malformed and oversized messages are dropped", async () => {
  assert.equal(parseMcpAppMessage("not json"), null);
  assert.equal(parseMcpAppMessage(JSON.stringify({ jsonrpc: "1.0", method: "ping" })), null);
  assert.equal(parseMcpAppMessage(JSON.stringify({ jsonrpc: "2.0", id: {}, method: "ping" })), null);
  assert.equal(parseMcpAppMessage(JSON.stringify({ jsonrpc: "2.0", method: "a b" })), null);
  assert.equal(parseMcpAppMessage({ jsonrpc: "2.0", method: "ping" }), null);
  assert.equal(parseMcpAppMessage(`"${"x".repeat(300 * 1024)}"`), null);
  const { posted, host } = createHost();
  assert.equal(await host.receive("{"), null);
  assert.equal(posted.length, 0);
});

test("tools/call is routed only through the approval-gated port and respects visibility", async () => {
  const { posted, calls, send } = createHost();
  await send({ id: 7, method: "tools/call", params: { name: "increment", arguments: { by: 2 } } });
  assert.deepEqual(calls, [{ name: "increment", args: { by: 2 } }]);
  assert.equal(posted.at(-1)?.id, 7);
  await send({ id: 8, method: "tools/call", params: { name: "forbidden", arguments: {} } });
  assert.equal(posted.at(-1)?.error?.code, MCP_APP_ERRORS.denied);
  await send({ id: 9, method: "tools/call", params: { name: "increment", arguments: "x" } });
  assert.equal(posted.at(-1)?.error?.code, MCP_APP_ERRORS.invalidParams);
  assert.equal(calls.length, 1);
});

test("one tool call at a time and bounded call and message rates", async () => {
  let release: () => void = () => {};
  const clock = { now: 0 };
  const { posted, send } = createHost(
    {
      callTool: () =>
        new Promise((resolve) => {
          release = () => resolve({ content: [] });
        }),
    },
    clock,
  );
  const first = send({ id: 1, method: "tools/call", params: { name: "a" } });
  await send({ id: 2, method: "tools/call", params: { name: "a" } });
  assert.equal(posted.at(-1)?.error?.code, MCP_APP_ERRORS.rateLimited);
  release();
  await first;
  const limited = createHost({}, clock);
  for (let index = 0; index < 60; index += 1) await limited.send({ id: index, method: "ping" });
  await limited.send({ id: "over", method: "ping" });
  assert.equal(limited.posted.at(-1)?.error?.code, MCP_APP_ERRORS.rateLimited);
  clock.now += 10_000;
  await limited.send({ id: "later", method: "ping" });
  assert.deepEqual(limited.posted.at(-1), { jsonrpc: "2.0", id: "later", result: {} });
});

test("links need http(s) and confirmation; messages are only suggested; resources must be ui://", async () => {
  const declined = createHost({ confirmOpenLink: async () => false });
  await declined.send({ id: 1, method: "ui/open-link", params: { url: "https://example.com" } });
  assert.equal(declined.posted.at(-1)?.error?.code, MCP_APP_ERRORS.denied);
  assert.deepEqual(declined.opened, []);
  const { posted, opened, suggestions, send } = createHost();
  await send({ id: 2, method: "ui/open-link", params: { url: "file:///etc/passwd" } });
  assert.equal(posted.at(-1)?.error?.code, MCP_APP_ERRORS.invalidParams);
  await send({ id: 3, method: "ui/open-link", params: { url: "https://example.com/a" } });
  assert.deepEqual(opened, ["https://example.com/a"]);
  await send({ id: 4, method: "ui/message", params: { role: "user", content: { type: "text", text: "Summarize" } } });
  assert.deepEqual(suggestions, ["Summarize"]);
  await send({ id: 5, method: "ui/message", params: { role: "assistant", content: { type: "text", text: "x" } } });
  assert.equal(posted.at(-1)?.error?.code, MCP_APP_ERRORS.invalidParams);
  await send({ id: 6, method: "resources/read", params: { uri: "file:///etc/passwd" } });
  assert.equal(posted.at(-1)?.error?.code, MCP_APP_ERRORS.invalidParams);
  assert.equal(isSafeExternalLink("https://user:pw@example.com"), false);
});

test("artifact tabs are keyed by workspace identity, task and file, and reopen focuses them", () => {
  const request = {
    taskId: "task-1",
    workspacePath: "/home/a/project",
    workspaceIdentity: "ssh://host/home/a/project",
    target: { kind: "file" as const, path: "/home/a/project/chart.html", title: "chart.html" },
  };
  const first = openArtifactSidePane(null, request, () => 1);
  const tab = first.tabs[0]!;
  assert.equal(tab.type, "artifact");
  assert.ok(tab.id.includes(encodeURIComponent("ssh://host/home/a/project")));
  const again = openArtifactSidePane(first, request, () => 2);
  assert.equal(again.tabs.length, 1);
  assert.equal((again.tabs[0] as typeof tab).openedAt, 1);
  const local = openArtifactSidePane(again, { ...request, workspaceIdentity: undefined }, () => 3);
  assert.equal(local.tabs.length, 2, "a local path never merges with a remote identity");
});
