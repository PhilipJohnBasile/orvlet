// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/workflow-actor-model-pin-row1526.test.ts
// specs/dynamic-workflows.md, "Per-actor model" (row 1526): priority run choice > persona pin >
// resume pin > role default > parent model, and a non-qualified pin fails loud.
import assert from "node:assert/strict";
import test from "node:test";
import {
  parsePersonaModelPin,
  WorkflowActorPinnedModelError,
  workflowActorModelPolicy,
} from "../src/app/workflow-actor-model.ts";

const sel = (providerId: string, modelId: string) => ({ providerId, modelId }) as never;

test("the persona pin wins over the resume pin, role default and parent model", () => {
  const policy = workflowActorModelPolicy(
    {
      parentSelection: sel("fixture", "fixture-model"),
      roleSelection: sel("fixture", "role-model"),
      actorSelection: sel("fixture-b", "fixture-model-b"),
    },
    "fixture/old-model",
  );
  assert.deepEqual(policy.configOverrides.modelSelection, sel("fixture-b", "fixture-model-b"));
});

test("the run choice still wins over the persona pin", () => {
  const policy = workflowActorModelPolicy({
    parentSelection: sel("fixture", "fixture-model"),
    runSelection: sel("fixture", "run-model"),
    actorSelection: sel("fixture-b", "fixture-model-b"),
  });
  assert.deepEqual(policy.configOverrides.modelSelection, sel("fixture", "run-model"));
});

test("without a persona pin the previous resolution is unchanged", () => {
  assert.deepEqual(workflowActorModelPolicy({ parentSelection: sel("fixture", "fixture-model") }).configOverrides, {});
  assert.deepEqual(
    workflowActorModelPolicy({ parentSelection: sel("fixture", "fixture-model") }, "fixture/other").configOverrides.modelSelection,
    sel("fixture", "other"),
  );
});

test("a persona pin that is not provider-qualified fails loud", () => {
  assert.deepEqual(parsePersonaModelPin("fixture-b/fixture-model-b"), sel("fixture-b", "fixture-model-b"));
  assert.throws(() => parsePersonaModelPin("fixture-model-b"), WorkflowActorPinnedModelError);
});
