// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/shortcutKeySearch.test.ts
// Settings ▸ Shortcuts "search by keystroke": the real useShortcutKeySearch hook captures a pressed
// combination from window keydown events (Escape leaves, Backspace clears, bare letters are
// ignored), and the table filter shows only commands bound to the same physical key, combined with
// the text query.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { SHORTCUT_COMMANDS } from "@orvlet/shared";
import { resolveEffectiveShortcutBindings } from "../src/shortcuts/bindings.ts";
import { filterShortcutCommands, useShortcutKeySearch, type ShortcutKeySearch } from "../src/settings/useShortcutKeySearch.ts";

const GLOBALS = ["window", "document", "navigator", "HTMLElement", "KeyboardEvent", "IS_REACT_ACT_ENVIRONMENT"] as const;

test("a pressed combination filters the table to the commands bound to it", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const prior = new Map(GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of GLOBALS) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  const { createRoot } = await import("react-dom/client");
  let search!: ShortcutKeySearch;
  function Probe() {
    search = useShortcutKeySearch();
    return null;
  }
  const root = createRoot(document.getElementById("root")!);
  const press = async (init: KeyboardEventInit) => {
    await act(async () => {
      window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    });
  };
  try {
    await act(async () => root.render(createElement(Probe)));
    const effective = resolveEffectiveShortcutBindings();
    const label = (id: string) => id;
    // A default binding of the form CmdOrCtrl+<letter> (Ctrl on this non-Apple test platform).
    const target = SHORTCUT_COMMANDS.map((entry) => ({ entry, binding: (effective[entry.id] ?? []).find((b) => /^CmdOrCtrl\+[a-z]$/iu.test(b)) }))
      .find((candidate) => candidate.binding && candidate.entry.id !== "openOnboarding" && candidate.entry.id !== "toggleInterfaceMode")!;
    assert.ok(target, "a command with a CmdOrCtrl+letter default");
    const letter = target.binding!.slice(-1).toLowerCase();

    assert.equal(search.armed, false);
    await press({ key: letter, ctrlKey: true });
    assert.equal(search.binding, null, "keys are not captured until armed");

    await act(async () => search.toggle());
    assert.equal(search.armed, true);
    await press({ key: "q", code: "KeyQ" });
    assert.equal(search.armed, true, "a bare letter is not a shortcut and keeps waiting");
    await press({ key: letter, code: `Key${letter.toUpperCase()}`, ctrlKey: true });
    assert.equal(search.armed, false, "a captured combination leaves the armed state");
    assert.ok(search.binding, "the combination is kept as the filter");

    const all = filterShortcutCommands({ query: "", keyBinding: null, effective, isDesktop: true, commandLabel: label });
    const matched = filterShortcutCommands({ query: "", keyBinding: search.binding, effective, isDesktop: true, commandLabel: label });
    assert.ok(matched.some((entry) => entry.id === target.entry.id), JSON.stringify(matched.map((entry) => entry.id)));
    assert.ok(matched.length < all.length);
    for (const entry of matched) {
      assert.ok((effective[entry.id] ?? []).some((binding) => binding.toLowerCase().endsWith(`+${letter}`)), entry.id);
    }
    // The text query narrows further; a query that matches none of them leaves the table empty.
    assert.deepEqual(
      filterShortcutCommands({ query: target.entry.id, keyBinding: search.binding, effective, isDesktop: true, commandLabel: label }).map((entry) => entry.id),
      [target.entry.id],
    );
    assert.deepEqual(
      filterShortcutCommands({ query: "no-such-command", keyBinding: search.binding, effective, isDesktop: true, commandLabel: label }),
      [],
    );

    // Backspace while armed clears the captured combination; Escape leaves without capturing.
    await act(async () => search.toggle());
    await press({ key: "Backspace" });
    assert.equal(search.binding, null);
    await press({ key: "Escape" });
    assert.equal(search.armed, false);
    // Internal commands never appear.
    assert.equal(all.some((entry) => entry.id === "openOnboarding" || entry.id === "toggleInterfaceMode"), false);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
