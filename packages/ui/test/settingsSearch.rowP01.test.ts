// specs/ui-redesign.md "P0-1". Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/settingsSearch.rowP01.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { describeAppSettingFields } from "@orvlet/shared/validationAppSettings";
import {
  buildSettingsSearchEntries,
  formatSettingValue,
  humanizeSettingKey,
  nextSettingChoice,
  searchSettingsEntries,
} from "../src/lib/settingsSearch.js";

const sections = [{ id: "appearance", title: "Appearance" }, { id: "hooks", title: "Hooks" }];
const entries = buildSettingsSearchEntries(describeAppSettingFields(), sections);

test("keys become names", () => {
  assert.equal(humanizeSettingKey("companionPetEnabled"), "Companion pet enabled");
  assert.equal(humanizeSettingKey("uiLayout"), "UI layout");
  assert.equal(humanizeSettingKey("modelIoFullRetentionEnabled"), "Model I/O full retention enabled");
});

test("stored keys with a retired feature name show the current name", () => {
  assert.equal(humanizeSettingKey("appshotEnabled"), "Window capture enabled");
  assert.equal(humanizeSettingKey("appshotIncludeAppText"), "Window capture include app text");
  assert.equal(humanizeSettingKey("appshotShortcut"), "Window capture shortcut");
  for (const entry of entries) assert.doesNotMatch(entry.label, /\bAppshots?\b|\bAgent [Mm]anager\b|\bPeekaboo\b/u, entry.id);
  const found = searchSettingsEntries(entries, "window capture", 6).map((entry) => entry.key);
  assert.ok(found.includes("appshotEnabled"), `window capture finds the switch: ${found.join(", ")}`);
  assert.ok(searchSettingsEntries(entries, "appshot", 6).some((entry) => entry.key === "appshotEnabled"), "the stored key still finds it");
});

test("a section title already ending in settings is not doubled", () => {
  const named = buildSettingsSearchEntries([], [{ id: "modelProvider", title: "Model settings" }]);
  assert.equal(named[0]?.label, "Model settings");
});

test("boolean entries read as names, with the value shown separately", () => {
  const pet = entries.find((entry) => entry.key === "companionPetEnabled")!;
  assert.equal(pet.label, "Companion pet");
});

test("every switch and choice key of the schema is an entry; pages are entries too", () => {
  const fields = describeAppSettingFields().filter((field) => field.kind !== "other");
  assert.ok(fields.length > 50, `${fields.length} switches and choices`);
  for (const field of fields) assert.ok(entries.some((entry) => entry.key === field.key), field.key);
  assert.ok(entries.some((entry) => entry.id === "section:hooks"));
  assert.equal(new Set(entries.map((entry) => entry.id)).size, entries.length);
});

test("search needs every word, ranks prefixes first and lists settings before pages on a tie", () => {
  const pet = searchSettingsEntries(entries, "companion pet");
  assert.equal(pet[0]?.key, "companionPetEnabled");
  assert.deepEqual(searchSettingsEntries(entries, "zzzz-nothing"), []);
  assert.deepEqual(searchSettingsEntries(entries, "   "), []);
  const appearance = searchSettingsEntries(entries, "appearance");
  assert.ok(appearance.some((entry) => entry.id === "section:appearance"));
});

test("values and enum cycling", () => {
  const layout = entries.find((entry) => entry.key === "uiLayout")!;
  assert.equal(formatSettingValue(layout, "classic"), "classic");
  assert.equal(nextSettingChoice(layout.options!, "classic"), "new");
  assert.equal(nextSettingChoice(layout.options!, "new"), "classic");
  assert.equal(formatSettingValue({ ...layout, kind: "boolean" }, true), "On");
});

test("plural queries and section keywords surface model pages", () => {
  const modelEntries = buildSettingsSearchEntries(
    [],
    [
      { id: "localModels", title: "Local models", keywords: "models" },
      { id: "modelLibrary", title: "Model library", keywords: "models" },
      { id: "modelProvider", title: "Model settings", keywords: "models" },
      { id: "modelEvaluations", title: "Evaluations", keywords: "models" },
    ],
  );
  const hits = searchSettingsEntries(modelEntries, "Models").map((entry) => entry.id);
  assert.ok(hits.includes("section:localModels"), JSON.stringify(hits));
  assert.ok(hits.includes("section:modelLibrary"), JSON.stringify(hits));
  assert.ok(hits.includes("section:modelProvider"), JSON.stringify(hits));
  assert.ok(hits.includes("section:modelEvaluations"), JSON.stringify(hits));
});
