import assert from "node:assert/strict";
import test from "node:test";
import {
  appendAppControlWorkflowGate,
  canCompleteAppControlWorker,
  canArchiveAppControlWorker,
  createAppControlWorkerWorkflow,
  isAppControlWorkerWorkflowResolved,
  nextAppControlWorkflowGate,
  type AppControlWorkflowGate,
} from "../packages/shared/src/app-control-workflow.js";

function record(
  gate: AppControlWorkflowGate,
  result: "passed" | "not_required" | "changes_requested" = "passed",
  requestId = `request-${gate}`,
) {
  return { gate, result, evidence: `User reviewed ${gate} evidence.`, requestId, verifiedAt: 100 };
}

test("workflow checkpoints are appended in order and cannot be skipped", () => {
  let workflow = createAppControlWorkerWorkflow();
  assert.equal(nextAppControlWorkflowGate(workflow), "review");
  assert.throws(
    () => appendAppControlWorkflowGate(workflow, record("tests")),
    /next workflow gate is review/u,
  );

  workflow = appendAppControlWorkflowGate(workflow, record("review", "changes_requested"));
  assert.equal(nextAppControlWorkflowGate(workflow), "fix");
  assert.throws(
    () => appendAppControlWorkflowGate(workflow, record("fix", "not_required")),
    /Fix cannot be skipped/u,
  );

  workflow = appendAppControlWorkflowGate(workflow, record("fix"));
  workflow = appendAppControlWorkflowGate(workflow, record("tests"));
  workflow = appendAppControlWorkflowGate(workflow, record("ledger"));
  workflow = appendAppControlWorkflowGate(workflow, record("merge_to_main"));
  assert.equal(nextAppControlWorkflowGate(workflow), null);
  assert.equal(isAppControlWorkerWorkflowResolved(workflow), true);
});

test("fix can be skipped only after a passing review while archive stays manual", () => {
  let workflow = createAppControlWorkerWorkflow();
  workflow = appendAppControlWorkflowGate(workflow, record("review"));
  workflow = appendAppControlWorkflowGate(workflow, record("fix", "not_required"));
  workflow = appendAppControlWorkflowGate(workflow, record("tests"));
  workflow = appendAppControlWorkflowGate(workflow, record("ledger"));
  workflow = appendAppControlWorkflowGate(workflow, record("merge_to_main"));

  assert.equal(canArchiveAppControlWorker(undefined, undefined, "running"), true);
  assert.equal(canArchiveAppControlWorker(workflow, 0, "running"), true);
  assert.equal(canArchiveAppControlWorker(workflow, undefined, "completed"), true);
  assert.equal(canArchiveAppControlWorker(workflow, 200, "completed"), true);
  assert.equal(canCompleteAppControlWorker(workflow, "running"), false);
  assert.equal(canCompleteAppControlWorker(workflow, "completed"), true);
  assert.equal(canCompleteAppControlWorker(workflow, "error"), true);
});

test("tests, ledger, and merge-to-main cannot be skipped", () => {
  let workflow = appendAppControlWorkflowGate(createAppControlWorkerWorkflow(), record("review"));
  workflow = appendAppControlWorkflowGate(workflow, record("fix", "not_required"));
  assert.throws(
    () => appendAppControlWorkflowGate(workflow, record("tests", "not_required")),
    /Only fix/u,
  );
});

test("workflow gate retries are idempotent and request IDs cannot be reused for different data", () => {
  const workflow = createAppControlWorkerWorkflow();
  const review = record("review", "passed", "request-review-1");
  const recorded = appendAppControlWorkflowGate(workflow, review);

  assert.equal(
    appendAppControlWorkflowGate(recorded, {
      ...review,
      requestId: " request-review-1 ",
      verifiedAt: 200,
    }),
    recorded,
  );
  assert.throws(
    () => appendAppControlWorkflowGate(recorded, { ...review, evidence: "Different evidence." }),
    /request id was already used/u,
  );
  assert.throws(
    () => appendAppControlWorkflowGate(recorded, record("fix", "passed", "request-review-1")),
    /request id was already used/u,
  );
});
