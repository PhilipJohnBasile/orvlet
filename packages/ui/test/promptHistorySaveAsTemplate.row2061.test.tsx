// Save as template from prompt-history search (specs/prompt-template-editor.md), in jsdom:
// Ctrl+R opens the search, the typed query selects a match and Ctrl+S hands that prompt to the
// template editor instead of inserting it. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/promptHistorySaveAsTemplate.row2061.test.tsx
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
for (const name of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Node", "KeyboardEvent", "MouseEvent", "Event", "FocusEvent", "MutationObserver", "Element", "Text", "InputEvent", "CustomEvent", "getSelection", "DOMParser", "requestAnimationFrame", "cancelAnimationFrame", "localStorage", "IS_REACT_ACT_ENVIRONMENT", "getComputedStyle", "Selection", "Range"]) {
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
const { PromptHistorySearchPlugin, isSaveAsTemplateKey } = await import("../src/prompt-editor/ComposerV508Plugins.js");

test("Ctrl+S (Cmd+S on Apple keyboards) is the save-as-template key, nothing else", () => {
  const base = { altKey: false, shiftKey: false, metaKey: false, ctrlKey: false };
  assert.equal(isSaveAsTemplateKey({ ...base, key: "s", ctrlKey: true }), true);
  assert.equal(isSaveAsTemplateKey({ ...base, key: "S", ctrlKey: true }), true);
  assert.equal(isSaveAsTemplateKey({ ...base, key: "s", metaKey: true }), false, "Cmd is only the key on Apple keyboards");
  assert.equal(isSaveAsTemplateKey({ ...base, key: "s", ctrlKey: true, shiftKey: true }), false);
  assert.equal(isSaveAsTemplateKey({ ...base, key: "s" }), false);
  assert.equal(isSaveAsTemplateKey({ ...base, key: "r", ctrlKey: true }), false);
});

test("Ctrl+S on a search match saves it as a template and does not insert it", async () => {
  const saved: string[] = [];
  const extensions = {
    bindings: { composerClearDraft: [], composerSearchPromptHistory: ["Ctrl+r"], composerPastePlainText: [] },
    searchPromptHistory: (query: string) => ["fix the flaky test", "write release notes"].filter((text) => text.includes(query.trim())),
    onSaveAsTemplate: (text: string) => saved.push(text),
  };
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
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
        createElement(PromptHistorySearchPlugin, { extensions }),
      ),
    );
  });
  const editable = container.querySelector<HTMLElement>("[contenteditable]")!;
  await act(async () => {
    editable.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "r", ctrlKey: true, bubbles: true, cancelable: true }));
  });
  const input = container.querySelector<HTMLInputElement>("[data-testid='composer-history-search'] input");
  assert.ok(input, "the search box opens");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, "release");
    input!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  await act(async () => {
    input!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true }));
  });
  assert.deepEqual(saved, ["write release notes"]);
  assert.equal(container.querySelector("[data-testid='composer-history-search']"), null, "the search closes");
  assert.equal(editable.textContent, "", "the prompt was not inserted into the composer");
});
