// Run with: pnpm exec tsx --test tests/remote-mcp-access.row3061.test.ts
// specs/remote-mcp-access-modes.md (row 3061): read-only by default, supervised and full only when the user
// chose them, the task-mode ceiling, scope on every target, and the orchestration tools.
import assert from "node:assert/strict";
import test from "node:test";
import { MCP_ACCESS_READ_ONLY_GRANT, capMcpTaskMode, mcpToolsForMode, type McpAccessGrant } from "../packages/shared/src/mcp-access.ts";
import { handleRemoteMcpRpc, type RemoteMcpAccessPort } from "../packages/desktop/src/main/remoteMcp/remoteMcpTools.ts";

type Call = { method: string; params: Record<string, unknown>; preApproved: boolean };

function harness(initial: McpAccessGrant) {
  let grant: McpAccessGrant | null = { ...initial, workspaces: [...initial.workspaces], launched: [...initial.launched] };
  const calls: Call[] = [];
  const status = new Map<string, string>();
  let nextTask = 1;
  const tasks = [
    { taskId: "t-in", title: "In scope", project: "A", workspace: "/ws/a", remote: false, status: "running", since: 1 },
    { taskId: "t-out", title: "Out of scope", project: "B", workspace: "/ws/b", remote: false, status: "running", since: 1 },
  ];
  const bridge = async (method: string, params: unknown, _client: unknown, _signal: AbortSignal, options?: { preApproved?: boolean }) => {
    const p = params as Record<string, unknown>;
    calls.push({ method, params: p, preApproved: options?.preApproved === true });
    switch (method) {
      case "tasks.list": return { tasks };
      case "tasks.read": return { task: { taskId: p.taskId, title: "T", status: status.get(String(p.taskId)) ?? "running", canStop: true, canReply: true, pending: null, items: [], olderItemsOmitted: false } };
      case "tasks.start": { const id = `n${nextTask++}`; tasks.push({ taskId: id, title: "n", project: "A", workspace: String(p.workspace), remote: false, status: "running", since: 1 }); return { taskId: id, workspace: p.workspace }; }
      case "tasks.send": return { taskId: p.taskId };
      case "tasks.interrupt": return { taskId: p.taskId, interrupted: true };
      case "tasks.update": return { taskId: p.taskId, ...p };
      case "automations.list": return { automations: [{ id: "a1", title: "Nightly", schedule: "0 2 * * *", enabled: true }] };
      case "automations.manage": return { automationId: p.automationId, action: p.action, done: true };
      default: throw new Error(`unexpected ${method}`);
    }
  };
  const port: RemoteMcpAccessPort = {
    get: () => grant,
    recordLaunched: async (id) => { grant?.launched.push(id); },
    batches: new Map(),
  };
  let clock = 0;
  const rpc = async (method: string, params?: unknown) => {
    const answer = await handleRemoteMcpRpc({
      message: { jsonrpc: "2.0", id: 1, method, params },
      bridge: bridge as never,
      clientName: "Test client",
      version: "0",
      signal: new AbortController().signal,
      stillLive: () => true,
      access: port,
      sleep: async (ms) => { clock += ms; },
      now: () => clock,
    });
    assert.equal(answer.kind, "response");
    return (answer as { body: { result?: any; error?: any } }).body;
  };
  const call = (name: string, args: unknown) => rpc("tools/call", { name, arguments: args });
  return { calls, call, rpc, status, setGrant: (next: McpAccessGrant | null) => { grant = next; }, get grant() { return grant; } };
}

const text = (body: { result?: any }) => String(body.result?.content?.[0]?.text ?? "");
const grantOf = (mode: McpAccessGrant["mode"], workspaces: string[] = [], launched: string[] = []): McpAccessGrant => ({ mode, workspaces, launched });

