// Host routing tests for independent task messages; persistent inbox behavior remains a separate gate.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createCrossSessionMessageHost,
  type CrossSessionMessageTaskPort,
} from "../src/session/crossSessionMessageHost.js";
import type {
  CrossSessionPendingMessage,
  CrossSessionTaskCandidate,
  CrossSessionWorkspaceRef,
} from "../src/session/crossSessionMessagePolicy.js";

const LOCAL: CrossSessionWorkspaceRef = { workspacePath: "/workspace/orvlet" };
const REMOTE: CrossSessionWorkspaceRef = {
  workspacePath: "/workspace/orvlet",
  workspaceIdentity: "remote:ssh:builder:/workspace/orvlet",
};

function setup(candidates: CrossSessionTaskCandidate[]) {
  const calls: Array<{ name: string; input: unknown }> = [];
  const pending: CrossSessionPendingMessage[] = [];
  const tasks: CrossSessionMessageTaskPort = {
    async listTasks() {
      return candidates;
    },
    async setInboundPolicy(input) {
      calls.push({ name: "setInboundPolicy", input });
    },
    async deliver(input) {
      calls.push({ name: "deliver", input });
      return "accepted";
    },
    async listPending(input) {
      calls.push({ name: "listPending", input });
      return pending;
    },
    async resolvePending(input) {
      calls.push({ name: "resolvePending", input });
      return "accepted";
    },
    async waitUntilIdle(input) {
      calls.push({ name: "waitUntilIdle", input });
      return "idle";
    },
  };
  return { host: createCrossSessionMessageHost({ tasks }), calls, pending, tasks };
}

test("independent sibling message rechecks current workspace and forwards the exact request", async () => {
  const { host, calls } = setup([
    { ...LOCAL, taskId: "current", title: "Current", archived: false },
    { ...LOCAL, taskId: "sibling", title: "Sibling", archived: false },
  ]);
  const result = await host.handle({
    workspace: LOCAL,
    sessionId: "current",
    operation: { kind: "message_task", taskId: "sibling", messageId: "tool-call-1", message: "Please review the parser." },
  });
  assert.equal(result.ok, true);
  assert.match(result.message, /accepted into task sibling/u);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.name, "deliver");
  const delivered = calls[0]?.input as Record<string, unknown>;
  assert.equal(typeof delivered.createdAt, "number");
  assert.deepEqual(
    Object.fromEntries(Object.entries(delivered).filter(([key]) => key !== "createdAt")),
    {
      fromTaskId: "current",
      fromTaskTitle: "Current",
      toTaskId: "sibling",
      ...LOCAL,
      messageId: "tool-call-1",
      content: "Please review the parser.",
    },
  );
});

test("same-path remote, archived, missing and self targets fail closed without delivery", async () => {
  const { host, calls } = setup([
    { ...LOCAL, taskId: "current", archived: false },
    { ...LOCAL, taskId: "archived", archived: true },
    { ...REMOTE, taskId: "remote", archived: false },
  ]);
  for (const taskId of ["current", "archived", "remote", "removed"]) {
    const result = await host.handle({
      workspace: LOCAL,
      sessionId: "current",
      operation: { kind: "message_task", taskId, messageId: `id-${taskId}`, message: "Check this." },
    });
    assert.deepEqual(result, {
      ok: false,
      code: "not_found",
      message: `No live task ${taskId} is available in this workspace.`,
    });
  }
  assert.deepEqual(calls, []);
});

test("inbound policy and held-message resolution stay scoped to the receiving task", async () => {
  const { host, calls } = setup([{ ...LOCAL, taskId: "current", archived: false }]);
  const changed = await host.handle({
    workspace: LOCAL,
    sessionId: "current",
    operation: { kind: "set_inbound_message_policy", policy: "refuse" },
  });
  const settled = await host.handle({
    workspace: LOCAL,
    sessionId: "current",
    operation: {
      kind: "resolve_pending_message",
      messageId: "msg-1",
      fromTaskId: "sender",
      messagePreview: "The exact held message.",
      decision: "refuse",
    },
  });
  assert.equal(changed.ok, true);
  assert.equal(settled.ok, true);
  assert.deepEqual(calls, [
    { name: "setInboundPolicy", input: { taskId: "current", ...LOCAL, policy: "refuse" } },
    {
      name: "resolvePending",
      input: {
        taskId: "current",
        ...LOCAL,
        messageId: "msg-1",
        expectedFromTaskId: "sender",
        expectedContent: "The exact held message.",
        decision: "refuse",
      },
    },
  ]);
});

