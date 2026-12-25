import assert from "node:assert/strict";
import { test } from "node:test";
import { indentUnitForSetting, normalizeFileEditorSettings } from "../src/lib/fileEditorSettings.js";

test("indent setting overrides or follows the detected unit", () => {
  assert.equal(indentUnitForSetting("auto", "    "), "    ");
  assert.equal(indentUnitForSetting("tab", "  "), "\t");
  assert.equal(indentUnitForSetting("8", "\t"), "        ");
});

test("an unknown stored indent style falls back to auto and other settings are kept", () => {
  const settings = normalizeFileEditorSettings({ indentStyle: "7", autoSave: false });
  assert.equal(settings.indentStyle, "auto");
  assert.equal(settings.autoSave, false);
  assert.equal(normalizeFileEditorSettings({ indentStyle: "tab" }).indentStyle, "tab");
});
