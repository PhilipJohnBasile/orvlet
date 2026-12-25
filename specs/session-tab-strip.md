# Session tab strip

## Goal

Keep the tasks the user is working on one click away, like editor tabs (OpenCode's desktop session
tabs): a strip of open tasks above the conversation, to switch between them and close the ones no
longer needed. Split panes (`specs/desktop-windows.md`) and the Ctrl+Tab recent-task switcher
(`specs/task-quick-actions.md` §4) stay as they are.

## Behavior

- **Opening.** Every task that becomes the window's open task gets a tab if it has none: it is
  inserted right after the tab of the task that was open before (or at the end). Opening a task
  that already has a tab only selects it. A draft (no task yet) has no tab.
- **Strip.** Shown above the conversation when at least two tasks have tabs. Each tab shows the
  task title (or "New task") and a dot while the task runs. Its project name is shown only when
  another project has an open tab with the same title (the sidebar already groups tasks by
  project); with tasks of more than one project open, the tab's tooltip always names its project. The selected tab is the open task. Tabs scroll horizontally when they
  do not fit.
- **Switching.** Clicking a tab opens that task (in its own project, keyed by
  `workspaceIdentity?.trim() || workspacePath`; a remote task never merges with a local task of the
  same path). The strip is a `tablist`: arrow keys move focus between tabs and Enter or Space
  opens the focused one. No new global shortcut is added (Ctrl+Tab stays the recent-task
  switcher).
- **Closing.** The tab's × (or a middle click) closes the tab only: the task, its history and its
  running work are untouched and it stays in the sidebar, where opening it again gives it a tab.
  Closing the open task's tab opens the neighbouring tab (right, else left); the closed tab stays,
  selected, until the window shows the neighbour, however long that takes, and then goes. If the
  neighbour cannot be opened (for example a remote project that is not connected), the tab stays
  selected; selecting it again keeps it. The task the window shows always keeps its tab, so the
  only tab cannot be closed. The window's
  closed-task stack (**Reopen closed task**, `specs/sidebar-organization.md`) is for archived
  tasks and is not changed by closing a tab.
- **Limits.** At most 12 tabs; opening a 13th closes the least recently used tab that is not
  selected. Archived and deleted tasks lose their tab.
- **Passive reopen** (ledger row 2117, clean-room). When a workspace's task list first becomes known in a
  window, up to four live tasks of that workspace get tabs, newest first: a task is live when it is running
  or has background work, or when its open to-do count is known to be above zero. If none is live, the single
  most recent task gets a tab. Archived tasks never do. This is passive: no tab is selected, the open task and
  focus do not change, existing tabs are never duplicated, moved or trimmed (a tab that would pass the limit
  is skipped), and passive tabs rank as least recently used so a later user open trims them first. It runs
  once per workspace per window (keyed by `workspaceIdentity?.trim() || workspacePath`, so a remote workspace
  never merges with a local one of the same path). `selectPassiveReopen` (`lib/passiveTaskReopen.ts`) is the
  pure selection; `addPassiveTaskTabs` and `addPassive` in `lib/openTaskTabs.ts` add the tabs.
  To-do liveness: task list items carry no to-do state, so the session pane records each task's open
  to-do count (plan steps not completed) in this window's local storage (`orvlet-task-open-todos:v1`,
  `lib/taskOpenTodos.ts`, keyed by `workspaceIdentity?.trim() || workspacePath` and task id, at most 300
  entries, zero removes the entry) whenever it shows that task's plan. Passive reopen reads those counts as
  `openTodos`. A task whose plan changed only elsewhere (another machine, a window that never showed it)
  counts as having no open to-dos until this window shows it; it is still reopened if it is running or is
  the most recent task.
- **Scope.** Tabs belong to the window and are not saved: a new window or a restart starts with
  the tasks it opens.

## Ownership

- `packages/ui/src/lib/openTaskTabs.ts`: the window's tab list (a zustand store) and the pure
  functions that open, select, close and trim it; `TaskQuickCommands` (one per window) records the
  open task, as it does for the recent-task list.
- `packages/ui/src/app-shell/OpenTaskTabStrip.tsx`: the strip above the chat area; it reads the
  list and the task metadata cache and calls the window's task selection.

## Verification

- `packages/ui/test/openTaskTabs.test.tsx`: insertion after the previous tab, reselecting, closing
  the selected tab opens its neighbour and removes the tab only once the neighbour shows (it stays
  selected when the neighbour does not open, and selecting it again keeps it), the only tab stays,
  the limit, forgetting archived
  tasks, and the real strip:
  hidden with one tab, titles and running dot, click to switch, × to close (the task is not
  archived or changed), arrow keys.

## Executed (row 2117)

- `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/passiveTaskReopen.row2117.test.ts packages/ui/test/openTaskTabs.test.tsx`: 9 tests, 9 pass (selection, store, to-do counts per workspace identity, corrupt storage).
- `pnpm exec tsc -b packages/ui`: no errors.
- Not run: real Electron workspace open with several running tasks.

## Real-app run (second pass)

ROWS=2117 passes: after a restart exactly four tabs reopen from five tasks with open to-dos, none selected. The one-shot choice now waits for the workspace task list to settle (`isWorkspaceTaskListSettled`), and the task list holds the newest five tasks.
