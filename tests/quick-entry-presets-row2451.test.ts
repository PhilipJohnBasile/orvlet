// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/quick-entry-presets-row2451.test.ts
// Row 2451: `/command` ask presets fix the model and the system prompt, the panel parses them and Main
// only uses the presets it was told; a pasted image travels with the question.
import assert from "node:assert/strict";
import test from "node:test";
import {
  parseQuickEntryPreset,
  quickEntryPresetLabel,
  quickEntryPresetSchema,
  quickEntryPresetSuggestions,
  quickEntryPresetsSchema,
  quickEntrySubmitSchema,
  type QuickEntryPreset,
} from "../packages/shared/src/index.ts";

const review: QuickEntryPreset = {
  command: "review",
  profile: "Reviewer",
  providerId: "orvlet-engine",
  modelId: "orvlet/qwen3-8b",
};
const terse: QuickEntryPreset = { command: "terse", profile: "Terse" };

test("row 2451: a preset fixes a model only with both a provider and a model", () => {
  assert.equal(quickEntryPresetSchema.safeParse({ command: "a", profile: "p" }).success, true);
  assert.equal(quickEntryPresetSchema.safeParse({ command: "a", profile: "p", providerId: "x" }).success, false);
  assert.equal(quickEntryPresetSchema.safeParse({ command: "A", profile: "p" }).success, false);
  assert.equal(quickEntryPresetsSchema.safeParse([review, { ...terse, command: "review" }]).success, false);
});

test("row 2451: `/command` at the start of the question picks its preset and is removed from the text", () => {
  const parsed = parseQuickEntryPreset("/review is this safe?", [review, terse]);
  assert.equal(parsed?.preset.command, "review");
  assert.equal(parsed?.text, "is this safe?");
  // The command alone asks nothing else; the panel then sends the whole command text.
  assert.deepEqual(parseQuickEntryPreset("/terse", [review, terse]), { preset: terse, text: "" });
  // An unknown command stays part of the question, so nothing is silently dropped.
  assert.equal(parseQuickEntryPreset("/nope why?", [review]), undefined);
  assert.equal(parseQuickEntryPreset("why /review?", [review]), undefined);
});

test("row 2451: the menu matches on the command prefix", () => {
  assert.deepEqual(quickEntryPresetSuggestions("re", [review, terse]).map((preset) => preset.command), ["review"]);
  assert.deepEqual(quickEntryPresetSuggestions("", [review, terse]).map((preset) => preset.command), ["review", "terse"]);
  assert.deepEqual(quickEntryPresetSuggestions("x", [review, terse]), []);
  assert.equal(quickEntryPresetLabel(review), "/review · qwen3-8b");
  assert.equal(quickEntryPresetLabel({ command: "terse", label: "Terse answers" }), "Terse answers");
});

test("row 2451: a submission carries an optional preset command and a pasted image", () => {
  const base = { text: "is this safe?", mode: "ask" as const, preset: "review" };
  assert.equal(quickEntrySubmitSchema.safeParse(base).success, true);
  const image = { dataBase64: "AAAA", mime: "image/png" as const, fileName: "shot.png" };
  assert.equal(quickEntrySubmitSchema.safeParse({ ...base, image }).success, true);
  // An image alone is a question; neither text nor image is not.
  assert.equal(quickEntrySubmitSchema.safeParse({ text: "", mode: "ask", image }).success, true);
  assert.equal(quickEntrySubmitSchema.safeParse({ text: "   ", mode: "ask" }).success, false);
  assert.equal(
    quickEntrySubmitSchema.safeParse({ ...base, image: { ...image, mime: "image/tiff" } }).success,
    false,
    "only the supported image types are accepted",
  );
});
