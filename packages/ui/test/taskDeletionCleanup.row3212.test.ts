import assert from "node:assert/strict";
import test from "node:test";
import { rememberVisualReplyPage, recallVisualReplyPage, forgetVisualReplyPagesForTask } from "../src/lib/visualReplies.ts";
import { useTaskRestStore } from "../src/sidebar-tasks/taskRest.ts";
import { useResumeAtResetStore } from "../src/sidebar-tasks/resumeAtResetStore.ts";
import { removeTaskFromTaskCaches } from "../src/lib/taskListMetaSync.ts";

const page = { title: "Quarterly chart", html: "<h1>chart</h1>", bytes: 12, embeddedImages: 0, skippedImages: [] };

test("row 3212: forgetting a task's visual reply pages keeps another task's page", () => {
  rememberVisualReplyPage("task-a", "call-1", page);
  rememberVisualReplyPage("task-b", "call-1", page);
  assert.equal(forgetVisualReplyPagesForTask("task-a"), 1);
  assert.equal(recallVisualReplyPage("task-a", "call-1"), null);
  assert.deepEqual(recallVisualReplyPage("task-b", "call-1"), page);
  assert.equal(forgetVisualReplyPagesForTask("task-b"), 1);
});

test("row 3212: deleting a task clears its rest and resume-at-reset entries, and no other task's", () => {
  const workspacePath = "/work/alpha";
  const key = (taskId: string) => `${workspacePath}::${taskId}`;
  useTaskRestStore.getState().settle(key("deleted"), 1000);
  useTaskRestStore.getState().snooze(key("kept"), Date.now() + 60_000, "time");
  useResumeAtResetStore.getState().schedule({
    workspaceKey: workspacePath,
    workspacePath,
    taskId: "deleted",
    resumeAt: Date.now() + 60_000,
    createdAt: Date.now(),
  });
  useResumeAtResetStore.getState().schedule({
    workspaceKey: workspacePath,
    workspacePath,
    taskId: "kept",
    resumeAt: Date.now() + 60_000,
    createdAt: Date.now(),
  });

  removeTaskFromTaskCaches({ workspacePath, taskId: "deleted" });

  assert.equal(useTaskRestStore.getState().entries[key("deleted")], undefined);
  assert.equal(useTaskRestStore.getState().entries[key("kept")]?.snoozedUntil !== undefined, true);
  assert.deepEqual(
    useResumeAtResetStore.getState().continuations.map((entry) => entry.taskId),
    ["kept"],
  );
  useTaskRestStore.getState().wake(key("kept"));
  useResumeAtResetStore.getState().cancel(workspacePath, "kept");
});
