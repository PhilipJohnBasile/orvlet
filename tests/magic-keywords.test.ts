// Run with: pnpm exec tsx --test tests/magic-keywords.test.ts
// specs/magic-keywords.md: matching, validation and applying an effect to a submission.
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyMagicKeywordEffect,
  combineMagicKeywordEffects,
  findMagicKeywords,
  normalizeMagicKeywords,
  validateMagicKeywords,
  type MagicKeyword,
  type MagicKeywordModelInfo,
} from "../packages/shared/src/magic-keywords.ts";
import { appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";

const ultrathink: MagicKeyword = { id: "k1", word: "ultrathink", reasoningLevel: "high" };
const quick: MagicKeyword = { id: "k2", word: "quick", reasoningLevel: "low", model: { providerId: "local", modelId: "small" } };
const models: MagicKeywordModelInfo[] = [
  { providerId: "cloud", modelId: "big", enabled: true, reasoningLevels: ["low", "medium", "high"] },
  { providerId: "local", modelId: "small", enabled: true, reasoningLevels: ["default", "low"] },
  { providerId: "local", modelId: "off", enabled: false, reasoningLevels: ["low"] },
];

test("keywords match as whole words, ignoring case and code", () => {
  const keywords = [ultrathink, quick];
  assert.deepEqual(findMagicKeywords("Please ULTRATHINK about this", keywords).map((k) => k.id), ["k1"]);
  assert.deepEqual(findMagicKeywords("ultrathinking is not it", keywords), []);
  assert.deepEqual(findMagicKeywords("pre-ultrathink or ultrathink_x", keywords), []);
  assert.deepEqual(findMagicKeywords("run `quick` and\n```\nultrathink\n```", keywords), []);
  assert.deepEqual(findMagicKeywords("quick, then ultrathink.", keywords).map((k) => k.id), ["k1", "k2"], "settings order");
});

test("the first keyword in settings order wins per field", () => {
  const effect = combineMagicKeywordEffects([ultrathink, quick]);
  assert.deepEqual(effect.reasoningLevel, { level: "high", keywordId: "k1" });
  assert.deepEqual(effect.model, { providerId: "local", modelId: "small", keywordId: "k2" });
});

test("validation: word format, duplicates, an effect is required, at most 20", () => {
  assert.equal(validateMagicKeywords([ultrathink, quick]).ok, true);
  assert.equal(validateMagicKeywords([{ id: "a", word: "x", reasoningLevel: "high" }]).ok, false);
  assert.equal(validateMagicKeywords([{ id: "a", word: "two words", reasoningLevel: "high" }]).ok, false);
  assert.equal(validateMagicKeywords([{ id: "a", word: "nothing" }]).ok, false);
  const duplicate = validateMagicKeywords([ultrathink, { ...ultrathink, id: "k9", word: "UltraThink" }]);
  assert.equal(duplicate.ok, false);
  const many = Array.from({ length: 21 }, (_, index) => ({ id: `k${index}`, word: `word${index}`, reasoningLevel: "low" }));
  assert.equal(validateMagicKeywords(many).ok, false);
  // Stored values are read entry by entry: bad and duplicate entries are dropped.
  assert.deepEqual(
    normalizeMagicKeywords([ultrathink, { id: "bad" }, { ...ultrathink, id: "dup" }, quick]).map((k) => k.id),
    ["k1", "k2"],
  );
  // A keyword cannot carry anything but a model and a reasoning effort.
  assert.equal(validateMagicKeywords([{ ...ultrathink, mode: "yolo" }]).ok, false);
});

test("app settings keep valid keywords and drop a bad entry without losing others", () => {
  const settings = appSettingsSchema.parse({
    magicKeywords: [ultrathink, { id: "bad", word: "!" }],
    defaultAgentProfileId: "orchestrator",
  });
  assert.deepEqual(settings.magicKeywords?.map((k) => k.word), ["ultrathink"]);
  assert.equal(settings.defaultAgentProfileId, "orchestrator");
  assert.equal(appSettingsSchema.parse({ defaultAgentProfileId: "reviewer" }).defaultAgentProfileId, undefined);
});

test("applying: reasoning only when offered; model only when configured and enabled", () => {
  const selection = { providerId: "cloud", modelId: "big", options: { reasoningLevel: "medium" } };
  const high = applyMagicKeywordEffect(selection, combineMagicKeywordEffects([ultrathink]), models);
  assert.equal(high.applied, true);
  assert.deepEqual(high.selection, { providerId: "cloud", modelId: "big", options: { reasoningLevel: "high" } });

  const onSmall = applyMagicKeywordEffect(
    { providerId: "local", modelId: "small", options: { reasoningLevel: "default" } },
    combineMagicKeywordEffects([ultrathink]),
    models,
  );
  assert.equal(onSmall.applied, false);
  assert.deepEqual(onSmall.skipped, [{ field: "reasoningLevel", keywordId: "k1", reason: "notOffered", modelId: "small" }]);

  const switched = applyMagicKeywordEffect(selection, combineMagicKeywordEffects([quick]), models);
  assert.deepEqual(switched.selection, { providerId: "local", modelId: "small", options: { reasoningLevel: "low" } });

  const disabled = applyMagicKeywordEffect(
    selection,
    combineMagicKeywordEffects([{ id: "k3", word: "off", model: { providerId: "local", modelId: "off" } }]),
    models,
  );
  assert.equal(disabled.applied, false);
  assert.equal(disabled.selection, selection);
  assert.deepEqual(disabled.skipped, [{ field: "model", keywordId: "k3", reason: "notConfigured" }]);
});

test("behavior keywords add their instruction to the message, visibly and in settings order", async () => {
  const { appendMagicKeywordInstructions, SUGGESTED_MAGIC_KEYWORDS } = await import("../packages/shared/src/magic-keywords.ts");
  const orchestrate: MagicKeyword = { id: "k3", word: "orchestrate", instruction: "Run the parts in parallel with subagents." };
  const tidy: MagicKeyword = { id: "k4", word: "tidy", instruction: "Keep the diff minimal.", reasoningLevel: "low" };
  assert.equal(validateMagicKeywords([orchestrate, tidy]).ok, true);
  assert.equal(validateMagicKeywords([{ id: "a", word: "long", instruction: "x".repeat(1_001) }]).ok, false);
  assert.equal(validateMagicKeywords([{ id: "a", word: "blank", instruction: "   " }]).ok, false);
  // Still nothing but model, reasoning and instruction: no mode, plan or tool change.
  assert.equal(validateMagicKeywords([{ ...orchestrate, planEnabled: true }]).ok, false);
  const matches = findMagicKeywords("tidy up and orchestrate the migration", [orchestrate, tidy]);
  assert.equal(
    appendMagicKeywordInstructions("tidy up and orchestrate the migration  ", matches),
    "tidy up and orchestrate the migration\n\n[orchestrate] Run the parts in parallel with subagents.\n[tidy] Keep the diff minimal.",
  );
  assert.equal(appendMagicKeywordInstructions("ultrathink please", [ultrathink]), "ultrathink please");
  // An instruction-only keyword leaves the model selection alone.
  const selection = { providerId: "cloud", modelId: "big", options: { reasoningLevel: "medium" } };
  assert.equal(applyMagicKeywordEffect(selection, combineMagicKeywordEffects([orchestrate]), models).applied, false);
  assert.ok(SUGGESTED_MAGIC_KEYWORDS.some((keyword) => keyword.word === "orchestrate" && keyword.instruction));
});

// Row 2476: "Apply reasoning levels from keywords" off removes only the reasoning effect.
test("withoutReasoningEffects drops the reasoning level and keywords left with no effect", async () => {
  const { withoutReasoningEffects, findMagicKeywords, combineMagicKeywordEffects } = await import("../packages/shared/src/magic-keywords.ts");
  const keywords = [
    { id: "a", word: "ultrathink", reasoningLevel: "high" },
    { id: "b", word: "quick", reasoningLevel: "low", model: { providerId: "p", modelId: "small" } },
    { id: "c", word: "orchestrate", instruction: "Run in parallel." },
  ] as never[];
  const stripped = withoutReasoningEffects(keywords);
  assert.deepEqual(stripped.map((k: { word: string }) => k.word), ["quick", "orchestrate"]);
  assert.equal("reasoningLevel" in stripped[0]!, false);
  const text = "ultrathink about this, quick and orchestrate";
  assert.equal(combineMagicKeywordEffects(findMagicKeywords(text, keywords)).reasoningLevel?.level, "high");
  const off = combineMagicKeywordEffects(findMagicKeywords(text, stripped));
  assert.equal(off.reasoningLevel, undefined);
  assert.equal(off.model?.modelId, "small");
  assert.deepEqual(findMagicKeywords("ultrathink", stripped), []);
});
