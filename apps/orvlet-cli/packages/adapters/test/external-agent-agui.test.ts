// AG-UI endpoint agents (specs/ag-ui-agents.md): a real loopback fixture server streaming scripted
// AG-UI 1.0 runs — every event type rendered or deliberately skipped, invalid events reported and
// not rendered, interrupts, RUN_ERROR, truncated and wrong-content-type streams, Stop, state
// snapshot/delta/mirror echo, and the loopback rule refusing a non-loopback endpoint before any
// request is made.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/external-agent-agui.test.ts
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type {
  ExternalAgentBindingData,
  ExternalAgentTurnHandlers,
  ExternalAgentTurnResult,
  ExternalAgentUpdate,
} from "@orvlet/contracts";
import { AguiExternalAgent } from "../src/external-agent/agui-external-agent.ts";
import { ExternalAgentError } from "../src/external-agent/errors.ts";

interface Fixture {
  url: string;
  /** Bodies the fixture received, newest last. */
  requests: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

interface Reply {
  status?: number;
  contentType?: string;
  frames?: string[];
  headers?: Record<string, string>;
}

/**
 * A loopback-only SSE fixture server. `script` decides the reply per request and receives the
 * parsed `RunAgentInput`, so replies carry the run id the port actually asked for (the port mints a
 * fresh one per turn; a reply that names another run is replayed history and must not render).
 */
async function startFixture(
  t: test.TestContext,
  script: (index: number, input: Record<string, unknown>) => Reply,
): Promise<Fixture> {
  const requests: Array<Record<string, unknown>> = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      let parsed: Record<string, unknown> = { raw: body };
      try {
        parsed = JSON.parse(body) as Record<string, unknown>;
      } catch {
        parsed = { raw: body };
      }
      requests.push(parsed);
      const reply = script(requests.length - 1, parsed);
      res.writeHead(reply.status ?? 200, {
        "content-type": reply.contentType ?? "text/event-stream",
        ...reply.headers,
      });
      res.end((reply.frames ?? []).join(""));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/agui`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function sse(events: unknown[]): string[] {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`);
}

function binding(overrides: Partial<ExternalAgentBindingData> = {}): ExternalAgentBindingData {
  return { version: 1, agentId: "graph", title: "Graph Agent", useWorktree: false, ...overrides };
}

function recorder(): ExternalAgentTurnHandlers & { updates: ExternalAgentUpdate[]; notices: string[] } {
  const updates: ExternalAgentUpdate[] = [];
  const notices: string[] = [];
  return {
    updates,
    notices,
    onUpdate: (update) => updates.push(update),
    onNotice: (message) => notices.push(message),
    requestPermission: async () => "reject" as const,
  };
}

async function run(
  port: AguiExternalAgent,
  handlers: ExternalAgentTurnHandlers,
  signal: AbortSignal = new AbortController().signal,
): Promise<ExternalAgentTurnResult> {
  return port.runTurn({
    prompt: [{ type: "text", text: "Do the task" }],
    cwd: "/tmp/fictional-agui-workspace",
    signal,
    handlers,
  });
}

function text(updates: ExternalAgentUpdate[]): string {
  return updates
    .filter((u): u is Extract<ExternalAgentUpdate, { type: "text" }> => u.type === "text")
    .map((u) => u.text)
    .join("");
}

function kinds(updates: ExternalAgentUpdate[]): string[] {
  return updates.map((update) => update.type);
}

