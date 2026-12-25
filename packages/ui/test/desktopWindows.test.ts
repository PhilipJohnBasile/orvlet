// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/desktopWindows.test.ts
// specs/desktop-windows.md: Split View commands, registry entries, task window and Quick Entry helpers.
import assert from "node:assert/strict";
import test from "node:test";
import {
  EMPTY_SPLIT_VIEW_MENU_STATE,
  SHORTCUT_COMMANDS,
  SPLIT_VIEW_SHORTCUT_COMMAND_IDS,
  formatQuickEntryShortcut,
  getDefaultShortcutBindings,
  isValidShortcutBinding,
  isWindowShortcutCommandId,
  parseDesktopWindowRole,
  quickEntryAcceleratorFromEvent,
  quickEntryShortcutToAppBinding,
  resolveMacosMenuDefaultBinding,
  validateQuickEntryShortcut,
  type ShortcutCommandId,
} from "@orvlet/shared";
import enUS from "../src/i18n/locales/en-US.js";
import { buildOpenTaskInNewWindowHandler } from "../src/lib/openTaskWindow.js";
import { buildQuickEntryTaskRequest, resolveQuickEntryTarget } from "../src/root/useQuickEntryIntake.js";
import { checkShortcutBindingConflict, isSamePhysicalBinding } from "../src/shortcuts/conflicts.js";
import type { WindowTabState } from "../src/store/tabStore.js";
import {
  V4_PRIMARY_PANE_ID,
  splitPaneAtSide,
  INITIAL_PANE_LAYOUT,
  type PaneLayoutNode,
  type PaneLayoutSnapshot,
} from "../src/v4/paneLayoutTree.js";
import {
  computePaneRects,
  computeSplitViewMenuState,
  cyclePaneId,
  effectiveMaximizedPaneId,
  findNeighborPane,
  resolveCloseSplit,
  resolveToggleMaximizedPaneId,
  swapPaneLeaves,
} from "../src/v4/splitViewCommands.js";

const APPLE = { platform: "MacIntel", userAgent: "Macintosh" };
const LINUX = { platform: "Linux x86_64", userAgent: "X11; Linux x86_64" };
const scope = { workspacePath: "/p" };

function split(
  state: PaneLayoutSnapshot,
  anchor: string,
  side: "left" | "right" | "up" | "down",
): PaneLayoutSnapshot {
  return splitPaneAtSide(state, anchor, side, { workspaceScope: scope, sessionId: "s" });
}

/** [primary | pane-1] over [pane-2 | pane-3]: a 2x2 grid built from the primary pane. */
function grid(): PaneLayoutSnapshot {
  let state = split(INITIAL_PANE_LAYOUT, V4_PRIMARY_PANE_ID, "right"); // pane-1 right of primary
  state = split(state, V4_PRIMARY_PANE_ID, "down"); // pane-2 below primary
  state = split(state, "pane-1", "down"); // pane-3 below pane-1
  return state;
}

test("pane rectangles follow the split ratios", () => {
  const rects = computePaneRects(grid().root);
  assert.deepEqual(rects.get(V4_PRIMARY_PANE_ID), { x: 0, y: 0, width: 0.5, height: 0.5 });
  assert.deepEqual(rects.get("pane-3"), { x: 0.5, y: 0.5, width: 0.5, height: 0.5 });
});

test("the nearest neighbor is the pane touching that edge", () => {
  const { root } = grid();
  assert.equal(findNeighborPane(root, V4_PRIMARY_PANE_ID, "right"), "pane-1");
  assert.equal(findNeighborPane(root, V4_PRIMARY_PANE_ID, "down"), "pane-2");
  assert.equal(findNeighborPane(root, V4_PRIMARY_PANE_ID, "left"), null);
  assert.equal(findNeighborPane(root, V4_PRIMARY_PANE_ID, "up"), null);
  assert.equal(findNeighborPane(root, "pane-3", "left"), "pane-2");
  assert.equal(findNeighborPane(root, "pane-3", "up"), "pane-1");
  // One tall pane on the left, two stacked on the right: moving left from either goes to it,
  // moving right from the tall pane picks the top one (equal overlap, nearer the start).
  let state = split(INITIAL_PANE_LAYOUT, V4_PRIMARY_PANE_ID, "right");
  state = split(state, "pane-1", "down");
  assert.equal(findNeighborPane(state.root, "pane-2", "left"), V4_PRIMARY_PANE_ID);
  assert.equal(findNeighborPane(state.root, V4_PRIMARY_PANE_ID, "right"), "pane-1");
});

