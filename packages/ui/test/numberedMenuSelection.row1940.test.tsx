// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/numberedMenuSelection.row1940.test.tsx
// Row 1940 (specs/keyboard-navigation.md, "Menus: number keys"): keys 1 to 9 choose the Nth item of the
// open menu, and the composer menu shortcuts resolve from the effective bindings.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { SHORTCUT_COMMANDS } from "@orvlet/shared";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../src/components/ui/dropdown-menu.js";
import { chooseNumberedMenuItem, resolveNumberedMenuKey, useNumberedMenuSelection } from "../src/lib/numberedMenuSelection.js";
import { composerPickerForMenuCommand, resolveComposerMenuShortcut } from "../src/v4/composer/composerMenuShortcuts.js";
import type { EffectiveShortcutBindings } from "../src/shortcuts/bindings.js";

function Harness({ picked }: { picked: string[] }) {
  useNumberedMenuSelection();
  return (
    <DropdownMenu defaultOpen>
      <DropdownMenuTrigger>Open</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem onSelect={() => picked.push("first")}>First</DropdownMenuItem>
        <DropdownMenuItem disabled onSelect={() => picked.push("disabled")}>Disabled</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => picked.push("second")}>Second</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => picked.push("third")}>Third</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

test("number keys choose the Nth enabled item of an open Radix menu", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const picked: string[] = [];
  await act(async () => {
    root.render(<Harness picked={picked} />);
  });
  const menu = testDom.window.document.querySelector('[role="menu"]');
  assert.ok(menu, "the menu is open");
  await act(async () => {
    testDom.window.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "2", bubbles: true, cancelable: true }));
  });
  assert.deepEqual(picked, ["second"], "the second enabled item is chosen; the disabled one is skipped");
  await act(async () => {
    root.unmount();
  });
});

test("a digit typed in a field, with a modifier, or with no menu open is left alone", () => {
  const input = testDom.window.document.createElement("input");
  assert.equal(resolveNumberedMenuKey({ key: "3", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, repeat: false, target: input }), null);
  assert.equal(resolveNumberedMenuKey({ key: "3", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, repeat: false, target: null }), null);
  assert.equal(resolveNumberedMenuKey({ key: "0", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, repeat: false, target: null }), null);
  assert.equal(resolveNumberedMenuKey({ key: "9", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, repeat: false, target: null }), 9);
  assert.equal(chooseNumberedMenuItem(testDom.window.document, 1), false, "no menu is open now");
});

test("the composer menu shortcuts map to the mode, model and effort pickers and can be rebound", () => {
  const defaults = Object.fromEntries(SHORTCUT_COMMANDS.map((entry) => [entry.id, [...entry.defaultBindings]])) as unknown as EffectiveShortcutBindings;
  const base = { key: "", code: "", repeat: false, isComposing: false, altKey: false };
  const press = (key: string, extra: Record<string, boolean>) => ({ ...base, key, code: `Key${key.toUpperCase()}`, metaKey: false, ctrlKey: false, shiftKey: true, ...extra });
  // The effective bindings resolve CmdOrCtrl per platform; either modifier family must open the same picker.
  const opened = (event: ReturnType<typeof press>, bindings = defaults) => resolveComposerMenuShortcut(event, bindings);
  const results = ["m", "i", "e"].map((key) => opened(press(key, { metaKey: true })) ?? opened(press(key, { ctrlKey: true })));
  assert.deepEqual(results, ["mode", "model", "thought"]);
  const rebound = { ...defaults, composerOpenEffortMenu: [] } as EffectiveShortcutBindings;
  assert.equal(opened(press("e", { metaKey: true }), rebound) ?? opened(press("e", { ctrlKey: true }), rebound), null);
});

test("a native-menu command on a composer menu key yields to the composer only while its input has the cursor", () => {
  const defaults = Object.fromEntries(SHORTCUT_COMMANDS.map((entry) => [entry.id, [...entry.defaultBindings]])) as unknown as EffectiveShortcutBindings;
  const doc = testDom.window.document;
  const inside = doc.createElement("div");
  inside.setAttribute("data-testid", "v4-composer-input");
  const field = doc.createElement("span");
  inside.appendChild(field);
  const outside = doc.createElement("div");
  assert.equal(composerPickerForMenuCommand("openAgentManager", defaults, field), "thought");
  assert.equal(composerPickerForMenuCommand("openAgentManager", defaults, outside), null);
  assert.equal(composerPickerForMenuCommand("toggleSidebar", defaults, field), null);
});
