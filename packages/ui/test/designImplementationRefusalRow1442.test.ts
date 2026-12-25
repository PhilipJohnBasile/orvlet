import assert from "node:assert/strict";
import test from "node:test";
import {
  commandRefusedError,
  designSelectionRefusalMessage,
  runPolicyRefusalMessage,
} from "../src/v4/composer/designImplementationRefusal.js";
import {
  assertDesignImplementationDispatchScope,
  DESIGN_SELECTION_OWNER_REFUSAL,
  DesignImplementationScopeError,
} from "@orvlet/shared/design-canvas";

const STALE = "The chosen design or decision document changed or is unavailable. Choose it again.";

test("a refused design selection keeps the Host's actionable message", () => {
  const stale = commandRefusedError("guard.designSelectionStale", STALE);
  assert.equal(designSelectionRefusalMessage(stale), STALE);
  const owner = commandRefusedError(
    "guard.designSelectionOwner",
    "The chosen design belongs to another task or project. Choose it again.",
  );
  assert.match(designSelectionRefusalMessage(owner) ?? "", /another task or project/u);
});

test("a refusal without a message still asks the user to choose again", () => {
  const bare = commandRefusedError("guard.designSelectionStale", "guard.designSelectionStale");
  assert.equal(designSelectionRefusalMessage(bare), "The chosen design changed. Choose it again.");
});

test("renderer-side owner refusals (task switch, remote owner change) are actionable too", () => {
  const scope = new DesignImplementationScopeError();
  assert.equal(scope.reasonCode, "guard.designSelectionOwner");
  assert.equal(designSelectionRefusalMessage(scope), DESIGN_SELECTION_OWNER_REFUSAL);
  assert.throws(
    () => assertDesignImplementationDispatchScope("sendDesignImplementation", { selectedDesign: {} }, null),
    (error: unknown) => designSelectionRefusalMessage(error) === DESIGN_SELECTION_OWNER_REFUSAL,
  );
});

test("other failures keep the generic send failure", () => {
  assert.equal(designSelectionRefusalMessage(commandRefusedError("fault.command.executionFailed", "boom")), null);
  assert.equal(designSelectionRefusalMessage(commandRefusedError(undefined, STALE)), null);
  assert.equal(designSelectionRefusalMessage(new Error(STALE)), null);
  assert.equal(designSelectionRefusalMessage("guard.designSelectionStale"), null);
});

test("a run refused by this Mac's run policy shows the Host's reason instead of a generic send failure (rows 1509, 1513)", () => {
  const quiet = "Quiet hours set by Alex (21:00–07:00). Orvlet will answer again after 07:00.";
  assert.equal(runPolicyRefusalMessage(commandRefusedError("policy.quietHours", quiet)), quiet);
  assert.equal(runPolicyRefusalMessage(commandRefusedError("policy.budgetExceeded", "policy.budgetExceeded")), "This Mac's run policy did not allow this message.");
  assert.equal(runPolicyRefusalMessage(commandRefusedError("guard.designSelectionStale", STALE)), null);
  assert.equal(runPolicyRefusalMessage(new Error("network down")), null);
  assert.equal(designSelectionRefusalMessage(commandRefusedError("policy.quietHours", quiet)), null);
});
