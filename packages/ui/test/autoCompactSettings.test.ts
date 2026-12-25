// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/autoCompactSettings.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { createElement, act } from "react";
import { JSDOM } from "jsdom";

test("automatic compaction control validates input, saves the percentage and resets to the default", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost",
  });
  const globals = globalThis as unknown as Record<string, unknown>;
  const names = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "HTMLInputElement",
    "customElements",
    "DocumentFragment",
    "Node",
    "Element",
    "HTMLButtonElement",
    "MutationObserver",
    "getComputedStyle",
    "IS_REACT_ACT_ENVIRONMENT",
  ];
  const prior = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  const { createRoot } = await import("react-dom/client");
  const { AutoCompactSettingControl } =
    await import("../src/settings/agent-behavior/AutoCompactSettings.js");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const saved: number[] = [];
  let stored = 100;
  const render = () =>
    root.render(
      createElement(AutoCompactSettingControl, {
        value: stored,
        strategy: "truncate",
        saveStrategy: async () => undefined,
        save: async (value) => {
          saved.push(value);
          stored = value;
          render();
        },
      }),
    );
  try {
    await act(async () => render());
    const input = dom.window.document.querySelector("input")!;
    const buttons = () => Array.from(dom.window.document.querySelectorAll("button"));
    const save = () => buttons().find((button) => button.textContent === "Save")!;
    const reset = () => buttons().find((button) => button.textContent === "Reset")!;
    assert.match(input.getAttribute("aria-label")!, /Safe input budget/);
    // The strategy choice (specs/model-context-compaction.md, "Compaction strategy").
    const strategy = dom.window.document.querySelector('[data-testid="settings-auto-compact-strategy"]')!;
    assert.equal(strategy.getAttribute("aria-label"), "When the context is full");
    assert.match(strategy.textContent ?? "", /Remove older turns/);
    assert.match(dom.window.document.body.textContent ?? "", /No summary request: the oldest turns are removed/);
    assert.equal(input.value, "100");
    assert.equal(save().disabled, true);
    assert.equal(reset().disabled, true);
    const enter = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
    };
    await enter("101");
    assert.equal(save().disabled, true);
    assert.match(
      dom.window.document.querySelector('[role="alert"]')?.textContent ?? "",
      /whole number from 1 to 100/,
    );
    await enter("75");
    assert.equal(save().disabled, false);
    await act(async () => save().click());
    assert.deepEqual(saved, [75]);
    assert.equal(input.value, "75");
    assert.equal(reset().disabled, false);
    await act(async () => reset().click());
    assert.deepEqual(saved, [75, 100]);
    assert.equal(input.value, "100");
    assert.equal(reset().disabled, true);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const name of names) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globals[name];
    }
  }
});
