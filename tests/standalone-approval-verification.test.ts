// Touch ID gate in the desktop main process (specs/tool-approvals.md, "Touch ID for high-risk
// approvals"): Touch ID when available, otherwise a password-less confirmation; a cancel or failure
// never approves.
import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeVerificationReason,
  verifyHighRiskApproval,
  type HighRiskVerificationDeps,
} from "../packages/desktop/src/main/highRiskApprovalVerificationPolicy.ts";

function deps(overrides: Partial<HighRiskVerificationDeps>): HighRiskVerificationDeps & {
  confirmCalls: number;
} {
  const state = { confirmCalls: 0 };
  return Object.assign(state, {
    platform: "darwin" as NodeJS.Platform,
    canPromptTouchID: () => true,
    promptTouchID: async () => {},
    confirm: async () => {
      state.confirmCalls += 1;
      return true;
    },
    ...overrides,
  });
}

test("Touch ID approves when it succeeds and denies when cancelled, without a fallback", async () => {
  assert.deepEqual(await verifyHighRiskApproval("approve", deps({})), {
    approved: true,
    method: "touch-id",
  });
  const cancelled = deps({
    promptTouchID: async () => {
      throw new Error("cancelled");
    },
  });
  assert.deepEqual(await verifyHighRiskApproval("approve", cancelled), {
    approved: false,
    method: "touch-id",
  });
  assert.equal(cancelled.confirmCalls, 0);
});

test("without Touch ID the native confirmation decides", async () => {
  const noSensor = deps({ canPromptTouchID: () => false });
  assert.deepEqual(await verifyHighRiskApproval("x", noSensor), { approved: true, method: "confirm" });
  const declined = deps({ canPromptTouchID: () => false, confirm: async () => false });
  assert.deepEqual(await verifyHighRiskApproval("x", declined), {
    approved: false,
    method: "confirm",
  });
  const throwsProbe = deps({
    canPromptTouchID: () => {
      throw new Error("no api");
    },
  });
  assert.equal((await verifyHighRiskApproval("x", throwsProbe)).method, "confirm");
  const otherPlatform = deps({ platform: "linux", canPromptTouchID: () => true });
  assert.equal((await verifyHighRiskApproval("x", otherPlatform)).method, "confirm");
});

test("a confirmation that cannot be shown never approves", async () => {
  const unavailable = deps({ canPromptTouchID: () => false, confirm: async () => null });
  assert.deepEqual(await verifyHighRiskApproval("x", unavailable), {
    approved: false,
    method: "unavailable",
  });
  const failing = deps({
    canPromptTouchID: () => false,
    confirm: async () => {
      throw new Error("dialog failed");
    },
  });
  assert.equal((await verifyHighRiskApproval("x", failing)).approved, false);
});

test("the reason is one short line of text", () => {
  assert.equal(normalizeVerificationReason("  run\n a   command "), "run a command");
  assert.equal(normalizeVerificationReason(42), "approve a high-risk action");
  assert.ok(normalizeVerificationReason("a".repeat(500)).length <= 120);
});

test("macOS chooses the shared owner policy and fails closed after failure or cancellation", async () => {
  const { createMacOwnerVerification } = await import("../packages/desktop/src/main/highRiskApprovalVerificationPolicy.ts");
  let touchPrompts = 0;
  let confirmations = 0;
  let rejectHelper = false;
  const gate = createMacOwnerVerification({
    auth: {
      exists: async () => true,
      authenticate: async () => {
        if (rejectHelper) throw new Error("cancelled");
        return "biometrics-or-companion";
      },
      cancel() {},
    },
    isPackaged: () => false,
    mayPrompt: () => true,
    canPromptTouchID: () => true,
    promptTouchID: async () => { touchPrompts++; },
  });
  const confirm = async () => { confirmations++; return true; };
  assert.deepEqual(await gate.verify("approve", confirm), {
    approved: true, method: "biometrics-or-companion", hardwareProof: "disabled",
  });
  rejectHelper = true;
  assert.equal((await gate.verify("approve", confirm)).approved, false);
  assert.equal(touchPrompts, 0);
  assert.equal(confirmations, 0);
});

test("missing helper selects Electron Touch ID only in development, and proof is required when enabled", async () => {
  const { createMacOwnerVerification } = await import("../packages/desktop/src/main/highRiskApprovalVerificationPolicy.ts");
  let packaged = true;
  let canTouch = true;
  let answer: "local-signature-verified" | "failed" = "failed";
  const gate = createMacOwnerVerification({
    auth: { exists: async () => false, authenticate: async () => "device-owner", cancel() {} },
    isPackaged: () => packaged,
    mayPrompt: () => true,
    canPromptTouchID: () => canTouch,
    promptTouchID: async () => {},
    hardwareProof: { verify: async () => answer, cancel() {} },
  });
  const confirm = async () => true;
  assert.deepEqual(await gate.verify("approve", confirm), { approved: false, method: "unavailable" });
  packaged = false;
  assert.deepEqual(await gate.verify("approve", confirm), { approved: false, method: "touch-id", hardwareProof: "failed" });
  answer = "local-signature-verified";
  assert.equal((await gate.verify("approve", confirm)).approved, true);
  canTouch = false;
  assert.equal((await gate.verify("approve", confirm)).approved, false);
});
