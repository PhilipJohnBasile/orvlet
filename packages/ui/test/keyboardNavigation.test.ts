// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/*.test.ts
// specs/keyboard-navigation.md: go-to-task, next task needing attention and approval shortcuts.
import assert from "node:assert/strict";
import test from "node:test";
import {
  GO_TO_TASK_SHORTCUT_COMMAND_IDS,
  getDefaultShortcutBindings,
  goToTaskShortcutIndex,
  isWindowShortcutCommandId,
  SHORTCUT_COMMANDS,
  type OrvletPermissionOption,
  type OrvletTaskMeta,
} from "@orvlet/shared";
import { PERMISSION_FULL_ACCESS_OPTION_ID } from "@orvlet/shared/orvlet-protocol-v4";
import enUS from "../src/i18n/locales/en-US.js";
import {
  isPlainPermissionDigitEvent,
  resolvePermissionShortcutOption,
} from "../src/lib/permissionRequest.js";
import {
  activateSidebarTaskRow,
  collectAttentionTasks,
  pickNextAttentionTask,
  resolveGoToTaskId,
} from "../src/lib/taskAttentionNavigation.js";
import { checkShortcutBindingConflict } from "../src/shortcuts/conflicts.js";
import { matchesShortcutBinding, resolveEffectiveShortcutBindings } from "../src/shortcuts/bindings.js";
import { buildGroupedTaskViewFromSessions } from "../src/lib/buildGroupedTaskViewFromSessions.js";
import { buildTaskListResult } from "../src/v4/buildTaskListResultFromSessions.js";

const NEW_COMMANDS = [
  "newTemporaryTask",
  ...GO_TO_TASK_SHORTCUT_COMMAND_IDS,
  "nextAttentionTask",
  "approvePendingRequest",
  "denyPendingRequest",
] as const;
const APPLE = { platform: "MacIntel", userAgent: "Macintosh" };
const LINUX = { platform: "Linux x86_64", userAgent: "X11; Linux x86_64" };

test("new commands are window shortcuts with labels and conflict-free defaults", () => {
  const messages = enUS as Record<string, string>;
  assert.deepEqual(getDefaultShortcutBindings("goToTask1"), ["CmdOrCtrl+1"]);
  assert.deepEqual(getDefaultShortcutBindings("goToTask9"), ["CmdOrCtrl+9"]);
  assert.equal(goToTaskShortcutIndex("goToTask4"), 4);
  assert.equal(goToTaskShortcutIndex("newTask"), null);
  for (const id of NEW_COMMANDS) {
    assert.equal(isWindowShortcutCommandId(id), true, id);
    assert.ok(messages[`settings.shortcuts.command.${id}`], `label for ${id}`);
    for (const binding of getDefaultShortcutBindings(id)) {
      for (const platformInfo of [APPLE, LINUX]) {
        assert.equal(
          checkShortcutBindingConflict(id, binding, undefined, { platformInfo }),
          null,
          `${id} ${binding} ${platformInfo.platform}`,
        );
      }
      // Never the environment action slots (Ctrl+Alt+1–9).
      // Only ⌥⌘A (row 1846) carries Alt among the new defaults, and never with a digit.
      if (/Alt/.test(binding)) assert.equal(binding, "CmdOrCtrl+Alt+a");
    }
  }
  // Every default binding in the table stays unique.
  const defaults = SHORTCUT_COMMANDS.filter(
    (entry) => (entry.scope ?? "global") === "global",
  ).flatMap((entry) => entry.defaultBindings);
  assert.equal(new Set(defaults).size, defaults.length);
});