test("swapping leaves keeps unrelated subtrees and is a no-op for unknown panes", () => {
  const { root } = grid();
  const swapped = swapPaneLeaves(root, V4_PRIMARY_PANE_ID, "pane-3");
  const rects = computePaneRects(swapped);
  assert.deepEqual(rects.get("pane-3"), { x: 0, y: 0, width: 0.5, height: 0.5 });
  assert.deepEqual(rects.get(V4_PRIMARY_PANE_ID), { x: 0.5, y: 0.5, width: 0.5, height: 0.5 });
  assert.equal(swapPaneLeaves(root, V4_PRIMARY_PANE_ID, "pane-9"), root);
  assert.equal(swapPaneLeaves(root, "pane-1", "pane-1"), root);
  const twice = swapPaneLeaves(swapped, V4_PRIMARY_PANE_ID, "pane-3");
  assert.deepEqual(twice, root);
});

test("focus cycling wraps in layout order", () => {
  const { root } = grid();
  const order = [V4_PRIMARY_PANE_ID, "pane-2", "pane-1", "pane-3"];
  assert.equal(cyclePaneId(root, "pane-3", 1), order[0]);
  assert.equal(cyclePaneId(root, V4_PRIMARY_PANE_ID, -1), "pane-3");
  assert.equal(cyclePaneId(root, V4_PRIMARY_PANE_ID, 1), "pane-2");
  const single: PaneLayoutNode = { type: "leaf", paneId: V4_PRIMARY_PANE_ID };
  assert.equal(cyclePaneId(single, V4_PRIMARY_PANE_ID, 1), null);
});

test("close split: the focused pane, or keep the only other task when the main pane is focused", () => {
  const two = split(INITIAL_PANE_LAYOUT, V4_PRIMARY_PANE_ID, "right");
  assert.deepEqual(
    resolveCloseSplit({ root: two.root, focusedPaneId: "pane-1", paneHasSession: () => true }),
    { kind: "close-pane", paneId: "pane-1" },
  );
  assert.deepEqual(
    resolveCloseSplit({ root: two.root, focusedPaneId: V4_PRIMARY_PANE_ID, paneHasSession: () => true }),
    { kind: "keep-only", paneId: "pane-1" },
  );
  // The other pane is an empty draft: nothing to keep.
  assert.equal(
    resolveCloseSplit({ root: two.root, focusedPaneId: V4_PRIMARY_PANE_ID, paneHasSession: () => false }),
    null,
  );
  // Three or more panes with the main pane focused: no single task to keep.
  assert.equal(
    resolveCloseSplit({ root: grid().root, focusedPaneId: V4_PRIMARY_PANE_ID, paneHasSession: () => true }),
    null,
  );
  assert.equal(
    resolveCloseSplit({ root: INITIAL_PANE_LAYOUT.root, focusedPaneId: V4_PRIMARY_PANE_ID, paneHasSession: () => true }),
    null,
  );
});

test("menu state reflects the layout and is all off when disabled", () => {
  const single = computeSplitViewMenuState({
    enabled: true,
    root: INITIAL_PANE_LAYOUT.root,
    focusedPaneId: V4_PRIMARY_PANE_ID,
    canMove: true,
    paneHasSession: () => true,
  });
  assert.deepEqual(single, { ...EMPTY_SPLIT_VIEW_MENU_STATE, canSplit: true });
  const full = computeSplitViewMenuState({
    enabled: true,
    root: grid().root,
    focusedPaneId: "pane-3",
    canMove: true,
    paneHasSession: () => true,
  });
  assert.deepEqual(full, {
    canSplit: false,
    canFocusOther: true,
    canClose: true,
    canMoveLeft: true,
    canMoveRight: false,
    canMoveUp: true,
    canMoveDown: false,
    canToggleMaximized: true,
  });
  const noMove = computeSplitViewMenuState({
    enabled: true,
    root: grid().root,
    focusedPaneId: "pane-3",
    canMove: false,
    paneHasSession: () => true,
  });
  assert.equal(noMove.canMoveLeft || noMove.canMoveUp, false);
  assert.deepEqual(
    computeSplitViewMenuState({
      enabled: false,
      root: grid().root,
      focusedPaneId: "pane-3",
      canMove: true,
      paneHasSession: () => true,
    }),
    EMPTY_SPLIT_VIEW_MENU_STATE,
  );
});

