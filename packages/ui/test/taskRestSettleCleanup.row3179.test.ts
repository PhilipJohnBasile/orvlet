import assert from "node:assert/strict";
import test from "node:test";
import {
  dismissesUnansweredQuestion,
  notifyTaskSettled,
  subscribeTaskSettled,
} from "../src/sidebar-tasks/taskRestEvents.ts";

test("row 3179: a settle event reaches the workspace's listeners and stops after unsubscribe", () => {
  const seen: string[] = [];
  const unsubscribe = subscribeTaskSettled((event) => seen.push(`${event.workspaceKey}:${event.taskId}`));
  notifyTaskSettled({ workspaceKey: "/work/a", taskId: "t1" });
  unsubscribe();
  notifyTaskSettled({ workspaceKey: "/work/a", taskId: "t2" });
  assert.deepEqual(seen, ["/work/a:t1"]);
});

test("row 3179: one failing listener does not stop the others", () => {
  const seen: string[] = [];
  const unsubscribe = subscribeTaskSettled(() => {
    seen.push("first");
    throw new Error("broken listener");
  });
  const second = subscribeTaskSettled(() => seen.push("second"));
  try {
    notifyTaskSettled({ workspaceKey: "/work/a", taskId: "t1" });
  } finally {
    unsubscribe();
    second();
  }
  assert.deepEqual(seen, ["first", "second"]);
});

test("row 3179: only a settled task dismisses its unanswered question; a snoozed one keeps it", () => {
  assert.equal(dismissesUnansweredQuestion(undefined), false);
  assert.equal(dismissesUnansweredQuestion({ snoozedUntil: Date.now() + 60_000, snoozeReason: "time" }), false);
  assert.equal(dismissesUnansweredQuestion({ settledAt: 1 }), true);
});
