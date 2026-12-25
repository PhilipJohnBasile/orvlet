// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/hardware-keypad.test.ts
// specs/hardware-keypad-adapter.md: keypad keys become system-wide shortcuts that run Orvlet
// actions; approve/deny only act when Orvlet is already in front. globalShortcut is a fake.
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeKeypadBindings } from "../packages/shared/src/hardware-keypad.ts";
import { appSettingsPatchSchema, appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import { createHardwareKeypad, runKeypadAction } from "../packages/desktop/src/main/desktopHardwareKeypad.ts";
import { describeKeypadActionStatus, withKeypadBinding } from "../packages/ui/src/settings/HardwareKeypadSettingsRows.tsx";

const logger = { info: () => undefined, warn: () => undefined };

function fakeGlobalShortcut(taken: string[] = []) {
  const callbacks = new Map<string, () => void>();
  return {
    callbacks,
    register(accelerator: string, callback: () => void) {
      if (taken.includes(accelerator) || callbacks.has(accelerator)) return false;
      callbacks.set(accelerator, callback);
      return true;
    },
    unregister(accelerator: string) {
      callbacks.delete(accelerator);
    },
  };
}

test("bindings: invalid keys and duplicates are skipped", () => {
  const { bindings, problems } = normalizeKeypadBindings([
    { action: "new-task", accelerator: "F13" },
    { action: "quick-entry", accelerator: "F13" },
    { action: "new-task", accelerator: "F14" },
    { action: "show-orvlet", accelerator: "a" },
    { action: "toggle-sidebar", accelerator: "Alt+Shift+K" },
  ]);
  assert.deepEqual(bindings, [
    { action: "new-task", accelerator: "F13" },
    { action: "toggle-sidebar", accelerator: "Alt+Shift+K" },
  ]);
  assert.deepEqual(
    problems.map((problem) => `${problem.action}:${problem.reason}`),
    ["quick-entry:duplicate", "new-task:duplicate", "show-orvlet:invalid"],
  );
});

test("registration follows the switch, reports taken keys, suspends and disposes", () => {
  const shortcuts = fakeGlobalShortcut(["F15"]);
  const ran: string[] = [];
  const keypad = createHardwareKeypad({ globalShortcut: shortcuts, logger, run: (action) => ran.push(action) });
  const bindings = [
    { action: "new-task" as const, accelerator: "F13" },
    { action: "quick-entry" as const, accelerator: "F15" },
  ];
  keypad.apply({ enabled: false, bindings });
  assert.equal(shortcuts.callbacks.size, 0);
  keypad.apply({ enabled: true, bindings });
  assert.deepEqual([...shortcuts.callbacks.keys()], ["F13"]);
  assert.deepEqual(keypad.status().failed, [{ action: "quick-entry", accelerator: "F15", reason: "in-use" }]);
  shortcuts.callbacks.get("F13")!();
  assert.deepEqual(ran, ["new-task"]);
  keypad.setSuspended(true);
  assert.equal(shortcuts.callbacks.size, 0);
  keypad.setSuspended(false);
  assert.deepEqual([...shortcuts.callbacks.keys()], ["F13"]);
  keypad.apply({ enabled: true, bindings: [{ action: "show-orvlet", accelerator: "F16" }] });
  assert.deepEqual([...shortcuts.callbacks.keys()], ["F16"]);
  keypad.dispose();
  assert.equal(shortcuts.callbacks.size, 0);
});

function actionDeps(focused: boolean) {
  const calls: string[] = [];
  return {
    calls,
    deps: {
      isOrvletFocused: () => focused,
      showOrvlet: () => calls.push("show"),
      newTask: () => calls.push("new-task"),
      toggleQuickEntry: () => calls.push("quick-entry"),
      sendWindowCommand: (id: string) => calls.push(`cmd:${id}`),
    },
  };
}

test("actions run the matching command; approve and deny need Orvlet in front", () => {
  const cases: Array<[Parameters<typeof runKeypadAction>[0], boolean, string[]]> = [
    ["show-orvlet", false, ["show"]],
    ["new-task", false, ["new-task"]],
    ["quick-entry", false, ["quick-entry"]],
    ["next-attention-task", false, ["show", "cmd:nextAttentionTask"]],
    ["toggle-sidebar", true, ["show", "cmd:toggleSidebar"]],
    ["toggle-terminal", true, ["show", "cmd:toggleTerminal"]],
    ["approve-pending", true, ["cmd:approvePendingRequest"]],
    ["deny-pending", true, ["cmd:denyPendingRequest"]],
    ["approve-pending", false, ["show", "cmd:nextAttentionTask"]],
    ["deny-pending", false, ["show", "cmd:nextAttentionTask"]],
  ];
  for (const [action, focused, expected] of cases) {
    const { calls, deps } = actionDeps(focused);
    runKeypadAction(action, deps);
    assert.deepEqual(calls, expected, `${action} focused=${focused}`);
  }
});

test("settings schema and the Settings helpers", () => {
  assert.equal(appSettingsSchema.parse({}).hardwareKeypadEnabled, false);
  assert.equal(appSettingsSchema.parse({ hardwareKeypadBindings: [{ action: "fly", accelerator: "F13" }] }).hardwareKeypadBindings, undefined);
  assert.equal(appSettingsPatchSchema.safeParse({ hardwareKeypadBindings: [{ action: "new-task", accelerator: "F13" }] }).success, true);
  const bindings = withKeypadBinding([{ action: "new-task", accelerator: "F13" }], "quick-entry", "F13");
  assert.deepEqual(bindings, [{ action: "quick-entry", accelerator: "F13" }]);
  assert.deepEqual(withKeypadBinding(bindings, "quick-entry", null), []);
  assert.equal(
    describeKeypadActionStatus({ enabled: true, registered: [], failed: [{ action: "new-task", accelerator: "F13", reason: "in-use" }] }, "new-task"),
    "Another app or macOS already uses this key.",
  );
  assert.equal(describeKeypadActionStatus(null, "new-task"), null);
});
