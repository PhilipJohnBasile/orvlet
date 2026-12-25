// Run with: pnpm exec tsx --test test/composerLocationShortcuts.row2698.test.tsx (from packages/ui)
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { SHORTCUT_COMMANDS } from "@orvlet/shared";
import type { EffectiveShortcutBindings } from "../src/shortcuts/bindings.js";
import { addContinueInWorktreeListener } from "../src/v4/continueInWorktreeEvents.js";
import {
  TOGGLE_COMPOSER_SHELL_MODE_EVENT,
  resolveComposerLocationShortcut,
  runComposerLocationAction,
} from "../src/v4/composer/composerLocationShortcuts.js";

void testDom;
const defaults = Object.fromEntries(SHORTCUT_COMMANDS.map((e) => [e.id, [...e.defaultBindings]])) as unknown as EffectiveShortcutBindings;
const press = (key: string) => ({ key, code: `Key${key.toUpperCase()}`, repeat: false, isComposing: false, altKey: false, metaKey: false, ctrlKey: true, shiftKey: true });

test("defaults are registered, composer-scoped and do not clash", () => {
  const ids = ["composerOpenWorktreePicker", "composerOpenBaseBranchPicker", "composerToggleShellMode"];
  const entries = SHORTCUT_COMMANDS.filter((e) => ids.includes(e.id));
  assert.equal(entries.length, 3);
  const keys = new Set<string>();
  for (const e of entries) for (const b of e.defaultBindings) keys.add(b);
  assert.equal(keys.size, 3);
  for (const other of SHORTCUT_COMMANDS.filter((e) => !ids.includes(e.id) && e.scope !== "composer")) {
    for (const b of other.defaultBindings) assert.ok(!keys.has(b), `${b} clashes with ${other.id}`);
  }
});

test("keys resolve to the three actions and can be rebound", () => {
  assert.equal(resolveComposerLocationShortcut(press("w"), defaults), "worktree");
  assert.equal(resolveComposerLocationShortcut(press("b"), defaults), "baseBranch");
  assert.equal(resolveComposerLocationShortcut(press("s"), defaults), "shellMode");
  assert.equal(resolveComposerLocationShortcut(press("s"), { ...defaults, composerToggleShellMode: [] } as EffectiveShortcutBindings), null);
});

test("worktree and base branch open the existing dialog; shell mode dispatches to the composer", () => {
  const seen: { sessionId: string; focusBaseBranch?: boolean }[] = [];
  const off = addContinueInWorktreeListener((r) => seen.push({ sessionId: r.sessionId, ...(r.focusBaseBranch ? { focusBaseBranch: true } : {}) }));
  assert.equal(runComposerLocationAction("worktree", { sessionId: "s1", workspacePath: "/w" }), true);
  assert.equal(runComposerLocationAction("baseBranch", { sessionId: "s1", workspacePath: "/w" }), true);
  assert.deepEqual(seen, [{ sessionId: "s1" }, { sessionId: "s1", focusBaseBranch: true }]);
  off();
  const win = testDom.window as unknown as Window;
  const handler = (e: Event) => e.preventDefault();
  win.addEventListener(TOGGLE_COMPOSER_SHELL_MODE_EVENT, handler);
  assert.equal(runComposerLocationAction("shellMode", { sessionId: "s1", workspacePath: "/w" }), true);
  win.removeEventListener(TOGGLE_COMPOSER_SHELL_MODE_EVENT, handler);
});
