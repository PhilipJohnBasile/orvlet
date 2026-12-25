// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Run with: pnpm exec tsx --test sdk/node/test/host-hooks-tasks-rows1758-1778-1828.test.ts
// specs/sdk-host-control.md: the SDK side of in-process hooks (row 1758), the task tree (row 1778)
// and deferred tool decisions (row 1828). A tiny fake `orvlet acp` stands in for the agent and asks
// the SDK for hook answers the way the real agent does.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
  hookAnswer,
  OrvletAcpClient,
  OrvletAcpError,
  taskForest,
  type OrvletHookRunEvent,
  type TaskEvent,
  type TaskSnapshot,
} from "../src/index.ts";

const FAKE_AGENT = `
const fs = require("node:fs");
const readline = require("node:readline");
const log = process.env.FAKE_AGENT_LOG;
const write = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
let hooks = [];
let nextHookRequest = 500;
const waiting = new Map();
let cancelled = [];
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const message = JSON.parse(line);
  if (message.method === undefined && message.id !== undefined) { waiting.get(message.id)?.(message); waiting.delete(message.id); return; }
  if (message.method === "$/cancel_request") { cancelled.push(message.params.requestId); fs.appendFileSync(log, JSON.stringify({ method: "$/cancel_request", params: message.params }) + "\\n"); return; }
  if (message.id === undefined) return;
  fs.appendFileSync(log, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
  const ok = (result) => write({ jsonrpc: "2.0", id: message.id, result });
  const fail = (code, text, data) => write({ jsonrpc: "2.0", id: message.id, error: { code, message: text, data } });
  const p = message.params || {};
  const invoke = (hook, input) => new Promise((resolve) => {
    const id = nextHookRequest++;
    waiting.set(id, resolve);
    write({ jsonrpc: "2.0", id, method: "_orvlet/hook/invoke", params: { sessionId: "sess_1", hookId: hook.id, event: hook.event, input } });
  });
  switch (message.method) {
    case "initialize": return ok({ protocolVersion: 1, agentCapabilities: {}, authMethods: [], agentInfo: { name: "orvlet", version: "1.0.0" } });
    case "session/new":
      hooks = (p._meta && p._meta.orvlet && p._meta.orvlet.hooks) || [];
      return ok({ sessionId: "sess_1", modes: { currentModeId: "build" } });
    case "session/prompt": {
      const text = p.prompt[0].text;
      if (text === "task events") {
        const node = { taskId: "agent_1", depth: 1, kind: "subagent", subagentType: "Explore", runId: "msg_1", background: false, housekeeping: false, status: "running", title: "Look", childSessionId: "sess_c1" };
        const child = { taskId: "agent_2", parentTaskId: "agent_1", depth: 2, kind: "subagent", subagentType: "general-purpose", runId: "msg_1", background: true, housekeeping: false, status: "running", title: "Inner", childSessionId: "sess_c2" };
        write({ jsonrpc: "2.0", method: "_orvlet/tasks/snapshot", params: { sessionId: "sess_1", revision: 1, tasks: [node] } });
        write({ jsonrpc: "2.0", method: "_orvlet/tasks/event", params: { sessionId: "sess_1", event: "started", task: node } });
        write({ jsonrpc: "2.0", method: "_orvlet/tasks/snapshot", params: { sessionId: "sess_1", revision: 2, tasks: [node, child] } });
        write({ jsonrpc: "2.0", method: "_orvlet/tasks/text", params: { sessionId: "sess_1", taskId: "agent_2", childSessionId: "sess_c2", text: "inner text" } });
        write({ jsonrpc: "2.0", method: "_orvlet/hook/event", params: { sessionId: "sess_1", state: "started", hookEvent: "PreToolUse", hookRunId: "r1", hookSource: "sdk.h1" } });
        return ok({ stopReason: "end_turn" });
      }
      const results = [];
      for (const hook of hooks) {
        const answer = await invoke(hook, { toolName: "Read", toolInput: { file_path: "/a" }, hookEventName: hook.event });
        results.push({ hook: hook.id, answer: answer.result || null, error: answer.error || null });
      }
      fs.appendFileSync(log, JSON.stringify({ method: "hook-results", results }) + "\\n");
      return ok({ stopReason: "end_turn" });
    }
    case "_orvlet/session/tasks": return ok({ tasks: [] });
    case "_orvlet/session/deferred": return ok({ calls: [{ toolCallId: "call_1", toolName: "Write", input: { file_path: "/a" }, deferredAt: 1, status: "pending" }] });
    case "_orvlet/session/decide_deferred": return ok({ call: { toolCallId: p.toolCallId, toolName: "Write", input: {}, deferredAt: 1, status: p.decision === "allow" ? "allowed" : "denied", message: p.message } });
    default: return fail(-32601, "Method not found: " + message.method);
  }
});
`;