/** A run that exercises every event type the protocol defines (against the requested run id). */
function fullRunEvents(runId: string): unknown[] {
  return [
    { type: "RUN_STARTED", threadId: "thr_1", runId },
    { type: "STEP_STARTED", stepName: "think" },
    { type: "REASONING_START", messageId: "rs1" },
    { type: "REASONING_MESSAGE_START", messageId: "rm1", role: "reasoning" },
    { type: "REASONING_MESSAGE_CONTENT", messageId: "rm1", delta: "Planning" },
    { type: "REASONING_MESSAGE_END", messageId: "rm1" },
    { type: "REASONING_END", messageId: "rs1" },
    { type: "TEXT_MESSAGE_START", messageId: "m1" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "Working on it" },
    { type: "TEXT_MESSAGE_CHUNK", delta: " streamed" }, // shorthand continuing the open message
    { type: "TEXT_MESSAGE_END", messageId: "m1" },
    { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "bash" },
    { type: "TOOL_CALL_ARGS", toolCallId: "c1", delta: '{"command":' },
    { type: "TOOL_CALL_ARGS", toolCallId: "c1", delta: '"ls"}' },
    { type: "TOOL_CALL_END", toolCallId: "c1" },
    { type: "TOOL_CALL_RESULT", messageId: "tool1", toolCallId: "c1", content: "file.txt" },
    { type: "STATE_SNAPSHOT", snapshot: { step: 1 } },
    { type: "STATE_DELTA", delta: [{ op: "replace", path: "/step", value: 2 }] },
    { type: "ACTIVITY_SNAPSHOT", messageId: "y1", activityType: "progress", content: { pct: 50 } },
    { type: "ACTIVITY_DELTA", messageId: "y1", activityType: "progress", patch: [{ op: "add", path: "/pct", value: 100 }] },
    { type: "MESSAGES_SNAPSHOT", messages: [{ id: "u1", role: "user", content: "Do the task" }] },
    { type: "SUBAGENT_STARTED", subagentRunId: "sg1", name: "helper" },
    { type: "SUBAGENT_FINISHED", subagentRunId: "sg1" },
    { type: "SUBAGENT_ERROR", subagentRunId: "sg1", message: "helper failed" },
    { type: "RAW", event: { provider: "native" } },
    { type: "CUSTOM", name: "ui.action", value: null },
    { type: "REASONING_ENCRYPTED_VALUE", subtype: "message", entityId: "rm1", encryptedValue: "opaque" },
    { type: "STEP_FINISHED", stepName: "think" },
    { type: "RUN_FINISHED", threadId: "thr_1", runId, usage: [{ inputTokens: 10, outputTokens: 5 }] },
  ];
}

test("every AG-UI event type is consumed: rendered, ignored or reported, never trusted blindly", async (t) => {
  const fixture = await startFixture(t, (_i, input) => ({ frames: sse(fullRunEvents(String(input.runId))) }));
  const port = new AguiExternalAgent({ binding: binding(), workspacePath: "/tmp/fictional-agui-workspace", endpoint: fixture.url });
  t.after(() => port.close());
  const handlers = recorder();
  const result = await run(port, handlers);

  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 });

  // Rendered: reasoning and text streamed, one tool row opened and completed, two state rows.
  assert.deepEqual(kinds(handlers.updates), ["reasoning", "text", "text", "tool_call", "tool_call", "state", "state"]);
  assert.equal(text(handlers.updates), "Working on it streamed");
  assert.equal(handlers.notices.length, 0, `no notices for valid events: ${handlers.notices.join(" | ")}`);

  const tool = handlers.updates.filter((u) => u.type === "tool_call") as Array<Extract<ExternalAgentUpdate, { type: "tool_call" }>>;
  assert.equal(tool[0]!.toolCall.title, "bash");
  assert.equal(tool[0]!.toolCall.status, "in_progress");
  assert.deepEqual(tool[0]!.toolCall.rawInput, { command: "ls" }, "arguments are parsed into the row");
  assert.equal(tool[1]!.toolCall.status, "completed");
  assert.equal(tool[1]!.toolCall.content[0]?.type === "text" && tool[1]!.toolCall.content[0].text, "file.txt");

  const states = handlers.updates.filter((u) => u.type === "state") as Array<Extract<ExternalAgentUpdate, { type: "state" }>>;
  assert.equal(states[0]!.mode, "snapshot");
  assert.deepEqual(states[0]!.state, { step: 1 });
  assert.equal(states[1]!.mode, "delta");
  assert.deepEqual(states[1]!.state, { step: 2 }, "the delta is applied to the mirror");

  // The request carried the protocol's shape: version, thread, run, the user's text, working directory.
  const sent = fixture.requests[0]!;
  assert.equal(sent.protocolVersion, "1.0");
  assert.equal(typeof sent.threadId, "string");
  assert.equal(typeof sent.runId, "string");
  assert.deepEqual(sent.context, [{ description: "Working directory", value: "/tmp/fictional-agui-workspace" }]);
  const messages = sent.messages as Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
  assert.equal(messages[0]!.role, "user");
  assert.equal(messages[0]!.content[0]!.text, "Do the task");
});

