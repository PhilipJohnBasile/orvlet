import assert from "node:assert/strict";
import test from "node:test";
import {
  canStart, completeStep, markEdited, releaseStep, retryStep, staleStepsNeedingRetry, type GatedStep,
} from "../src/gated-workflow.js";

const base = (): GatedStep[] => [
  { id: "draft", dependsOn: [], humanGate: true, result: "none", consumedBy: ["build"] },
  { id: "build", dependsOn: ["draft"], humanGate: false, result: "none", consumedBy: ["ship"] },
  { id: "ship", dependsOn: ["build"], humanGate: false, result: "none", consumedBy: [] },
];

test("gated output waits for a human; the agent cannot release or bypass", () => {
  let steps = completeStep(base(), "draft");
  assert.equal(steps[0]!.result, "pending-release");
  assert.equal(canStart(steps, "build"), false);
  assert.deepEqual(releaseStep(steps, "draft", "agent"), { ok: false, error: "agent-cannot-release" });
  const released = releaseStep(steps, "draft", "human");
  assert.equal(released.ok, true);
  steps = (released as { steps: GatedStep[] }).steps;
  assert.equal(canStart(steps, "build"), true);
  assert.deepEqual(releaseStep(steps, "draft", "human"), { ok: false, error: "not-pending-release" });
  assert.deepEqual(releaseStep(steps, "nope", "human"), { ok: false, error: "unknown-step" });
});
test("editing upstream marks consumed downstream results stale and needs explicit retry", () => {
  let steps = base().map((s) => ({ ...s, result: "released" as const }));
  steps = markEdited(steps, "draft");
  assert.deepEqual(staleStepsNeedingRetry(steps), ["draft", "build", "ship"]);
  assert.equal(canStart(steps, "ship"), false);
  steps = retryStep(steps, "build");
  assert.equal(steps.find((s) => s.id === "build")!.result, "none");
  assert.deepEqual(staleStepsNeedingRetry(steps), ["draft", "ship"]);
});
test("steps with no result are not marked stale", () => {
  const steps = markEdited(base(), "draft");
  assert.deepEqual(staleStepsNeedingRetry(steps), []);
});
