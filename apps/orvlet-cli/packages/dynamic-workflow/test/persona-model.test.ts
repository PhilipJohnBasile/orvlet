// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/dynamic-workflow/test/persona-model.test.ts
// specs/dynamic-workflows.md, "Per-actor model" (row 1526): `agent(name, { model })` compiles
// against the facade, and the engine refuses a model pin that is not a bounded
// provider-qualified selection.
import assert from "node:assert/strict";
import test from "node:test";
import { analyzeWorkflowScript } from "../src/analysis/analyze.ts";
import { personaModelProblem } from "../src/engine/persona.ts";

test("a persona with a provider pin compiles, for two actors on two providers", () => {
  const result = analyzeWorkflowScript(
    `phase("Work");\nconst a = agent("alpha", { model: "fixture/fixture-model" });\nconst b = agent("beta", { model: "fixture-b/fixture-model-b" });\nconst out = await Promise.all([a.ask("A"), b.ask("B")]);\nreturn out;`,
  );
  assert.deepEqual(result.diagnostics.map((diagnostic) => diagnostic.message), []);
  const wrongType = analyzeWorkflowScript(
    `phase("Work");\nconst out = await agent("alpha", { model: 7 }).ask("x");\nreturn out;`,
  );
  assert.equal(wrongType.ok, false, "model must be a string selection");
});

test("the engine accepts only a bounded provider-qualified selection", () => {
  assert.equal(personaModelProblem(undefined), undefined);
  assert.equal(personaModelProblem("fixture/fixture-model"), undefined);
  assert.equal(personaModelProblem("local/qwen3-coder:30b"), undefined);
  assert.match(String(personaModelProblem("fixture-model")), /providerId\/modelId/u);
  assert.match(String(personaModelProblem("/fixture-model")), /providerId\/modelId/u);
  assert.match(String(personaModelProblem("fixture/")), /providerId\/modelId/u);
  assert.match(String(personaModelProblem("fixture / model")), /providerId\/modelId/u);
  assert.match(String(personaModelProblem(7)), /providerId\/modelId/u);
  assert.match(String(personaModelProblem(`p/${"m".repeat(520)}`)), /at most 512/u);
});
