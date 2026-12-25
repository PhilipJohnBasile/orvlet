// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/composerPromptHistory.test.ts
// Prompt history in the desktop composer (up arrow recall): the history list the composer keeps
// (appendPromptHistoryEntry) and the real LexicalChatInput recalling entries with the arrow keys
// while the input is empty, stepping back to the draft, and leaving typed text alone.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { registerHooks } from "node:module";
import { appendPromptHistoryEntry, MAX_PROMPT_HISTORY, navigatePromptHistory } from "../src/lib/promptHistory.ts";

// The bundler resolves image imports to URLs; under tsx they load as their file URL.
registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

test("the composer's history keeps trimmed, non-repeating entries up to the limit", () => {
  let history: string[] = [];
  for (const prompt of ["  first  ", "", "second", "second", "first"]) {
    history = appendPromptHistoryEntry(history, prompt);
  }
  assert.deepEqual(history, ["first", "second", "first"]);
  for (let index = 0; index < MAX_PROMPT_HISTORY + 5; index += 1) {
    history = appendPromptHistoryEntry(history, `prompt ${index}`);
  }
  assert.equal(history.length, MAX_PROMPT_HISTORY);
  assert.equal(history.at(-1), `prompt ${MAX_PROMPT_HISTORY + 4}`);
  assert.deepEqual(navigatePromptHistory([], null, "up"), { nextIndex: null, nextValue: "", shouldHandle: false });
});

const DOM_GLOBALS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Text",
  "KeyboardEvent",
  "InputEvent",
  "MutationObserver",
  "getSelection",
  "CustomEvent",
  "IS_REACT_ACT_ENVIRONMENT",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "localStorage",
  "getComputedStyle",
] as const;

test("the real composer recalls earlier prompts with the up arrow and returns to empty with down", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost", pretendToBeVisual: true });
  const prior = new Map(DOM_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const window = dom.window as unknown as Record<string, unknown>;
  for (const name of DOM_GLOBALS) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : name === "getSelection"
            ? dom.window.getSelection.bind(dom.window)
            : name === "getComputedStyle"
              ? dom.window.getComputedStyle.bind(dom.window)
              : window[name],
    });
  }
  const { createRoot } = await import("react-dom/client");
  const { LexicalComposer } = await import("@lexical/react/LexicalComposer");
  const { PlainTextPlugin } = await import("@lexical/react/LexicalPlainTextPlugin");
  const { ContentEditable } = await import("@lexical/react/LexicalContentEditable");
  const { LexicalErrorBoundary } = await import("@lexical/react/LexicalErrorBoundary");
  const { PromptHistoryPlugin } = await import("../src/LexicalChatInput.tsx");
  const { PromptMentionNode } = await import("../src/mentions/nodes/PromptMentionNode.ts");
  const { useLexicalComposerContext } = await import("@lexical/react/LexicalComposerContext");
  const lexical = await import("lexical");
  let editor: import("lexical").LexicalEditor | null = null;
  function CaptureEditor() {
    editor = useLexicalComposerContext()[0];
    return null;
  }
  const root = createRoot(document.getElementById("root")!);
  // The composer's editor configuration with its history plugin (LexicalChatInput renders the
  // same plugin with the task's history list).
  const render = (entries: string[]) =>
    createElement(
      LexicalComposer,
      { initialConfig: { namespace: "ChatInput", nodes: [PromptMentionNode], onError: (error: Error) => { throw error; } } },
      createElement(PlainTextPlugin, {
        contentEditable: createElement(ContentEditable, { "data-testid": "composer" }),
        ErrorBoundary: LexicalErrorBoundary,
      }),
      createElement(PromptHistoryPlugin, { entries }),
      createElement(CaptureEditor),
    );
  try {
    await act(async () => {
      root.render(render(["first prompt", "second prompt"]));
    });
    const editable = document.querySelector("[contenteditable='true']") as HTMLElement;
    assert.ok(editable, "the composer rendered an editable area");
    const press = async (key: "ArrowUp" | "ArrowDown") => {
      await act(async () => {
        editable.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      });
    };
    const text = () => editable.textContent ?? "";
    assert.equal(text(), "");
    await press("ArrowUp");
    assert.equal(text(), "second prompt");
    await press("ArrowUp");
    assert.equal(text(), "first prompt");
    await press("ArrowUp");
    assert.equal(text(), "first prompt", "stays at the oldest entry");
    await press("ArrowDown");
    assert.equal(text(), "second prompt");
    await press("ArrowDown");
    assert.equal(text(), "", "past the newest entry the input is empty again");

    // Text the user typed is never replaced: the arrows move the cursor instead.
    await act(async () => {
      editor!.update(() => {
        const paragraph = lexical.$createParagraphNode().append(lexical.$createTextNode("my draft"));
        lexical.$getRoot().clear().append(paragraph);
        paragraph.selectEnd();
      });
    });
    assert.equal(text(), "my draft");
    await press("ArrowUp");
    assert.equal(text(), "my draft");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
