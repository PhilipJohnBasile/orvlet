// Row 3103 adapter & runtime timeline tests (specs/external-agents.md, "Provider-reported child tasks (row 3103)"):
// ACP (task tool kinds, native child sessions, batches, nested steps, malformed), Claude stream-json
// (`Agent`/`Task` + `parent_tool_use_id`), Codex app-server (`collabAgentToolCall` single & batch),
// and `ExternalAgentTimeline` stale fencing + incomplete settlement without guessing.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  SessionEventType,
  createMessageId,
  createSessionId,
  createTurnId,
  type ExternalAgentTurnHandlers,
  type ExternalAgentUpdate,
  type SessionEvent,
} from "@orvlet/contracts";
import {
  EXTERNAL_AGENT_CHILD_TOOL_NAME,
  parseExternalAgentChildRecord,
} from "@orvlet/shared/external-agent-children";
import { AcpAgentConnection } from "../src/external-agent/acp-connection.ts";
import { claudeStreamDriver } from "../src/external-agent/claude-stream-driver.ts";
import { codexAppServerDriver } from "../src/external-agent/codex-app-server-driver.ts";
import { NativeExternalAgent } from "../src/external-agent/native-agent.ts";
import { ExternalAgentTimeline } from "../../core/src/runtime/methods/external-agent-timeline.ts";

const FAKE_SUBAGENT_ACP = fileURLToPath(new URL("./fixtures/fake-subagent-acp.mjs", import.meta.url));

function recorder(): {
  updates: ExternalAgentUpdate[];
  permissions: string[];
  handlers: ExternalAgentTurnHandlers;
} {
  const updates: ExternalAgentUpdate[] = [];
  const permissions: string[] = [];
  return {
    updates,
    permissions,
    handlers: {
      onUpdate: (u) => updates.push(u),
      onNotice: () => undefined,
      requestPermission: async (req) => {
        permissions.push(req.toolCall.title);
        return "allow_once";
      },
    },
  };
}

