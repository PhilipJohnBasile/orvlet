// Run with (from packages/ui): node --import tsx --experimental-test-module-mocks --test test/sidePaneKeyboardCommands.row2120.test.tsx
// Row 2120: the side pane keyboard chords are window shortcut commands. They have defaults, can be
// rebound in Settings (shortcutBindings), fall through when they cannot act, and show in Settings.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { SHORTCUT_COMMANDS, SIDE_PANE_KEYBOARD_SHORTCUT_COMMAND_IDS } from "@orvlet/shared";
import { testDom } from "./domGlobals.js";
import enUS from "../src/i18n/locales/en-US.js";
import { resolveEffectiveShortcutBindings } from "../src/shortcuts/bindings.js";
import { checkShortcutBindingConflict } from "../src/shortcuts/conflicts.js";
import { shortcutGroupOf } from "../src/settings/shortcutGroups.js";

let settingsValue: Record<string, unknown> = {};
mock.module(new URL("../src/hooks/useSettingService.ts", import.meta.url), {
  namedExports: {
    useSettings: () => ({ settings: settingsValue, update: async () => {} }),
    useOptionalSettingsSnapshot: () => settingsValue,
    useOptionalSettingsUpdate: () => async () => {},
    useRecentProjects: () => ({ projects: [], setProjects: () => {} }),
  },
});
const { useAppKeyboard } = await import("../src/hooks/useAppKeyboard.js");

test("four window commands exist with the chord defaults, a Settings label and the View group", () => {
  const defaults: Record<string, readonly string[]> = Object.fromEntries(
    SHORTCUT_COMMANDS.filter((entry) => (SIDE_PANE_KEYBOARD_SHORTCUT_COMMAND_IDS as readonly string[]).includes(entry.id)).map((entry) => [entry.id, entry.defaultBindings]),
  );
  assert.deepEqual(defaults, {
    cycleSidePaneGroupForward: ["Ctrl+F6"],
    cycleSidePaneGroupBackward: ["Ctrl+Shift+F6"],
    moveSidePaneTabLeft: ["Alt+Shift+ArrowLeft"],
    moveSidePaneTabRight: ["Alt+Shift+ArrowRight"],
  });
  for (const id of SIDE_PANE_KEYBOARD_SHORTCUT_COMMAND_IDS) {
    assert.ok((enUS as Record<string, string>)[`settings.shortcuts.command.${id}`], `${id} has a label`);
    assert.equal(shortcutGroupOf(id), "view");
    assert.equal(SHORTCUT_COMMANDS.find((entry) => entry.id === id)?.channel, "window");
  }
  // The defaults do not collide with each other or with another command.
  for (const id of SIDE_PANE_KEYBOARD_SHORTCUT_COMMAND_IDS) {
    const effective = resolveEffectiveShortcutBindings(undefined);
    assert.ok(effective[id]!.length === 1);
  }
});

test("a user binding replaces the default and conflicts are detected", () => {
  const rebound = resolveEffectiveShortcutBindings({ cycleSidePaneGroupForward: ["Ctrl+F7"] });
  assert.deepEqual(rebound.cycleSidePaneGroupForward, ["Ctrl+F7"]);
  assert.deepEqual(rebound.cycleSidePaneGroupBackward, ["Ctrl+Shift+F6"]);
  const conflict = checkShortcutBindingConflict("toggleSidebar", "Ctrl+F6", resolveEffectiveShortcutBindings(undefined));
  assert.ok(conflict, "Ctrl+F6 is taken by a side pane command, so another command cannot silently take it");
});

function Harness({ log, canMove }: { log: string[]; canMove: boolean }) {
  useAppKeyboard({
    cycleSidePaneGroupForward: () => log.push("next"),
    cycleSidePaneGroupBackward: () => log.push("previous"),
    get moveSidePaneTabLeft() {
      return canMove ? () => log.push("left") : null;
    },
    get moveSidePaneTabRight() {
      return canMove ? () => log.push("right") : null;
    },
  });
  return <input data-testid="field" />;
}

async function press(init: KeyboardEventInit) {
  const event = new testDom.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  await act(async () => {
    testDom.window.document.getElementById("root")!.querySelector("input")!.dispatchEvent(event);
  });
  return event;
}

test("the default chords run the commands; a command that cannot act falls through untouched", async () => {
  settingsValue = {};
  const log: string[] = [];
  const root = createRoot(testDom.window.document.getElementById("root")!);
  let canMove = true;
  const render = () => act(async () => root.render(<Harness log={log} canMove={canMove} />));
  await render();
  const next = await press({ key: "F6", code: "F6", ctrlKey: true });
  const previous = await press({ key: "F6", code: "F6", ctrlKey: true, shiftKey: true });
  const left = await press({ key: "ArrowLeft", code: "ArrowLeft", altKey: true, shiftKey: true });
  const right = await press({ key: "ArrowRight", code: "ArrowRight", altKey: true, shiftKey: true });
  assert.deepEqual(log, ["next", "previous", "left", "right"]);
  assert.ok(next.defaultPrevented && previous.defaultPrevented && left.defaultPrevented && right.defaultPrevented);
  // No focused side pane tab: Alt+Shift+Arrow is not consumed, so it can still select words.
  canMove = false;
  await render();
  const free = await press({ key: "ArrowLeft", code: "ArrowLeft", altKey: true, shiftKey: true });
  assert.equal(free.defaultPrevented, false);
  assert.deepEqual(log, ["next", "previous", "left", "right"]);
  await act(async () => root.unmount());
});

test("rebinding in Settings moves the command to the new chord and frees the old one", async () => {
  settingsValue = { shortcutBindings: { cycleSidePaneGroupForward: ["Ctrl+F7"], moveSidePaneTabLeft: ["Ctrl+Alt+ArrowLeft"] } };
  const log: string[] = [];
  const root = createRoot(testDom.window.document.getElementById("root")!);
  await act(async () => root.render(<Harness log={log} canMove />));
  const old = await press({ key: "F6", code: "F6", ctrlKey: true });
  assert.equal(old.defaultPrevented, false, "the old default no longer triggers the command");
  await press({ key: "F7", code: "F7", ctrlKey: true });
  await press({ key: "ArrowLeft", code: "ArrowLeft", altKey: true, shiftKey: true });
  await press({ key: "ArrowLeft", code: "ArrowLeft", altKey: true, ctrlKey: true });
  assert.deepEqual(log, ["next", "left"]);
  await act(async () => root.unmount());
});