test("a second run echoes the thread id and the state mirror back", async (t) => {
  const fixture = await startFixture(t, (_i, input) => ({
    frames: sse([
      { type: "RUN_STARTED", threadId: "thr_1", runId: input.runId },
      { type: "STATE_SNAPSHOT", snapshot: { plan: ["a", "b"] } },
      { type: "RUN_FINISHED", threadId: "thr_1", runId: input.runId },
    ]),
  }));
  const port = new AguiExternalAgent({ binding: binding(), workspacePath: "/tmp/fictional-agui-workspace", endpoint: fixture.url });
  t.after(() => port.close());
  const saved: ExternalAgentBindingData[] = [];
  const first = await port.runTurn({
    prompt: [{ type: "text", text: "first" }],
    cwd: "/tmp/fictional-agui-workspace",
    signal: new AbortController().signal,
    handlers: recorder(),
    onSessionReady: async (ready) => {
      saved.push(ready);
      assert.equal(typeof ready.aguiThreadId, "string", "the thread identity is durable before the run goes out");
    },
  });
  assert.equal(first.stopReason, "end_turn");
  assert.equal(fixture.requests[0]!.state, undefined, "no state before any snapshot");

  const second = await port.runTurn({
    prompt: [{ type: "text", text: "second" }],
    cwd: "/tmp/fictional-agui-workspace",
    signal: new AbortController().signal,
    handlers: recorder(),
  });
  assert.equal(second.stopReason, "end_turn");
  assert.equal(fixture.requests[1]!.threadId, fixture.requests[0]!.threadId, "the thread continues across turns");
  assert.notEqual(fixture.requests[1]!.runId, fixture.requests[0]!.runId, "each turn is its own run");
  assert.deepEqual(fixture.requests[1]!.state, { plan: ["a", "b"] }, "the mirror is sent back");
});

test("an interrupt outcome renders each interrupt and ends the turn", async (t) => {
  const fixture = await startFixture(t, (_i, input) => ({
    frames: sse([
      { type: "RUN_STARTED", threadId: "thr_1", runId: input.runId },
      { type: "TEXT_MESSAGE_START", messageId: "m1" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "About to move money" },
      { type: "TEXT_MESSAGE_END", messageId: "m1" },
      {
        type: "RUN_FINISHED",
        threadId: "thr_1",
        runId: input.runId,
        outcome: {
          type: "interrupt",
          interrupts: [{ id: "i1", reason: "approval", message: "Allow the transfer?" }],
        },
      },
    ]),
  }));
  const port = new AguiExternalAgent({ binding: binding(), workspacePath: "/tmp/fictional-agui-workspace", endpoint: fixture.url });
  t.after(() => port.close());
  const handlers = recorder();
  const result = await run(port, handlers);

  assert.equal(result.stopReason, "end_turn");
  assert.equal(text(handlers.updates), "About to move money", "everything before the interrupt is kept");
  const interrupts = handlers.updates.filter((u) => u.type === "interrupt") as Array<Extract<ExternalAgentUpdate, { type: "interrupt" }>>;
  assert.equal(interrupts.length, 1);
  assert.deepEqual(interrupts[0]!.interrupts, [{ id: "i1", reason: "approval", message: "Allow the transfer?" }]);
  assert.equal(handlers.notices.length, 0);
});

