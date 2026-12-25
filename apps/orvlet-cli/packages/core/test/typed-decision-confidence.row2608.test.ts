// Run with: pnpm exec tsx --experimental-test-module-mocks --test apps/orvlet-cli/packages/core/test/typed-decision-confidence.row2608.test.ts
// Row 2608: a typed decision through the runtime executor keeps the provider's reported token
// confidence on DecisionResult, so the notice can show a real number instead of "none reported".
import assert from "node:assert/strict";
import test, { mock } from "node:test";

const executorInputs: Record<string, unknown>[] = [];
mock.module(new URL("../src/runtime/methods/workspace-generate-text.ts", import.meta.url), {
  namedExports: {
    generateWorkspaceText: async function (input: Record<string, unknown>) {
      executorInputs.push(input);
      return {
        text: '{"answer": true}',
        finishReason: "stop",
        selection: { providerId: "orvlet-engine", modelId: "local" },
        providerMetadata: {
          orvletTokenConfidence: { tokens: 3, meanLogprob: -0.032, confidence: 0.968, lowTokens: 0 },
        },
      };
    },
  },
});

const { decide } = await import("../src/runtime/methods/decision.ts");

function runtime() {
  return {
    config: { taskType: "main" },
    sessionId: "sess_confidence",
    promptCacheGeneration: 0,
    getSessionModelSelection: () => ({ providerId: "orvlet-engine", modelId: "local" }),
    modelFactory: () => ({
      providerId: "orvlet-engine",
      modelId: "local",
      properties: { supportsJsonSchemaOutput: true, inputFormat: { supportsImage: false } },
      generateText: async () => assert.fail("the mocked executor answers"),
      streamText: () => assert.fail("the mocked executor answers"),
    }),
  };
}

test("row 2608: the executor's provider confidence reaches the decision result", async () => {
  const result = await decide.call(runtime() as never, {
    question: "Ship it?",
    options: { type: "boolean" },
  });
  assert.deepEqual(result, {
    status: "decided",
    choice: true,
    index: 0,
    model: { providerId: "orvlet-engine", modelId: "local" },
    constrained: true,
    confidence: 0.968,
  });
});

test("row 2608: the decision request asks for its reply's token confidence", async () => {
  await decide.call(runtime() as never, { question: "Ship it?", options: { type: "boolean" } });
  const last = executorInputs.at(-1) as Record<string, unknown>;
  assert.equal(last.decisionTokenConfidence, true, "the decision asks for log-probabilities whatever the task routing says");
});