test("maximize: the toggle targets the focused pane and a single pane has nothing to maximize", () => {
  const root = grid().root;
  assert.equal(effectiveMaximizedPaneId(root, "pane-1"), "pane-1");
  assert.equal(effectiveMaximizedPaneId(root, "missing"), null);
  assert.equal(effectiveMaximizedPaneId(root, null), null);
  assert.equal(effectiveMaximizedPaneId(INITIAL_PANE_LAYOUT.root, V4_PRIMARY_PANE_ID), null);
  assert.equal(resolveToggleMaximizedPaneId(root, "pane-3", null), "pane-3");
  assert.equal(resolveToggleMaximizedPaneId(root, "pane-3", "pane-3"), null);
  // Toggling while another pane is focused moves maximized to the focused pane.
  assert.equal(resolveToggleMaximizedPaneId(root, "pane-1", "pane-3"), "pane-1");
  assert.equal(resolveToggleMaximizedPaneId(root, "missing", null), null);
  assert.equal(resolveToggleMaximizedPaneId(INITIAL_PANE_LAYOUT.root, V4_PRIMARY_PANE_ID, null), null);
  const single = computeSplitViewMenuState({
    enabled: true,
    root: INITIAL_PANE_LAYOUT.root,
    focusedPaneId: V4_PRIMARY_PANE_ID,
    canMove: true,
    paneHasSession: () => true,
  });
  assert.equal(single.canToggleMaximized, false);
});

test("split view and new window commands are registered, labeled and macOS-only by default", () => {
  const messages = enUS as Record<string, string>;
  for (const id of [...SPLIT_VIEW_SHORTCUT_COMMAND_IDS, "newWindow"] as ShortcutCommandId[]) {
    const entry = SHORTCUT_COMMANDS.find((candidate) => candidate.id === id);
    assert.ok(entry, id);
    assert.deepEqual(getDefaultShortcutBindings(id), [], `${id} has no cross-platform default`);
    assert.ok(messages[`settings.shortcuts.command.${id}`], `${id} has a Settings label`);
  }
  for (const id of SPLIT_VIEW_SHORTCUT_COMMAND_IDS) {
    assert.equal(isWindowShortcutCommandId(id), true, id);
  }
  assert.equal(isWindowShortcutCommandId("newWindow"), false, "newWindow is a menu command");

  const macDefaults: Partial<Record<ShortcutCommandId, string>> = {
    splitNewSessionRight: "CmdOrCtrl+Ctrl+\\",
    splitNewSessionBelow: "CmdOrCtrl+Ctrl+-",
    focusNextSplitPane: "Ctrl+]",
    focusPreviousSplitPane: "Ctrl+[",
    closeSplitPane: "CmdOrCtrl+Ctrl+w",
    newWindow: "CmdOrCtrl+Alt+n",
  };
  const allDefaults = SHORTCUT_COMMANDS.flatMap((entry) => entry.defaultBindings);
  for (const [id, binding] of Object.entries(macDefaults) as [ShortcutCommandId, string][]) {
    assert.equal(isValidShortcutBinding(binding), true, binding);
    assert.equal(resolveMacosMenuDefaultBinding(id, undefined), binding, id);
    // Distinct physical keys from every cross-platform default on macOS.
    for (const other of allDefaults) {
      assert.equal(isSamePhysicalBinding(binding, other, { platformInfo: APPLE }), false, `${binding} vs ${other}`);
    }
    // A user binding of the command replaces the macOS default.
    assert.equal(resolveMacosMenuDefaultBinding(id, { [id]: [] }), null);
  }
  // Why there is no cross-platform default: off Apple these keys collide with existing commands.
  assert.ok(checkShortcutBindingConflict("closeSplitPane", "CmdOrCtrl+Ctrl+w", undefined, { platformInfo: LINUX }));
  assert.ok(checkShortcutBindingConflict("focusNextSplitPane", "Ctrl+]", undefined, { platformInfo: LINUX }));
  assert.equal(checkShortcutBindingConflict("closeSplitPane", "CmdOrCtrl+Ctrl+w", undefined, { platformInfo: APPLE }), null);
});

test("window roles parse from the page query", () => {
  assert.equal(parseDesktopWindowRole("task"), "task");
  assert.equal(parseDesktopWindowRole("quickEntry"), "quickEntry");
  assert.equal(parseDesktopWindowRole(null), "main");
  assert.equal(parseDesktopWindowRole("admin"), "main");
});

