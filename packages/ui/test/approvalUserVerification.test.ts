// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/approvalUserVerification.test.ts
// Touch ID for high-risk approvals (specs/tool-approvals.md): which choices need verification and
// the fallback logic. Verification never replaces the approval.
import assert from "node:assert/strict";
import test from "node:test";
import { PERMISSION_FULL_ACCESS_OPTION_ID } from "@orvlet/shared/orvlet-protocol-v4";
import {
  classifyHighRiskApproval,
  requestLeavesCommandSandbox,
  verificationReasonFor,
  verifyBeforeApproval,
} from "../src/lib/approvalUserVerification.js";

const allowOnce = { optionId: "allow", kind: "allow_once" };
const allowAlways = { optionId: "always", kind: "allow_always" };
const rejectOnce = { optionId: "deny", kind: "reject_once" };
const fullAccess = { optionId: PERMISSION_FULL_ACCESS_OPTION_ID, kind: "allow_once" };

test("always allow and Full access always need verification", () => {
  assert.equal(classifyHighRiskApproval({ option: allowAlways, toolInput: {} }), "alwaysAllow");
  assert.equal(classifyHighRiskApproval({ option: fullAccess, toolInput: {} }), "fullAccess");
});

test("a one-time allow needs verification only for a sandbox escape or a high-risk tool", () => {
  assert.equal(classifyHighRiskApproval({ option: allowOnce, toolInput: { command: "ls" } }), null);
  assert.equal(
    classifyHighRiskApproval({
      option: allowOnce,
      toolInput: { command: "make", dangerouslyDisableSandbox: true },
    }),
    "sandboxEscape",
  );
  assert.equal(
    classifyHighRiskApproval({
      option: allowOnce,
      toolInput: {},
      policyReason: "High risk tools require explicit approval",
    }),
    "highRisk",
  );
  assert.equal(
    classifyHighRiskApproval({
      option: allowOnce,
      toolInput: {},
      policyReason: "Critical risk tools require explicit approval",
    }),
    "highRisk",
  );
  assert.equal(
    classifyHighRiskApproval({
      option: allowOnce,
      toolInput: {},
      policyReason: "Tool has side effects and requires approval",
    }),
    null,
  );
});

test("deny choices never need verification", () => {
  assert.equal(
    classifyHighRiskApproval({
      option: rejectOnce,
      toolInput: { dangerouslyDisableSandbox: true },
      policyReason: "Critical risk tools require explicit approval",
    }),
    null,
  );
  assert.equal(
    classifyHighRiskApproval({ option: { optionId: "x", kind: "reject_always" }, toolInput: {} }),
    null,
  );
});

test("the sandbox escape flag is found in nested tool input", () => {
  assert.equal(requestLeavesCommandSandbox({ rawInput: { dangerouslyDisableSandbox: true } }), true);
  assert.equal(requestLeavesCommandSandbox({ input: { dangerouslyDisableSandbox: false } }), false);
  assert.equal(requestLeavesCommandSandbox("dangerouslyDisableSandbox"), false);
});

test("gate: off, not high risk or no desktop verification sends immediately", async () => {
  let calls = 0;
  const verify = async () => {
    calls += 1;
    return { approved: false, method: "touch-id" as const };
  };
  assert.equal(await verifyBeforeApproval({ enabled: false, category: "fullAccess", verify }), true);
  assert.equal(await verifyBeforeApproval({ enabled: true, category: null, verify }), true);
  assert.equal(
    await verifyBeforeApproval({ enabled: true, category: "alwaysAllow", verify: undefined }),
    true,
  );
  assert.equal(calls, 0);
});

test("gate: Touch ID, confirmation fallback, cancel and errors", async () => {
  const reasons: string[] = [];
  const result = (approved: boolean, method: "touch-id" | "confirm" | "unavailable") => async (
    request: { reason: string },
  ) => {
    reasons.push(request.reason);
    return { approved, method };
  };
  assert.equal(
    await verifyBeforeApproval({ enabled: true, category: "sandboxEscape", verify: result(true, "touch-id") }),
    true,
  );
  assert.equal(
    await verifyBeforeApproval({ enabled: true, category: "highRisk", verify: result(true, "confirm") }),
    true,
  );
  assert.equal(
    await verifyBeforeApproval({ enabled: true, category: "highRisk", verify: result(false, "confirm") }),
    false,
  );
  assert.equal(
    await verifyBeforeApproval({
      enabled: true,
      category: "fullAccess",
      verify: result(false, "unavailable"),
    }),
    false,
  );
  assert.equal(
    await verifyBeforeApproval({
      enabled: true,
      category: "fullAccess",
      verify: async () => {
        throw new Error("ipc failed");
      },
    }),
    false,
    "an error never sends the approval",
  );
  assert.deepEqual(reasons, [
    verificationReasonFor("sandboxEscape"),
    verificationReasonFor("highRisk"),
    verificationReasonFor("highRisk"),
    verificationReasonFor("fullAccess"),
  ]);
});
