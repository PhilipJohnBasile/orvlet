// Template slot sessions in a real Lexical editor (specs/prompt-template-slots.md), in jsdom:
// begin from a picked template, Tab/Shift+Tab, typing, mirroring, Escape and the text sent.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/templateSlotsPlugin.row2060.test.tsx
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { parseTemplateSlots } from "@orvlet/shared/prompt-template-slots";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
for (const name of ["window", "document", "navigator", "HTMLElement", "Node", "KeyboardEvent", "MouseEvent", "Event", "FocusEvent", "MutationObserver", "IS_REACT_ACT_ENVIRONMENT", "getComputedStyle", "Selection", "Range"]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
  });
}
const { createRoot } = await import("react-dom/client");
const { LexicalComposer } = await import("@lexical/react/LexicalComposer");
const { PlainTextPlugin } = await import("@lexical/react/LexicalPlainTextPlugin");
const { ContentEditable } = await import("@lexical/react/LexicalContentEditable");
const { useLexicalComposerContext } = await import("@lexical/react/LexicalComposerContext");
const lexical = await import("lexical");
const { TemplateSlotsPlugin, finalizeTemplateSlotText, hasTemplateSlotSession } = await import("../src/prompt-editor/TemplateSlotsPlugin.js");
const { requestBeginTemplateSlots } = await import("../src/lib/templateSlotBus.js");
const offsets = await import("../src/prompt-editor/lexicalPlainTextOffsets.js");

function mount() {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  let editor!: import("lexical").LexicalEditor;
  function Capture() {
    [editor] = useLexicalComposerContext();
    return null;
  }
  act(() => {
    createRoot(container).render(
      createElement(
        LexicalComposer,
        { initialConfig: { namespace: "t", onError: (error: Error) => { throw error; } } },
        createElement(PlainTextPlugin, {
          contentEditable: createElement(ContentEditable),
          placeholder: null,
          ErrorBoundary: ({ children }: { children: unknown }) => createElement("div", null, children as never),
        } as never),
        createElement(TemplateSlotsPlugin, null),
        createElement(Capture, null),
      ),
    );
  });
  const root = editor.getRootElement()!;
  act(() => {
    root.dispatchEvent(new dom.window.FocusEvent("focus"));
  });
  return editor;
}

const read = <T,>(editor: import("lexical").LexicalEditor, fn: () => T): T => editor.getEditorState().read(fn);
const text = (editor: import("lexical").LexicalEditor) => read(editor, () => lexical.$getRoot().getTextContent());
const selected = (editor: import("lexical").LexicalEditor) =>
  read(editor, () => {
    const selection = lexical.$getSelection();
    assert.ok(lexical.$isRangeSelection(selection));
    return { start: offsets.$getPlainTextOffsetOfPoint(selection.anchor), end: offsets.$getPlainTextOffsetOfPoint(selection.focus) };
  });
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
}
async function key(editor: import("lexical").LexicalEditor, init: KeyboardEventInit) {
  await act(async () => {
    editor.dispatchCommand(lexical.KEY_TAB_COMMAND, new dom.window.KeyboardEvent("keydown", { key: "Tab", ...init }) as never);
  });
  await flush();
}
async function typeAtSelection(editor: import("lexical").LexicalEditor, value: string) {
  await act(async () => {
    editor.update(() => {
      const selection = lexical.$getSelection();
      assert.ok(lexical.$isRangeSelection(selection));
      selection.insertText(value);
    });
  });
  await flush();
}

test("a picked template is placed with its first placeholder selected; Tab steps; typing fills; Shift+Tab goes back", async () => {
  const editor = mount();
  const accepted = requestBeginTemplateSlots(parseTemplateSlots("Review $1 against $2", "[file] [spec]"));
  assert.equal(accepted, true);
  await flush();
  assert.equal(text(editor), "Review ⟨file⟩ against ⟨spec⟩");
  assert.deepEqual(selected(editor), { start: 7, end: 13 });
  assert.equal(hasTemplateSlotSession(editor), true);
  await typeAtSelection(editor, "a.ts");
  assert.equal(text(editor), "Review a.ts against ⟨spec⟩");
  await key(editor, {});
  assert.equal(text(editor), "Review a.ts against ⟨spec⟩");
  assert.deepEqual(selected(editor), { start: 20, end: 26 });
  await key(editor, { shiftKey: true });
  assert.deepEqual(selected(editor), { start: 7, end: 11 });
});

test("repeated placeholders mirror; untouched markers are removed from the text that is sent", async () => {
  const editor = mount();
  requestBeginTemplateSlots(parseTemplateSlots("Check $1, then $1 again, note: $2", "[f] [n]"));
  await flush();
  await typeAtSelection(editor, "x.md");
  await key(editor, {});
  assert.equal(text(editor), "Check x.md, then x.md again, note: ⟨n⟩");
  assert.equal(finalizeTemplateSlotText(editor, text(editor)), "Check x.md, then x.md again, note: ");
  // Markdown that differs from the plain text (a mention token) still loses the untouched marker.
  assert.equal(finalizeTemplateSlotText(editor, "[@f](x) Check x.md, then x.md again, note: ⟨n⟩"), "[@f](x) Check x.md, then x.md again, note: ");
});

test("Escape ends the session and keeps the text; Tab then no longer steps", async () => {
  const editor = mount();
  requestBeginTemplateSlots(parseTemplateSlots("a $1 b $2", "[x] [y]"));
  await flush();
  await act(async () => {
    editor.dispatchCommand(lexical.KEY_ESCAPE_COMMAND, new dom.window.KeyboardEvent("keydown", { key: "Escape" }) as never);
  });
  assert.equal(hasTemplateSlotSession(editor), false);
  assert.equal(text(editor), "a ⟨x⟩ b ⟨y⟩");
  assert.equal(finalizeTemplateSlotText(editor, text(editor)), "a ⟨x⟩ b ⟨y⟩", "the user kept the markers");
});

test("plain-text offsets span paragraphs and line breaks", async () => {
  const editor = mount();
  await act(async () => {
    editor.update(() => {
      const root = lexical.$getRoot();
      root.clear();
      const first = lexical.$createParagraphNode();
      first.append(lexical.$createTextNode("ab"), lexical.$createLineBreakNode(), lexical.$createTextNode("cd"));
      const second = lexical.$createParagraphNode();
      second.append(lexical.$createTextNode("ef"));
      root.append(first, second);
    });
  });
  await flush();
  assert.equal(text(editor), "ab\ncd\n\nef");
  for (const [start, end] of [[0, 2], [3, 5], [7, 9], [1, 8]] as const) {
    await act(async () => {
      editor.update(() => offsets.$setPlainTextSelection(start, end));
    });
    assert.deepEqual(selected(editor), { start, end }, `${start}-${end}`);
  }
});
