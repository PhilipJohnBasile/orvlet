// Run with: cd packages/ui && ../../node_modules/.bin/tsx --test test/orchestrationGroup.row3216.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  continuesOrchestrationGroup,
  isOrchestrationToolName,
  summarizeOrchestrationCalls,
} from "../src/v4/orchestrationGroups.ts";
import { buildAssistantWorkRenderItems } from "../src/v4/conversationAssistantWorkItems.ts";

test("row 3216: orchestration counts separate commands, messages to threads and created threads", () => {
  assert.equal(isOrchestrationToolName("app_message_task"), true);
  assert.equal(isOrchestrationToolName("app_message_task_extra"), false);
  assert.equal(continuesOrchestrationGroup({ toolName: "app_list_tasks", status: "success" }, { toolName: "app_create_task", status: "success" }), true);

  const summary = summarizeOrchestrationCalls([
    { toolName: "app_list_tasks", status: "success" },
    { toolName: "app_message_task", status: "success", input: { taskId: "task-a" } },
    { toolName: "app_message_task", status: "success", input: { taskId: "task-a" } },
    { toolName: "app_message_task", status: "success", input: { taskId: "task-b" } },
    { toolName: "app_create_task", status: "success" },
    { toolName: "app_interrupt_task", status: "error" },
    { toolName: "app_wait_task_idle", status: "cancelled" },
  ]);
  assert.deepEqual(summary, { commands: 5, messages: 3, messageThreads: 2, threadsCreated: 1, failed: 1, stopped: 1 });
});

test("row 3216: failed and stopped calls are not counted as commands", () => {
  const summary = summarizeOrchestrationCalls([
    { toolName: "app_list_tasks", status: "error" },
    { toolName: "app_search_tasks", status: "cancelled" },
  ]);
  assert.equal(summary.commands, 0);
  assert.equal(summary.failed, 1);
  assert.equal(summary.stopped, 1);
});

function row(rowId: number, toolName: string) {
  return {
    kind: "toolCall",
    rowId,
    toolCallId: `call-${rowId}`,
    toolName,
    status: "success",
    inputText: "",
    input: {},
  } as never;
}

test("row 3216: consecutive orchestration calls become one expandable group", () => {
  const rows = [row(1, "app_list_tasks"), row(2, "app_create_task"), row(3, "app_message_task")];
  const items = buildAssistantWorkRenderItems(rows, { messageStreamShowReasoning: true });
  assert.equal(items.length, 1);
  const group = items[0];
  assert.equal(group?.kind, "orchestrationGroup");
  if (group?.kind === "orchestrationGroup") {
    assert.equal(group.rows.length, 3);
    assert.equal(group.node.toolCall.kind, "orchestrationGroup");
    assert.equal(group.node.childToolCalls.length, 3);
  }
});

test("row 3216: a single orchestration call stays an ordinary row", () => {
  const items = buildAssistantWorkRenderItems([row(1, "app_list_tasks")], { messageStreamShowReasoning: true });
  assert.equal(items[0]?.kind, "row");
});
