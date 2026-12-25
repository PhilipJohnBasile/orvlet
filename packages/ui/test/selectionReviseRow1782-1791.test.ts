// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/selectionReviseRow1782-1791.test.ts
// Rows 1782 and 1791 (specs/inline-prompt-editing.md, "Markdown drafts and undo"): the user selects a
// passage of a Markdown or code file in the editor beside the chat, types the requested change, and
// the model's reply replaces only that span as one undoable change; the rest of the draft stays
// byte-identical, the earlier undo history survives, and the change is shown as a diff first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EditorState } from "@codemirror/state";
import { history, undo, redo, undoDepth } from "@codemirror/commands";
import {
  buildInlineEditMessages,
  extractInlineEditReplacement,
  inlineEditDiff,
  inlineEditProposalRange,
} from "../src/file-editor/inlinePromptEdit.js";
import { replaceEditorRange } from "../src/file-editor/useCodeEditorHandle.js";

const DRAFT = [
  "# Launch note",
  "",
  "We are happy to announce the launch of Orvlet next week.",
  "",
  "- Local models run on your Mac.",
  "- Nothing leaves the machine unless you ask.",
  "",
  "Thanks for reading.",
  "",
].join("\n");

function fakeView(initial: string) {
  const view = {
    state: EditorState.create({ doc: initial, extensions: [history()] }),
    focused: 0,
    dispatch(spec: Parameters<EditorState["update"]>[0]) {
      view.state = view.state.update(spec).state;
    },
    focus() {
      view.focused += 1;
    },
  };
  return view;
}

test("only the selected passage of a Markdown draft changes, and the diff shows exactly that change", () => {
  const selected = "We are happy to announce the launch of Orvlet next week.";
  const start = DRAFT.indexOf(selected);
  const end = start + selected.length;
  const messages = buildInlineEditMessages({ path: "notes/launch.md", text: DRAFT, start, end, instruction: "Make it shorter and warmer" });
  assert.match(messages[1]!.content, /<selection>\nWe are happy to announce the launch of Orvlet next week\.\n<\/selection>/u);
  assert.match(messages[1]!.content, /Instruction: Make it shorter and warmer/u);
  const reply = "```md\nOrvlet launches next week - we can't wait.\n```";
  const replacement = extractInlineEditReplacement(reply);
  assert.deepEqual(
    inlineEditDiff(selected, replacement).map((line) => line.kind),
    ["remove", "add"],
  );

  const view = fakeView(DRAFT);
  assert.equal(replaceEditorRange(view as never, start, end, replacement), true);
  const after = view.state.doc.toString();
  assert.equal(after.slice(0, start), DRAFT.slice(0, start), "text before the selection is byte-identical");
  assert.equal(after.slice(start + replacement.length), DRAFT.slice(end), "text after the selection is byte-identical");
  assert.equal(after.slice(start, start + replacement.length), replacement);
  assert.equal(view.focused, 1, "focus returns to the editor");
});

test("the replacement is one undo step and earlier edits stay in the undo history", () => {
  const view = fakeView(DRAFT);
  // An earlier user edit: append a line.
  view.dispatch({ changes: { from: DRAFT.length, insert: "P.S. See you there.\n" }, userEvent: "input.type" });
  const typed = view.state.doc.toString();
  assert.equal(undoDepth(view.state), 1);

  const selected = "Thanks for reading.";
  const start = typed.indexOf(selected);
  assert.ok(replaceEditorRange(view as never, start, start + selected.length, "Thank you for reading!"));
  const revised = view.state.doc.toString();
  assert.equal(undoDepth(view.state), 2, "the replacement is its own history entry");

  assert.ok(undo({ state: view.state, dispatch: (tr) => view.dispatch(tr) }));
  assert.equal(view.state.doc.toString(), typed, "one undo restores exactly the text before the replacement");
  assert.ok(redo({ state: view.state, dispatch: (tr) => view.dispatch(tr) }));
  assert.equal(view.state.doc.toString(), revised);
  assert.ok(undo({ state: view.state, dispatch: (tr) => view.dispatch(tr) }));
  assert.ok(undo({ state: view.state, dispatch: (tr) => view.dispatch(tr) }));
  assert.equal(view.state.doc.toString(), DRAFT, "the earlier typed edit was preserved and is undone next");
});

test("a range outside the document is refused and changes nothing", () => {
  const view = fakeView(DRAFT);
  assert.equal(replaceEditorRange(view as never, 5, DRAFT.length + 1, "x"), false);
  assert.equal(replaceEditorRange(view as never, 9, 3, "x"), false);
  assert.equal(replaceEditorRange(null, 0, 1, "x"), false);
  assert.equal(view.state.doc.toString(), DRAFT);
});

test("a proposal for text that now appears twice or nowhere is not applied to a guessed place", () => {
  const twice = "same\nsame\n";
  assert.equal(inlineEditProposalRange(twice, "same"), null);
  assert.equal(inlineEditProposalRange("other", "same"), null);
  assert.deepEqual(inlineEditProposalRange("a same b", "same"), { start: 2, end: 6 });
});