test("a cancelled outcome is reported and the turn ends cancelled", async (t) => {
  const fixture = await startFixture(t, (_i, input) => ({
    frames: sse([
      { type: "RUN_STARTED", threadId: "thr_1", runId: input.runId },
      { type: "RUN_FINISHED", threadId: "thr_1", runId: input.runId, outcome: { type: "cancelled" } },
    ]),
  }));
  const port = new AguiExternalAgent({ binding: binding(), workspacePath: "/tmp/fictional-agui-workspace", endpoint: fixture.url });
  t.after(() => port.close());
  const handlers = recorder();
  const result = await run(port, handlers);
  assert.equal(result.stopReason, "cancelled");
  assert.match(handlers.notices.join("\n"), /without a result \(cancelled\)/u);
});

test("pending frontend tool calls are noticed as ones Orvlet does not run", async (t) => {
  const fixture = await startFixture(t, (_i, input) => ({
    frames: sse([
      { type: "RUN_STARTED", threadId: "thr_1", runId: input.runId },
      { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "renderChart" },
      { type: "TOOL_CALL_END", toolCallId: "c1" },
      { type: "RUN_FINISHED", threadId: "thr_1", runId: input.runId, outcome: { type: "success", pendingToolCallIds: ["c1"] } },
    ]),
  }));
  const port = new AguiExternalAgent({ binding: binding(), workspacePath: "/tmp/fictional-agui-workspace", endpoint: fixture.url });
  t.after(() => port.close());
  const handlers = recorder();
  const result = await run(port, handlers);
  assert.equal(result.stopReason, "end_turn");
  assert.match(handlers.notices.join("\n"), /left 1 tool call\(s\) for the application to answer/u);
});

test("invalid events are reported with a notice and never rendered", async (t) => {
  const fixture = await startFixture(t, (_i, input) => ({
    frames: [
      ...sse([
        { type: "RUN_STARTED", threadId: "thr_1", runId: input.runId },
        { type: "TEXT_MESSAGE_START", messageId: "m1" },
        { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "visible" },
      ]),
      "data: not json at all\n\n",
      'data: {"type":"NOT_A_1_0_EVENT","delta":"evil"}\n\n',
      'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"never-opened","delta":"orphan"}\n\n',
      'data: {"type":"TEXT_MESSAGE_END","messageId":"never-opened"}\n\n',
      'data: {"type":"TOOL_CALL_RESULT","messageId":"t1","toolCallId":"ghost","content":"x"}\n\n',
      'data: {"type":"TOOL_CALL_ARGS","toolCallId":"ghost","delta":"{}"}\n\n',
      'data: {"type":"STATE_DELTA","delta":[{"op":"replace","path":"/missing","value":1}]}\n\n',
      ...sse([
        { type: "TEXT_MESSAGE_END", messageId: "m1" },
        { type: "RUN_FINISHED", threadId: "thr_1", runId: input.runId },
      ]),
    ],
  }));
  const port = new AguiExternalAgent({ binding: binding({ aguiThreadId: "thr_1" }), workspacePath: "/tmp/fictional-agui-workspace", endpoint: fixture.url });
  t.after(() => port.close());
  const handlers = recorder();
  const result = await run(port, handlers);

  assert.equal(result.stopReason, "end_turn", "valid events after invalid ones still run");
  assert.equal(text(handlers.updates), "visible", "orphan content is never rendered");

  const notices = handlers.notices.join("\n");
  assert.match(notices, /not JSON/u);
  assert.match(notices, /AG-UI 1\.0 schema/u);
  assert.match(notices, /never opened/u, notices);
  assert.match(notices, /never started/u, notices);
  assert.match(notices, /could not be applied/u, notices);
  assert.match(notices, /6 invalid AG-UI events in total; 5 are described above/u, "beyond the detail cap the rest is only counted");
  // The invalid payloads themselves are never echoed back.
  assert.ok(!notices.includes("evil"), notices);
  assert.ok(!notices.includes("orphan"), notices);
});

