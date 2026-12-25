import assert from "node:assert/strict";
import test from "node:test";
import {
  SHORTCUT_COMMANDS,
  getDefaultShortcutBindings,
  type GitWorktreeEntry,
  type GitWorktreeListResult,
  type OrvletTaskMeta,
} from "@orvlet/shared";
import enUS from "@/i18n/locales/en-US.js";
import { persistSidebarTaskPreferences, readSidebarTaskPreferences } from "@/lib/sidebarTaskPreferences.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { attachTaskListRowActivity } from "@/v4/taskListRowActivity.js";
import {
  INACTIVE_TASK_DAYS,
  runBulkTaskAction,
  selectInactiveTasks,
} from "@/sidebar-tasks/bulkTaskActions.js";
import { MAX_CLOSED_TASKS, pushClosedTask, removeClosedTask } from "@/sidebar-tasks/closedTaskStack.js";
import { restoreRemovedCollection } from "@/sidebar-tasks/collectionUndo.js";
import { createUndoController } from "@/sidebar-tasks/sidebarUndo.js";
import {
  findTasksWithUncommittedChanges,
  isTaskWorktreeDirty,
  resolveTaskArchiveRisks,
  summarizeTaskArchiveRisks,
} from "@/sidebar-tasks/taskArchiveGuard.js";
import {
  SIDEBAR_TASK_PREFERENCES_KEY,
  arrangeSidebarTasks,
  persistSidebarTaskArrangement,
  readSidebarTaskArrangement,
} from "@/sidebar-tasks/taskArrangement.js";
import { resolveTaskAttentionLevel, sortTasksByAttention } from "@/sidebar-tasks/taskAttention.js";
import {
  normalizeTaskIcon,
  readTaskDecorations,
  resolveHostColorKey,
  sanitizeTaskDecorations,
  SIDEBAR_TASK_DECORATIONS_KEY,
} from "@/sidebar-tasks/taskDecorations.js";
import {
  SIDEBAR_TASK_MANUAL_ORDER_KEY,
  applyManualTaskOrder,
  buildManualOrderScopeKey,
  moveTaskRelative,
  persistManualTaskOrders,
  readManualTaskOrders,
} from "@/sidebar-tasks/taskManualOrder.js";
import {
  EMPTY_TASK_SELECTION,
  applyTaskSelectionClick,
  buildTaskSelectionTarget,
  registerTaskSelectionScope,
  resolveSelectedTargets,
  selectAllVisibleTasks,
  type TaskSelectionState,
} from "@/sidebar-tasks/taskSelection.js";

