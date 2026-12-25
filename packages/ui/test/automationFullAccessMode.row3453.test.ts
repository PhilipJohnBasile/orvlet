// Row 3453 (specs/dec-2026-audit-council-upgrades.md): the Automations editor offers no Full access for a new
// schedule, keeps a stored Full access value listed so saving does not rewrite it, and names the warning text.
import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTOMATION_FULL_ACCESS_WARNING,
  buildAutomationModeOption,
  isAutomationFullAccessMode,
} from "../src/settings/automationAgentConfigOptions.ts";

const values = (current: string) => buildAutomationModeOption(current).options.map((option) => option.value);

test("a new schedule's Mode menu has no Full access", () => {
  assert.deepEqual(values("build"), ["build", "edit", "plan"]);
  assert.deepEqual(values("plan"), ["build", "edit", "plan"]);
});

test("a schedule stored in Full access keeps exactly its own value listed", () => {
  assert.deepEqual(values("yolo"), ["build", "edit", "plan", "yolo"]);
  assert.deepEqual(values("turbo"), ["build", "edit", "plan", "turbo"]);
  assert.equal(buildAutomationModeOption("yolo").currentValue, "yolo");
});

test("only Full access modes carry the warning", () => {
  assert.equal(isAutomationFullAccessMode("yolo"), true);
  assert.equal(isAutomationFullAccessMode("turbo"), true);
  assert.equal(isAutomationFullAccessMode("build"), false);
  assert.match(AUTOMATION_FULL_ACCESS_WARNING, /^Full access does not run unattended\. Runs of this schedule use Ask before changes/u);
});
