// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/subagent-permission-mode.test.ts
// A subagent never runs with more access than the parent task (specs/tool-approvals.md,
// "Subagents"): the built-in Explore used to run in Full access whatever the parent's mode, so a
// task in Ask before changes or plan mode could run any shell command through Explore without asking.
import assert from "node:assert/strict";
import test from "node:test";
import type { CollaborationMode } from "@orvlet/contracts";
import { PermissionService } from "../src/permission/service.ts";
import { resolveRuntimePermissionCapability } from "../src/tool/executor/permission-capability.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";
import { resolveSubagentPermissionMode } from "../src/runtime/methods/subagent.ts";

function bashDecision(mode: CollaborationMode, planEnabled: boolean, command: string) {
  const input = { command };
  return new PermissionService().checkPermission(
    { toolName: "Bash", input, riskLevel: bashToolEntry.metadata.riskLevel, mode, planEnabled },
    resolveRuntimePermissionCapability(bashToolEntry, input, undefined),
  );
}

test("a subagent without a profile mode follows the parent's mode, never Full access on its own", () => {
  for (const parent of ["build", "edit", "plan"] as const) {
    assert.equal(resolveSubagentPermissionMode(parent, undefined, true), parent, parent);
  }
  assert.equal(resolveSubagentPermissionMode("yolo", undefined, true), "yolo");
  assert.equal(resolveSubagentPermissionMode("yolo", "plan", true), "plan");
});

test("an Explore subagent of an Ask or plan-mode task cannot run a writing command without asking", () => {
  // The same derivation createDefaultSubagentPort uses for the child runtime.
  for (const parent of [
    { mode: "build" as const, planEnabled: false },
    { mode: "build" as const, planEnabled: true },
  ]) {
    const childMode = resolveSubagentPermissionMode(
      parent.planEnabled ? "plan" : parent.mode,
      undefined,
      true,
    );
    const decision = bashDecision(
      childMode === "plan" ? parent.mode : childMode,
      childMode === "plan",
      "rm -rf build",
    );
    assert.notEqual(decision.decision, "allow", JSON.stringify(parent));
  }
});

test("a child is capped at its parent's mode (row 3230): a profile can never give it more", async () => {
  const { capSubagentPermissionMode } = await import("../src/runtime/methods/subagent.ts");
  assert.equal(capSubagentPermissionMode("build", "yolo"), "build");
  assert.equal(capSubagentPermissionMode("build", "edit"), "build");
  assert.equal(capSubagentPermissionMode("edit", "yolo"), "edit");
  assert.equal(capSubagentPermissionMode("build", "plan"), "plan");
  assert.equal(capSubagentPermissionMode("yolo", "build"), "build");
  assert.equal(capSubagentPermissionMode("build", "turbo"), "build");
});
