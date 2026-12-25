import assert from "node:assert/strict";
import { test } from "node:test";
import { McpAppBridgeHost, type JsonRpcMessage, type McpAppBridgePorts } from "../src/artifacts/mcpAppBridge.js";
import { McpAppInstanceStore } from "../src/artifacts/mcpAppInstanceStore.js";
import { createMcpAppNegotiatedPorts, type McpAppConfirm } from "../src/artifacts/mcpAppNegotiatedPorts.js";
import { McpAppToolInputStreamer } from "../src/artifacts/mcpAppToolInputStream.js";
import { mcpAppToolInputStore } from "../src/artifacts/mcpAppToolInputStore.js";
import {
  MCP_APP_TOOL_INPUT_PARTIAL_MAX_BYTES,
  MCP_APP_TOOL_INPUT_PARTIAL_MAX_COUNT,
  MCP_APP_TOOL_INPUT_PARTIAL_MIN_INTERVAL_MS,
} from "../src/artifacts/mcpAppToolInputStream.js";

function rig(options: { confirm?: McpAppConfirm; pip?: boolean; taskId?: string | null; pending?: boolean } = {}) {
  const clock = { now: 1_000_000 };
  const timers: Array<{ at: number; run: () => void; live: boolean }> = [];
  const inbox: JsonRpcMessage[] = [];
  const applied: string[] = [];
  const notices: string[] = [];
  const store = new McpAppInstanceStore(() => "m");
  const stateful = {
    instance: {
      workspaceKey: "/w",
      remoteSessionId: null,
      taskId: options.taskId === undefined ? "task-1" : options.taskId,
      toolCallId: "call-1",
      serverName: "fixture",
      resourceUri: "ui://fixture/a",
    },
    modelContextWorkspacePath: "/w",
  };
  const mountId = store.attach(stateful.instance, "rev");
  const negotiated = createMcpAppNegotiatedPorts({
    stateful,
    mountId,
    serverName: "fixture",
    confirm: options.confirm ?? (async () => "allowed"),
    applyDisplayMode: () => {},
    ...(options.pip === false ? {} : { applyPip: (mode: "inline" | "pip") => applied.push(mode) }),
    notice: (message) => notices.push(message),
    store,
  });
  const ports: McpAppBridgePorts = {
    serverName: "fixture",
    toolName: "t",
    hostVersion: "test",
    theme: "light",
    isAppCallableTool: () => true,
    callTool: async () => ({ content: [] }),
    readResource: async (uri) => ({ contents: [{ uri, text: "" }] }),
    confirmOpenLink: async () => true,
    openLink: () => {},
    suggestMessage: () => {},
    onSizeChanged: () => {},
    log: () => {},
    post: (message) => inbox.push(message),
    negotiated,
    now: () => clock.now,
    schedule: (run, ms) => {
      const timer = { at: clock.now + ms, run, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
  };
  const host = new McpAppBridgeHost(ports, options.pending ? { input: { so: "far" }, result: null, pending: true } : { input: { final: true }, result: { content: [] } });
  const send = (message: Record<string, unknown>) => host.receive(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const advance = (ms: number) => {
    clock.now += ms;
    for (const timer of timers) if (timer.live && timer.at <= clock.now) { timer.live = false; timer.run(); }
  };
  const methods = () => inbox.filter((m) => m.method).map((m) => m.method);
  const partials = () => inbox.filter((m) => m.method === "ui/notifications/tool-input-partial");
  return { host, inbox, applied, notices, send, advance, clock, methods, partials };
}

test("row 1960: partials wait for initialized, then arrive before tool-input exactly once", async () => {
  const r = rig();
  r.host.streamToolInput({ a: "1" });
  assert.equal(r.partials().length, 0, "nothing before the page initialized");
  await r.send({ id: 1, method: "ui/initialize", params: {} });
  assert.equal(r.partials().length, 0);
  await r.send({ method: "ui/notifications/initialized", params: {} });
  const methods = r.methods().filter((m) => m !== undefined);
  assert.deepEqual(methods, [
    "ui/notifications/tool-input-partial",
    "ui/notifications/tool-input",
    "ui/notifications/tool-result",
  ]);
  assert.deepEqual(r.partials()[0]!.params, { arguments: { a: "1" } });
  r.host.streamToolInput({ a: "12" });
  r.advance(10_000);
  assert.equal(r.partials().length, 1, "no partial after tool-input");
});

test("row 1960: a page that ignores partials still gets tool-input and tool-result", async () => {
  const r = rig();
  await r.send({ id: 1, method: "ui/initialize", params: {} });
  await r.send({ method: "ui/notifications/initialized", params: {} });
  assert.deepEqual(r.methods().slice(-2), ["ui/notifications/tool-input", "ui/notifications/tool-result"]);
});

test("row 1960: rate, size and count are bounded and the newest value wins", async () => {
  const r = rig();
  // A view still streaming: initialized happened, tool data held back by a not-yet-sent state is
  // modelled by pushing before `initialized` and checking coalescing at the first flush.
  for (let i = 0; i < 50; i += 1) r.host.streamToolInput({ i });
  await r.send({ id: 1, method: "ui/initialize", params: {} });
  await r.send({ method: "ui/notifications/initialized", params: {} });
  assert.equal(r.partials().length, 1);
  assert.deepEqual(r.partials()[0]!.params, { arguments: { i: 49 } });

  const oversized = rig();
  oversized.host.streamToolInput({ big: "x".repeat(MCP_APP_TOOL_INPUT_PARTIAL_MAX_BYTES + 1) });
  await oversized.send({ id: 1, method: "ui/initialize", params: {} });
  await oversized.send({ method: "ui/notifications/initialized", params: {} });
  assert.equal(oversized.partials().length, 0, "an oversized partial is skipped");
  assert.equal(MCP_APP_TOOL_INPUT_PARTIAL_MAX_COUNT, 200);
  assert.ok(MCP_APP_TOOL_INPUT_PARTIAL_MIN_INTERVAL_MS >= 100);
});

test("row 1960: the store relays the newest value per tool call to its subscriber only", () => {
  const seen: unknown[] = [];
  const other: unknown[] = [];
  mcpAppToolInputStore.publish("c1", { a: 1 });
  const off = mcpAppToolInputStore.subscribe("c1", (p) => seen.push(p));
  const offOther = mcpAppToolInputStore.subscribe("c2", (p) => other.push(p));
  mcpAppToolInputStore.publish("c1", { a: 2 });
  assert.deepEqual(seen, [{ a: 1 }, { a: 2 }]);
  assert.deepEqual(other, []);
  off();
  offOther();
  mcpAppToolInputStore.publish("c1", { a: 3 });
  assert.equal(seen.length, 2);
  mcpAppToolInputStore.clear("c1");
});

test("row 1960: the streamer sends one, delays the rest to a trailing newest, and stops at finish", () => {
  let now = 0;
  const sent: unknown[] = [];
  const timers: Array<{ at: number; run: () => void; live: boolean }> = [];
  const streamer = new McpAppToolInputStreamer({
    post: (m) => sent.push(m.params),
    now: () => now,
    schedule: (run, ms) => {
      const t = { at: now + ms, run, live: true };
      timers.push(t);
      return () => { t.live = false; };
    },
  });
  streamer.start();
  for (let i = 0; i < 50; i += 1) { streamer.push({ i }); now += 1; }
  assert.deepEqual(sent, [{ arguments: { i: 0 } }]);
  now += MCP_APP_TOOL_INPUT_PARTIAL_MIN_INTERVAL_MS;
  for (const t of timers) if (t.live && t.at <= now) { t.live = false; t.run(); }
  assert.deepEqual(sent.at(-1), { arguments: { i: 49 } });
  assert.equal(sent.length, 2);
  streamer.push({ i: 50 });
  streamer.finish();
  now += 10_000;
  for (const t of timers) if (t.live) { t.live = false; t.run(); }
  assert.equal(sent.length, 2, "nothing after finish");
});

test("row 1960: a view opened mid-stream gets growing partials, then exactly one tool-input and one tool-result", async () => {
  const r = rig({ pending: true });
  await r.send({ id: 1, method: "ui/initialize", params: {} });
  await r.send({ method: "ui/notifications/initialized", params: {} });
  assert.deepEqual(r.methods().filter((m) => m !== undefined), [], "no tool data while the call is still running");
  r.host.streamToolInput({ text: "He" });
  r.advance(MCP_APP_TOOL_INPUT_PARTIAL_MIN_INTERVAL_MS);
  r.host.streamToolInput({ text: "Hello wor" });
  r.advance(MCP_APP_TOOL_INPUT_PARTIAL_MIN_INTERVAL_MS);
  r.host.streamToolInput({ text: "Hello world" });
  r.advance(MCP_APP_TOOL_INPUT_PARTIAL_MIN_INTERVAL_MS);
  assert.deepEqual(r.partials().map((m) => (m.params as { arguments: { text: string } }).arguments.text), ["He", "Hello wor", "Hello world"]);
  r.host.completeToolData({ input: { text: "Hello world" }, result: { content: [{ type: "text", text: "ok" }] } });
  r.host.completeToolData({ input: { text: "again" }, result: { content: [] } });
  r.host.streamToolInput({ text: "late" });
  r.advance(10_000);
  assert.deepEqual(r.methods().filter((m) => m !== undefined).slice(-2), ["ui/notifications/tool-input", "ui/notifications/tool-result"]);
  assert.equal(r.methods().filter((m) => m === "ui/notifications/tool-input").length, 1);
  assert.equal(r.methods().filter((m) => m === "ui/notifications/tool-result").length, 1);
  assert.equal(r.partials().length, 3, "no partial after tool-input");
  assert.deepEqual(r.inbox.find((m) => m.method === "ui/notifications/tool-input")!.params, { arguments: { text: "Hello world" } });
});

test("row 1960: a call that ends before the page is initialized sends its data at initialized, never before", async () => {
  const r = rig({ pending: true });
  r.host.completeToolData({ input: { done: true }, result: null, cancelledReason: "The tool call failed" });
  assert.deepEqual(r.methods().filter((m) => m !== undefined), []);
  await r.send({ id: 1, method: "ui/initialize", params: {} });
  assert.deepEqual(r.methods().filter((m) => m !== undefined), []);
  await r.send({ method: "ui/notifications/initialized", params: {} });
  assert.deepEqual(r.methods().filter((m) => m !== undefined), ["ui/notifications/tool-input", "ui/notifications/tool-cancelled"]);
});

test("row 1960: a finished view ignores a late completion", async () => {
  const r = rig();
  await r.send({ id: 1, method: "ui/initialize", params: {} });
  await r.send({ method: "ui/notifications/initialized", params: {} });
  const before = r.inbox.length;
  r.host.completeToolData({ input: { other: 1 }, result: { content: [] } });
  assert.equal(r.inbox.length, before);
});

test("row 1960: the store keeps a completion for a view that subscribes after the call ended", () => {
  const seen: unknown[] = [];
  mcpAppToolInputStore.complete("done-1", { input: { a: 1 }, toolResultText: "ok" });
  const off = mcpAppToolInputStore.subscribeCompletion("done-1", (c) => seen.push(c));
  assert.deepEqual(seen, [{ input: { a: 1 }, toolResultText: "ok" }]);
  const later: unknown[] = [];
  const offLater = mcpAppToolInputStore.subscribeCompletion("done-2", (c) => later.push(c));
  assert.deepEqual(later, []);
  mcpAppToolInputStore.complete("done-2", { input: {}, toolFailed: true });
  assert.deepEqual(later, [{ input: {}, toolFailed: true }]);
  off();
  offLater();
});
