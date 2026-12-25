// Run with: cd packages/ui && ../../node_modules/.bin/tsx --test test/taskDetails.row3196.test.ts
// Row 3196: the thread details card's rows and the hide/reset rules.
import assert from "node:assert/strict";
import test from "node:test";
import {
  TASK_DETAILS_ROWS,
  TASK_DETAILS_ROW_LABELS,
  formatTaskUsage,
  hideTaskDetailsRow,
  isTaskDetailsRowVisible,
  showTaskDetailsRow,
  taskRelations,
} from "../src/lib/taskDetails.ts";

test("row 3196: every row the card can list is known and hide/reset keeps their order", () => {
  assert.deepEqual(TASK_DETAILS_ROWS, ["status", "model", "branch", "pullRequests", "changes", "usage", "servers", "relationships", "project", "updated"]);
  assert.equal(TASK_DETAILS_ROW_LABELS.pullRequests, "Pull requests");
  assert.equal(TASK_DETAILS_ROW_LABELS.servers, "Local servers");
  assert.equal(isTaskDetailsRowVisible([], "branch"), true);
  const hidden = hideTaskDetailsRow([], "branch");
  assert.deepEqual(hidden, ["branch"]);
  assert.equal(isTaskDetailsRowVisible(hidden, "branch"), false);
  assert.deepEqual(hideTaskDetailsRow(hidden, "usage"), ["branch", "usage"]);
  assert.deepEqual(showTaskDetailsRow(hidden, "branch"), []);
});

test("row 3196: usage reads as recorded tokens, and no record hides the row", () => {
  assert.equal(formatTaskUsage(undefined), null);
  assert.equal(formatTaskUsage({ inputTokens: 0, outputTokens: 0 }), null);
  assert.equal(formatTaskUsage({ inputTokens: 12_300, outputTokens: 4_500 }), "12.3k in · 4.5k out");
  assert.equal(formatTaskUsage({ inputTokens: 2_000_000, outputTokens: 1_000 }), "2.0M in · 1.0k out");
});

test("row 3196: related tasks list a fork's parent, the parent and its side chats", () => {
  const relations = taskRelations(
    { taskId: "child", forkedFromTaskId: "origin", parentTaskId: "parent" },
    [
      { sessionId: "origin", title: "Origin" },
      { sessionId: "parent", title: "Parent task" },
      { sessionId: "side", title: "Side chat", parentSessionId: "child" },
    ],
  );
  assert.deepEqual(relations, [
    { kind: "forked-from", taskId: "origin", title: "Origin" },
    { kind: "parent", taskId: "parent", title: "Parent task" },
    { kind: "side-chat", taskId: "side", title: "Side chat" },
  ]);
});
