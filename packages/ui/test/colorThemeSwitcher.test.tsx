import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { normalizeAppearancePreferences, type AppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { resolveThemeTokens } from "@orvlet/shared/color-themes";
import { BOOT_THEME_STORAGE_KEY, snapshotBootThemeRecord } from "../src/lib/bootTheme.js";
import { testDom } from "./domGlobals.js";

let preferences: AppearancePreferences;
const writes: AppearancePreferences[] = [];
mock.module(new URL("../src/hooks/useSettingService.ts", import.meta.url), {
  namedExports: {
    useSettings: () => ({
      settings: { appearancePreferences: preferences },
      update: async (patch: { appearancePreferences: AppearancePreferences }) => {
        preferences = patch.appearancePreferences;
        writes.push(preferences);
      },
    }),
  },
});
const { ColorThemeSwitcher } = await import("../src/quickpick/ColorThemeSwitcher.js");
const { applyAppearancePreferences, storeAppearancePreferences } = await import("../src/lib/appearancePreferences.js");
const { createQuickPickCommands } = await import("../src/quickpick/quickPickCommands.js");

const { document, KeyboardEvent, HTMLInputElement, Event, localStorage } = testDom.window;
const overlay = () => document.querySelector<HTMLStyleElement>("style[data-color-theme-preview]");
const background = () => (overlay()?.sheet?.cssRules[0] as CSSStyleRule | undefined)?.style.getPropertyValue("--color-background");
const searchInput = () => document.querySelector<HTMLInputElement>("input[cmdk-input]")!;
const key = (name: string) => searchInput().dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));
const noop = () => {};

function Harness() {
  const [open, setOpen] = useState(false);
  const commands = createQuickPickCommands({
    allowOpenWorkspace: true,
    isSidebarVisible: true,
    themeTarget: "dark",
    shortcuts: { newTask: "", openWorkspace: "", toggleSidebar: "", toggleTerminal: "" },
    handlers: {
      createTask: noop, openWorkspace: noop, openSettings: noop, openSkillsSettings: noop,
      openMcpSettings: noop, switchTheme: noop, openFeedback: noop, exportLogs: noop, openProductDocs: noop,
      toggleSidebar: noop, toggleTerminal: noop, togglePreview: noop, openTerminalTab: noop,
      openBrowserTab: noop, openReviewTab: noop, switchColorTheme: () => setOpen(true),
    },
  });
  const action = commands.find(({ id }) => id === "switch-color-theme")!;
  return <><button onClick={() => void action.run()}>Open switcher</button>{open ? <ColorThemeSwitcher onClose={() => setOpen(false)} /> : null}</>;
}

