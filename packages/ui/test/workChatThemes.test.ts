// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/workChatThemes.test.ts
// specs/bot-rooms.md (slice 1e): the chat-style registry is complete and strictly parsed,
// every style has a skin in the stylesheet, and the picker reports the chosen style.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createElement, act } from "react";
import { JSDOM } from "jsdom";
import {
  DEFAULT_WORK_CHAT_THEME,
  parseWorkChatTheme,
  WORK_CHAT_THEME_IDS,
  WORK_CHAT_THEMES,
  workChatTheme,
} from "../src/work-chat/workChatThemes.js";

test("the chat-style registry is complete, unique and strictly parsed", () => {
  assert.equal(WORK_CHAT_THEMES.length, WORK_CHAT_THEME_IDS.length);
  assert.equal(new Set(WORK_CHAT_THEME_IDS).size, WORK_CHAT_THEME_IDS.length);
  assert.equal(WORK_CHAT_THEME_IDS[0], "modern");
  assert.equal(DEFAULT_WORK_CHAT_THEME, "modern");
  for (const theme of WORK_CHAT_THEMES) {
    assert.ok(theme.label.length > 0, `${theme.id} has a label`);
    assert.ok(theme.description.length > 0, `${theme.id} has a description`);
    assert.equal(workChatTheme(theme.id).id, theme.id);
    assert.equal(parseWorkChatTheme(theme.id), theme.id);
  }
  // The eras the owner named are all there.
  for (const id of ["modern", "discord", "teams", "skype", "msn", "aim", "aol", "terminal"]) {
    assert.ok((WORK_CHAT_THEME_IDS as readonly string[]).includes(id), `${id} exists`);
  }
  assert.equal(parseWorkChatTheme(null), "modern");
  assert.equal(parseWorkChatTheme(""), "modern");
  assert.equal(parseWorkChatTheme("icq"), "modern");
  assert.equal(parseWorkChatTheme("AIM"), "modern", "ids are exact, never guessed");
});

test("every style has a complete skin in the stylesheet", async () => {
  const css = await readFile(new URL("../src/work-chat/workChatThemes.css", import.meta.url), "utf8");
  for (const id of WORK_CHAT_THEME_IDS) {
    if (id === "modern") continue;
    const block = new RegExp(`\\[data-chat-theme="${id}"\\] \\{([^}]*)\\}`, "u").exec(css);
    assert.ok(block, `${id} has a skin block`);
    for (const token of ["--wc-bg:", "--wc-panel:", "--wc-text:", "--wc-accent:", "--wc-font:", "--wc-input-bg:", "color-scheme:"]) {
      assert.ok(block[1]!.includes(token), `${id} defines ${token}`);
    }
  }
  // The default scope exists and reads the app tokens, so Modern changes nothing.
  assert.match(css, /\.wc-root \{[^}]*--wc-bg: var\(--color-background\)/u);
  // Skin plumbing: non-Modern skins remap the app semantic utilities to skin tokens.
  assert.match(css, /\.wc-root:not\(\[data-chat-theme="modern"\]\) \.text-foreground \{ color: var\(--wc-text\); \}/u);
  assert.match(css, /\.wc-root:not\(\[data-chat-theme="modern"\]\) input::placeholder/u);
});

test("the picker lists every style and reports the chosen one", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  class InertResizeObserver { observe() {} unobserve() {} disconnect() {} }
  const globals = globalThis as unknown as Record<string, unknown>;
  const names = [
    "window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "HTMLSelectElement",
    "Node", "Element", "DocumentFragment", "Event", "CustomEvent", "MouseEvent", "KeyboardEvent",
    "FocusEvent", "MutationObserver", "getComputedStyle", "requestAnimationFrame",
    "cancelAnimationFrame", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT",
  ];
  const prior = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "ResizeObserver" ? InertResizeObserver : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.HTMLElement.prototype.hasPointerCapture = () => false;
  const { createRoot } = await import("react-dom/client");
  const { WorkChatThemePicker } = await import("../src/work-chat/WorkChatThemePicker.js");
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    const chosen: string[] = [];
    await act(async () =>
      root.render(createElement(WorkChatThemePicker, { value: "modern", onChange: (id: string) => chosen.push(id) })),
    );
    const trigger = dom.window.document.querySelector('[data-testid="work-chat-theme-select"]') as HTMLElement;
    assert.notEqual(trigger, null);
    await act(async () => {
      trigger.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const options = [...dom.window.document.querySelectorAll<HTMLElement>('[role="option"]')];
    assert.deepEqual(
      options.map((option) => option.textContent?.trim()),
      WORK_CHAT_THEMES.map((theme) => theme.label),
    );
    const aimOption = options.find((option) => option.textContent?.trim() === "AIM");
    assert.ok(aimOption);
    await act(async () => {
      aimOption.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    assert.deepEqual(chosen, ["aim"]);
  } finally {
    await act(async () => root.unmount());
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globals[name];
    }
  }
});
