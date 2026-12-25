import assert from "node:assert/strict";
import { test } from "node:test";
import { appControlOperationSchema, APP_CONTROL_TOOL_NAMES, appControlToolGroup } from "../src/app-control.js";
test("pending contents read is a validated read-only operation", () => {
  assert.equal(appControlOperationSchema.safeParse({ kind: "read_task_pending", taskId: "target" }).success, true);
  assert.equal(appControlToolGroup("app_read_task_pending"), "read");
  assert.equal(Object.values(APP_CONTROL_TOOL_NAMES).includes("app_read_task_pending" as never), true);
  assert.equal(appControlOperationSchema.safeParse({ kind: "read_task_pending", taskId: "target", answer: "yes" }).success, false);
});