let dir: string;
let agentScript: string;
let logFile: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "orvlet-sdk-hooks-"));
  agentScript = join(dir, "fake-agent.cjs");
  logFile = join(dir, "requests.log");
  await writeFile(agentScript, FAKE_AGENT);
  await writeFile(logFile, "");
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const start = () => OrvletAcpClient.start({ command: [process.execPath, agentScript], env: { ...process.env, FAKE_AGENT_LOG: logFile }, cwd: dir });
const log = async () => (await readFile(logFile, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { method: string; params?: any; results?: any[] });

test("row 1758: hooks are declared to the agent, run in this process and their answers go back", async () => {
  const client = await start();
  try {
    const seen: string[] = [];
    const { sessionId } = await client.newSession({
      cwd: dir,
      hooks: {
        PreToolUse: [
          { matcher: "Read|Write", timeoutMs: 5_000, failClosed: true, callback: (input, context) => { seen.push(`${input.hookEventName}:${input.toolName}:${input.sessionId}:${context.hookId}`); return hookAnswer.deny("no reads"); } },
          { callback: async () => hookAnswer.rewriteInput({ file_path: "/b" }) },
        ],
        PostToolUse: [{ callback: () => hookAnswer.replaceToolOutput("[redacted]") }],
        Stop: [{ callback: () => undefined }],
      },
    });
    const declared = (await log()).find((entry) => entry.method === "session/new")!.params._meta.orvlet.hooks as any[];
    assert.deepEqual(declared.map((hook) => [hook.event, hook.matcher, hook.timeoutMs, hook.failClosed]), [
      ["PreToolUse", "Read|Write", 5000, true],
      ["PreToolUse", undefined, undefined, undefined],
      ["PostToolUse", undefined, undefined, undefined],
      ["Stop", undefined, undefined, undefined],
    ]);
    assert.ok(new Set(declared.map((hook) => hook.id)).size === 4, "ids are unique");
    await client.prompt(sessionId, "run hooks");
    const results = (await log()).find((entry) => entry.method === "hook-results")!.results!;
    assert.deepEqual(results[0].answer.output, { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no reads" } });
    assert.deepEqual(results[1].answer.output, { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { file_path: "/b" } } });
    assert.deepEqual(results[2].answer.output, { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: "[redacted]" } });
    assert.equal(results[3].answer.output, null, "a hook that answers nothing lets things go on");
    assert.match(seen[0]!, /^PreToolUse:Read:sess_1:h\d+$/u);
  } finally {
    await client.close();
  }
});

test("row 1758: a callback that throws is reported to the agent as a failed hook", async () => {
  const client = await start();
  try {
    const { sessionId } = await client.newSession({ cwd: dir, hooks: { PreToolUse: [{ callback: () => { throw new Error("callback exploded"); } }] } });
    await client.prompt(sessionId, "run hooks");
    const result = (await log()).filter((entry) => entry.method === "hook-results").at(-1)!.results![0];
    assert.equal(result.error.message, "callback exploded");
  } finally {
    await client.close();
  }
});

test("row 1758: hook run events reach the host, and bad registrations are refused before anything is sent", async () => {
  const client = await start();
  try {
    const events: OrvletHookRunEvent[] = [];
    const { sessionId } = await client.newSession({ cwd: dir, onHookEvent: (event) => events.push(event) });
    assert.equal((await log()).filter((entry) => entry.method === "session/new").at(-1)!.params._meta.orvlet.hookEvents, true);
    await client.prompt(sessionId, "task events");
    assert.deepEqual(events.map((event) => [event.state, event.hookEvent, event.hookSource]), [["started", "PreToolUse", "sdk.h1"]]);
    await assert.rejects(client.newSession({ cwd: dir, hooks: { NotAnEvent: [{ callback: () => undefined }] } as never }), (error: unknown) => error instanceof OrvletAcpError && error.code === -32602);
    await assert.rejects(client.newSession({ cwd: dir, hooks: { Stop: [{ callback: "nope" as never }] } }), (error: unknown) => error instanceof OrvletAcpError && error.code === -32602);
    await assert.rejects(client.newSession({ cwd: dir, hooks: { Stop: [{ timeoutMs: 5, callback: () => undefined }] } }), (error: unknown) => error instanceof OrvletAcpError && error.code === -32602);
  } finally {
    await client.close();
  }
});

test("row 1778: task snapshots, events and text reach the host; taskForest nests by parent", async () => {
  const client = await start();
  try {
    const snapshots: TaskSnapshot[] = [];
    const events: TaskEvent[] = [];
    const texts: string[] = [];
    const { sessionId } = await client.newSession({
      cwd: dir,
      taskEvents: { progressIntervalMs: 2000, subagentText: true, onSnapshot: (s) => snapshots.push(s), onEvent: (e) => events.push(e), onText: (c) => texts.push(`${c.taskId}:${c.text}`) },
    });
    assert.deepEqual((await log()).filter((entry) => entry.method === "session/new").at(-1)!.params._meta.orvlet.taskEvents, { progressIntervalMs: 2000, subagentText: true });
    await client.prompt(sessionId, "task events");
    assert.deepEqual(snapshots.map((snapshot) => [snapshot.revision, snapshot.tasks.length]), [[1, 1], [2, 2]]);
    assert.deepEqual(events.map((event) => [event.event, event.task.taskId]), [["started", "agent_1"]]);
    assert.deepEqual(texts, ["agent_2:inner text"]);
    const forest = taskForest(snapshots.at(-1)!.tasks);
    assert.equal(forest.length, 1);
    assert.equal(forest[0]!.children[0]!.taskId, "agent_2");
    assert.equal(forest[0]!.children[0]!.background, true);
    assert.deepEqual(await client.taskTree(sessionId), []);
  } finally {
    await client.close();
  }
});

test("row 1828: deferred calls are listed and decided; resumeDeferred is sent with the prompt", async () => {
  const client = await start();
  try {
    const { sessionId } = await client.newSession({ cwd: dir, deferToolDecisions: true });
    assert.equal((await log()).filter((entry) => entry.method === "session/new").at(-1)!.params._meta.orvlet.deferToolDecisions, true);
    const calls = await client.deferredToolCalls(sessionId);
    assert.deepEqual(calls.map((call) => [call.toolCallId, call.status]), [["call_1", "pending"]]);
    const decided = await client.decideDeferredToolCall(sessionId, "call_1", { decision: "deny", message: "No." });
    assert.deepEqual([decided.status, decided.message], ["denied", "No."]);
    assert.deepEqual((await log()).filter((entry) => entry.method === "_orvlet/session/decide_deferred").at(-1)!.params, { sessionId, toolCallId: "call_1", decision: "deny", message: "No." });
    await client.prompt(sessionId, "task events", undefined, { resumeDeferred: true });
    assert.equal((await log()).filter((entry) => entry.method === "session/prompt").at(-1)!.params._meta.orvlet.resumeDeferred, true);
  } finally {
    await client.close();
  }
});
