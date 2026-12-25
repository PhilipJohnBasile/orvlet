// Run from packages/ui with: pnpm exec tsx --test test/fileEditor.test.ts
// Editing files in the Files pane (specs/file-editor.md): line endings, indentation, find and drafts.
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyLineEnding,
  detectIndentUnit,
  detectLineEnding,
  findMatches,
  getFileEditorDraftKey,
  indentEdit,
  isDraftDirty,
  lineOfOffset,
  nextMatchIndex,
  outdentEdit,
  toEditorText,
  useFileEditorDraftStore,
} from "@/lib/fileEditor.js";

import {
  COMPLETION_DELAY_MIN_MS,
  DEFAULT_FILE_EDITOR_SETTINGS,
  normalizeFileEditorSettings,
} from "@/lib/fileEditorSettings.js";

test("file editor settings preserve existing preferences and validate the optional completion model pair", () => {
  assert.equal(COMPLETION_DELAY_MIN_MS, 0);
  assert.equal(DEFAULT_FILE_EDITOR_SETTINGS.completionDelayMs, 30);
  assert.equal(normalizeFileEditorSettings({ completionDelayMs: 0 }).completionDelayMs, 0);
  assert.equal(normalizeFileEditorSettings({ completionDelayMs: 30 }).completionDelayMs, 30);
  assert.equal(normalizeFileEditorSettings({ completionDelayMs: -10 }).completionDelayMs, 0);
  const saved = { vimMode: true, completionDelayMs: 420, inlineCompletionConsentProviderIds: ["remote"] };
  const previous = normalizeFileEditorSettings(saved);
  assert.equal(previous.completionModel, null);
  assert.equal(previous.vimMode, true);
  assert.equal(previous.completionDelayMs, 420);
  assert.deepEqual(previous.inlineCompletionConsentProviderIds, ["remote"]);

  const completionModel = { providerId: "local-engine", modelId: "publisher/Wisp-2" };
  assert.deepEqual(normalizeFileEditorSettings({ ...saved, completionModel }), { ...previous, completionModel });
  for (const bad of [null, [], "Wisp", {}, { modelId: "Wisp" }, { ...completionModel, providerId: " " },
    { ...completionModel, modelId: "x".repeat(301) }, { ...completionModel, extra: true }]) {
    assert.deepEqual(normalizeFileEditorSettings({ ...saved, completionModel: bad }), previous);
  }
});

const VERSION = { sha256: "a".repeat(64), size: 3, mtimeMs: 1 };

test("line endings are detected from the first line break and restored on save", () => {
  assert.equal(detectLineEnding("a\r\nb\n"), "crlf");
  assert.equal(detectLineEnding("a\nb\r\n"), "lf");
  assert.equal(detectLineEnding("no newline"), "lf");
  assert.equal(toEditorText("a\r\nb\rc\n"), "a\nb\nc\n");
  assert.equal(applyLineEnding("a\nb\n", "crlf"), "a\r\nb\r\n");
  assert.equal(applyLineEnding("a\r\nb", "lf"), "a\nb");
  // A missing final newline stays missing.
  assert.equal(applyLineEnding("a\nb", "crlf"), "a\r\nb");
});

test("indentation follows the file and applies to selected lines", () => {
  assert.equal(detectIndentUnit("\tfoo\n\tbar\n  baz"), "\t");
  assert.equal(detectIndentUnit("  foo\nbar"), "  ");
  assert.deepEqual(indentEdit("abc", 1, 1, "  "), { start: 1, end: 1, text: "  ", selectionStart: 3, selectionEnd: 3 });
  const text = "one\ntwo\nthree";
  const edit = indentEdit(text, 1, 6, "  ");
  assert.equal(text.slice(0, edit.start) + edit.text + text.slice(edit.end), "  one\n  two\nthree");
  const outdented = outdentEdit("  one\n    two\nthree", 3, 9, "  ");
  assert.ok(outdented);
  const source = "  one\n    two\nthree";
  assert.equal(
    source.slice(0, outdented.start) + outdented.text + source.slice(outdented.end),
    "one\n  two\nthree",
  );
  assert.equal(outdentEdit("one", 1, 1, "  "), null);
});

test("find is plain text, optionally case sensitive, and wraps", () => {
  const text = "Foo foo FOO\nfoo";
  assert.equal(findMatches(text, "foo", false).length, 4);
  assert.deepEqual(findMatches(text, "foo", true), [
    { start: 4, end: 7 },
    { start: 12, end: 15 },
  ]);
  assert.deepEqual(findMatches("a.b", ".", false), [{ start: 1, end: 2 }]);
  assert.deepEqual(findMatches(text, "", false), []);
  const matches = findMatches(text, "foo", false);
  assert.equal(nextMatchIndex(matches, 5, false), 2);
  assert.equal(nextMatchIndex(matches, 100, false), 0);
  assert.equal(nextMatchIndex(matches, 4, true), 0);
  assert.equal(nextMatchIndex(matches, 0, true), 3);
  assert.equal(nextMatchIndex([], 0, false), -1);
  assert.equal(lineOfOffset(text, 13), 1);
  assert.equal(lineOfOffset(text, 2), 0);
});

test("drafts keep unsaved text across reloads unless replaced", () => {
  const key = getFileEditorDraftKey({ workspacePath: "/w", workspaceIdentity: " remote-id ", path: "/w/a.ts" });
  assert.equal(key, "remote-id\u0000/w/a.ts");
  const store = useFileEditorDraftStore.getState();
  store.load(key, "one\r\ntwo\r\n", VERSION, false);
  let draft = useFileEditorDraftStore.getState().drafts[key]!;
  assert.equal(draft.text, "one\ntwo\n");
  assert.equal(draft.lineEnding, "crlf");
  assert.equal(isDraftDirty(draft), false);
  useFileEditorDraftStore.getState().setText(key, "one\nTWO\n");
  assert.equal(isDraftDirty(useFileEditorDraftStore.getState().drafts[key]), true);
  // A reload of the disk version keeps the dirty draft...
  useFileEditorDraftStore.getState().load(key, "disk\n", { ...VERSION, sha256: "b".repeat(64) }, false);
  assert.equal(useFileEditorDraftStore.getState().drafts[key]?.text, "one\nTWO\n");
  // ...until the user chooses to replace it.
  useFileEditorDraftStore.getState().load(key, "disk\n", { ...VERSION, sha256: "b".repeat(64) }, true);
  draft = useFileEditorDraftStore.getState().drafts[key]!;
  assert.equal(draft.text, "disk\n");
  useFileEditorDraftStore.getState().setText(key, "disk2\n");
  useFileEditorDraftStore.getState().markSaved(key, "disk2\n", { ...VERSION, sha256: "c".repeat(64) });
  assert.equal(isDraftDirty(useFileEditorDraftStore.getState().drafts[key]), false);
  useFileEditorDraftStore.getState().discard(key);
  assert.equal(useFileEditorDraftStore.getState().drafts[key], undefined);
});
