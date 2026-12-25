// Main-process parts of specs/desktop-windows.md: IPC payload schemas, the Split View submenu and
// its state, task window ownership, Quick Entry registration and Handoff decisions.
// Run with: pnpm exec tsx --test tests/desktop-windows.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { MenuItemConstructorOptions } from "electron";
import {
  EMPTY_SPLIT_VIEW_MENU_STATE,
  TASK_USER_ACTIVITY_TYPE,
  desktopMenuMessageIds,
  getDesktopMenuMessage,
  openTaskWindowRequestSchema,
  quickEntrySubmitSchema,
  quickEntryTargetSchema,
  splitViewMenuStateSchema,
  type DesktopMenuMessageId,
  type ShortcutCommandId,
} from "../packages/shared/src/index.ts";
import {
  SPLIT_VIEW_MENU_ITEM_IDS,
  applySplitViewMenuState,
  buildSplitViewSubmenu,
} from "../packages/desktop/src/main/desktopSplitViewMenu.ts";
import { resolveTaskWindowOwnerId } from "../packages/desktop/src/main/desktopTaskWindowOwner.ts";
import {
  createQuickEntryShortcutRegistration,
  resolveQuickEntryPanelBounds,
} from "../packages/desktop/src/main/desktopQuickEntry.ts";
import {
  parseContinuedTaskActivity,
  resolveHandoffActivity,
} from "../packages/desktop/src/main/desktopHandoff.ts";

const label = (id: DesktopMenuMessageId) => getDesktopMenuMessage("en-US", id);
const silent = { info: () => {}, warn: () => {} };

test("IPC payloads are validated", () => {
  assert.equal(splitViewMenuStateSchema.safeParse(EMPTY_SPLIT_VIEW_MENU_STATE).success, true);
  assert.equal(splitViewMenuStateSchema.safeParse({ ...EMPTY_SPLIT_VIEW_MENU_STATE, extra: true }).success, false);
  assert.equal(splitViewMenuStateSchema.safeParse({ canSplit: true }).success, false);

  assert.equal(openTaskWindowRequestSchema.safeParse({ taskId: "t", workspacePath: "/p" }).success, true);
  assert.equal(openTaskWindowRequestSchema.safeParse({ taskId: " ", workspacePath: "/p" }).success, false);
  assert.equal(
    openTaskWindowRequestSchema.safeParse({ taskId: "t", workspacePath: "/p", title: "x".repeat(201) }).success,
    false,
  );
  assert.equal(
    openTaskWindowRequestSchema.safeParse({ taskId: "t", workspacePath: "/p", workspaceIdentity: "x" }).success,
    false,
    "a remote identity is not accepted",
  );

  assert.equal(quickEntrySubmitSchema.safeParse({ text: "hello" }).success, true);
  assert.equal(quickEntrySubmitSchema.safeParse({ text: "   " }).success, false);
  assert.equal(quickEntrySubmitSchema.safeParse({ text: "x".repeat(20_001) }).success, false);
  assert.equal(quickEntryTargetSchema.safeParse({ workspacePath: "/p", label: "p" }).success, true);
  assert.equal(quickEntryTargetSchema.safeParse({ workspacePath: "/p", label: "" }).success, false);
});

test("View ▸ Split View lists every command with its state and macOS default", () => {
  const submenuItem = buildSplitViewSubmenu({
    label,
    windowShortcutItem: (labelId, commandId, fallback) => ({
      label: label(labelId),
      accelerator: fallback,
      click: () => commandId,
    }),
    macosMenuDefault: (commandId: ShortcutCommandId) =>
      commandId === "splitNewSessionRight" ? "CmdOrCtrl+Ctrl+\\" : undefined,
    state: { ...EMPTY_SPLIT_VIEW_MENU_STATE, canSplit: true, canClose: true },
  });
  assert.equal(submenuItem.label, "Split View");
  const items = (submenuItem.submenu as MenuItemConstructorOptions[]).filter(
    (item) => item.type !== "separator",
  );
  assert.deepEqual(
    items.map((item) => item.label),
    [
      "New Session on the Right",
      "New Session Below",
      "Focus Next Split View",
      "Focus Previous Split View",
      "Move Split View Left",
      "Move Split View Right",
      "Move Split View Up",
      "Move Split View Down",
      "Maximize / Restore Split View",
      "Close Split View",
    ],
  );
  const byId = new Map(items.map((item) => [item.id, item]));
  assert.equal(byId.get(SPLIT_VIEW_MENU_ITEM_IDS.splitNewSessionRight)?.enabled, true);
  assert.equal(byId.get(SPLIT_VIEW_MENU_ITEM_IDS.splitNewSessionRight)?.accelerator, "CmdOrCtrl+Ctrl+\\");
  assert.equal(byId.get(SPLIT_VIEW_MENU_ITEM_IDS.splitNewSessionBelow)?.enabled, true);
  assert.equal(byId.get(SPLIT_VIEW_MENU_ITEM_IDS.focusNextSplitPane)?.enabled, false);
  assert.equal(byId.get(SPLIT_VIEW_MENU_ITEM_IDS.closeSplitPane)?.enabled, true);
  // Labels are Title Case and every item is a click handler, never a role.
  for (const item of items) {
    assert.equal(item.role, undefined);
    assert.equal(typeof item.click, "function");
  }
  assert.ok(label(desktopMenuMessageIds.fileNewWindow) === "New Window");
});