test("open in new window is offered for local tasks only", () => {
  const calls: unknown[] = [];
  const platform = { openTaskWindow: (request: unknown) => calls.push(request) } as never;
  const handler = buildOpenTaskInNewWindowHandler(platform, {
    taskId: "t1",
    workspacePath: "/p",
    title: "  Fix the build  ",
  });
  assert.ok(handler);
  handler();
  assert.deepEqual(calls, [{ taskId: "t1", workspacePath: "/p", title: "Fix the build" }]);
  assert.equal(
    buildOpenTaskInNewWindowHandler(platform, { taskId: "t1", workspacePath: "/p", workspaceIdentity: "ssh://h/p" }),
    undefined,
  );
  assert.equal(
    buildOpenTaskInNewWindowHandler(platform, { taskId: "t1", workspacePath: "/p", remoteSessionId: "r" }),
    undefined,
  );
  assert.equal(buildOpenTaskInNewWindowHandler(platform, { taskId: null, workspacePath: "/p" }), undefined);
  assert.equal(buildOpenTaskInNewWindowHandler(null, { taskId: "t1", workspacePath: "/p" }), undefined);
});

test("quick entry shortcuts: validation, recording, display and the in-app form", () => {
  assert.deepEqual(validateQuickEntryShortcut("Alt+Space"), { ok: true, accelerator: "Alt+Space" });
  assert.deepEqual(validateQuickEntryShortcut("CmdOrCtrl+Space"), { ok: false, reason: "system" });
  assert.deepEqual(validateQuickEntryShortcut("Shift+A"), { ok: false, reason: "modifier" });
  assert.deepEqual(validateQuickEntryShortcut("F13"), { ok: true, accelerator: "F13" });
  assert.deepEqual(validateQuickEntryShortcut("Space+Alt"), { ok: false, reason: "format" });
  assert.deepEqual(validateQuickEntryShortcut("Alt+Alt+Space"), { ok: false, reason: "format" });

  const key = (code: string, mods: Partial<Record<"metaKey" | "ctrlKey" | "altKey" | "shiftKey", boolean>>) => ({
    key: "x",
    code,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...mods,
  });
  assert.equal(quickEntryAcceleratorFromEvent(key("Space", { altKey: true })), "Alt+Space");
  assert.equal(quickEntryAcceleratorFromEvent(key("KeyK", { metaKey: true, shiftKey: true })), "CmdOrCtrl+Shift+K");
  assert.equal(quickEntryAcceleratorFromEvent(key("KeyK", { ctrlKey: true })), "Ctrl+K");
  assert.equal(quickEntryAcceleratorFromEvent({ ...key("AltLeft", { altKey: true }), key: "Alt" }), "pending");
  assert.equal(quickEntryAcceleratorFromEvent(key("Enter", {})), null);

  assert.equal(formatQuickEntryShortcut("Alt+Space"), "⌥Space");
  assert.equal(formatQuickEntryShortcut("CmdOrCtrl+Shift+K"), "⇧⌘K");
  assert.equal(formatQuickEntryShortcut("Ctrl+Alt+Space"), "⌃⌥Space");

  assert.equal(quickEntryShortcutToAppBinding("Alt+Space"), null);
  assert.equal(quickEntryShortcutToAppBinding("CmdOrCtrl+Shift+K"), "CmdOrCtrl+Shift+k");
  // The in-app form is what the conflict check compares: ⌘K is the command palette.
  assert.equal(isSamePhysicalBinding(quickEntryShortcutToAppBinding("CmdOrCtrl+K")!, "CmdOrCtrl+k"), true);
});

test("quick entry target and task request", () => {
  const projectTab = { id: "a", kind: "workspace", workspacePath: "/Users/me/web-app" } as unknown as WindowTabState;
  const chatTab = {
    id: "b",
    kind: "workspace",
    workspacePath: "/Users/me/.orvlet/workspace/default",
    workspacePurpose: "conversation",
  } as unknown as WindowTabState;
  assert.deepEqual(resolveQuickEntryTarget(projectTab), { workspacePath: "/Users/me/web-app", label: "web-app" });
  assert.equal(resolveQuickEntryTarget(chatTab), null);
  assert.equal(resolveQuickEntryTarget(null), null);

  const entry = { id: "e", text: "Add a README", target: { workspacePath: "/Users/me/web-app", label: "web-app" } };
  assert.deepEqual(buildQuickEntryTaskRequest(entry, [projectTab]), {
    initialPrompt: "Add a README",
    submitInitialPrompt: true,
    targetWorkspace: { workspacePath: "/Users/me/web-app" },
  });
  // The project is no longer open: the active project is used.
  assert.deepEqual(buildQuickEntryTaskRequest(entry, [chatTab]), {
    initialPrompt: "Add a README",
    submitInitialPrompt: true,
  });
});
