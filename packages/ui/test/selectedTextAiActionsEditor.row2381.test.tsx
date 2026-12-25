// Run with (from packages/ui): node --import tsx --experimental-test-module-mocks --test test/selectedTextAiActionsEditor.row2381.test.tsx
// Row 2381 (specs/selected-text-ai-actions-v153-row-1409.md, "Pinned model"): Settings lets each saved AI action pin its own
// model; the chosen model is saved with the action, "Use the workspace's model" clears it, and nothing else changes.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { testDom } from "./domGlobals.js";

let settingsValue: Record<string, unknown> = {};
const updates: Array<Record<string, unknown>> = [];
mock.module(new URL("../src/hooks/useSettingService.ts", import.meta.url), {
  namedExports: {
    useSettings: () => ({
      settings: settingsValue,
      update: async (patch: Record<string, unknown>) => {
        updates.push(patch);
        settingsValue = { ...settingsValue, ...patch };
      },
    }),
  },
});
mock.module(new URL("../src/hooks/usePlatform.tsx", import.meta.url), {
  namedExports: { useOptionalPlatform: () => undefined },
});
// One stable object: the editor reloads its model list whenever the services object changes identity.
const fakeServices = {
  modelSelectionService: {
    getView: async () => ({
      providers: [
        { providerId: "fixture", providerName: "Fixture", models: [{ modelId: "default-model" }, { modelId: "pinned-model" }] },
      ],
    }),
  },
};
mock.module(new URL("../src/hooks/useServices.tsx", import.meta.url), {
  namedExports: { useOptionalServices: () => fakeServices },
});

const savedActions = () => (updates[updates.length - 1]?.selectedTextAiActions ?? []) as Array<Record<string, unknown>>;
const { SelectedTextAiActionsEditor } = await import("../src/settings/SelectedTextAiActionsEditor.js");

const setValue = (element: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = Object.getPrototypeOf(element) as object;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
  element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
};

async function openSelectOptions(trigger: HTMLElement): Promise<HTMLElement[]> {
  await act(async () =>
    trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
  );
  return [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')];
}

async function selectOption(trigger: HTMLElement, label: string) {
  const options = await openSelectOptions(trigger);
  const option = options.find((item) => item.textContent?.trim() === label);
  assert.ok(option, `option ${label} exists`);
  await act(async () => option.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
}

test("an action can pin a model, the pin is saved with the action, and clearing it removes it", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  updates.length = 0;
  settingsValue = { selectedTextAiActions: [] };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<SelectedTextAiActionsEditor />));
    await act(async () => { await Promise.resolve(); });
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="selected-text-ai-action-model"]')!;
    assert.equal(trigger.getAttribute("role"), "combobox");
    const options = await openSelectOptions(trigger);
    assert.deepEqual(options.map((option) => option.textContent?.trim()), ["Use the workspace's model", "Fixture · default-model", "Fixture · pinned-model"]);
    const pinnedOption = options.find((option) => option.textContent?.trim() === "Fixture · pinned-model")!;
    await act(async () => pinnedOption.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    await act(async () => setValue(container.querySelector<HTMLInputElement>('[data-testid="selected-text-ai-action-name"]')!, "Rewrite pinned"));
    await act(async () => setValue(container.querySelector<HTMLTextAreaElement>('[data-testid="selected-text-ai-action-prompt"]')!, "Rewrite clearly."));
    const add = [...container.querySelectorAll("button")].find((button) => /Add action/u.test(button.textContent ?? ""));
    assert.ok(add, "the Add action button exists");
    await act(async () => add.click());
    const saved = savedActions()[0]!;
    assert.equal(saved.name, "Rewrite pinned");
    assert.deepEqual(saved.modelSelection, { providerId: "fixture", modelId: "pinned-model" });

    // Edit it again and choose "Use the workspace's model": the pin is removed from the saved action.
    await act(async () => { await Promise.resolve(); });
    const edit = [...container.querySelectorAll("button")].find((button) => /Edit/u.test(button.textContent ?? ""));
    assert.ok(edit, "the saved action has an Edit button");
    await act(async () => edit!.click());
    await selectOption(container.querySelector<HTMLButtonElement>('[data-testid="selected-text-ai-action-model"]')!, "Use the workspace's model");
    const save = [...container.querySelectorAll("button")].find((button) => /Save action/u.test(button.textContent ?? ""));
    assert.ok(save, "the Save action button exists");
    await act(async () => save.click());
    const cleared = savedActions()[0]!;
    assert.equal("modelSelection" in cleared, false, "the pin is gone");
    assert.equal(cleared.name, "Rewrite pinned");
  } finally {
    await act(async () => root.unmount());
  }
});