test("the focused window's state is applied to the existing menu items", () => {
  const menuItems = new Map(
    Object.values(SPLIT_VIEW_MENU_ITEM_IDS).map((id) => [id, { enabled: true }]),
  );
  applySplitViewMenuState(
    { getMenuItemById: (id) => menuItems.get(id) ?? null },
    { ...EMPTY_SPLIT_VIEW_MENU_STATE, canFocusOther: true, canMoveLeft: true },
  );
  assert.equal(menuItems.get(SPLIT_VIEW_MENU_ITEM_IDS.splitNewSessionRight)?.enabled, false);
  assert.equal(menuItems.get(SPLIT_VIEW_MENU_ITEM_IDS.focusPreviousSplitPane)?.enabled, true);
  assert.equal(menuItems.get(SPLIT_VIEW_MENU_ITEM_IDS.moveSplitPaneLeft)?.enabled, true);
  assert.equal(menuItems.get(SPLIT_VIEW_MENU_ITEM_IDS.moveSplitPaneRight)?.enabled, false);
  applySplitViewMenuState(null, EMPTY_SPLIT_VIEW_MENU_STATE);
});

test("a task window request belongs to the main window that owns the task", () => {
  const owners = new Map([[20, 1]]);
  const mainWindows = new Set([1, 2]);
  const lookup = {
    ownerOfTaskWindow: (id: number) => owners.get(id) ?? null,
    isMainWindow: (id: number) => mainWindows.has(id),
  };
  assert.equal(resolveTaskWindowOwnerId(2, lookup), 2, "a main window owns its own request");
  assert.equal(resolveTaskWindowOwnerId(20, lookup), 1, "a task window's request goes to its owner");
  assert.equal(resolveTaskWindowOwnerId(30, lookup), null, "a panel or unknown window owns nothing");
  assert.equal(resolveTaskWindowOwnerId(null, lookup), null);
  mainWindows.delete(1);
  assert.equal(resolveTaskWindowOwnerId(20, lookup), null, "an owner that is gone owns nothing");
});

function fakeGlobalShortcut(taken: string[] = []) {
  const registered = new Set<string>();
  return {
    registered,
    register(accelerator: string) {
      if (taken.includes(accelerator) || registered.has(accelerator)) return false;
      registered.add(accelerator);
      return true;
    },
    unregister(accelerator: string) {
      registered.delete(accelerator);
    },
  };
}

test("Quick Entry registers only while enabled, never twice, and not while recording", () => {
  const shortcut = fakeGlobalShortcut();
  const quick = createQuickEntryShortcutRegistration({
    globalShortcut: shortcut,
    onTrigger: () => {},
    logger: silent,
  });
  assert.equal(quick.status().registered, false);
  assert.equal(shortcut.registered.size, 0, "off by default");

  quick.apply({ enabled: true });
  assert.deepEqual([...shortcut.registered], ["Alt+Space"], "the macOS default");
  assert.deepEqual(quick.status(), {
    supported: true,
    enabled: true,
    shortcut: "Alt+Space",
    registered: true,
    error: null,
  });

  quick.apply({ enabled: true, shortcut: "CmdOrCtrl+Shift+K" });
  assert.deepEqual([...shortcut.registered], ["CmdOrCtrl+Shift+K"], "the old shortcut is released");

  quick.setSuspended(true);
  assert.equal(shortcut.registered.size, 0, "suspended while a shortcut is recorded");
  assert.equal(quick.status().error, null);
  quick.setSuspended(false);
  assert.deepEqual([...shortcut.registered], ["CmdOrCtrl+Shift+K"]);

  quick.apply({ enabled: false, shortcut: "CmdOrCtrl+Shift+K" });
  assert.equal(shortcut.registered.size, 0, "turning it off unregisters");

  quick.apply({ enabled: true, shortcut: "CmdOrCtrl+Space" });
  assert.equal(shortcut.registered.size, 0);
  assert.equal(quick.status().error, "invalid", "a system shortcut is never registered");

  quick.apply({ enabled: true });
  quick.dispose();
  assert.equal(shortcut.registered.size, 0, "quit unregisters");
});

test("Quick Entry reports a shortcut another app owns and retries it later", () => {
  const taken = ["Alt+Space"];
  const shortcut = fakeGlobalShortcut(taken);
  const quick = createQuickEntryShortcutRegistration({
    globalShortcut: shortcut,
    onTrigger: () => {},
    logger: silent,
  });
  quick.apply({ enabled: true });
  assert.equal(quick.status().registered, false);
  assert.equal(quick.status().error, "in-use");
  taken.length = 0;
  quick.apply({ enabled: true });
  assert.equal(quick.status().registered, true);
  quick.dispose();
});