test("default grant is read only and lists only tools declared as reads", async () => {
  assert.equal(MCP_ACCESS_READ_ONLY_GRANT.mode, "read");
  const h = harness(grantOf("read", ["/ws/a"]));
  const listed = (await h.rpc("tools/list")).result.tools as Array<{ name: string; annotations: { readOnlyHint: boolean } }>;
  assert.ok(listed.length >= 5);
  assert.ok(listed.every((tool) => tool.annotations.readOnlyHint === true), "every listed tool is a read");
  assert.ok(!listed.some((tool) => ["start_task", "send_message", "interrupt_task", "update_task"].includes(tool.name)));
  for (const [name, args] of [["start_task", { workspace: "/ws/a", prompt: "x" }], ["send_message", { task_id: "t-in", text: "x" }], ["interrupt_task", { task_id: "t-in" }]] as const) {
    const answer = await h.call(name, args);
    assert.equal(answer.result.isError, true);
    assert.match(text(answer), /read-only access/);
  }
  assert.deepEqual(h.calls, [], "the bridge was never reached");
});

test("supervised: confirmed writes only, plan-only tasks, no operate tools, scope enforced", async () => {
  const h = harness(grantOf("supervised", ["/ws/a"]));
  const names = ((await h.rpc("tools/list")).result.tools as Array<{ name: string }>).map((tool) => tool.name);
  assert.ok(names.includes("start_task") && names.includes("send_message"));
  assert.ok(!names.includes("interrupt_task") && !names.includes("update_task") && !names.includes("create_batch"));
  const started = await h.call("start_task", { workspace: "/ws/a", prompt: "do it", mode: "ask" });
  const body = JSON.parse(text(started));
  assert.equal(body.mode, "plan");
  assert.equal(body.mode_lowered_from, "ask");
  const startCall = h.calls.find((entry) => entry.method === "tasks.start")!;
  assert.equal(startCall.params.mode, "plan");
  assert.equal(startCall.preApproved, false, "supervised keeps the confirmation sheet");
  assert.ok(h.grant!.launched.includes(body.task_id), "the started task joins the scope");
  const outside = await h.call("start_task", { workspace: "/ws/b", prompt: "no" });
  assert.match(text(outside), /outside what this client was given/);
  const msgOut = await h.call("send_message", { task_id: "t-out", text: "no" });
  assert.match(text(msgOut), /outside the projects and tasks/);
  assert.equal(h.calls.filter((entry) => entry.method === "tasks.send").length, 0);
  const msgIn = await h.call("send_message", { task_id: "t-in", text: "yes" });
  assert.equal(JSON.parse(text(msgIn)).sent, true);
  assert.equal(h.calls.find((entry) => entry.method === "tasks.send")!.preApproved, false);
  const operate = await h.call("interrupt_task", { task_id: "t-in" });
  assert.match(text(operate), /does not include interrupt_task/);
});

test("full: operate tools, ask ceiling, no sheet, every target checked against scope", async () => {
  const h = harness(grantOf("full", ["/ws/a"]));
  const names = ((await h.rpc("tools/list")).result.tools as Array<{ name: string }>).map((tool) => tool.name);
  for (const name of ["list_workspaces", "list_tasks", "get_task", "read_transcript", "wait_for_task", "start_task", "send_message", "interrupt_task", "update_task", "create_batch", "cancel_batch", "list_scheduled_tasks", "manage_scheduled_task"]) {
    assert.ok(names.includes(name), name);
  }
  const started = JSON.parse(text(await h.call("start_task", { workspace: "/ws/a", prompt: "go", mode: "ask" })));
  assert.equal(started.mode, "ask");
  assert.equal(h.calls.find((entry) => entry.method === "tasks.start")!.preApproved, true);
  // In scope: interrupt, update, and a launched task.
  assert.equal(JSON.parse(text(await h.call("interrupt_task", { task_id: "t-in" }))).interrupted, true);
  const updated = JSON.parse(text(await h.call("update_task", { task_id: "t-in", title: "Renamed", pinned: true })));
  assert.equal(updated.title, "Renamed");
  assert.equal(JSON.parse(text(await h.call("interrupt_task", { task_id: started.task_id }))).interrupted, true);
  // Out of scope: every tool refuses and never reaches a window.
  const before = h.calls.length;
  for (const [name, args] of [
    ["interrupt_task", { task_id: "t-out" }],
    ["update_task", { task_id: "t-out", archived: true }],
    ["send_message", { task_id: "t-out", text: "x" }],
    ["start_task", { workspace: "/ws/b", prompt: "x" }],
    ["create_batch", { workspace: "/ws/b", prompts: ["x"] }],
    ["list_scheduled_tasks", { workspace: "/ws/b" }],
    ["manage_scheduled_task", { workspace: "/ws/b", id: "a1", action: "run_now" }],
  ] as const) {
    const answer = await h.call(name, args);
    assert.equal(answer.result.isError, true, name);
    assert.match(text(answer), /outside/, name);
  }
  assert.deepEqual(h.calls.slice(before).filter((entry) => !["tasks.list"].includes(entry.method)), [], "no change reached a window");
});