test("more invalid events than the cap stops the run with a protocol error", async (t) => {
  const junk = Array.from({ length: 25 }, (_, i) => `data: {"type":"NOPE_${i}"}\n\n`);
  const fixture = await startFixture(t, (_i, input) => ({
    frames: [...sse([{ type: "RUN_STARTED", threadId: "thr_1", runId: input.runId }]), ...junk],
  }));
  const port = new AguiExternalAgent({ binding: binding({ aguiThreadId: "thr_1" }), workspacePath: "/tmp/fictional-agui-workspace", endpoint: fixture.url });
  t.after(() => port.close());
  await assert.rejects(run(port, recorder()), (error: unknown) => {
    assert.ok(error instanceof ExternalAgentError);
    assert.equal(error.code, "protocol");
    assert.match(error.message, /more than 20 invalid events/u);
    return true;
  });
});

test("a RUN_ERROR fails the run with the agent's own message", async (t) => {
  const fixture = await startFixture(t, (_i, input) => ({
    frames: sse([{ type: "RUN_STARTED", threadId: "thr_1", runId: input.runId }, { type: "RUN_ERROR", message: "the tool exploded" }]),
  }));
  const port = new AguiExternalAgent({ binding: binding({ aguiThreadId: "thr_1" }), workspacePath: "/tmp/fictional-agui-workspace", endpoint: fixture.url });
  t.after(() => port.close());
  await assert.rejects(run(port, recorder()), (error: unknown) => {
    assert.ok(error instanceof ExternalAgentError);
    assert.equal(error.code, "agent_error");
    assert.match(error.message, /the tool exploded/u);
    return true;
  });
});

test("an auth-shaped RUN_ERROR is refused as auth_required without signing in", async (t) => {
  const fixture = await startFixture(t, () => ({
    frames: sse([{ type: "RUN_ERROR", message: "authentication required for this model" }]),
  }));
  const port = new AguiExternalAgent({ binding: binding(), workspacePath: "/tmp/fictional-agui-workspace", endpoint: fixture.url });
  t.after(() => port.close());
  await assert.rejects(run(port, recorder()), (error: unknown) => {
    assert.ok(error instanceof ExternalAgentError);
    assert.equal(error.code, "auth_required");
    assert.match(error.message, /does not sign in/u);
    return true;
  });
});

test("a stream that ends without a terminal event is a truncated protocol error", async (t) => {
  const fixture = await startFixture(t, (_i, input) => ({
    frames: sse([{ type: "RUN_STARTED", threadId: "thr_1", runId: input.runId }, { type: "TEXT_MESSAGE_START", messageId: "m1" }]),
  }));
  const port = new AguiExternalAgent({ binding: binding({ aguiThreadId: "thr_1" }), workspacePath: "/tmp/fictional-agui-workspace", endpoint: fixture.url });
  t.after(() => port.close());
  await assert.rejects(run(port, recorder()), (error: unknown) => {
    assert.ok(error instanceof ExternalAgentError);
    assert.equal(error.code, "protocol");
    assert.match(error.message, /before the run finished/u);
    return true;
  });
});

test("a stream that never opens the requested run says so by run id", async (t) => {
  const fixture = await startFixture(t, () => ({
    frames: sse([
      { type: "RUN_STARTED", threadId: "thr_other", runId: "replayed" },
      { type: "RUN_FINISHED", threadId: "thr_other", runId: "replayed" },
    ]),
  }));
  const port = new AguiExternalAgent({ binding: binding(), workspacePath: "/tmp/fictional-agui-workspace", endpoint: fixture.url });
  t.after(() => port.close());
  await assert.rejects(run(port, recorder()), (error: unknown) => {
    assert.ok(error instanceof ExternalAgentError);
    assert.equal(error.code, "protocol");
    assert.match(error.message, /never started the run Orvlet requested/u);
    assert.match(error.message, /run_/u, "the missing run id is named");
    return true;
  });
});

