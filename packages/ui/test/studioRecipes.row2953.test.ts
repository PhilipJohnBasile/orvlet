// specs/studio.md S-2/S-3. Run: pnpm exec tsx --test packages/ui/test/studioRecipes.row2953.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { STUDIO_OUTCOMES, defaultRecipeName, expectedOutputBytes, forkPrefill, outcomeRecipe, recipeForJob } from "../src/studio/studioRecipes.ts";

test("six outcome cards cover the design's six questions", () => {
  assert.deepEqual(STUDIO_OUTCOMES.map((card) => card.id), ["better", "smaller", "combine", "compare", "convert", "scratch"]);
  assert.equal(outcomeRecipe("smaller"), "optimize");
  assert.equal(outcomeRecipe("combine"), "combine");
  assert.equal(outcomeRecipe("scratch"), "scratch");
  assert.equal(outcomeRecipe("compare"), "compare");
});

test("every recipe job maps back to its Studio recipe", () => {
  assert.equal(recipeForJob({ kind: "train" }), "better");
  assert.equal(recipeForJob({ kind: "fuse" }), "combine");
  assert.equal(recipeForJob({ kind: "quantize" }), "optimize");
  assert.equal(recipeForJob({ kind: "prune" }), "optimize");
  assert.equal(recipeForJob({ kind: "distill" }), "optimize");
  assert.equal(recipeForJob({ kind: "pretrain" }), "scratch");
  assert.equal(recipeForJob({ kind: "environment" }), undefined);
});

test("a fork keeps the recipe's model, adapter and quantization, and asks for data again", () => {
  const base = { id: "j1", name: "law-v1", state: "completed", createdAt: 1, updatedAt: 2, attempt: 1 } as const;
  assert.deepEqual(forkPrefill({ ...base, kind: "fuse", adapterId: "a1", baseModel: "orvlet/base" }), { recipe: "combine", adapterId: "a1", name: "law-v1 fork" });
  assert.equal(forkPrefill({ ...base, kind: "quantize", baseModel: "orvlet/model", bits: 4, groupSize: 64 })?.method, "quantize");
  assert.equal(forkPrefill({ ...base, kind: "quantize", baseModel: "orvlet/model", bits: 4, groupSize: 64 })?.bits, 4);
  assert.equal(forkPrefill({ ...base, kind: "distill", baseModel: "orvlet/student" })?.method, "distill");
  assert.equal(forkPrefill({ ...base, kind: "prune", baseModel: "orvlet/model" })?.method, "prune");
  assert.equal(forkPrefill({ ...base, kind: "pretrain" })?.recipe, "scratch");
});

test("the expected output size shrinks with the bits and keeps scale overhead", () => {
  assert.equal(expectedOutputBytes(undefined, 4), undefined);
  const four = expectedOutputBytes(8_000_000_000, 4, 64)!;
  const eight = expectedOutputBytes(8_000_000_000, 8, 64)!;
  assert.ok(four < eight);
  assert.ok(four < 8_000_000_000);
  assert.match(defaultRecipeName("mlx-community/Qwen3 0.6B", "optimize", "prune"), /pruned$/u);
  assert.match(defaultRecipeName("mlx-community/Qwen3 0.6B", "optimize", "distill"), /distilled$/u);
  assert.match(defaultRecipeName(undefined, "scratch"), /tiny$/u);
});
