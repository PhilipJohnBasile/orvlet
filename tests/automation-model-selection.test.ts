// The model an automation run is submitted with (packages/desktop/src/host/automationModelSelection.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { resolveAutomationSubmissionModelSelection } from "../packages/desktop/src/host/automationModelSelection.ts";

const service = (views: Record<string, unknown>, preferred?: unknown) => ({
  getView: async (input?: { selection?: { modelId: string } }) =>
    (input?.selection ? views[input.selection.modelId] : { preferredSelection: preferred }) as never,
});

test("a model without a thinking option can run an automation", async () => {
  const plain = { providerId: "cloud", modelId: "plain" };
  const selection = await resolveAutomationSubmissionModelSelection({
    selection: plain,
    modelSelectionService: service({ plain: { effectiveSelection: plain } }),
  });
  assert.deepEqual(selection, plain);
});

test("a thinking model still needs its level, and a missing model is refused", async () => {
  await assert.rejects(
    resolveAutomationSubmissionModelSelection({
      selection: { providerId: "cloud", modelId: "thinker" },
      modelSelectionService: service({
        thinker: { effectiveSelection: { providerId: "cloud", modelId: "thinker" }, selectionIssue: "reasoning-level-missing" },
      }),
    }),
    /no usable model/,
  );
  await assert.rejects(
    resolveAutomationSubmissionModelSelection({
      selection: { providerId: "cloud", modelId: "gone" },
      modelSelectionService: service({ gone: { effectiveSelection: null, selectionIssue: "model-not-found" } }),
    }),
    /no usable model/,
  );
  await assert.rejects(
    resolveAutomationSubmissionModelSelection({ modelSelectionService: service({}, undefined) }),
    /no default model/,
  );
  const fixed = { providerId: "cloud", modelId: "fixed", options: { reasoningLevel: "high" } };
  assert.deepEqual(
    await resolveAutomationSubmissionModelSelection({ fixedSelection: fixed, modelSelectionService: service({}) }),
    fixed,
  );
});
