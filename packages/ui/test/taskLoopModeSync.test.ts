// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/taskLoopModeSync.test.ts
// specs/task-loops.md "Permissions": while a loop runs, a mode chosen in the composer applies to the
// task at once (loop turns carry no mode), so lowering the mode or turning on Plan mode takes effect
// for the loop's next tool call.
import assert from "node:assert/strict";
import test from "node:test";
import { loopRuntimeModeForSwitch } from "../src/task-loops/taskLoopModel.js";

test("permission modes map to themselves when Plan mode is off", () => {
  assert.equal(loopRuntimeModeForSwitch({ mode: "edit" }, "build"), "build");
  assert.equal(loopRuntimeModeForSwitch({ mode: "build" }, "edit"), "edit");
  assert.equal(loopRuntimeModeForSwitch({ mode: "build" }, "yolo"), "yolo");
});

test("Plan mode on wins; turning it off restores the chosen permission mode", () => {
  assert.equal(loopRuntimeModeForSwitch({ mode: "edit" }, "plan"), "plan");
  assert.equal(loopRuntimeModeForSwitch({ mode: "edit", planEnabled: true }, "plan-off"), "edit");
  assert.equal(loopRuntimeModeForSwitch({ mode: "plan", planEnabled: true }, "plan-off"), "build");
  assert.equal(loopRuntimeModeForSwitch({ mode: undefined }, "plan-off"), "build");
  // Changing the permission mode while Plan mode is on keeps the task in Plan mode.
  assert.equal(loopRuntimeModeForSwitch({ mode: "build", planEnabled: true }, "yolo"), "plan");
});

test("values that are not modes are ignored", () => {
  assert.equal(loopRuntimeModeForSwitch({ mode: "build" }, "auto"), null);
  assert.equal(loopRuntimeModeForSwitch({ mode: "build" }, ""), null);
});
