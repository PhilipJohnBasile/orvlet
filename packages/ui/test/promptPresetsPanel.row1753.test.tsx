// Prompt presets panel (specs/prompt-presets.md) in jsdom: ten slots, keyboard insertion by number
// or Enter, an empty slot refused, and Save draft here / Edit / Clear writing the ten-slot array.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/promptPresetsPanel.row1753.test.tsx
import { TENFOLD_PROMPT } from "@orvlet/shared/prompt-presets";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { JSDOM } from "jsdom";
import type { PromptPresetsPanelProps } from "../src/prompt-presets/PromptPresetsDialog.js";

// React DOM decides at import time which input events it can listen to, so the DOM exists first.
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
for (const name of ["window", "document", "navigator", "HTMLElement", "Node", "KeyboardEvent", "MouseEvent", "Event", "IS_REACT_ACT_ENVIRONMENT"]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
  });
}
const { createRoot } = await import("react-dom/client");
const { PromptPresetsPanel } = await import("../src/prompt-presets/PromptPresetsDialog.js");

function mount(props: PromptPresetsPanelProps) {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  let root!: Root;
  act(() => {
    root = createRoot(container);
    root.render(createElement(PromptPresetsPanel, props));
  });
  const rerender = (next: PromptPresetsPanelProps) => act(() => root.render(createElement(PromptPresetsPanel, next)));
  const cleanup = () => {
    act(() => root.unmount());
    container.remove();
  };
  const key = (value: string) =>
    act(() => {
      container
        .querySelector("[role=listbox]")!
        .dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: value, bubbles: true }));
    });
  const buttonIn = (slot: number, label: string) =>
    [...container.querySelectorAll(`[data-preset-slot="${slot}"] button`)].find((button) => button.textContent === label) as HTMLButtonElement;
  const click = (element: Element) =>
    act(() => {
      element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    });
  return { container, rerender, cleanup, key, buttonIn, click, dom };
}

test("ten numbered slots; a digit key or Enter inserts; an empty slot is refused", () => {
  const inserted: Array<[number, string]> = [];
  const empty: number[] = [];
  const presets = ["Summarize the diff", null, "/review", null, null, null, null, null, null, "Write release notes"];
  const view = mount({ presets, draftText: "", onInsert: (slot, text) => inserted.push([slot, text]), onChange: () => {}, onEmptySlot: (slot) => empty.push(slot) });
  try {
    const rows = view.container.querySelectorAll("[role=option]");
    assert.equal(rows.length, 10);
    assert.deepEqual([...view.container.querySelectorAll("kbd")].map((kbd) => kbd.textContent), ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"]);
    assert.match(rows[0]!.textContent ?? "", /Summarize the diff/u);
    assert.match(rows[1]!.textContent ?? "", /Empty/u);

    view.key("3");
    view.key("0");
    assert.deepEqual(inserted, [[3, "/review"], [10, "Write release notes"]]);
    view.key("2");
    assert.deepEqual(empty, [2]);
    assert.match(view.container.querySelector("[role=status]")!.textContent ?? "", /Slot 2 is empty/u);
    assert.equal(inserted.length, 2, "an empty slot inserts nothing");

    // Arrow keys move the selection (slot 2 is selected after pressing 2); Enter inserts it.
    view.key("ArrowDown");
    assert.equal(view.container.querySelector("[aria-selected=true]")!.getAttribute("data-preset-slot"), "3");
    view.key("Enter");
    assert.deepEqual(inserted.at(-1), [3, "/review"]);
    view.key("ArrowUp");
    view.key("ArrowUp");
    view.key("ArrowUp");
    assert.equal(view.container.querySelector("[aria-selected=true]")!.getAttribute("data-preset-slot"), "10", "wraps around");
  } finally {
    view.cleanup();
  }
});

test("Save draft here, Edit and Clear write the whole ten-slot array", () => {
  const writes: Array<(string | null)[]> = [];
  let presets: (string | null)[] | undefined;
  const props = (): PromptPresetsPanelProps => ({
    presets,
    draftText: "Check the failing tests and fix them",
    onInsert: () => {},
    onChange: (next) => {
      writes.push(next);
      presets = next;
    },
  });
  const view = mount(props());
  try {
    view.click(view.buttonIn(4, "Save draft here"));
    assert.equal(writes.length, 1);
    assert.equal(writes[0]!.length, 10);
    assert.equal(writes[0]![3], "Check the failing tests and fix them");
    view.rerender(props());
    assert.match(view.container.querySelector('[data-preset-slot="4"]')!.textContent ?? "", /Check the failing tests/u);

    view.click(view.buttonIn(1, "Edit"));
    const area = view.container.querySelector('[data-preset-slot="1"] textarea') as HTMLTextAreaElement;
    assert.ok(area, "Edit shows a text area");
    const setter = Object.getOwnPropertyDescriptor(view.dom.window.HTMLTextAreaElement.prototype, "value")!.set!;
    view.click(area);
    // React listens for input events on the root; set the native value and dispatch one.
    act(() => {
      setter.call(area, "/compact");
      area.dispatchEvent(new view.dom.window.Event("input", { bubbles: true }));
    });
    view.click(view.buttonIn(1, "Save"));
    assert.equal(writes.at(-1)![0], "/compact");
    assert.equal(writes.at(-1)![3], "Check the failing tests and fix them", "other slots are kept");
    view.rerender(props());

    view.click(view.buttonIn(4, "Clear"));
    assert.equal(writes.at(-1)![3], null);
    assert.equal(writes.at(-1)![0], "/compact");
  } finally {
    view.cleanup();
  }
});

test("Save draft here is disabled while the composer is empty", () => {
  const view = mount({ presets: undefined, draftText: "  ", onInsert: () => {}, onChange: () => assert.fail("nothing to save") });
  try {
    assert.equal(view.buttonIn(1, "Save draft here").disabled, true);
    assert.equal(view.buttonIn(1, "Insert").disabled, true);
  } finally {
    view.cleanup();
  }
});

test("Orvlet favorites work even when all ten personal slots are occupied", () => {
  const favorites: string[] = [];
  const presets = Array.from({ length: 10 }, (_, i) => "Personal " + i);
  const view = mount({
    presets, draftText: "App launch",
    onInsert: () => assert.fail("a personal slot was used"),
    onInsertFavorite: (text) => favorites.push(text),
    onChange: () => assert.fail("inserting a favorite changed settings"),
  });
  try {
    assert.equal(view.container.querySelectorAll("[data-preset-slot]").length, 10);
    const button = view.container.querySelector('section[aria-label="Orvlet favorites"] button');
    assert.ok(button);
    assert.equal(button.getAttribute("aria-label"), TENFOLD_PROMPT.title);
    view.key("ArrowUp");
    assert.equal(dom.window.document.activeElement, button);
    act(() => { button.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    assert.equal(dom.window.document.activeElement, view.container.querySelector("[role=listbox]"));
    view.click(button);
    assert.deepEqual(favorites, [TENFOLD_PROMPT.text]);
  } finally {
    view.cleanup();
  }
});
