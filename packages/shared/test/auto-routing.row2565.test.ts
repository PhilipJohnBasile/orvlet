// Run with: pnpm exec tsx --test packages/shared/test/auto-routing.row2565.test.ts
// Row 2565 (specs/auto-model-routing-row2565.md): the difficulty classifier, the size a model id
// states, the tier's position among the ranked models, and the reasoning level it asks for.
import assert from "node:assert/strict";
import test from "node:test";
import {
  autoRoutingPosition,
  autoRoutingReasoningLevel,
  classifyAutoRoutingDifficulty,
  describeAutoRoutingDecision,
  modelParameterCount,
  routeAutoModel,
  sameAutoRoutedModel,
  type AutoRoutingCandidate,
} from "../src/auto-routing.js";

const candidates: AutoRoutingCandidate[] = [
  { providerId: "local", modelId: "Qwen3-1.7B", parametersB: modelParameterCount("Qwen3-1.7B"), contextWindow: 32_768 },
  { providerId: "local", modelId: "Qwen3-8B", parametersB: modelParameterCount("Qwen3-8B"), contextWindow: 32_768, reasoningLevels: ["none", "low", "medium", "high"] },
  { providerId: "local", modelId: "Qwen3-27B", parametersB: modelParameterCount("Qwen3-27B"), contextWindow: 131_072 },
];

test("reads the size a model id states", () => {
  assert.equal(modelParameterCount("Qwen3-8B"), 8);
  assert.equal(modelParameterCount("Qwen3-1.7B"), 1.7);
  assert.equal(modelParameterCount("mlx-community/Llama-3.1-70B-Instruct-4bit"), 70);
  assert.equal(modelParameterCount("fixture-model"), null);
  assert.equal(modelParameterCount("orvlet/Qwen3.5-0.8B-4bit"), 0.8);
});

test("classifies a request from its own text", () => {
  assert.equal(classifyAutoRoutingDifficulty({ prompt: "What is a monad?" }).difficulty, "simple");
  const moderate = classifyAutoRoutingDifficulty({ prompt: "Fix the failing test in math.js and explain the cause." });
  assert.equal(moderate.difficulty, "moderate");
  assert.ok(moderate.signals.length >= 1);
  const hard = classifyAutoRoutingDifficulty({
    prompt: `Refactor the scheduler for concurrency and prove there is no race condition.\n${"detail ".repeat(120)}\n\`\`\`ts\nconst a = 1;\n\`\`\`\n\`\`\`ts\nconst b = 2;\n\`\`\``,
  });
  assert.equal(hard.difficulty, "hard");
  assert.ok(hard.signals.length >= 2);
  assert.equal(classifyAutoRoutingDifficulty({ prompt: "hi", planMode: true }).difficulty, "moderate");
});

test("each tier picks the position its difficulty asks for", () => {
  assert.equal(autoRoutingPosition("simple", "standard", 3), 0);
  assert.equal(autoRoutingPosition("moderate", "standard", 3), 1);
  assert.equal(autoRoutingPosition("hard", "standard", 3), 2);
  assert.equal(autoRoutingPosition("simple", "high", 3), 1);
  assert.equal(autoRoutingPosition("hard", "high", 3), 2);
  assert.equal(autoRoutingPosition("simple", "max", 3), 2);
  assert.equal(autoRoutingPosition("moderate", "max", 3), 2);
});

test("the effort tier sets the reasoning level the model declares", () => {
  assert.equal(autoRoutingReasoningLevel(["high", "low", "medium", "none"], "standard"), "none");
  assert.equal(autoRoutingReasoningLevel(["high", "low", "medium", "none"], "high"), "medium");
  assert.equal(autoRoutingReasoningLevel(["high", "low", "medium", "none"], "max"), "high");
  assert.equal(autoRoutingReasoningLevel(undefined, "max"), undefined);
  assert.equal(autoRoutingReasoningLevel(["only"], "max"), "only");
});

test("routes an easy request to the smallest sized model and a hard one to the largest", () => {
  const easy = routeAutoModel({ candidates, tier: "standard", difficulty: "simple" });
  assert.ok(!("problem" in easy));
  assert.equal(easy.model.modelId, "Qwen3-1.7B");
  assert.match(easy.reason, /Simple request: Qwen3-1\.7B of 3 sized models; standard effort/u);
  const hard = routeAutoModel({ candidates, tier: "standard", difficulty: "hard" });
  assert.ok(!("problem" in hard));
  assert.equal(hard.model.modelId, "Qwen3-27B");
  const max = routeAutoModel({ candidates, tier: "max", difficulty: "simple" });
  assert.ok(!("problem" in max));
  assert.equal(max.model.modelId, "Qwen3-27B");
  assert.equal(max.reasoningLevel, undefined, "Qwen3-27B declares no levels; the tier names the model only");
});

test("requires two sized models and never invents one", () => {
  const one = routeAutoModel({ candidates: [candidates[1]!], tier: "standard", difficulty: "simple" });
  assert.ok("problem" in one);
  assert.match(one.problem, /at least two configured models/u);
  const unsized = routeAutoModel({
    candidates: [{ providerId: "p", modelId: "fixture-model", parametersB: null }, candidates[1]!],
    tier: "high",
    difficulty: "hard",
  });
  assert.ok("problem" in unsized);
});

test("describes the decision and compares it with the current selection", () => {
  const decision = routeAutoModel({ candidates, tier: "high", difficulty: "moderate" });
  assert.ok(!("problem" in decision));
  assert.match(describeAutoRoutingDecision(decision), /^Auto route: local\/Qwen3-27B · high · moderate\./u);
  assert.equal(sameAutoRoutedModel(decision, { providerId: decision.model.providerId, modelId: decision.model.modelId }), true);
  assert.equal(sameAutoRoutedModel(decision, { providerId: decision.model.providerId, modelId: decision.model.modelId, reasoningLevel: "low" }), false);
  assert.equal(sameAutoRoutedModel(decision, { providerId: "p", modelId: "x" }), false);
});