const messages = enUS as Record<string, string>;
const NOW = Date.UTC(2026, 8, 25, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

function task(taskId: string, extra: Partial<OrvletTaskMeta> = {}): OrvletTaskMeta {
  return {
    taskId,
    traceId: `trace-${taskId}` as OrvletTaskMeta["traceId"],
    title: taskId,
    workspacePath: "/work/alpha",
    createdAt: NOW - 10 * DAY,
    updatedAt: NOW - DAY,
    mode: "default" as OrvletTaskMeta["mode"],
    status: "completed",
    ...extra,
  } as OrvletTaskMeta;
}

function withActivity(meta: OrvletTaskMeta, activity: Partial<Parameters<typeof attachTaskListRowActivity>[1]>) {
  return attachTaskListRowActivity(meta, {
    phase: "completedSuccess" as never,
    lastActivityAt: meta.updatedAt,
    hasBackgroundWork: false,
    ...activity,
  });
}

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

// ── Needs attention ──

test("needs attention ranks waiting, then errored, then unread, then the rest", () => {
  const plain = task("plain");
  const unread = task("unread", { unreadAt: NOW - 1000 });
  const errored = task("errored", { status: "error" as OrvletTaskMeta["status"] });
  const approval = task("approval", {
    pendingInteraction: { interactionId: "i1", kind: "permission" },
  });
  const question = task("question", { pendingInteraction: { interactionId: "i2", kind: "userInput" } });
  const liveCount = withActivity(task("live"), {
    pendingInteractions: { permissionCount: 1, userInputCount: 0 },
  });
  const liveError = withActivity(task("live-error"), { phase: "error" as never });

  assert.equal(resolveTaskAttentionLevel(plain), "none");
  assert.equal(resolveTaskAttentionLevel(unread), "unread");
  assert.equal(resolveTaskAttentionLevel(errored), "error");
  assert.equal(resolveTaskAttentionLevel(liveError), "error");
  assert.equal(resolveTaskAttentionLevel(approval), "waiting");
  assert.equal(resolveTaskAttentionLevel(question), "waiting");
  assert.equal(resolveTaskAttentionLevel(liveCount), "waiting");

  const sorted = sortTasksByAttention([plain, unread, errored, approval, question, liveError]);
  assert.deepEqual(
    sorted.map((item) => item.taskId),
    // Stable inside a rank: incoming order kept.
    ["approval", "question", "errored", "live-error", "unread", "plain"],
  );
});

test("the attention filter hides tasks with no attention reason and keeps the incoming order", () => {
  const rows = [task("a"), task("b", { unreadAt: NOW }), task("c", { status: "error" as never })];
  assert.deepEqual(
    arrangeSidebarTasks(rows, { sortMode: "updated", attentionOnly: true }).map((row) => row.taskId),
    ["b", "c"],
  );
  assert.deepEqual(
    arrangeSidebarTasks(rows, { sortMode: "attention", attentionOnly: true }).map((row) => row.taskId),
    ["c", "b"],
  );
  assert.deepEqual(
    arrangeSidebarTasks(rows, { sortMode: "created", attentionOnly: false }).map((row) => row.taskId),
    ["a", "b", "c"],
  );
});

// ── Sort preference ──

test("sort mode and filter persist in the shared key without dropping the View fields", () => {
  const storage = memoryStorage({
    [SIDEBAR_TASK_PREFERENCES_KEY]: JSON.stringify({ view: "timeline", organizeBy: "chronological", sortBy: "created" }),
  });
  // Legacy sortBy is read when there is no sortMode.
  assert.deepEqual(readSidebarTaskArrangement(storage), { sortMode: "created", attentionOnly: false, projectFilter: [] });
  persistSidebarTaskArrangement({ sortMode: "attention", attentionOnly: true, projectFilter: [] }, storage);
  const stored = JSON.parse(storage.values.get(SIDEBAR_TASK_PREFERENCES_KEY) ?? "{}");
  assert.deepEqual(stored, {
    view: "timeline",
    organizeBy: "chronological",
    // Older builds still read a valid time sort.
    sortBy: "created",
    sortMode: "attention",
    attentionOnly: true,
    projectFilter: [],
  });
  assert.deepEqual(readSidebarTaskArrangement(storage), { sortMode: "attention", attentionOnly: true, projectFilter: [] });
  assert.deepEqual(readSidebarTaskArrangement(memoryStorage({ [SIDEBAR_TASK_PREFERENCES_KEY]: "{bad" })), {
    sortMode: "updated",
    attentionOnly: false,
    projectFilter: [],
  });
  assert.deepEqual(
    readSidebarTaskArrangement(memoryStorage({ [SIDEBAR_TASK_PREFERENCES_KEY]: JSON.stringify({ sortMode: "bogus" }) })),
    { sortMode: "updated", attentionOnly: false, projectFilter: [] },
  );
});

test("writing the View preference keeps the triage fields", () => {
  const storage = memoryStorage();
  persistSidebarTaskArrangement({ sortMode: "manual", attentionOnly: true, projectFilter: ["/work/alpha"] }, storage);
  persistSidebarTaskPreferences({ view: "folders", sortBy: "created" }, storage);
  assert.deepEqual(readSidebarTaskArrangement(storage), { sortMode: "manual", attentionOnly: true, projectFilter: ["/work/alpha"] });
  assert.deepEqual(readSidebarTaskPreferences(storage), { view: "folders", sortBy: "created" });
});

// ── Project filter (row 3069) ──

test("the project filter keeps only chosen projects and combines with attention and sort", () => {
  const rows = [
    task("alpha-plain"),
    task("beta-unread", { workspacePath: "/work/beta", unreadAt: NOW }),
    task("alpha-unread", { unreadAt: NOW }),
    task("remote", { workspacePath: "/work/alpha", workspaceIdentity: "ssh://host/work/alpha" }),
  ];
  const arrange = (projectFilter: string[], extra: Partial<Parameters<typeof arrangeSidebarTasks>[1]> = {}) =>
    arrangeSidebarTasks(rows, { sortMode: "updated", attentionOnly: false, projectFilter, ...extra }).map(
      (row) => row.taskId,
    );
  // Empty selection shows every project.
  assert.deepEqual(arrange([]), ["alpha-plain", "beta-unread", "alpha-unread", "remote"]);
  // One or more chosen projects; a remote workspace at the same path is a different project.
  assert.deepEqual(arrange(["/work/alpha"]), ["alpha-plain", "alpha-unread"]);
  assert.deepEqual(arrange(["/work/alpha", "ssh://host/work/alpha"]), ["alpha-plain", "alpha-unread", "remote"]);
  assert.deepEqual(arrange(["/work/gone"]), []);
  // Combines with the Needs attention filter.
  assert.deepEqual(arrange(["/work/alpha", "/work/beta"], { attentionOnly: true }), ["beta-unread", "alpha-unread"]);
});

test("the project filter persists tolerantly in the shared key", () => {
  const storage = memoryStorage({
    [SIDEBAR_TASK_PREFERENCES_KEY]: JSON.stringify({
      projectFilter: ["/work/alpha", " /work/alpha ", "", 7, null, "/work/beta"],
    }),
  });
  assert.deepEqual(readSidebarTaskArrangement(storage).projectFilter, ["/work/alpha", "/work/beta"]);
  assert.deepEqual(
    readSidebarTaskArrangement(memoryStorage({ [SIDEBAR_TASK_PREFERENCES_KEY]: JSON.stringify({ projectFilter: "x" }) })).projectFilter,
    [],
  );
});

// ── Manual order ──

test("manual order: a draft opened before the order was written but sent after it is new", () => {
  const writtenAt = NOW - 5 * DAY;
  const rows = [
    task("placed", { createdAt: NOW - 9 * DAY, updatedAt: NOW - 8 * DAY }),
    // Draft opened before the reorder, first message sent after it.
    task("sent-later", { createdAt: NOW - 6 * DAY, updatedAt: NOW - 2 * DAY }),
    task("old", { createdAt: NOW - 20 * DAY, updatedAt: NOW - 19 * DAY }),
  ];
  assert.deepEqual(
    applyManualTaskOrder(rows, { ids: ["placed"], writtenAt }).map((row) => row.taskId),
    ["sent-later", "placed", "old"],
  );
});

test("manual order: stored positions win, new tasks first, older unplaced tasks last", () => {
  const writtenAt = NOW - 5 * DAY;
  const rows = [
    task("new", { createdAt: NOW - DAY }),
    task("b", { createdAt: NOW - 9 * DAY }),
    task("a", { createdAt: NOW - 9 * DAY }),
    task("old-unplaced", { createdAt: NOW - 20 * DAY, updatedAt: NOW - 19 * DAY }),
  ];
  const ordered = applyManualTaskOrder(rows, { ids: ["a", "gone", "b"], writtenAt });
  assert.deepEqual(ordered.map((row) => row.taskId), ["new", "a", "b", "old-unplaced"]);
  assert.deepEqual(applyManualTaskOrder(rows, null).map((row) => row.taskId), rows.map((row) => row.taskId));
  assert.deepEqual(
    arrangeSidebarTasks(rows, { sortMode: "manual", attentionOnly: false, manualOrder: { ids: ["a", "b"], writtenAt } }).map(
      (row) => row.taskId,
    ),
    ["new", "a", "b", "old-unplaced"],
  );
});

test("manual moves are relative to the full order so filtered rows keep their place", () => {
  const ids = ["a", "b", "hidden", "c"];
  assert.deepEqual(moveTaskRelative(ids, "c", "a", "before"), ["c", "a", "b", "hidden"]);
  assert.deepEqual(moveTaskRelative(ids, "a", "c", "after"), ["b", "hidden", "c", "a"]);
  assert.deepEqual(moveTaskRelative(ids, "a", "a", "after"), ids);
  assert.deepEqual(moveTaskRelative(ids, "missing", "a", "before"), ids);
});

test("manual order is persisted per project identity, never by path for a remote project", () => {
  assert.equal(buildManualOrderScopeKey("/srv/app", "ssh://host-a/srv/app"), "ssh://host-a/srv/app");
  assert.equal(buildManualOrderScopeKey("/srv/app", "  "), "/srv/app");
  const storage = memoryStorage();
  persistManualTaskOrders(
    {
      "ssh://host-a/srv/app": { ids: ["x", "y", "x", ""], writtenAt: 42 },
      "ssh://host-b/srv/app": { ids: ["z"], writtenAt: 7 },
    },
    storage,
  );
  const read = readManualTaskOrders(storage);
  assert.deepEqual(read["ssh://host-a/srv/app"], { ids: ["x", "y"], writtenAt: 42 });
  assert.deepEqual(read["ssh://host-b/srv/app"], { ids: ["z"], writtenAt: 7 });
  assert.equal(read["/srv/app"], undefined);
  assert.deepEqual(readManualTaskOrders(memoryStorage({ [SIDEBAR_TASK_MANUAL_ORDER_KEY]: "[1,2]" })), {});
});

// ── Selection ──

function selectionWith(rows: OrvletTaskMeta[], scopeId = "list-1"): TaskSelectionState {
  return registerTaskSelectionScope(
    EMPTY_TASK_SELECTION,
    scopeId,
    rows.map((row) => buildTaskSelectionTarget(row)),
  );
}

test("⌘-click toggles, ⇧-click selects a range from the anchor, a plain click clears", () => {
  const rows = ["a", "b", "c", "d"].map((id) => task(id));
  const keys = rows.map((row) => buildTaskEntityKey(row));
  let state = selectionWith(rows);
  state = applyTaskSelectionClick(state, { scopeId: "list-1", key: keys[1]!, mode: "toggle" });
  assert.deepEqual(state.selectedKeys, [keys[1]]);
  state = applyTaskSelectionClick(state, { scopeId: "list-1", key: keys[3]!, mode: "range" });
  assert.deepEqual(state.selectedKeys, [keys[1], keys[2], keys[3]]);
  state = applyTaskSelectionClick(state, { scopeId: "list-1", key: keys[2]!, mode: "toggle" });
  assert.deepEqual(state.selectedKeys, [keys[1], keys[3]]);
  // A range extends from the latest anchor (c), upward.
  state = applyTaskSelectionClick(state, { scopeId: "list-1", key: keys[0]!, mode: "range" });
  assert.deepEqual(new Set(state.selectedKeys), new Set([keys[0], keys[1], keys[2], keys[3]]));
  state = applyTaskSelectionClick(state, { scopeId: "list-1", key: keys[0]!, mode: "plain" });
  assert.deepEqual(state.selectedKeys, []);
});

test("select all covers every visible list; rows that leave the lists leave the selection", () => {
  const alpha = [task("a1"), task("a2")];
  const beta = [task("b1", { workspacePath: "/work/beta" })];
  let state = selectionWith(alpha, "alpha");
  state = registerTaskSelectionScope(state, "beta", beta.map((row) => buildTaskSelectionTarget(row)));
  state = selectAllVisibleTasks(state);
  assert.equal(state.selectedKeys.length, 3);
  assert.deepEqual(
    resolveSelectedTargets(state).map((target) => target.task.taskId),
    ["a1", "a2", "b1"],
  );
  state = registerTaskSelectionScope(state, "beta", null);
  assert.deepEqual(resolveSelectedTargets(state).map((target) => target.task.taskId), ["a1", "a2"]);
  assert.equal(state.selectedKeys.length, 2);
});

test("selection keys include the project identity, so equal task ids never collide", () => {
  const local = task("same");
  const remote = task("same", { workspaceIdentity: "ssh://host/work/alpha" });
  const state = selectAllVisibleTasks(
    registerTaskSelectionScope(EMPTY_TASK_SELECTION, "t", [
      buildTaskSelectionTarget(local),
      buildTaskSelectionTarget(remote, { remoteSessionId: "remote-1" }),
    ]),
  );
  assert.equal(new Set(state.selectedKeys).size, 2);
  const targets = resolveSelectedTargets(state);
  assert.equal(targets[1]?.remoteSessionId, "remote-1");
});

// ── Bulk actions ──

test("bulk runs continue after failures and report both in the caller's order", async () => {
  const seen: string[] = [];
  const result = await runBulkTaskAction(["a", "b", "c", "d", "e"], async (id) => {
    seen.push(id);
    if (id === "b" || id === "d") throw new Error(`fail ${id}`);
  });
  assert.deepEqual(result.succeeded, ["a", "c", "e"]);
  assert.deepEqual(result.failed, ["b", "d"]);
  assert.equal(seen.length, 5);
  assert.deepEqual(await runBulkTaskAction([], async () => {}), { succeeded: [], failed: [] });
});

test("archive inactive uses the automatic-archive rule", () => {
  const rows = [
    task("old-done", { updatedAt: NOW - (INACTIVE_TASK_DAYS + 1) * DAY }),
    task("old-unread", { updatedAt: NOW - 40 * DAY, unreadAt: NOW - 40 * DAY }),
    task("old-error", { updatedAt: NOW - 40 * DAY, status: "error" as never }),
    task("recent", { updatedAt: NOW - 2 * DAY }),
  ];
  assert.deepEqual(selectInactiveTasks(rows, NOW).map((row) => row.taskId), ["old-done"]);
});

// ── Archive guards ──

function worktreeEntry(extra: Partial<GitWorktreeEntry>): GitWorktreeEntry {
  return {
    path: "/data/worktrees/0123456789abcdef/t1",
    head: "abc",
    branch: "orvlet/t1",
    isMain: false,
    isBare: false,
    isDetached: false,
    locked: false,
    prunable: false,
    isManaged: true,
    isCurrent: false,
    isDirty: false,
    metadata: null,
    ...extra,
  };
}

test("archive guards flag running, uncommitted and scheduled tasks", () => {
  const running = withActivity(task("run"), { phase: "running" as never });
  const background = withActivity(task("bg"), { hasBackgroundWork: true });
  const scheduled = task("cron", { cronAutomationId: "auto-1" });
  assert.deepEqual(resolveTaskArchiveRisks(running, { hasUncommittedChanges: false }), ["running"]);
  assert.deepEqual(resolveTaskArchiveRisks(background, { hasUncommittedChanges: true }), [
    "running",
    "uncommittedChanges",
  ]);
  assert.deepEqual(resolveTaskArchiveRisks(scheduled, { hasUncommittedChanges: false }), ["scheduled"]);
  assert.deepEqual(resolveTaskArchiveRisks(task("idle"), { hasUncommittedChanges: false }), []);
  assert.deepEqual(summarizeTaskArchiveRisks([["running"], [], ["running", "scheduled"]]), {
    running: 2,
    uncommittedChanges: 0,
    scheduled: 1,
    total: 2,
  });
});

test("a task's worktree is dirty only when the Host reports it", () => {
  const list = (entries: GitWorktreeEntry[]): GitWorktreeListResult => ({
    repoRoot: "/work/alpha",
    managedRoot: "/data/worktrees",
    worktrees: entries,
  });
  const metadata = (taskId: string) =>
    ({ taskId, parentWorkspacePath: "/work/alpha", parentProjectIdentity: "/work/alpha" }) as GitWorktreeEntry["metadata"];
  assert.equal(isTaskWorktreeDirty(task("t1"), list([worktreeEntry({ isDirty: true, metadata: metadata("t1") })])), true);
  assert.equal(isTaskWorktreeDirty(task("t2"), list([worktreeEntry({ isDirty: true, metadata: metadata("t1") })])), false);
  assert.equal(isTaskWorktreeDirty(task("t1"), list([worktreeEntry({ isDirty: null, metadata: metadata("t1") })])), false);
  assert.equal(isTaskWorktreeDirty(task("t1"), list([worktreeEntry({ isDirty: true, isManaged: false, metadata: metadata("t1") })])), false);
  // The checkout the task runs in (a worktree project).
  assert.equal(isTaskWorktreeDirty(task("any"), list([worktreeEntry({ isDirty: true, isCurrent: true })])), true);
});

test("the dirty check asks the local Host once per project and skips remote tasks and failures", async () => {
  const calls: Array<{ workspacePath: string; includeDirtyState?: boolean }> = [];
  const gitService = {
    listWorktrees: async (params: { workspacePath: string; includeDirtyState?: boolean }) => {
      calls.push(params);
      if (params.workspacePath === "/work/broken") throw new Error("not a git repository");
      return {
        repoRoot: params.workspacePath,
        managedRoot: "/data/worktrees",
        worktrees: [
          worktreeEntry({
            isDirty: true,
            metadata: { taskId: "t1" } as GitWorktreeEntry["metadata"],
          }),
        ],
      };
    },
  };
  const tasks = [
    task("t1"),
    task("t2"),
    task("t1", { workspacePath: "/work/broken" }),
    task("t1", { workspaceIdentity: "ssh://host/work/alpha" }),
  ];
  const dirty = await findTasksWithUncommittedChanges(tasks, gitService as never);
  assert.deepEqual([...dirty], [buildTaskEntityKey(task("t1"))]);
  assert.deepEqual(
    calls.map((call) => [call.workspacePath, call.includeDirtyState]),
    [
      ["/work/alpha", true],
      ["/work/broken", true],
    ],
  );
  assert.equal((await findTasksWithUncommittedChanges(tasks, null)).size, 0);
});

// ── Undo ──

test("an undo runs at most once and only inside its window", async () => {
  let now = 1000;
  let runs = 0;
  const controller = createUndoController(
    async () => {
      runs += 1;
    },
    { windowMs: 8000, now: () => now },
  );
  assert.equal(controller.isActive(), true);
  assert.equal(await controller.undo(), true);
  assert.equal(await controller.undo(), false);
  assert.equal(runs, 1);

  const expired = createUndoController(async () => {
    runs += 1;
  }, { windowMs: 8000, now: () => now });
  now += 8001;
  assert.equal(await expired.undo(), false);

  const replaced = createUndoController(async () => {
    runs += 1;
  });
  replaced.expire();
  assert.equal(await replaced.undo(), false);
  assert.equal(runs, 1);

  const failing = createUndoController(async () => {
    throw new Error("boom");
  });
  await assert.rejects(failing.undo());
  assert.equal(await failing.undo(), false);
});

test("a deleted collection is recreated with its title, color and local members", async () => {
  const calls: string[] = [];
  const service = {
    createTaskGroup: async (params?: { title?: string; color?: string }) => {
      calls.push(`create:${params?.title}:${params?.color}`);
      return { id: "new-group", title: params?.title ?? "", color: params?.color ?? "gray", createdAt: 0, updatedAt: 0 };
    },
    setTaskCollection: async (params: { workspacePath: string; taskId: string; groupId: string | null }) => {
      if (params.taskId === "bad") throw new Error("gone");
      calls.push(`member:${params.workspacePath}:${params.taskId}:${params.groupId}`);
    },
  };
  const result = await restoreRemovedCollection(
    {
      title: "Release",
      color: "blue",
      members: [
        { taskId: "a", workspacePath: "/work/alpha" },
        { taskId: "bad", workspacePath: "/work/alpha" },
        { taskId: "r", workspacePath: "/srv", workspaceIdentity: "ssh://host/srv" },
      ],
    },
    service as never,
  );
  assert.deepEqual(calls, ["create:Release:blue", "member:/work/alpha:a:new-group"]);
  assert.deepEqual(result, { restored: 1, failed: 2 });
});

// ── Reopen closed task ──

test("the closed-task stack keeps the most recent entry last, once, with a limit", () => {
  let stack = pushClosedTask([], { taskId: "a", title: "A", workspacePath: "/w", task: task("a") });
  stack = pushClosedTask(stack, { taskId: "b", title: "B", workspacePath: "/w", task: task("b") });
  stack = pushClosedTask(stack, { taskId: "a", title: "A", workspacePath: "/w", task: task("a") });
  assert.deepEqual(stack.map((entry) => entry.taskId), ["b", "a"]);
  // Same id in another project is another entry.
  stack = pushClosedTask(stack, {
    taskId: "a",
    title: "A remote",
    workspacePath: "/w",
    workspaceIdentity: "ssh://h/w",
    task: task("a", { workspaceIdentity: "ssh://h/w" }),
  });
  assert.equal(stack.length, 3);
  stack = removeClosedTask(stack, buildTaskEntityKey({ taskId: "b", workspacePath: "/w" }));
  assert.deepEqual(stack.map((entry) => entry.taskId), ["a", "a"]);
  let long: ReturnType<typeof pushClosedTask> = [];
  for (let index = 0; index < MAX_CLOSED_TASKS + 5; index += 1) {
    long = pushClosedTask(long, { taskId: `t${index}`, title: "", workspacePath: "/w", task: task(`t${index}`) });
  }
  assert.equal(long.length, MAX_CLOSED_TASKS);
  assert.equal(long.at(-1)?.taskId, `t${MAX_CLOSED_TASKS + 4}`);
});

test("Reopen closed task is a registered, rebindable window command with a free default", () => {
  const entry = SHORTCUT_COMMANDS.find((command) => command.id === "reopenClosedTask");
  assert.equal(entry?.channel, "window");
  assert.deepEqual(getDefaultShortcutBindings("reopenClosedTask"), ["CmdOrCtrl+Shift+t"]);
  const owners = SHORTCUT_COMMANDS.filter((command) => command.defaultBindings.includes("CmdOrCtrl+Shift+t"));
  assert.deepEqual(owners.map((command) => command.id), ["reopenClosedTask"]);
  assert.equal(messages["settings.shortcuts.command.reopenClosedTask"], "Reopen Closed Task");
});

// ── Icons and host colors ──

test("host colors are keyed by remote identity only; task icons by task entity key", () => {
  assert.equal(resolveHostColorKey(" ssh://host-a/srv "), "ssh://host-a/srv");
  assert.equal(resolveHostColorKey(""), null);
  assert.equal(resolveHostColorKey(undefined), null);
  assert.equal(normalizeTaskIcon("🚀"), "🚀");
  assert.equal(normalizeTaskIcon("⚠️"), "⚠️");
  assert.equal(normalizeTaskIcon("hello"), null);
  assert.equal(normalizeTaskIcon(""), null);
  const decorations = sanitizeTaskDecorations({
    taskIcons: { "/work/alpha::t1": "🔥", "no-separator": "🔥", "/work/alpha::t2": "text" },
    hostColors: { "ssh://host-a/srv": "blue", "": "red", "ssh://host-b/srv": "neon" },
  });
  assert.deepEqual(decorations, {
    taskIcons: { "/work/alpha::t1": "🔥" },
    hostColors: { "ssh://host-a/srv": "blue" },
    // Per-task color tags (specs/app-ui-refresh-2026-10.md §5) start empty.
    taskColors: {},
  });
  const storage = memoryStorage({ [SIDEBAR_TASK_DECORATIONS_KEY]: JSON.stringify(decorations) });
  assert.deepEqual(readTaskDecorations(storage), decorations);
  assert.deepEqual(readTaskDecorations(memoryStorage({ [SIDEBAR_TASK_DECORATIONS_KEY]: "nope" })), {
    taskIcons: {},
    hostColors: {},
    taskColors: {},
  });
});

test("every triage message id has English text", () => {
  const ids = [
    "workspaceSidebar.sortNeedsAttention",
    "workspaceSidebar.sortManual",
    "workspaceSidebar.filterNeedsAttention",
    "workspaceSidebar.noAttentionTasks",
    "workspaceSidebar.archiveAllInProject",
    "workspaceSidebar.archiveInactiveInProject",
    "sidebar.selection.count",
    "taskList.undo",
    "taskList.archiveGuardDescription",
    "taskList.hover.status.waiting",
  ];
  for (const id of ids) assert.equal(typeof messages[id], "string", id);
  assert.equal(
    messages["taskList.archiveGuardDescription"]?.replace("{reasons}", "1 running"),
    "1 running. Archiving does not stop a run, discard changes or delete an automation.",
  );
});
