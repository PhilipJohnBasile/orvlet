// Run with: pnpm exec tsx --test packages/ui/test/editorSaveMode.test.ts
// Row 1913 (specs/file-editor.md, "Auto save and manual save"): Auto save defaults on; off shows
// Save and Cancel, and a file changed on disk offers Override or Discard.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  AUTO_SAVE_DELAY_MS,
  autoSaveAttemptKey,
  saveModeLabels,
  shouldAutoSave,
} from "../src/file-editor/editorSaveMode.js";
import { DEFAULT_FILE_EDITOR_SETTINGS, normalizeFileEditorSettings } from "../src/lib/fileEditorSettings.js";

const base = { autoSave: true, dirty: true, loading: false, saving: false, conflict: false, held: false };

test("Auto save is on by default and an older stored value without it reads as on", () => {
  assert.equal(DEFAULT_FILE_EDITOR_SETTINGS.autoSave, true);
  assert.equal(normalizeFileEditorSettings({ vimMode: true }).autoSave, true);
  assert.equal(normalizeFileEditorSettings({ autoSave: false }).autoSave, false);
  assert.equal(normalizeFileEditorSettings({ autoSave: "no" }).autoSave, true);
  assert.equal(normalizeFileEditorSettings({ autoSave: false, vimMode: true }).vimMode, true);
  assert.equal(AUTO_SAVE_DELAY_MS, 1_000);
});

test("auto save writes only a dirty, settled draft with no prompt or review in the way", () => {
  assert.equal(shouldAutoSave(base), true);
  assert.equal(shouldAutoSave({ ...base, autoSave: false }), false);
  for (const blocker of [{ dirty: false }, { loading: true }, { saving: true }, { conflict: true }, { held: true }]) {
    assert.equal(shouldAutoSave({ ...base, ...blocker }), false, JSON.stringify(blocker));
  }
});

test("a draft text already tried on the same disk version has the same attempt key", () => {
  const draft = { text: "hello", version: { sha256: "a" } };
  assert.equal(autoSaveAttemptKey(draft), autoSaveAttemptKey({ ...draft }));
  assert.notEqual(autoSaveAttemptKey(draft), autoSaveAttemptKey({ ...draft, text: "hello!" }));
  assert.notEqual(autoSaveAttemptKey(draft), autoSaveAttemptKey({ ...draft, version: { sha256: "b" } }));
});

test("Auto save off shows Save and Cancel and the Override / Discard conflict choices", () => {
  const manual = saveModeLabels(false);
  assert.deepEqual(manual.toolbar, ["save", "cancel"]);
  assert.deepEqual(manual.conflict, ["compare", "override", "discard"]);
  const auto = saveModeLabels(true);
  assert.deepEqual(auto.toolbar, ["save"]);
  assert.ok(!auto.conflict.includes("discard"));
});

test("the editor, its settings row and the auto-save hook are wired together", () => {
  const editor = readFileSync(new URL("../src/file-editor/FileEditor.tsx", import.meta.url), "utf8");
  assert.match(editor, /useEditorAutoSave\(\{[\s\S]*autoSave: editorSettings\.autoSave/);
  assert.match(editor, /data-testid="file-editor-cancel"/);
  assert.match(editor, /data-testid="file-editor-conflict-discard"/);
  const settings = readFileSync(new URL("../src/settings/FileEditorSettingsGroup.tsx", import.meta.url), "utf8");
  assert.match(settings, /toggle\("autoSave", "Auto save"/);
});