test("the Quick Entry panel is centered near the top of the display", () => {
  assert.deepEqual(resolveQuickEntryPanelBounds({ x: 0, y: 25, width: 1440, height: 875 }), {
    x: 417,
    y: 200,
    width: 606,
    height: 212,
  });
  const small = resolveQuickEntryPanelBounds({ x: 100, y: 0, width: 500, height: 200 });
  assert.equal(small.width, 500);
  assert.equal(small.height, 200);
  assert.equal(small.x, 100);
});

test("Handoff advertises only the focused window's task id and continues only task activities", () => {
  const activeTaskByWindowId = new Map([[1, "task-a"]]);
  const taskWindowTaskId = (id: number) => (id === 7 ? "task-b" : null);
  assert.deepEqual(
    resolveHandoffActivity({ focusedWindowId: 1, activeTaskByWindowId, taskWindowTaskId }),
    { type: TASK_USER_ACTIVITY_TYPE, userInfo: { taskId: "task-a" } },
  );
  assert.deepEqual(
    resolveHandoffActivity({ focusedWindowId: 7, activeTaskByWindowId, taskWindowTaskId }),
    { type: TASK_USER_ACTIVITY_TYPE, userInfo: { taskId: "task-b" } },
  );
  assert.equal(resolveHandoffActivity({ focusedWindowId: 2, activeTaskByWindowId, taskWindowTaskId }), null);
  assert.equal(resolveHandoffActivity({ focusedWindowId: null, activeTaskByWindowId, taskWindowTaskId }), null);

  assert.equal(parseContinuedTaskActivity(TASK_USER_ACTIVITY_TYPE, { taskId: "task-a" }), "task-a");
  assert.equal(parseContinuedTaskActivity("com.apple.other", { taskId: "task-a" }), null);
  assert.equal(parseContinuedTaskActivity(TASK_USER_ACTIVITY_TYPE, { taskId: "" }), null);
  assert.equal(parseContinuedTaskActivity(TASK_USER_ACTIVITY_TYPE, "task-a"), null);
});

test("on macOS only the last visible main window hides on close; another one really closes", async () => {
  const { handleDarwinWindowCloseRequest } = await import(
    "../packages/desktop/src/main/desktopDarwinCloseBehavior.ts"
  );
  const calls: string[] = [];
  const win = {
    isFullScreen: () => false,
    setFullScreen: () => calls.push("leave-full-screen"),
    hide: () => calls.push("hide"),
  };
  const base = { win, forceQuit: false, label: "local-1", logger: silent };
  assert.equal(handleDarwinWindowCloseRequest({ ...base, hasOtherVisibleMainWindow: true }), false);
  assert.deepEqual(calls, []);
  assert.equal(handleDarwinWindowCloseRequest({ ...base, hasOtherVisibleMainWindow: false }), true);
  assert.deepEqual(calls, ["hide"]);
  assert.equal(handleDarwinWindowCloseRequest({ ...base, forceQuit: true }), false);
  const hidesOnMac = handleDarwinWindowCloseRequest({ ...base, hasOtherVisibleMainWindow: false, platform: "darwin" });
  assert.equal(hidesOnMac, true);
  calls.length = 0;
  for (const platform of ["linux", "win32"] as const) {
    assert.equal(handleDarwinWindowCloseRequest({ ...base, hasOtherVisibleMainWindow: false, platform }), false, `${platform} really closes`);
  }
  assert.deepEqual(calls, [], "nothing is hidden outside macOS");
});

test("keep running after the window closes: a hidden last window never reaches closed, so its Host lives", async () => {
  const { attachMainWindowCloseLifecycle } = await import("../packages/desktop/src/main/desktopWindowCloseLifecycle.ts");
  const listeners = new Map<string, (event?: { preventDefault(): void }) => void>();
  const calls: string[] = [];
  const hosts = new Map([[1, "host-1"]]);
  const win = {
    isFullScreen: () => false,
    setFullScreen: () => undefined,
    hide: () => calls.push("hide"),
    on: (event: string, listener: (event?: { preventDefault(): void }) => void) => listeners.set(event, listener),
  };
  let otherVisible = false;
  attachMainWindowCloseLifecycle({
    win: win as never,
    label: "local-1",
    forceQuit: () => false,
    hasOtherVisibleMainWindow: () => otherVisible,
    onClosed: () => {
      calls.push("dispose-host");
      hosts.delete(1);
    },
    logger: { info: () => undefined },
  });
  // Electron emits "closed" only when "close" was not prevented; model that contract here.
  const close = () => {
    let prevented = false;
    listeners.get("close")!({ preventDefault: () => (prevented = true) });
    if (!prevented) listeners.get("closed")!();
    return prevented;
  };
  assert.equal(close(), true, "the last window is hidden, not closed");
  assert.deepEqual(calls, ["hide"]);
  assert.equal(hosts.get(1), "host-1", "its Host keeps running, so tasks continue");
  otherVisible = true;
  assert.equal(close(), false, "with another window visible it really closes");
  assert.deepEqual(calls, ["hide", "dispose-host"]);
  assert.equal(hosts.has(1), false);
});
