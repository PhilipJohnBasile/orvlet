import assert from "node:assert/strict";
import test from "node:test";
import {
  captureFilterSelection,
  canReplaceFilterSelection,
  isFilterConnectionCurrent,
  filterReplacementFits,
} from "../src/file-editor/selectionFilterDraft.js";
import { WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES, selectionFilterResultSchema } from "@orvlet/shared";
import { useFileEditorDraftStore } from "../src/lib/fileEditor.js";

test("filter captures only nonempty current selection and rejects edit/undo ABA, save and reload", () => {
  const store = useFileEditorDraftStore.getState();
  const key = "filter-test";
  const version = { sha256: "base", size: 9, mtimeMs: 0 };
  const draft = store.load(key, "one\ntwo\n", version, true);
  const selection = captureFilterSelection(draft, draft.text, 4, 8)!;
  assert.equal(selection.input, "two\n");
  assert.equal(canReplaceFilterSelection(selection, draft, draft.text), true);
  for (const [start, end] of [
    [0, 0],
    [-1, 2],
    [0, 999],
    [2, 1],
  ])
    assert.equal(captureFilterSelection(draft, draft.text, start!, end!), null);
  assert.equal(captureFilterSelection(draft, "other", 0, 2), null);
  store.setText(key, "changed");
  store.setText(key, draft.text);
  assert.equal(
    canReplaceFilterSelection(
      selection,
      useFileEditorDraftStore.getState().drafts[key],
      draft.text,
    ),
    false,
  );
  const fresh = captureFilterSelection(
    useFileEditorDraftStore.getState().drafts[key],
    draft.text,
    4,
    8,
  )!;
  store.markSaved(key, draft.text, version);
  assert.equal(
    canReplaceFilterSelection(fresh, useFileEditorDraftStore.getState().drafts[key], draft.text),
    false,
  );
  store.discard(key);
});

test("same-path remote identities and replacement service objects cannot reuse a filter admission", () => {
  const service = {};
  const admitted = { target: "remote:ssh:first:/same", service };
  assert.equal(isFilterConnectionCurrent(admitted, { ...admitted }), true);
  assert.equal(isFilterConnectionCurrent(admitted, { ...admitted, service: {} }), false);
  assert.equal(
    isFilterConnectionCurrent(admitted, { target: "remote:ssh:second:/same", service }),
    false,
  );
});

test("replacement limit counts the whole saved file with UTF-8 and CRLF; output schema rejects NUL", () => {
  const store = useFileEditorDraftStore.getState();
  const draft = store.load(
    "filter-size",
    "prefix\r\nx\r\n",
    { sha256: "base", size: 11, mtimeMs: 0 },
    true,
  );
  const selection = captureFilterSelection(draft, draft.text, 7, 8)!;
  assert.equal(filterReplacementFits(selection, (String.fromCodePoint(0x96ea) + "\r\n")), true);
  assert.equal(
    filterReplacementFits(selection, "x".repeat(WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES - 10)),
    true,
  );
  assert.equal(
    filterReplacementFits(selection, "x".repeat(WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES - 9)),
    false,
  );
  assert.equal(
    filterReplacementFits(selection, String.fromCodePoint(0x96ea).repeat(WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES / 3)),
    false,
  );
  for (const field of ["stdout", "stderr"])
    assert.equal(
      selectionFilterResultSchema.safeParse({
        status: "succeeded",
        stdout: "",
        stderr: "",
        exitCode: 0,
        [field]: "\0",
      }).success,
      false,
    );
  store.discard("filter-size");
});
