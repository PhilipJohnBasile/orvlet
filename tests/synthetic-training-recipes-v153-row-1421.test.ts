import assert from "node:assert/strict";
import test from "node:test";
import {
  mapSyntheticTrainingRecord,
  renderSyntheticTrainingPrompt,
  syntheticTrainingRecipeDraftSchema,
  syntheticTrainingRunSchema,
  type SyntheticTrainingRecipeDraft,
} from "../packages/shared/src/train-and-export/syntheticRecipesV153Row1421.ts";

const recipe: SyntheticTrainingRecipeDraft = {
  title: "Explain a topic at varied difficulty",
  systemPrompt: "Write one original explanation. Return only the answer.",
  promptTemplate: "Explain {{seed}} at {{difficulty}} difficulty. Item {{sampleIndex}}.",
  difficulty: "medium",
  outputMapping: { format: "completions", promptField: "prompt", responseField: "completion" },
  temperature: 0.7,
  maxOutputTokens: 512,
};

test("synthetic recipe schema rejects unknown placeholders, hidden fields and unbounded requests", () => {
  assert.equal(syntheticTrainingRecipeDraftSchema.safeParse(recipe).success, true);
  assert.equal(syntheticTrainingRecipeDraftSchema.safeParse({ ...recipe, promptTemplate: "Explain {{seed}} for {{system}}." }).success, false);
  assert.equal(syntheticTrainingRecipeDraftSchema.safeParse({ ...recipe, promptTemplate: "Explain {{seed" }).success, false);
  assert.equal(syntheticTrainingRecipeDraftSchema.safeParse({ ...recipe, maxOutputTokens: 1025 }).success, false);
  assert.equal(syntheticTrainingRecipeDraftSchema.safeParse({ ...recipe, sampleCount: 100 }).success, false);
  assert.equal(syntheticTrainingRecipeDraftSchema.safeParse({ ...recipe, temperature: Number.NaN }).success, false);
  assert.equal(syntheticTrainingRecipeDraftSchema.safeParse({ ...recipe, extra: true }).success, false);
});

test("template rendering inserts user seed literally in one pass", () => {
  assert.equal(
    renderSyntheticTrainingPrompt(recipe, "{{sampleIndex}} & photosynthesis", 3),
    "Explain {{sampleIndex}} & photosynthesis at medium difficulty. Item 3.",
  );
  assert.throws(() => renderSyntheticTrainingPrompt(recipe, "\u0000", 1), /Seed text/u);
  assert.throws(() => renderSyntheticTrainingPrompt(recipe, "seed", 11), /Sample index/u);
});

test("output mappings serialize to the three existing SFT record shapes", () => {
  assert.deepEqual(mapSyntheticTrainingRecord({ format: "text", responseField: "text" }, "prompt", "answer"), { text: "answer" });
  assert.deepEqual(
    mapSyntheticTrainingRecord({ format: "chat", promptField: "messages.user.content", responseField: "messages.assistant.content" }, "prompt", "answer"),
    { messages: [{ role: "user", content: "prompt" }, { role: "assistant", content: "answer" }] },
  );
  assert.deepEqual(
    mapSyntheticTrainingRecord({ format: "completions", promptField: "prompt", responseField: "completion" }, "prompt", "answer"),
    { prompt: "prompt", completion: "answer" },
  );
  assert.throws(() => mapSyntheticTrainingRecord({ format: "text", responseField: "text" }, "prompt", " "), /non-empty/u);
});

test("run schema preserves sequential order and rejects rows outside the requested count", () => {
  const id = "1f172ead-d648-4878-9041-4443bb7eeb11";
  const run = {
    id,
    requestId: "a2280906-b555-4368-9256-9e2a807315ec",
    recipeId: id,
    recipeSHA256: "a".repeat(64),
    recipe: { ...recipe, id, createdAt: 1, updatedAt: 1 },
    modelId: "orvlet-engine/example-local-model",
    seed: "a topic",
    sampleCount: 2,
    maxOutputTokens: 512,
    createdAt: 1,
    status: "complete",
    samples: [],
  };
  assert.equal(syntheticTrainingRunSchema.safeParse(run).success, true);
  assert.equal(syntheticTrainingRunSchema.safeParse({ ...run, samples: Array.from({ length: 3 }, (_, index) => ({ id, sampleIndex: index + 1 })) }).success, false);
});
