import assert from "node:assert/strict";
import test from "node:test";
import { APP_CONTROL_TOOL_NAMES, appControlToolGroup } from "@orvlet/shared";
import { createAppControlToolEntries } from "../src/tool/handlers/app-control.js";
const tools = createAppControlToolEntries();
const find = (name: string) => tools.find((tool) => tool.metadata.name === name)!;

test("only live queue reads are read-only; transfer and drain always ask without remembered approval", () => {
  const read = find(APP_CONTROL_TOOL_NAMES.readTaskQueue);
  assert.equal(read.metadata.readOnly, true); assert.equal(appControlToolGroup(APP_CONTROL_TOOL_NAMES.readTaskQueue), "read");
  for (const name of [APP_CONTROL_TOOL_NAMES.moveTask, APP_CONTROL_TOOL_NAMES.drainTaskQueue]) {
    const tool = find(name);
    assert.equal(tool.metadata.readOnly, false); assert.equal(tool.permission.alwaysAsk, true);
    assert.equal(tool.permission.askOptions?.allowAlways, false); assert.equal(tool.permission.ruleKey, "AppControl");
  }
});

test("move and queue handlers retain exact identities and carry bounded live results through strict output", async () => {
  const operations: unknown[] = [];
  const taskQueue = { taskId: "a", action: "list", total: 1, messages: [{ queueItemId: "q", text: "hello", kind: "sendText" }] };
  const context = { sessionId: "caller", abortSignal: new AbortController().signal, appControlPort: {
    execute: async ({ operation }: { operation: any }) => { operations.push(operation); return { ok: true, message: "done", ...(operation.kind === "read_task_queue" ? { taskQueue } : {}) }; },
  } } as never;
  assert.equal((await find(APP_CONTROL_TOOL_NAMES.moveTask).handler({ task_id: "a", workspace: "remote:docker:one:/work/b" }, context)).status, "done");
  const read = await find(APP_CONTROL_TOOL_NAMES.readTaskQueue).handler({ task_id: "a" }, context);
  assert.deepEqual(read.taskQueue, taskQueue);
  await find(APP_CONTROL_TOOL_NAMES.drainTaskQueue).handler({ task_id: "a", mode: "discard" }, context);
  assert.deepEqual(operations, [ { kind: "move_task", taskId: "a", workspace: "remote:docker:one:/work/b" }, { kind: "read_task_queue", taskId: "a" }, { kind: "drain_task_queue", taskId: "a", mode: "discard" } ]);
  await assert.rejects(find(APP_CONTROL_TOOL_NAMES.moveTask).handler({ task_id: "a", workspace: "" }, context));
  await assert.rejects(find(APP_CONTROL_TOOL_NAMES.drainTaskQueue).handler({ task_id: "a", mode: "all" }, context));
  assert.equal(operations.length, 3);
});


test("approval resolution derives the exact source from runtime storage and resolved input still executes", async () => {
  const tool = find(APP_CONTROL_TOOL_NAMES.moveTask);
  const input = { task_id: "a", workspace: "remote:docker:one:/work/b" };
  const resolved = await tool.resolveInput!(input, { workspaceRoot: "/work/a", sessionId: "caller", sessionStore: { getSession: async () => ({ workspaceID: "remote:docker:one:/work/a" }) } } as never);
  assert.ok(resolved.result);
  assert.equal((resolved.input as any).source_workspace, "remote:docker:one:/work/a");
  const context = { sessionId: "caller", abortSignal: new AbortController().signal, appControlPort: { execute: async () => ({ ok: true, message: "Moved" }) } } as never;
  assert.equal((await tool.handler(resolved.input, context)).status, "done");
});