test("next attention task answers ⌥⌘A and ⇧⌘A; Shift+Escape clears every unread mark (row 1846)", () => {
  assert.deepEqual(getDefaultShortcutBindings("nextAttentionTask"), ["CmdOrCtrl+Alt+a", "CmdOrCtrl+Shift+a"]);
  assert.deepEqual(getDefaultShortcutBindings("clearAllUnread"), ["Shift+Escape"]);
  const effective = resolveEffectiveShortcutBindings(undefined).nextAttentionTask;
  const optionA = { key: "å", code: "KeyA", metaKey: true, ctrlKey: false, shiftKey: false, altKey: true };
  const shiftA = { key: "A", code: "KeyA", metaKey: true, ctrlKey: false, shiftKey: true, altKey: false };
  assert.equal(effective.some((binding) => matchesShortcutBinding(optionA, binding, APPLE)), true);
  assert.equal(effective.some((binding) => matchesShortcutBinding(shiftA, binding, APPLE)), true);
  assert.equal(effective.some((binding) => matchesShortcutBinding({ ...optionA, altKey: false }, binding, APPLE)), false);
  // The two keys reach the same handler: no other command owns either binding.
  for (const platformInfo of [APPLE, LINUX]) {
    assert.equal(checkShortcutBindingConflict("nextAttentionTask", "CmdOrCtrl+Alt+a", undefined, { platformInfo }), null);
    assert.equal(checkShortcutBindingConflict("clearAllUnread", "Shift+Escape", undefined, { platformInfo }), null);
  }
});

test("open changes panel is a show-only window shortcut with a label and conflict-free default", () => {
  const messages = enUS as Record<string, string>;
  assert.equal(isWindowShortcutCommandId("openChangesPanel"), true);
  assert.ok(messages["settings.shortcuts.command.openChangesPanel"], "label for openChangesPanel");
  assert.deepEqual(getDefaultShortcutBindings("openChangesPanel"), ["CmdOrCtrl+Alt+d"]);
  for (const platformInfo of [APPLE, LINUX]) {
    assert.equal(
      checkShortcutBindingConflict("openChangesPanel", "CmdOrCtrl+Alt+d", undefined, { platformInfo }),
      null,
      platformInfo.platform,
    );
  }
  // The effective binding matches the physical key on macOS (Option+D types a glyph there).
  const effective = resolveEffectiveShortcutBindings(undefined).openChangesPanel;
  const optionD = { key: "∂", code: "KeyD", metaKey: true, ctrlKey: false, shiftKey: false, altKey: true };
  assert.equal(effective.some((binding) => matchesShortcutBinding(optionD, binding, APPLE)), true);
  assert.equal(effective.some((binding) => matchesShortcutBinding({ ...optionD, altKey: false }, binding, APPLE)), false);
});

test("go to task N opens the Nth visible sidebar row", () => {
  const clicked: string[] = [];
  const row = (id: string, visible = true) => ({
    offsetParent: visible ? {} : null,
    click: () => clicked.push(id),
  });
  const root = {
    querySelectorAll: () => [row("a"), row("hidden", false), row("b"), row("c")],
  } as unknown as ParentNode;
  assert.equal(activateSidebarTaskRow(root, 2), true);
  assert.equal(activateSidebarTaskRow(root, 4), false);
  assert.equal(activateSidebarTaskRow(root, 0), false);
  assert.equal(activateSidebarTaskRow(root, 1.5), false);
  assert.equal(activateSidebarTaskRow(root, Number.NaN), false);
  assert.deepEqual(clicked, ["b"]);
});

