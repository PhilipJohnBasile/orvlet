import { testDom } from "./domGlobals.js";
void testDom;
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { applyInlayHintEdits, inlayHintLabel, parseInlayHints } from "../src/file-editor/codemirror/lsp/inlayHints.js";

describe("inlay hints (row 2689)", () => {
  it("parses labels and drops malformed entries", () => {
    const hints = parseInlayHints([{ position: { line: 0, character: 4 }, label: [{ value: "name" }, { value: ": " }] }, { nope: 1 }, null]);
    assert.equal(hints.length, 1);
    assert.equal(inlayHintLabel(hints[0]!), "name: ");
  });
  it("double-click edit inserts the hint's text into the code", () => {
    const view = new EditorView({ state: EditorState.create({ doc: "let x = 1" }), parent: document.createElement("div") });
    const offset = (p: { line: number; character: number }) => p.character;
    const hint = { position: { line: 0, character: 5 }, label: ": number", textEdits: [{ range: { start: { line: 0, character: 5 }, end: { line: 0, character: 5 } }, newText: ": number" }] };
    assert.equal(applyInlayHintEdits(view, hint, offset), true);
    assert.equal(view.state.doc.toString(), "let x: number = 1");
    assert.equal(applyInlayHintEdits(view, { position: hint.position, label: "x" }, offset), false);
  });
});
