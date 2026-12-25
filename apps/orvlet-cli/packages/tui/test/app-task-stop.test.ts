import assert from "node:assert/strict";
import test from "node:test";
import { handleTaskStopCommand } from "../src/app-task-stop.ts";

test("task stop cancels only the owned turn and does not fabricate completion", () => {
  const controller = new AbortController();
  const input = { text: "/tasks stop other-task", sessionId: "current-task", controller, hasAttachments: false };
  assert.match(handleTaskStopCommand(input)!, /Only the task/u);
  assert.equal(controller.signal.aborted, false);
  assert.match(handleTaskStopCommand({ ...input, text: "/tasks stop current-task", hasAttachments: true })!, /attachments/u);
  assert.equal(controller.signal.aborted, false);
  assert.match(handleTaskStopCommand({ ...input, text: "/tasks stop current-task" })!, /Stopping/u);
  assert.equal(controller.signal.aborted, true);
  assert.match(handleTaskStopCommand({ ...input, text: "/tasks stop" })!, /No active turn/u);
});

test("task stop syntax and idle tasks remain local", () => {
  assert.match(handleTaskStopCommand({ text: "/tasks stop", hasAttachments: false })!, /No active turn/u);
  assert.match(handleTaskStopCommand({ text: "/tasks stop a b", hasAttachments: false })!, /Usage/u);
  assert.equal(handleTaskStopCommand({ text: "/tasks list", hasAttachments: false }), undefined);
});