test("replayed history ahead of the requested run is discarded, not rendered", async (t) => {
  const fixture = await startFixture(t, (_i, input) => ({
    frames: sse([
      { type: "RUN_STARTED", threadId: "thr_1", runId: "replayed-run" },
      { type: "TEXT_MESSAGE_START", messageId: "old" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "old", delta: "old history" },
      { type: "TEXT_MESSAGE_END", messageId: "old" },
      { type: "RUN_FINISHED", threadId: "thr_1", runId: "replayed-run" },
      { type: "RUN_STARTED", threadId: "thr_1", runId: "run_theirs" },
      { type: "TEXT_MESSAGE_START", messageId: "their" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "their", delta: "not ours" },
      { type: "TEXT_MESSAGE_END", messageId: "their" },
      { type: "RUN_FINISHED", threadId: "thr_1", runId: "run_theirs" },
      { type: "RUN_STARTED", threadId: "thr_1", runId: input.runId },
      { type: "TEXT_MESSAGE_START", messageId: "m1" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "ours" },
      { type: "TEXT_MESSAGE_END", messageId: "m1" },
      { type: "RUN_FINISHED", threadId: "thr_1", runId: input.runId },
    ]),
  }));
  const port = new AguiExternalAgent({ binding: binding(), workspacePath: "/tmp/fictional-agui-workspace", endpoint: fixture.url });
  t.after(() => port.close());
  const handlers = recorder();
  const result = await run(port, handlers);
  assert.equal(result.stopReason, "end_turn");
  assert.equal(text(handlers.updates), "ours", "only the requested run renders");
  assert.equal(handlers.notices.length, 0, handlers.notices.join(" | "));
});

test("a wrong content type is a protocol error, an HTTP error status is named", async (t) => {
  const html = await startFixture(t, () => ({ contentType: "text/html", frames: ["<html>nope</html>"] }));
  const htmlPort = new AguiExternalAgent({ binding: binding(), workspacePath: "/tmp/fictional-agui-workspace", endpoint: html.url });
  t.after(() => htmlPort.close());
  await assert.rejects(run(htmlPort, recorder()), (error: unknown) => {
    assert.ok(error instanceof ExternalAgentError);
    assert.equal(error.code, "protocol");
    assert.match(error.message, /Content-Type text\/html/u);
    return true;
  });

  const failing = await startFixture(t, () => ({ status: 500, contentType: "text/plain", frames: ["boom"] }));
  const failPort = new AguiExternalAgent({ binding: binding(), workspacePath: "/tmp/fictional-agui-workspace", endpoint: failing.url });
  t.after(() => failPort.close());
  await assert.rejects(run(failPort, recorder()), (error: unknown) => {
    assert.ok(error instanceof ExternalAgentError);
    assert.equal(error.code, "agent_error");
    assert.match(error.message, /HTTP 500/u);
    return true;
  });
});

test("an unauthorized endpoint is refused as auth_required, a redirect is refused as protocol", async (t) => {
  const denied = await startFixture(t, () => ({ status: 401, contentType: "text/plain", frames: ["no"] }));
  const deniedPort = new AguiExternalAgent({ binding: binding(), workspacePath: "/tmp/fictional-agui-workspace", endpoint: denied.url });
  t.after(() => deniedPort.close());
  await assert.rejects(run(deniedPort, recorder()), (error: unknown) => {
    assert.ok(error instanceof ExternalAgentError);
    assert.equal(error.code, "auth_required");
    assert.match(error.message, /HTTP 401/u);
    assert.match(error.message, /does not sign in/u);
    return true;
  });

  const redirecting = await startFixture(t, () => ({
    status: 302,
    contentType: "text/plain",
    headers: { location: "http://elsewhere.example/" },
    frames: [],
  }));
  const redirectPort = new AguiExternalAgent({ binding: binding(), workspacePath: "/tmp/fictional-agui-workspace", endpoint: redirecting.url });
  t.after(() => redirectPort.close());
  await assert.rejects(run(redirectPort, recorder()), (error: unknown) => {
    assert.ok(error instanceof ExternalAgentError);
    assert.equal(error.code, "protocol");
    assert.match(error.message, /redirected the run/u);
    return true;
  });
});