test("sidebar projections exclude pinned and collected duplicates while retaining remote identity", () => {
  const task = (taskId: string, workspaceIdentity?: string): OrvletTaskMeta => ({
    taskId,
    workspacePath: "/same/path",
    workspaceIdentity,
    title: taskId,
    traceId: "fixture",
    createdAt: 1,
    updatedAt: 1,
    mode: "edit",
    status: "completed",
  });
  const pinned = task("pinned");
  const alpha = task("same-id", "ssh:alpha");
  const beta = task("same-id", "ssh:beta");
  const loose = task("loose");
  const taskIndexItems = [pinned, alpha, beta, loose];
  const membership = {
    taskIndexItems,
    sessions: taskIndexItems,
    pinnedIds: new Set(["pinned"]),
    archivedIds: new Set<string>(),
  };
  const view = buildGroupedTaskViewFromSessions({
    ...membership,
    structure: {
      groups: [
        { id: "collection", title: "Collection", color: "gray", createdAt: 1, updatedAt: 1 },
      ],
      members: [pinned, alpha, beta].map((entry, index) => ({
        groupId: "collection",
        workspaceKey: entry.workspaceIdentity || entry.workspacePath,
        workspacePath: entry.workspacePath,
        workspaceIdentity: entry.workspaceIdentity,
        taskId: entry.taskId,
        sortOrder: index,
        addedAt: 1,
      })),
      topLevelOrders: [{ type: "group", groupId: "collection", sortOrder: 1 }],
    },
  });
  const rows = view.nodes.flatMap((node) => (node.type === "group" ? node.tasks : [node.task]));
  assert.deepEqual(
    rows.map((entry) => `${entry.workspaceIdentity || entry.workspacePath}:${entry.taskId}`),
    ["ssh:alpha:same-id", "ssh:beta:same-id", "/same/path:loose"],
  );
  const timeline = buildTaskListResult({ ...membership, kind: "timeline", sortBy: "updated" });
  assert.equal(
    timeline.items.some((entry) => entry.taskId === "pinned"),
    false,
  );
  const pinnedView = buildTaskListResult({ ...membership, kind: "pinned", sortBy: "updated" });
  assert.deepEqual(
    pinnedView.items.map((entry) => entry.taskId),
    ["pinned"],
  );
});

test("go to task N resolves positions", () => {
  const ids = ["a", "b", "c"];
  assert.equal(resolveGoToTaskId(ids, 1), "a");
  assert.equal(resolveGoToTaskId(ids, 3), "c");
  assert.equal(resolveGoToTaskId(ids, 4), null);
  assert.equal(resolveGoToTaskId(ids, 0), null);
});

test("attention: approvals, then questions, then unread; oldest first; wraps", () => {
  const base = { workspacePath: "/p" };
  const targets = collectAttentionTasks([
    { ...base, taskId: "unread", updatedAt: 1, unreadAt: 5 },
    {
      ...base,
      taskId: "question",
      updatedAt: 3,
      pendingInteraction: { interactionId: "q", kind: "userInput" },
    },
    {
      ...base,
      taskId: "approval-new",
      updatedAt: 9,
      pendingInteraction: { interactionId: "p2", kind: "permission" },
    },
    {
      ...base,
      taskId: "approval-old",
      updatedAt: 2,
      pendingInteraction: { interactionId: "p1", kind: "permission" },
    },
    { ...base, taskId: "archived", updatedAt: 1, unreadAt: 1, archived: true },
    { ...base, taskId: "plain", updatedAt: 1 },
    // The same task from the task cache (unread) and the sessions index (approval) appears once, as approval.
    { ...base, taskId: "approval-old", updatedAt: 2, unreadAt: 1 },
  ]);
  assert.deepEqual(
    targets.map((target) => `${target.reason}:${target.taskId}`),
    ["approval:approval-old", "approval:approval-new", "question:question", "unread:unread"],
  );
  assert.equal(pickNextAttentionTask(targets, null)?.taskId, "approval-old");
  assert.equal(pickNextAttentionTask(targets, "approval-old")?.taskId, "approval-new");
  assert.equal(pickNextAttentionTask(targets, "unread")?.taskId, "approval-old");
  assert.equal(pickNextAttentionTask([targets[0]!], "approval-old"), null);
  assert.equal(pickNextAttentionTask([], null), null);
});