test("idle wait is bounded and stale target routing is reported as unavailable", async () => {
  const { host, calls } = setup([
    { ...LOCAL, taskId: "current", archived: false },
    { ...LOCAL, taskId: "sibling", archived: false },
  ]);
  const controller = new AbortController();
  const result = await host.handle({
    workspace: LOCAL,
    sessionId: "current",
    signal: controller.signal,
    operation: { kind: "wait_task_idle", taskId: "sibling", timeoutMs: 99_000 },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [
    { name: "waitUntilIdle", input: { taskId: "sibling", ...LOCAL, timeoutMs: 20_000, signal: controller.signal } },
  ]);

  const stale = setup([{ ...LOCAL, taskId: "current", archived: false }, { ...LOCAL, taskId: "sibling", archived: false }]);
  stale.tasks.deliver = async () => "stale_target";
  const failed = await stale.host.handle({
    workspace: LOCAL,
    sessionId: "current",
    operation: { kind: "message_task", taskId: "sibling", messageId: "tool-call-2", message: "Check this." },
  });
  assert.deepEqual(failed, {
    ok: false,
    code: "not_found",
    message: "Task sibling changed workspace or is no longer available.",
  });
});

test("abort during async lookup reaches a pre-aborted waiter and no late idle is reported", async () => {
  const { host, tasks } = setup([{ ...LOCAL, taskId: "sender", archived: false }, { ...LOCAL, taskId: "target", archived: false }]);
  const controller = new AbortController(); const reason = new Error("Cancelled during lookup");
  const list = tasks.listTasks; tasks.listTasks = async (...args) => { controller.abort(reason); return list(...args); };
  let active = 0;
  tasks.waitUntilIdle = async input => {
    assert.equal(input.signal, controller.signal); assert.equal(input.signal?.aborted, true);
    active++; try { input.signal?.throwIfAborted(); return "idle"; } finally { active--; }
  };
  await assert.rejects(host.handle({ workspace: LOCAL, sessionId: "sender", signal: controller.signal, operation: { kind: "wait_task_idle", taskId: "target" } }), error => error === reason);
  assert.equal(active, 0);
});
for (const outcome of ["idle", "timeout"] as const) test(`ordinary idle wait preserves ${outcome} outcome`, async () => {
  const { host, tasks } = setup([{ ...LOCAL, taskId: "sender", archived: false }, { ...LOCAL, taskId: "target", archived: false }]);
  tasks.waitUntilIdle = async () => outcome;
  const result = await host.handle({ workspace: LOCAL, sessionId: "sender", operation: { kind: "wait_task_idle", taskId: "target", timeoutMs: 1 } });
  assert.equal(result.ok, true); if (result.ok) assert.equal(result.taskIdle, outcome === "idle");
});


test("Host carries opaque remote lease bytes on every direct task-owner port", async () => {
  const workspace = { ...REMOTE, workspaceIdentity: "  " + REMOTE.workspaceIdentity + "  ", remoteSessionId: " A " };
  const { host, calls, tasks } = setup([{ ...REMOTE, remoteSessionId: " A ", taskId: "sibling", archived: false }]);
  const listings: unknown[] = [];
  const list = tasks.listTasks;
  tasks.listTasks = async input => { listings.push(input); return list(input); };
  for (const operation of [
    { kind: "set_inbound_message_policy", policy: "hold" },
    { kind: "list_pending_messages" },
    { kind: "resolve_pending_message", messageId: "held", fromTaskId: "sender", messagePreview: "owned marker", decision: "refuse" },
    { kind: "message_task", taskId: "sibling", messageId: "send", message: "owned marker" },
    { kind: "wait_task_idle", taskId: "sibling", timeoutMs: 1000 },
  ] as const) {
    await host.handle({ workspace, sessionId: "current", operation });
  }
  for (const value of [...listings, ...calls.map(call => call.input)]) {
    const input = value as Record<string, unknown>;
    assert.equal(input.remoteSessionId, " A ");
    assert.equal(input.workspaceIdentity, REMOTE.workspaceIdentity);
  }
  assert.equal(calls.length, 5);
});

test("Host omits whitespace-only missing lease without inventing a route", async () => {
  const { host, calls } = setup([]);
  await host.handle({ workspace: { ...REMOTE, remoteSessionId: "   " }, sessionId: "current", operation: { kind: "list_pending_messages" } });
  assert.equal(Object.hasOwn(calls[0]!.input as object, "remoteSessionId"), false);
});
