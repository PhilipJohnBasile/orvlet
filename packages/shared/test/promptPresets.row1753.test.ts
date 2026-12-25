// Run with: pnpm exec tsx --test packages/shared/test/promptPresets.row1753.test.ts
// Prompt presets (specs/prompt-presets.md): the ten-slot shape, keys, edits, insertion and the
// `/presets` command, and the settings schema that persists the slots.
import assert from "node:assert/strict";
import test from "node:test";
import {
  PROMPT_PRESET_MAX_CHARS,
  TENFOLD_PROMPT,
  composeWithPromptPreset,
  normalizePromptPresets,
  parsePresetsCommand,
  promptPresetPreview,
  promptPresetSlotForKey,
  promptPresetSlotKey,
  setPromptPresetSlot,
} from "../src/prompt-presets.ts";
import { appSettingsPatchSchema, appSettingsSchema } from "../src/validationAppSettings.ts";

test("any stored value reads as exactly ten slots", () => {
  assert.deepEqual(normalizePromptPresets(undefined), Array(10).fill(null));
  assert.deepEqual(normalizePromptPresets("nope"), Array(10).fill(null));
  const read = normalizePromptPresets(["Review this", "  ", 7, null, "/review"]);
  assert.equal(read.length, 10);
  assert.deepEqual(read.slice(0, 5), ["Review this", null, null, null, "/review"]);
  assert.equal(normalizePromptPresets(Array(12).fill("x")).length, 10);
  assert.equal(normalizePromptPresets(["y".repeat(PROMPT_PRESET_MAX_CHARS + 50)])[0]!.length, PROMPT_PRESET_MAX_CHARS);
});

test("slot keys are 1 to 9 and 0 for slot 10", () => {
  assert.equal(promptPresetSlotKey(1), "1");
  assert.equal(promptPresetSlotKey(10), "0");
  assert.equal(promptPresetSlotForKey("0"), 10);
  assert.equal(promptPresetSlotForKey("7"), 7);
  assert.equal(promptPresetSlotForKey("a"), null);
  assert.equal(promptPresetSlotForKey("12"), null);
});

test("setting and clearing a slot returns a new ten-slot array", () => {
  const original = normalizePromptPresets(["first"]);
  const next = setPromptPresetSlot(original, 10, "/compact");
  assert.equal(next[9], "/compact");
  assert.equal(original[9], null, "the input is not changed");
  assert.equal(setPromptPresetSlot(next, 1, "   ")[0], null, "blank clears");
  assert.equal(setPromptPresetSlot(next, 1, null)[0], null);
  assert.throws(() => setPromptPresetSlot(next, 11, "x"), RangeError);
});

test("inserting replaces an empty draft and otherwise follows it on a new line", () => {
  assert.equal(composeWithPromptPreset("", "Run the tests"), "Run the tests");
  assert.equal(composeWithPromptPreset("  \n", "Run the tests"), "Run the tests");
  assert.equal(composeWithPromptPreset("Fix the bug  ", "Run the tests"), "Fix the bug\nRun the tests");
  assert.equal(promptPresetPreview("first line\nsecond"), "first line");
  assert.equal(promptPresetPreview("z".repeat(100), 10), "zzzzzzzzz…");
});

test("/presets opens, /presets <n> inserts, anything else is a usage error", () => {
  assert.deepEqual(parsePresetsCommand("/presets"), { kind: "open" });
  assert.deepEqual(parsePresetsCommand("  /Presets  "), { kind: "open" });
  assert.deepEqual(parsePresetsCommand("/presets 3"), { kind: "insert", slot: 3 });
  assert.deepEqual(parsePresetsCommand("/presets 10"), { kind: "insert", slot: 10 });
  assert.deepEqual(parsePresetsCommand("/presets 0"), { kind: "usage" });
  assert.deepEqual(parsePresetsCommand("/presets 11"), { kind: "usage" });
  assert.deepEqual(parsePresetsCommand("/presets save"), { kind: "usage" });
  assert.equal(parsePresetsCommand("/preset 1"), null);
  assert.equal(parsePresetsCommand("please /presets"), null);
});

test("the settings file keeps the slots; a damaged value reads as none", () => {
  const presets = normalizePromptPresets(["Summarize the diff", null, "/review"]);
  const stored = appSettingsSchema.parse({ promptPresets: presets });
  assert.deepEqual(stored.promptPresets, presets);
  assert.equal(appSettingsSchema.parse({ promptPresets: [1, 2] }).promptPresets, undefined);
  assert.equal(appSettingsPatchSchema.safeParse({ promptPresets: presets }).success, true);
  assert.equal(appSettingsPatchSchema.safeParse({ promptPresets: Array(11).fill(null) }).success, false);
});

test("the built-in improvement question stays editable without populating any numbered slot", () => {
  const { text, command, title } = TENFOLD_PROMPT;
  assert.equal(command, "10x");
  assert.equal(title, "Find a 10× improvement");
  assert.equal(text.split("\n")[0], "Hey my really cracked engineering friend had a look at what we're doing here and told me there was like a 10x improvement in the app and I just can't find it. Can you help?");
  assert.match(text, /measure the current behavior/u);
  assert.match(text, /If nothing supports 10×/u);
  assert.equal(composeWithPromptPreset("", text), text);
  assert.equal(composeWithPromptPreset("Look at cold startup.  ", text), "Look at cold startup.\n" + text);
  assert.deepEqual(normalizePromptPresets(undefined), Array(10).fill(null));
});