test("full: batches start in scope and cancel_batch stops them; scheduled tasks list and manage", async () => {
  const h = harness(grantOf("full", ["/ws/a"]));
  const batch = JSON.parse(text(await h.call("create_batch", { workspace: "/ws/a", prompts: ["one", "two"] })));
  assert.equal(batch.tasks.length, 2);
  assert.equal((await h.call("create_batch", { workspace: "/ws/a", prompts: ["1", "2", "3", "4", "5", "6"] })).error.code, -32602, "at most 5 per batch");
  const cancelled = JSON.parse(text(await h.call("cancel_batch", { batch_id: batch.batch_id })));
  assert.deepEqual(cancelled.tasks.map((entry: { interrupted: boolean }) => entry.interrupted), [true, true]);
  assert.match(text(await h.call("cancel_batch", { batch_id: "nope" })), /no batch/);
  assert.equal(JSON.parse(text(await h.call("list_scheduled_tasks", { workspace: "/ws/a" }))).scheduled_tasks[0].id, "a1");
  const managed = JSON.parse(text(await h.call("manage_scheduled_task", { workspace: "/ws/a", id: "a1", action: "disable" })));
  assert.equal(managed.done, true);
});

test("wait_for_task times out with the task, then returns once it settles; a downgrade applies at the next call", async () => {
  const h = harness(grantOf("full", ["/ws/a"]));
  const waiting = JSON.parse(text(await h.call("wait_for_task", { task_id: "t-in", timeout_seconds: 2 })));
  assert.equal(waiting.timed_out, true);
  h.status.set("t-in", "done");
  const settled = JSON.parse(text(await h.call("wait_for_task", { task_id: "t-in", timeout_seconds: 2 })));
  assert.equal(settled.timed_out, false);
  assert.equal(settled.status, "done");
  assert.equal((await h.call("wait_for_task", { task_id: "t-in", timeout_seconds: 9999 })).error.code, -32602, "timeout is bounded");
  h.setGrant(grantOf("read"));
  assert.match(text(await h.call("interrupt_task", { task_id: "t-in" })), /read-only access/);
  h.setGrant(null);
  assert.equal((await h.call("get_task", { task_id: "t-in" })).error.code, -32001, "a revoked grant is refused");
});

test("pure policy: mode ceilings and tool classes", () => {
  assert.equal(capMcpTaskMode("read", "plan"), null);
  assert.equal(capMcpTaskMode("supervised", "ask"), "plan");
  assert.equal(capMcpTaskMode("supervised", "plan"), "plan");
  assert.equal(capMcpTaskMode("full", "ask"), "ask");
  assert.ok(mcpToolsForMode("read").every((tool) => tool.class === "read"));
  assert.ok(mcpToolsForMode("supervised").every((tool) => tool.class !== "operate"));
});