test("attention: unread steps cross projects, current project's unread first", () => {
  const tasks = [
    { workspacePath: "/p", taskId: "unread-here", updatedAt: 1, unreadAt: 50 },
    { workspacePath: "/other", taskId: "unread-other", updatedAt: 1, unreadAt: 5 },
    {
      workspacePath: "/p",
      workspaceIdentity: "ssh:host:/p",
      taskId: "unread-remote",
      updatedAt: 1,
      unreadAt: 10,
    },
    {
      workspacePath: "/other",
      taskId: "approval-other",
      updatedAt: 99,
      pendingInteraction: { interactionId: "p9", kind: "permission" },
    },
  ];
  const targets = collectAttentionTasks(tasks, { workspacePath: "/p" });
  assert.deepEqual(
    targets.map((target) => `${target.reason}:${target.taskId}`),
    [
      "approval:approval-other",
      "unread:unread-here",
      "unread:unread-other",
      "unread:unread-remote",
    ],
  );
  // Repeated presses walk into the other projects' unread tasks and wrap.
  assert.equal(pickNextAttentionTask(targets, "unread-here")?.taskId, "unread-other");
  assert.equal(pickNextAttentionTask(targets, "unread-remote")?.taskId, "approval-other");
  // A remote identity on the same path is the current project only when it matches.
  const remoteActive = collectAttentionTasks(tasks, {
    workspacePath: "/p",
    workspaceIdentity: "ssh:host:/p",
  });
  assert.deepEqual(
    remoteActive.filter((target) => target.reason === "unread").map((target) => target.taskId),
    ["unread-remote", "unread-other", "unread-here"],
  );
  // Without an active workspace the unread order stays global oldest first.
  const unordered = collectAttentionTasks(tasks);
  assert.deepEqual(
    unordered.filter((target) => target.reason === "unread").map((target) => target.taskId),
    ["unread-other", "unread-remote", "unread-here"],
  );
});

test("approval shortcuts answer once and never choose Full access", () => {
  const option = (optionId: string, kind: string, name = kind): OrvletPermissionOption =>
    ({ optionId, kind, name }) as OrvletPermissionOption;
  const options = [
    option(PERMISSION_FULL_ACCESS_OPTION_ID, "allow_once", "Full access"),
    option("always", "allow_always"),
    option("once", "allow_once"),
    option("deny", "reject_once"),
    option("deny-always", "reject_always"),
  ];
  assert.equal(resolvePermissionShortcutOption(options, "approve")?.optionId, "once");
  assert.equal(resolvePermissionShortcutOption(options, "deny")?.optionId, "deny");
  // Only Full access and "always" available: the shortcut does nothing.
  assert.equal(
    resolvePermissionShortcutOption([options[0]!, options[1]!, options[4]!], "approve"),
    null,
  );
  assert.equal(resolvePermissionShortcutOption([options[0]!, options[1]!], "deny"), null);
});

test("a modified or already-handled digit never answers the permission panel", () => {
  const key = { key: "1", metaKey: false, ctrlKey: false, altKey: false, defaultPrevented: false };
  assert.equal(isPlainPermissionDigitEvent(key), true);
  assert.equal(isPlainPermissionDigitEvent({ ...key, metaKey: true }), false);
  assert.equal(isPlainPermissionDigitEvent({ ...key, ctrlKey: true }), false);
  assert.equal(isPlainPermissionDigitEvent({ ...key, altKey: true }), false);
  assert.equal(isPlainPermissionDigitEvent({ ...key, defaultPrevented: true }), false);
});

// specs/scoped-models.md "Model cycling": ⌃. forward, backward unbound, no conflict on either platform.
test("model cycling shortcuts are window commands with a conflict-free default", () => {
  assert.deepEqual(getDefaultShortcutBindings("cycleModelForward"), ["Ctrl+."]);
  assert.deepEqual(getDefaultShortcutBindings("cycleModelBackward"), []);
  assert.equal(isWindowShortcutCommandId("cycleModelForward"), true);
  for (const platformInfo of [APPLE, LINUX]) {
    assert.equal(
      checkShortcutBindingConflict("cycleModelForward", "Ctrl+.", undefined, { platformInfo }),
      null,
    );
  }
  // Pi's Ctrl+P is Print (reserved) off Apple.
  assert.notEqual(
    checkShortcutBindingConflict("cycleModelForward", "Ctrl+p", undefined, { platformInfo: LINUX }),
    null,
  );
  const labels = enUS as Record<string, string>;
  assert.ok(labels["settings.shortcuts.command.cycleModelForward"]);
  assert.ok(labels["settings.shortcuts.command.cycleModelBackward"]);
});
