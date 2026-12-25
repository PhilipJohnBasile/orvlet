// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/viewportPromptSuggestion.test.ts
// specs/prompt-suggestions.md, "From visible editor lines": the user decides whether to use or dismiss a local prompt.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { ViewportPromptSuggestion } from "../src/file-editor/ViewportPromptSuggestion.js";

const DOM_GLOBALS = ["window", "document", "navigator", "HTMLElement", "Node", "Event", "IS_REACT_ACT_ENVIRONMENT"] as const;

test("the visible-editor suggestion is rendered with explicit Use and Dismiss actions", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const prior = new Map(DOM_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of DOM_GLOBALS) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let used = 0;
  let dismissed = 0;
  try {
    await act(async () => {
      root.render(
        createElement(ViewportPromptSuggestion, {
          text: "Resolve the visible TODO and add a focused test.",
          onUse: () => { used += 1; },
          onDismiss: () => { dismissed += 1; },
        }),
      );
    });
    assert.match(container.querySelector("[data-testid='viewport-prompt-suggestion']")?.textContent ?? "", /Resolve the visible TODO/u);
    const buttons = [...container.querySelectorAll("button")];
    assert.deepEqual(buttons.map((button) => button.textContent?.trim()), ["Use", "Dismiss"]);
    await act(async () => buttons[0]!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
    assert.equal(used, 1);
    assert.equal(dismissed, 0);
    await act(async () => buttons[1]!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
    assert.equal(used, 1);
    assert.equal(dismissed, 1);
  } finally {
    await act(async () => root.unmount());
    for (const name of DOM_GLOBALS) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    dom.window.close();
  }
});
