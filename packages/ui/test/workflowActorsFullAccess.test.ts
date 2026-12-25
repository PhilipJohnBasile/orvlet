// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/workflowActorsFullAccess.test.ts
// specs/dynamic-workflows.md, "Permission mode": the workflow confirmation shows "Let workflow
// agents act without asking (Full access)" as a checkbox that is off by default. It is never a
// choice of its own, Run sends it only when ticked, shortcuts never send it, and choosing it
// verifies like Full access.
import assert from "node:assert/strict";
import test from "node:test";
import { WORKFLOW_ACTORS_FULL_ACCESS_PERMISSION_OPTION_ID, type OrvletPermissionOption } from "@orvlet/shared";
import { classifyHighRiskApproval } from "../src/lib/approvalUserVerification.js";
import {
  partitionPermissionOptions,
  resolvePermissionShortcutOption,
  resolveWorkflowRunOption,
} from "../src/lib/permissionRequest.js";

const run = { optionId: "allowOnce", name: "Run", kind: "allowOnce" } as unknown as OrvletPermissionOption;
const session = { optionId: "allowAlways", name: "Always allow in this session", kind: "allowAlways" } as unknown as OrvletPermissionOption;
const deny = { optionId: "deny", name: "Deny", kind: "deny" } as unknown as OrvletPermissionOption;
const actors = {
  optionId: WORKFLOW_ACTORS_FULL_ACCESS_PERMISSION_OPTION_ID,
  name: "Let workflow agents act without asking (Full access)",
  kind: "custom",
} as unknown as OrvletPermissionOption;
const options = [run, session, deny, actors];

test("the actors' Full access option is never listed as a choice", () => {
  const { primary, disclosed } = partitionPermissionOptions(options);
  assert.ok(![...primary, ...disclosed].some((option) => option.optionId === actors.optionId));
  assert.equal(resolvePermissionShortcutOption(options, "approve")?.optionId, "allowOnce");
});

test("Run sends the actors' option only when the checkbox is ticked, never by shortcut", () => {
  const resolve = (option: OrvletPermissionOption, checked: boolean, viaShortcut = false) =>
    resolveWorkflowRunOption({ option, options, actorsFullAccessChecked: checked, viaShortcut }).optionId;
  assert.equal(resolve(run, false), "allowOnce", "off by default");
  assert.equal(resolve(run, true), actors.optionId);
  assert.equal(resolve(run, true, true), "allowOnce", "⇧⌘Y never grants it");
  assert.equal(resolve(session, true), "allowAlways", "only the one-time Run carries it");
  assert.equal(resolve(deny, true), "deny");
  assert.equal(
    resolveWorkflowRunOption({ option: run, options: [run, deny], actorsFullAccessChecked: true, viaShortcut: false }).optionId,
    "allowOnce",
    "a request that did not offer it sends Run",
  );
});

test("choosing it verifies like Full access", () => {
  assert.equal(classifyHighRiskApproval({ option: actors, toolInput: {} }), "fullAccess");
});