async function makeTempDir(t: test.TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3103-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("ACP stdio maps task tool kinds, native child sessions, batches, nested steps, and ignores malformed child updates", async (t) => {
  const dir = await makeTempDir(t);
  const connection = await AcpAgentConnection.start({
    agentId: "fake-subagent-acp",
    title: "Fake Subagent ACP",
    command: process.execPath,
    args: [FAKE_SUBAGENT_ACP],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", HOME: dir },
    installHint: "Synthetic test fixture.",
    clientVersion: "test",
  });
  t.after(() => connection.close());

  const sessionId = await connection.newSession(dir);
  const completeRun = recorder();
  const res = await connection.prompt({
    sessionId,
    prompt: [{ type: "text", text: "delegate-complete" }],
    handlers: completeRun.handlers,
    signal: new AbortController().signal,
  });
  assert.equal(res.stopReason, "end_turn");

  const parentToolCalls = completeRun.updates.filter((u) => u.type === "tool_call");
  assert.equal(parentToolCalls.length, 1);
  assert.equal(parentToolCalls[0]?.type === "tool_call" && parentToolCalls[0].toolCall.id, "parent_read_1");

  const childUpdates = completeRun.updates.filter((u) => u.type === "child").map((u) => u.child);
  const byId = new Map(childUpdates.map((c) => [c.id, c]));

  assert.equal(byId.has("foreign-child"), false, "stale remote session is fenced at selected driver");
  const research = byId.get("sub_research");
  assert.ok(research);
  assert.equal(research.sourceKind, "task_tool");
  assert.equal(research.role, "Codebase Researcher");
  assert.equal(research.prompt, "Find auth boundaries and verify session token checks.");
  assert.equal(research.status, "completed");
  assert.equal(research.result, "Auth boundaries verified in src/auth.ts.");
  assert.deepEqual(research.steps.map((s) => s.title), ["Read src/auth.ts", "Grep sessionStore"]);

  const nativeChild = byId.get("sub_native");
  assert.ok(nativeChild);
  assert.equal(nativeChild.sourceKind, "native_child_session");
  assert.equal(nativeChild.nativeSessionId, "native-sess-42");
  assert.equal(nativeChild.role, "Migration Verifier");
  assert.equal(nativeChild.result, "All migration invariants hold.");
  assert.equal(nativeChild.steps.length, 2);

  const batchA = byId.get("batch_child_a");
  const batchB = byId.get("batch_child_b");
  assert.ok(batchA && batchB);
  assert.equal(batchA.sourceKind, "batch");
  assert.equal(batchA.batchId, "batch_1");
  assert.equal(batchA.batchSize, 2);
  assert.equal(batchA.rawChildId, "batch_child_a");
  assert.equal(batchA.result, "Zero lint issues.");
  assert.equal(batchB.rawChildId, "batch_child_b");
  assert.equal(batchB.result, "Headings match policy.");

  const edgeRun = recorder();
  await connection.prompt({
    sessionId,
    prompt: [{ type: "text", text: "delegate-edge-cases" }],
    handlers: edgeRun.handlers,
    signal: new AbortController().signal,
  });
  const edgeChildren = edgeRun.updates.filter((u) => u.type === "child").map((u) => u.child);
  assert.equal(edgeChildren.some((c) => c.role === "Missing ID Child"), false);
  assert.equal(edgeChildren.some((c) => c.batchId === "malformed_batch"), false);
  assert.equal(edgeChildren.some((c) => c.id === "child_unfinished"), true);
  const followup = recorder();
  await connection.prompt({ sessionId, prompt: [{ type: "text", text: "Parent follow-up" }], handlers: followup.handlers, signal: new AbortController().signal });
  assert.deepEqual(followup.updates.filter((u) => u.type === "text").map((u) => u.text), ["Parent follow-up answered: Parent follow-up"]);
});

test("Claude stream-json routes Agent tool_use + parent_tool_use_id nested activity to child updates without leaking into parent text", async (t) => {
  const dir = await makeTempDir(t);
  const scriptPath = join(dir, "fake-claude-subagent.mjs");
  await writeFile(
    scriptPath,
    [
      '#!/usr/bin/env node',
      'import { createInterface } from "node:readline";',
      'const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");',
      'const sessionId = process.argv[process.argv.indexOf("--session-id") + 1] ?? "claude-sess-1";',
      'const pending = new Map();',
      'let turns = 0;',
      'createInterface({ input: process.stdin }).on("line", async (line) => {',
      '  const m = JSON.parse(line);',
      '  if (m.type === "control_request" && m.request.subtype === "initialize") {',
      '    return send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { commands: [], models: [] } } });',
      '  }',
      '  if (m.type === "control_response") { pending.get(m.response.request_id)?.(m.response.response); return; }',
      '  if (m.type === "user") {',
      '    if (++turns > 1) {',
      '      send({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_sub_1", name: "Agent", input: { prompt: "late duplicate launch" } }] } });',

      '      send({ type: "assistant", parent_tool_use_id: "toolu_sub_1", message: { role: "assistant", content: [{ type: "tool_use", id: "late-step", name: "Read", input: { file_path: "/old" } }] } });',
      '      send({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_sub_1", content: "late old result" }] } });',
      '      send({ type: "assistant", parent_tool_use_id: "unknown-old", message: { role: "assistant", content: [{ type: "text", text: "unknown old" }] } });',
      '      send({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_sub_2", name: "Agent", input: { prompt: "Current prompt child" } }] } });',
      '      send({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_sub_2", content: "Current result" }] } });',
      '      send({ type: "result", subtype: "success", is_error: false, result: "Second turn.", session_id: sessionId });',
      '      return;',
      '    }',

      '    send({ type: "system", subtype: "init", session_id: sessionId });',
      '    send({ type: "assistant", message: { id: "p1", role: "assistant", content: [{ type: "tool_use", id: "toolu_sub_1", name: "Agent", input: { subagent_type: "Explore", description: "Inspect auth", prompt: "Inspect src/auth.ts" } }] } });',
      '    send({ type: "stream_event", parent_tool_use_id: "toolu_sub_1", event: { type: "content_block_delta", delta: { type: "text_delta", text: "SUBAGENT_INTERNAL_DELTA" } } });',
      '    send({ type: "assistant", parent_tool_use_id: "toolu_sub_1", message: { id: "c1", role: "assistant", content: [{ type: "text", text: "Child intermediate reasoning note" }, { type: "tool_use", id: "c_read_1", name: "Read", input: { file_path: "/repo/src/auth.ts" } }] } });',
      '    send({ type: "control_request", request_id: "perm_sub_1", request: { subtype: "can_use_tool", tool_name: "Bash", tool_use_id: "c_bash_1", input: { command: "ls" } } });',
      '    await new Promise((resolve) => pending.set("perm_sub_1", resolve));',
      '    send({ type: "user", parent_tool_use_id: "toolu_sub_1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c_read_1", content: "ok", is_error: false }] } });',
      '    send({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_sub_1", content: "Auth module uses JWT.", is_error: false }] } });',
      '    send({ type: "stream_event", event: { type: "message_start", message: { id: "p2" } } });',
      '    send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Parent summary." } } });',
      '    send({ type: "assistant", message: { id: "p2", role: "assistant", content: [{ type: "text", text: "Parent summary." }] } });',
      '    send({ type: "result", subtype: "success", is_error: false, result: "Parent summary.", session_id: sessionId });',
      '  }',
      '});',
    ].join("\n"),
  );

  const agent = new NativeExternalAgent({
    binding: { version: 1, agentId: "claude-code", title: "Claude Code", useWorktree: false },
    workspacePath: dir,
    driver: claudeStreamDriver,
    resolveLaunch: async () => ({
      command: process.execPath,
      args: [scriptPath],
      env: { PATH: process.env.PATH ?? "", HOME: dir },
      installHint: "Synthetic Claude fixture.",
    }),
    directoryExists: async () => true,
    clientVersion: "test",
  });
  t.after(() => agent.close());

  const run = recorder();
  const res = await agent.runTurn({
    prompt: [{ type: "text", text: "audit auth" }],
    cwd: dir,
    signal: new AbortController().signal,
    handlers: run.handlers,
  });
  assert.equal(res.stopReason, "end_turn");

  const parentText = run.updates
    .filter((u): u is { type: "text"; text: string } => u.type === "text")
    .map((u) => u.text)
    .join("");
  assert.equal(parentText, "Parent summary.");
  assert.doesNotMatch(parentText, /SUBAGENT_INTERNAL_DELTA|Child intermediate/u);
  assert.equal(run.permissions.length, 1);

  const finalChild = run.updates.filter((u) => u.type === "child").at(-1)?.child;
  assert.ok(finalChild);
  assert.equal(finalChild.rawChildId, "toolu_sub_1");
  assert.equal(finalChild.role, "Explore");
  assert.equal(finalChild.prompt, "Inspect src/auth.ts");
  assert.equal(finalChild.status, "completed");
  assert.equal(finalChild.result, "Auth module uses JWT.");
  assert.ok(finalChild.steps.some((s) => s.title.includes("src/auth.ts")));
  const second = recorder();
  await agent.runTurn({ prompt: [{ type: "text", text: "next prompt" }], cwd: dir,
    signal: new AbortController().signal, handlers: second.handlers });
  assert.equal(second.updates.some(update => update.type === "tool_call" && update.toolCall.id === "toolu_sub_1"), false,
    "a rejected old child launch cannot fall through to ordinary tool mapping");
  const secondChildren = second.updates.filter(update => update.type === "child");
  assert.ok(secondChildren.length > 0);
  assert.ok(secondChildren.every(update => update.child.rawChildId === "toolu_sub_2"),
    "prior-prompt and unknown child updates cannot enter the new timeline");
  assert.equal(secondChildren.at(-1)!.child.status, "completed");

});

test("Codex app-server maps single and multi-thread collabAgentToolCall items to native child and batch updates", async (t) => {
  const dir = await makeTempDir(t);
  const scriptPath = join(dir, "fake-codex-subagent.mjs");
  await writeFile(
    scriptPath,
    [
      '#!/usr/bin/env node',
      'import { createInterface } from "node:readline";',
      'const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");',
      'createInterface({ input: process.stdin }).on("line", (line) => {',
      '  const { id, method, params } = JSON.parse(line);',
      '  if (method === "initialize") return send({ id, result: { userAgent: "fake" } });',
      '  if (method === "initialized") return;',
      '  if (method === "model/list") return send({ id, result: { data: [] } });',
      '  if (method === "thread/start") return send({ id, result: { thread: { id: "thr-parent" } } });',
      '  if (method === "turn/start") {',
      '    const threadId = params.threadId; const turnId = "turn-1";',
      '    send({ id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });',
      '    const note = (m, p) => send({ method: m, params: { threadId, turnId, ...p } });',
      '    note("item/started", { item: { id: "collab-batch-1", type: "collabAgentToolCall", tool: "spawn_agents", status: "inProgress", receiverThreadIds: ["thr-child-1", "thr-child-2"], agentsStates: { "thr-child-1": { status: "running", role: "Module A Checker", prompt: "Check module A" }, "thr-child-2": { status: "running", role: "Module B Checker", prompt: "Check module B" } } } });',
      '    note("item/completed", { item: { id: "collab-batch-1", type: "collabAgentToolCall", tool: "spawn_agents", status: "completed", receiverThreadIds: ["thr-child-1", "thr-child-2"], agentsStates: { "thr-child-1": { status: "completed", role: "Module A Checker", prompt: "Check module A", steps: [{ title: "Read a.ts", status: "completed" }], message: "Module A clean." }, "thr-child-2": { status: "shutdown", role: "Module B Checker", prompt: "Check module B" } } } });',
      '    note("item/agentMessage/delta", { itemId: "m1", delta: "Codex parent done." });',
      '    return send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });',
      '  }',
      '});',
    ].join("\n"),
  );

  const agent = new NativeExternalAgent({
    binding: { version: 1, agentId: "codex", title: "Codex", useWorktree: false },
    workspacePath: dir,
    driver: codexAppServerDriver,
    resolveLaunch: async () => ({
      command: process.execPath,
      args: [scriptPath],
      env: { PATH: process.env.PATH ?? "", HOME: dir },
      installHint: "Synthetic Codex fixture.",
    }),
    directoryExists: async () => true,
    clientVersion: "test",
  });
  t.after(() => agent.close());

  const run = recorder();
  await agent.runTurn({
    prompt: [{ type: "text", text: "delegate" }],
    cwd: dir,
    signal: new AbortController().signal,
    handlers: run.handlers,
  });

  const byId = new Map(run.updates.filter((u) => u.type === "child").map((u) => [u.child.id, u.child]));
  const c1 = byId.get("thr-child-1");
  const c2 = byId.get("thr-child-2");
  assert.ok(c1 && c2);
  assert.equal(c1.sourceKind, "batch");
  assert.equal(c1.nativeSessionId, "thr-child-1");
  assert.equal(c1.role, "Module A Checker");
  assert.equal(c1.status, "completed");
  assert.equal(c1.result, "Module A clean.");
  assert.equal(c2.nativeSessionId, "thr-child-2");
  assert.equal(c2.status, "incomplete");
  assert.equal(c2.result, undefined);
});

test("ExternalAgentTimeline fences stale updates after settlement and labels incomplete children without guessing", async () => {
  const persistedParts = new Map<string, Record<string, unknown>>();
  const emittedEvents: SessionEvent[] = [];
  let seq = 0;
  const sessionId = createSessionId();

  const fakeRuntime = {
    sessionId,
    createEvent(type: SessionEventType, payload: unknown) {
      seq += 1;
      return { id: `evt_${seq}`, sessionId, type, timestamp: new Date(), traceId: "trace-1", sequenceNumber: seq, payload } as unknown as SessionEvent;
    },
    async appendEvent(event: SessionEvent) {
      emittedEvents.push(event);
    },
    async persistAssistantMessage() {},
    async persistPart(part: { id: string } & Record<string, unknown>) {
      persistedParts.set(part.id, part);
    },
    permissionBroker: undefined,
    elicitationHandler: undefined,
  };

  const timeline = new ExternalAgentTimeline(fakeRuntime as never, {
    turnId: createTurnId(),
    traceContext: { traceId: "trace-1", spanId: "span-1" } as never,
    userMessageId: createMessageId(),
    ai: { runner: "external", id: "fake-acp", integration: "acp", title: "Fake ACP", location: "agent", modelId: "agent-model-1" },
    agentTitle: "Fake ACP",
    events: [],
  });

  timeline.onUpdate({
    type: "child",
    child: {
      id: "c_settled",
      rawChildId: "c_settled",
      sourceKind: "task_tool",
      role: "Reviewer",
      prompt: "Review diff",
      status: "completed",
      steps: [{ id: "s1", title: "Checked diff", status: "completed" }],
      result: "Approved v1.",
    },
  });
  timeline.onUpdate({
    type: "child",
    child: {
      id: "c_settled",
      rawChildId: "c_settled",
      sourceKind: "task_tool",
      role: "Reviewer",
      status: "in_progress",
      steps: [{ id: "s2", title: "Stale step", status: "running" }],
      result: "Overwritten by stale!",
    },
  });

  timeline.onUpdate({
    type: "child",
    child: {
      id: "c_open",
      rawChildId: "c_open",
      sourceKind: "native_child_session",
      nativeSessionId: "child-sess-9",
      role: "Explorer",
      prompt: "Find symbols",
      status: "in_progress",
      steps: [{ id: "s1", title: "Read index.ts", status: "running" }],
    },
  });
  timeline.onUpdate({ type: "text", text: "Parent final answer." });
  await timeline.finish("success");
  timeline.onUpdate({ type: "child", child: { id: "late-new", rawChildId: "late-new", sourceKind: "task_tool", status: "completed", steps: [], result: "Late" } });
  await timeline.drain();


  const toolParts = [...persistedParts.values()].filter((p) => p.type === "tool");
  assert.equal(toolParts.length, 2);
  for (const part of toolParts) assert.equal(part.tool, EXTERNAL_AGENT_CHILD_TOOL_NAME);
  assert.equal(emittedEvents.some((e) => e.type === SessionEventType.SubagentSpawned), false);

  const records = toolParts.map((p) => parseExternalAgentChildRecord((p.state as { input: unknown }).input));
  const settled = records.find((r) => r?.rawChildId === "c_settled");
  const open = records.find((r) => r?.rawChildId === "c_open");
  assert.ok(settled && open);
  assert.equal(settled.status, "completed");
  assert.equal(settled.result, "Approved v1.");
  assert.equal(settled.steps.length, 1);
  assert.equal(settled.provenance.agentId, "fake-acp");
  assert.equal(settled.provenance.model, "agent-model-1");

  assert.equal(open.status, "incomplete");
  assert.equal(open.result, undefined);
  assert.match(open.incompleteReason ?? "", /did not report a final result before the turn ended/u);
  assert.equal(open.nativeSessionId, "child-sess-9");
});