test("an unreachable endpoint reports that it could not be reached", async (t) => {
  // Bind and immediately close a port to get a loopback address nothing listens on.
  const probe = await startFixture(t, () => ({ frames: [] }));
  const url = probe.url;
  await probe.close();
  const port = new AguiExternalAgent({ binding: binding(), workspacePath: "/tmp/fictional-agui-workspace", endpoint: url });
  t.after(() => port.close());
  await assert.rejects(run(port, recorder()), (error: unknown) => {
    assert.ok(error instanceof ExternalAgentError);
    assert.equal(error.code, "agent_error");
    assert.match(error.message, /Could not reach the AG-UI agent at/u);
    return true;
  });
});

test("Stop during a stream ends the turn as cancelled", async (t) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ type: "RUN_STARTED", threadId: "thr_1", runId: "run_1" })}\n\n`);
    // Then nothing: the stream stays open until the test aborts.
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port: loopbackPort } = server.address() as AddressInfo;

  const controller = new AbortController();
  const port = new AguiExternalAgent({
    binding: binding(),
    workspacePath: "/tmp/fictional-agui-workspace",
    endpoint: `http://127.0.0.1:${loopbackPort}/agui`,
  });
  t.after(() => port.close());
  const handlers = recorder();
  const running = run(port, handlers, controller.signal);
  // Give the request time to open, then Stop.
  await new Promise((resolve) => setTimeout(resolve, 150));
  controller.abort();
  const result = await running;
  assert.equal(result.stopReason, "cancelled");
});

test("the loopback rule refuses a non-loopback endpoint before any request is made", async (t) => {
  let hits = 0;
  const fixture = await startFixture(t, () => {
    hits += 1;
    return { frames: [] };
  });
  assert.throws(
    () =>
      new AguiExternalAgent({
        binding: binding(),
        workspacePath: "/tmp/fictional-agui-workspace",
        endpoint: "http://agent.example.com/agui",
      }),
    (error: unknown) => {
      assert.ok(error instanceof ExternalAgentError);
      assert.match(error.message, /not a loopback address/u);
      assert.match(error.message, /on this computer/u);
      return true;
    },
  );
  assert.throws(
    () => new AguiExternalAgent({ binding: binding(), workspacePath: "/tmp", endpoint: "file:///tmp/agent.sock" }),
    /scheme/u,
  );
  assert.throws(
    () => new AguiExternalAgent({ binding: binding(), workspacePath: "/tmp", endpoint: "http://user:pass@127.0.0.1:8123" }),
    /user name or password/u,
  );
  assert.equal(hits, 0, "no request is ever made to a refused endpoint");

  // A loopback endpoint is accepted (the fixture used everywhere else proves requests flow).
  const ok = new AguiExternalAgent({ binding: binding(), workspacePath: "/tmp", endpoint: fixture.url });
  t.after(() => ok.close());
  assert.equal(ok.title, "Graph Agent");
});

test("a worktree is refused for an endpoint agent with a clear message", async (t) => {
  const fixture = await startFixture(t, () => ({ frames: [] }));
  const port = new AguiExternalAgent({
    binding: binding({ useWorktree: true }),
    workspacePath: "/tmp/fictional-agui-workspace",
    endpoint: fixture.url,
  });
  t.after(() => port.close());
  await assert.rejects(port.prepareWorkingDirectory(new AbortController().signal), (error: unknown) => {
    assert.ok(error instanceof ExternalAgentError);
    assert.equal(error.code, "worktree");
    assert.match(error.message, /runs in its own directory/u);
    return true;
  });
});
