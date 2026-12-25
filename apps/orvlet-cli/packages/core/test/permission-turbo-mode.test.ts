// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/permission-turbo-mode.test.ts
// Proves the Turbo permission mode (specs/command-sandbox.md, "Turbo permission mode"): it never
// asks — every decision that would prompt is allowed — while the rails that run before the mode
// decision (read-only profile, plan mode, user interaction) still apply.
import assert from "node:assert/strict";
import test from "node:test";
import type { CollaborationMode, PermissionRuleset } from "@orvlet/contracts";
import { PermissionService } from "../src/permission/service.ts";
import type { PermissionContext, PermissionToolCapability } from "../src/permission/permission-evaluation-contract.ts";

function ctx(mode: CollaborationMode, toolName = "DeviceControl"): PermissionContext {
  return { toolName, input: {}, riskLevel: "high", mode };
}

/** A tool that always requires explicit approval (survives Full access). */
const ALWAYS_ASK: PermissionToolCapability = {
  alwaysAsk: true,
  readOnly: false,
  destructive: false,
  sideEffectScope: "workspace",
  riskLevel: "high",
  needsApproval: true,
};

/** A tool Full access does not skip (evaluated like Build in yolo). */
const FULL_ACCESS_ASKS: PermissionToolCapability = {
  permission: {
    permission: "device.control",
    reason: "device control",
    riskLevel: "high",
    sideEffectScope: "workspace",
    needsApproval: true,
    patternSources: ["toolName"],
    denyPriority: "beforeAsk",
    fullAccessAsks: true,
  },
};

/** An ordinary high-risk, side-effecting tool. */
const PLAIN_WRITE: PermissionToolCapability = {
  readOnly: false,
  destructive: false,
  sideEffectScope: "workspace",
  riskLevel: "high",
  needsApproval: true,
};

/** A tool that needs an OS interaction (for example Touch ID), not a permission prompt. */
const USER_INTERACTION: PermissionToolCapability = {
  requiresUserInteraction: true,
  readOnly: false,
  destructive: false,
  sideEffectScope: "userInteraction",
  riskLevel: "high",
  needsApproval: true,
};

test("Turbo never asks: always-ask, full-access-ask and plain tools are allowed (Full access still asks)", () => {
  const service = new PermissionService();
  // An always-ask tool: Full access (yolo) still asks; Turbo allows it.
  assert.equal(service.checkPermission(ctx("yolo"), ALWAYS_ASK).decision, "ask");
  assert.equal(service.checkPermission(ctx("turbo"), ALWAYS_ASK).decision, "allow");
  // A full-access-ask tool: Full access (yolo) still asks; Turbo allows it.
  assert.equal(service.checkPermission(ctx("yolo"), FULL_ACCESS_ASKS).decision, "ask");
  assert.equal(service.checkPermission(ctx("turbo"), FULL_ACCESS_ASKS).decision, "allow");
  // A plain high-risk tool: Build asks, Full access allows, Turbo allows.
  assert.equal(service.checkPermission(ctx("build"), PLAIN_WRITE).decision, "ask");
  assert.equal(service.checkPermission(ctx("yolo"), PLAIN_WRITE).decision, "allow");
  assert.equal(service.checkPermission(ctx("turbo"), PLAIN_WRITE).decision, "allow");
});

test("Turbo still respects the rails before the mode decision: read-only profile, plan mode, user interaction", () => {
  const service = new PermissionService();
  // A read-only profile still denies a Turbo write.
  assert.equal(
    service.checkPermission({ ...ctx("turbo"), readOnlyProfileName: "reader" }, PLAIN_WRITE).decision,
    "deny",
  );
  // Plan mode still refuses a Turbo writing tool.
  assert.equal(
    service.checkPermission({ ...ctx("turbo"), planEnabled: true }, PLAIN_WRITE).decision,
    "deny",
  );
  // A user-interaction tool still asks even in Turbo (it is an OS interaction, not a permission prompt).
  assert.equal(service.checkPermission(ctx("turbo"), USER_INTERACTION).decision, "ask");
});

test("Turbo, like Full access, bypasses a project deny rule for ordinary tools; always-ask tools keep it", () => {
  const service = new PermissionService();
  const denyRule: PermissionRuleset = { version: 1, deny: [{ toolName: "DeviceControl" }] };
  // An ordinary tool: both Full access and Turbo bypass a project deny rule (established Full access behavior).
  assert.equal(service.checkPermission(ctx("yolo"), PLAIN_WRITE, denyRule).decision, "allow");
  assert.equal(service.checkPermission(ctx("turbo"), PLAIN_WRITE, denyRule).decision, "allow");
  // An always-ask tool: the deny rule still denies, in both Full access and Turbo.
  assert.equal(service.checkPermission(ctx("yolo"), ALWAYS_ASK, denyRule).decision, "deny");
  assert.equal(service.checkPermission(ctx("turbo"), ALWAYS_ASK, denyRule).decision, "deny");
});