test("Command Center theme action previews arrows, restores on Escape and writes only when Enter commits", async () => {
  const container = document.getElementById("root")!;
  const domRoot = document.documentElement;
  const view = createRoot(container);
  const noBroadcast = mock.fn();
  testDom.window.addEventListener("orvlet:appearance-applied", noBroadcast);
  try {
    domRoot.className = "dark theme-orvlet-dim";
    domRoot.setAttribute("data-theme-appearance", "dim");
    preferences = normalizeAppearancePreferences({ colorTheme: "clean", terminalFont: "system" });
    storeAppearancePreferences(preferences);
    applyAppearancePreferences(preferences);
    const committed = snapshotBootThemeRecord(domRoot);
    const boot = localStorage.getItem(BOOT_THEME_STORAGE_KEY);
    const persisted = [...Object.keys(localStorage)].map((name) => [name, localStorage.getItem(name)]);
    noBroadcast.mock.resetCalls();

    await act(async () => view.render(<Harness />));
    const open = () => container.querySelector("button")!.click();
    await act(async () => open());
    assert.equal(overlay()?.dataset.colorThemePreview, "clean");
    assert.match(document.querySelector("[role='dialog']")?.textContent ?? "", /Quiet neutrals/u);
    await act(async () => key("ArrowDown"));
    assert.equal(overlay()?.dataset.colorThemePreview, "odyssey");
    assert.equal(background(), resolveThemeTokens("odyssey", undefined, "dim").background);
    await act(async () => key("ArrowUp"));
    assert.equal(overlay()?.dataset.colorThemePreview, "clean");
    assert.deepEqual(snapshotBootThemeRecord(domRoot), committed);
    assert.deepEqual([...Object.keys(localStorage)].map((name) => [name, localStorage.getItem(name)]), persisted);
    assert.equal(noBroadcast.mock.callCount(), 0);
    assert.deepEqual(writes, []);

    await act(async () => key("ArrowDown"));
    await act(async () => key("Escape"));
    assert.equal(overlay(), null);
    assert.deepEqual(snapshotBootThemeRecord(domRoot), committed);
    assert.equal(localStorage.getItem(BOOT_THEME_STORAGE_KEY), boot);

    await act(async () => open());
    await act(async () => {
      const field = searchInput();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "copper");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.equal(document.querySelectorAll("[cmdk-item]").length, 1);
    assert.equal(overlay()?.dataset.colorThemePreview, "autumn");
    assert.deepEqual(writes, []);
    await act(async () => key("Enter"));
    assert.equal(overlay(), null);
    assert.deepEqual(writes.map((value) => value.colorTheme), ["autumn"]);
    assert.equal(domRoot.getAttribute("data-color-theme"), "autumn");
    assert.notEqual(localStorage.getItem(BOOT_THEME_STORAGE_KEY), boot);
    assert.equal(noBroadcast.mock.callCount(), 1);
  } finally {
    testDom.window.removeEventListener("orvlet:appearance-applied", noBroadcast);
    await act(async () => view.unmount());
  }
});

test("closing an active preview reveals an appearance committed independently while it was open", async () => {
  const container = document.getElementById("root")!;
  const view = createRoot(container);
  try {
    await act(async () => view.render(<Harness />));
    await act(async () => container.querySelector("button")!.click());
    assert.ok(overlay());
    const next = normalizeAppearancePreferences({ colorTheme: "forest", slotThemes: { "dim-default": "paper" } });
    await act(async () => applyAppearancePreferences(next));
    const committed = snapshotBootThemeRecord(document.documentElement);
    const boot = localStorage.getItem(BOOT_THEME_STORAGE_KEY);
    await act(async () => key("Escape"));
    assert.equal(overlay(), null);
    assert.deepEqual(snapshotBootThemeRecord(document.documentElement), committed);
    assert.equal(localStorage.getItem(BOOT_THEME_STORAGE_KEY), boot);
  } finally {
    await act(async () => view.unmount());
  }
});

test("Default uses the appearance fallback and clicking a swatch commits once", async () => {
  const container = document.getElementById("root")!;
  const domRoot = document.documentElement;
  const view = createRoot(container);
  const fallback = document.createElement("style");
  fallback.textContent = ".theme-orvlet-dim { --color-background: #262a32; }";
  document.head.append(fallback);
  try {
    preferences = normalizeAppearancePreferences({
      colorTheme: "custom",
      customTheme: { name: "Slate notes", dim: { background: "#303b41", "syntax-string": "#ffc594" } },
    });
    applyAppearancePreferences(preferences);
    const committed = snapshotBootThemeRecord(domRoot);
    const writeCount = writes.length;
    await act(async () => view.render(<Harness />));
    await act(async () => container.querySelector("button")!.click());
    await act(async () => {
      const input = searchInput();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "classic");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.equal(overlay()?.dataset.colorThemePreview, "default");
    assert.equal(background(), "#262a32");
    const rule = overlay()?.sheet?.cssRules[0] as CSSStyleRule;
    assert.equal(rule.style.getPropertyValue("--color-syntax-string"), "initial");
    assert.deepEqual(snapshotBootThemeRecord(domRoot), committed);
    assert.equal(writes.length, writeCount);
    const option = document.querySelector<HTMLElement>("[cmdk-item]")!;
    await act(async () => option.click());
    assert.equal(overlay(), null);
    assert.equal(writes.length, writeCount + 1);
    assert.equal(writes.at(-1)?.colorTheme, "default");
    assert.equal(writes.at(-1)?.customTheme?.name, "Slate notes");
  } finally {
    fallback.remove();
    await act(async () => view.unmount());
  }
});
