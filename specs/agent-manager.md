# Agents page

## Goal

One place that answers "what are my agents doing right now, and which of them need me?" across every
project and host shown in the window: running tasks, tasks waiting for an approval or an answer,
failed tasks and tasks that finished recently, with their subagents, workflow runs and the scheduled
automations. From there the user can open a task, stop it, answer its pending request once, reply to
its question or archive it, entirely from the keyboard and with VoiceOver.

The user-facing name is **Agents** (the page title, menu item, command and sidebar label). Code,
setting keys, shortcut command ids, test ids and file names keep the internal `agentManager` /
`agent-manager` identifier so stored layouts and shortcuts carry over unchanged.
`tests/retired-feature-names.test.mjs` keeps the earlier display name out of user-facing text.

## Where it lives

- The Agents page is a full-page view of the main window (`WorkspaceMainView` `agent-manager`), like
  Automations and the plugin store. It replaces the conversation area; the sidebar stays.
- It is **not** a separate native window. A separate `BrowserWindow` has no Local Host of its own, so it
  would need Main (or another window's Host) to relay task state, which would make Main an owner of
  task state and add a second path for commands (see "Ownership" below). Each main window therefore
  has its own Agents page, which shows the projects and remote hosts of that window.
- Entry points, all running the same handler:
  - **Window → Agents** in the native menu (all platforms). On macOS the Window menu keeps
    Minimize, Zoom, Bring All to Front and the system's open-window list; elsewhere Minimize and Close.
  - The shortcut `openAgentManager`, default ⇧⌘E / Ctrl+Shift+E, a window-channel entry of
    `SHORTCUT_COMMANDS` (rebindable in Settings → Shortcuts, same conflict check). ⇧⌘E is not used by
    another default, is not reserved and is not a macOS menu reservation.
  - **Open Agents** in the command palette (Navigation section, with the shortcut).
  - An icon button in the sidebar's navigation row, next to Automations and Plugins, with the tooltip
    and accessible label "Agents" (and the shortcut in the tooltip). It is pressed
    (`aria-pressed`) while the view is shown.
- Opening it when it is already shown moves focus to its task list. Escape in the list, or opening
  any task, returns to the conversation.

## What it shows

Entries are grouped by project. A project is identified by `workspaceIdentity?.trim() || workspacePath`
together with its endpoint (the local Host, or the remote session of an SSH/remote host); two projects
with the same path on different hosts are two groups and are never merged. The group header shows the
project's sidebar name, a "Remote" marker for a remote host and, for a worktree project, its branch.
Projects are ordered as in the sidebar; **No project** comes last.

Each task entry shows:

| Field | Source |
| --- | --- |
| Status: Needs approval, Needs answer, Running, Failed, Stopped, Done | sessions index `phase`, `pendingInteraction`, `hasBackgroundWork`, active `workflowActivity` runs, and `activity.subagentsRunning` |
| Title | task title (task list cache, then sessions index) |
| Model | sessions index `activity.provider` and `activity.model`, else the task's stored model; shown as the composer shows it, the provider's display name and the short model name (`Fake/fake-shell`), with `providerId/modelId` on hover. A remote project's provider names are not read, so its models show the short model name only. |
| Elapsed | running: since the current turn started (`activity.turnStartedAt`); waiting: since the request; settled: "finished N ago" |
| Current step / tool | `activity.currentTool` (running tool call), `activity.currentStep` (plan item in progress), or the workflow's current phase |
| Token usage | `activity.inputTokens + activity.outputTokens` (cumulative for the task), with input/output in the accessible label |
| Changed files | the task's `changeSummary.fileCount` from the task list cache |
| Worktree / branch | the project's worktree branch (worktree projects only) |
| Scheduled | the automation title when the task was created by an automation (`cronAutomationId`) |

Below the entry, indented: its running subagents (type, title, status, elapsed) and the number that
already ended, and its workflow runs (name, status, current phase, agents working).

Inclusion rules:

- A task is listed while it is running or waiting, and for 24 hours after it finished, failed or
  was stopped. Drafts and temporary chats are never in the sessions index and never listed.
- A settled root turn remains **Running** while the bounded session summary reports background work,
  a pending/running workflow run, or a running subagent. This keeps live work reachable even when
  the workflow or subagent is not represented by a background-work join.
- Archived tasks are not listed. A settled task is listed only when the window's task list cache
  has it in a non-archived list; a running or waiting task is listed unless the cache has it archived.
- Order inside a project: needs approval, needs answer, running, failed, stopped, done; then most
  recent activity first.

## Group by (row 3076)

The List (the Needs attention view, with its **Needs you** filter) has a **Group by** menu: **Project** (the default, as above), **Environment** (the Host: **This Mac** or a remote host's name) and **Provider** (the model provider of each task; tasks with no model yet go last under **No model yet**). Every group has one header with a chevron button that collapses it and a count of the tasks in it. The count is the tasks the current filter keeps. A collapsed group draws no entries and its tasks drop out of keyboard navigation (arrow keys, Home, End). Collapsing is not stored.

A header already names the project, host or provider, so its rows do not repeat it: a provider group shows each task's model without its provider, and a project group shows no project badge. Under **Environment** and **Provider** each row shows a small badge with its project name (the header no longer does). A project is still identified by `workspaceIdentity?.trim() || workspacePath` plus its endpoint, so the same path on two hosts is two projects under **Environment** and **Provider** too; nothing is merged.

The choice is kept per window in session storage (it survives reloading the window) and the last choice is also stored in local storage as the default for a new window. The Board has its own columns and shows no Group by menu. Pure logic: `packages/ui/src/agent-manager/agentManagerGrouping.ts`; test: `packages/ui/test/agentManagerGrouping.row3076.test.ts`.

Filters (a segmented control, reachable with Tab): **All**, **Needs you**, **Running**, **Failed**,
**Done**. Each shows its count. The header summarizes the counts in text ("2 running, 1 needs you").

A **Team board** section shows the durable team board of a local project, where named agents
claim cards and hand work to each other (`specs/agent-teams.md`, "Team board").

An **Attempts** section lists the best-of-N attempt sets of the local Host that are not closed, with
each attempt's model and status and a **Compare** button (`specs/attempts.md`).

A **Scheduled** section lists the enabled automations (all projects of the local Host) with their next
run time, their project and the outcome of the last run. Selecting one and pressing Enter (or its
**Open** button) opens it in Automations. Automations of remote hosts are not listed because the
automation service is local-only.

## Actions

The detail panel on the right shows the selected entry. Actions:

- **Open** (Enter): opens the task through the normal task selection path (unread clearing,
  temporary-chat confirmation), which returns to the conversation.
- **Stop** (⌘. / Ctrl+.): only while the task can stop (`control.canStop`). Sends the same `stop`
  command as the conversation's stop button, with `expectedForegroundExecutionId` from `activeWorks`
  and the snapshot's `logEpoch` as `baseLogEpoch`, so a Stop rendered from an earlier run of the
  task is answered `stale` instead of reaching a restarted agent process (`specs/dots.md`, "Owner
  fencing of live controls").
- **Approve once** / **Deny** for a pending tool approval: the request's plain-English summary and
  subject are shown (`permissionPresentation.ts`). Only the first primary one-time allow and one-time
  deny options are offered (`resolvePermissionShortcutOption`). Full access, "always" rules, custom
  options and options that need a separate confirmation are never offered here; when the request has
  no one-time option, the panel says so and offers **Open** instead. The window shortcuts ⇧⌘Y / ⇧⌘X
  act on the selected entry while the Agents page is shown.
- **Reply** to a question: a simple input request shows its options and, when it accepts free text, a
  text field (a password field for sensitive input). A structured question (AskUserQuestion) uses the
  same question form as the conversation (`ElicitationDialog`). A plan approval (`ExitPlanMode`) is not
  answered here, because its choices change the permission mode; the panel offers **Open** instead.
- **Mark as completed** / **Mark as not completed**: the task index flag of
  `specs/task-quick-actions.md` §3.
- **Archive** (⌘⌫ / Ctrl+Backspace): the sidebar's archive path (`useSidebarTaskActions`), so the
  running / uncommitted-changes / scheduled confirmation, Undo and Reopen closed task apply.

Answers use `resolveInteraction` with the interaction id shown; a request answered elsewhere first is
a no-op (`proto.alreadyResolved`). A failed or rejected command shows an error in the panel and
changes nothing else.

## Keyboard and VoiceOver

- The task list is a `listbox` (one tab stop). ↑/↓ move the selection, Home/End jump to the first or
  last entry, Enter opens, ⌘. stops, ⌘⌫ archives, Escape returns to the conversation. Selection is
  kept by entry key when entries reorder.
- Each option's accessible name reads title, status, project, model, elapsed time, current step,
  tokens, changed files, branch and subagent count. Status is always text, never color alone.
- The count summary is a polite live region, updated only when a count changes.
- Buttons in the detail panel have visible labels; their tooltips name the shortcut.

## Board

A **List / Board** switch in the header (a two-button `aria-pressed` group) changes the layout. The
choice is a per-window presentation preference remembered in local storage
(`orvlet-agent-manager-layout`, `"list"` or `"board"`; unreadable or missing means List). The List is
the layout above. The Board shows the same entries as cards in seven columns, left to right (the status filter,
Attempts and Scheduled sections belong to the List and are hidden on the Board; attempt tasks carry
their attempt on the card):

| Column | Holds |
| --- | --- |
| **Working** | running tasks (a turn, a workflow, a subagent or background work still runs) |
| **Needs you** | tasks waiting for an approval or an answer |
| **Failed** | tasks whose last turn failed |
| **In review** | settled tasks with an open watched pull request whose checks are running, whose review is pending or approved, or whose watch has no facts yet (first check, paused, watched in another window) |
| **Changes requested / CI failing** | settled tasks whose open pull request has failing checks, merge conflicts or requested changes |
| **Ready to merge** | settled tasks whose open pull request is `mergeable` |
| **Done** | settled tasks that are marked completed, whose pull request merged, or that finished, stopped or had their pull request closed without another open fact, active within the last 7 days |

### Column derivation

The column is a pure function of facts the window already holds (`deriveAgentBoardColumn`,
`packages/ui/src/agent-manager/agentBoardModel.ts`), recomputed on every render and never stored:
the entry's status (sessions index `phase`, `pendingInteraction`, `hasBackgroundWork`), the task
index `completedAt` flag (`specs/task-quick-actions.md` §3) and the derived pull request status of
the task's watch (`specs/pull-request-watch.md`, read from the window's watch mirror by task id and
workspace key; a paused watch whose PR merged or closed counts as merged or closed). First match
wins:

1. approval or question → Needs you
2. running → Working
3. pull request merged → Done
4. marked completed → Done
5. failed → Failed
6. open pull request: `ci-failing`, `conflicts`, `changes-requested` → Changes requested / CI
   failing; `mergeable` → Ready to merge; `checks-pending`, `review-pending`, `approved`, `unknown`
   → In review
7. anything else (finished, stopped, closed pull request, no watch) → Done

A live task therefore never sits in a pull request column, and a user-marked completion wins over
an open pull request. Remote tasks have no watch (watches are local only), so rules 3 and 6 never
apply to them.

### Inclusion

The same rules as the List, except the settled window is 7 days instead of 24 hours, and a settled
task whose watched pull request is still open (not merged or closed) is kept regardless of age.
Archived tasks are never shown. Inside a column: Needs you shows approvals before questions, oldest
request first; every other column shows the most recent activity first.

### Cards

Each card shows the title, the status as text, the project (with "Remote" for a remote host), the
worktree branch, the model, the elapsed time, the pull request badge (`#12 CI failing`, from the
same `PullRequestWatchStatusBadge` as the sidebar) and, for a best-of-N attempt task, "Attempt N of
M · <set title>" (matched by the attempt's `taskId` and worktree path on the local Host). The
accessible name reads all of it, status in words, followed by the column name.

### Actions

Selecting a card shows the same detail panel as the List, so Open, Stop, Approve once / Deny,
Reply, Archive and Mark as completed / not completed behave exactly as described above (one
conversation lease, for the selected live entry only). In the Ready to merge column the panel also
offers **Merge…** when the watch has a merge offer on this window's Host: it reopens the existing
pull request merge confirmation ("Merge pull request #12?", `PullRequestWatchCoordinator`), which
alone merges. Without an offer the panel says to turn on **Offer to merge when ready** in the Git
pane; the board never merges and never calls `confirmMerge` itself.

Drag and drop exists only where it is a real action: a settled, not completed card in Failed, In
review, Changes requested / CI failing or Ready to merge can be dropped on **Done**, which runs
**Mark as completed** through the task's own workspace (`setTaskCompleted`). Every other card is not
draggable and every other column is not a drop target. The same action is available from the
keyboard through the detail panel's **Mark as completed** button.

### Filters

Two selects above the board, also applied to the List: **Project** (All projects, or one project by
identity and endpoint) and **Host** (All hosts, This Mac, or one remote host session). Counts in the
status filter and the summary follow the project and host filters. The selection is window-local
and not persisted.

### Keyboard and VoiceOver

- Each column is a `listbox` labelled with its name and card count; each card is an `option`. The
  board has one Tab stop, the selected card (roving `tabindex`, real focus).
- ↑/↓ move within a column, ←/→ move to the nearest non-empty column at the same position (clamped),
  Home/End jump to the first or last card of the column. Enter opens, ⌘. stops, ⌘⌫ archives,
  ⇧⌘Y / ⇧⌘X answer the selected card's approval once, Escape returns to the conversation.
- An empty column shows "No tasks" and is skipped by ←/→.
- A drag target announces nothing by itself; after a drop the task's completion is announced like
  the detail panel's button.

### Performance

The board must stay smooth with 200 tasks: the column derivation is linear in the number of entries,
cards are memoized on a signature of their visible facts, settled cards older than two minutes tick at most
once a minute (live and just-settled cards receive the one-second clock), and off-screen cards skip layout with
`content-visibility: auto`.

## Ownership and data flow

- No new owner of task state. The view reads, in the renderer of its own window:
  - the live sessions indexes this window already subscribes to (`sessionsIndexRegistry`,
    read-only through `listLiveSessionsIndexes` / `observeAllSessionsIndexes`, the same source as the
    waiting-approvals indicator and `collectAttentionTasks`);
  - the task list cache (`taskQueryCacheStore`) for titles, stored model, change summaries,
    automation ids and archived membership, falling back to the window controller's tasks index (the
    source of the sidebar's No project list and Timeline) for tasks of workspaces without an open
    shell, so No project tasks are listed;
  - the tab store (project names, remote session ids), the worktree project store (branches) and the
    automation management store (automations).
- For the selected running or waiting entry the detail panel takes a conversation lease through the
  existing `V4PaneConversationProvider` / `SessionDataLayer` (the same shared, reference-counted
  subscription a split pane uses), to read the pending request's options and the stop target, and it
  sends commands through that lease's transport. Settled entries take no lease.
- The sessions-index summary gains an optional, bounded `activity` object, derived by the CLI from the
  same conversation snapshot as the rest of the summary (`deriveSessionActivitySummary`,
  `packages/shared/src/orvlet-protocol-v4/sessions-index-activity.ts`): provider and model, the start
  of the current turn, the running tool's name, the plan item in progress (at most 120 characters),
  cumulative input and output tokens, and up to 8 running subagents (type, title at most 120
  characters, status, start) with the running and ended totals. It carries no prompt, tool input,
  output or path. An older agent omits it; the view then leaves those fields out instead of showing a
  placeholder. The summary is recomputed on the events that already recompute it (never on streaming
  deltas), and an unchanged activity produces no delta.
- Nothing is written to local storage except the List / Board layout preference; the selected
  filters are window-local state.
- The Board also reads the window's pull request watch mirror (`usePullRequestWatchStore`, kept by
  `PullRequestWatchCoordinator` from the Local Host) and the local Host's attempt sets
  (`useAttemptSets`). The merge action only asks the coordinator to show its existing confirmation
  for a watch id (a window event); it does not hold or copy watch state.

## Verification

- `packages/ui/test/agentManager.test.ts`: grouping by identity and endpoint (same path on two hosts
  stays separate), inclusion and ordering rules, filters and counts, accessible labels, the approval
  option choice (never Full access or "always"), the shortcut default and conflict check.
- `packages/ui/test/agentBoard.test.ts`: the column for every combination of status, completion and
  pull request status; inclusion (7 days, open pull requests kept); ordering; project and host
  filters; keyboard movement between columns and cards; drag eligibility; the layout preference;
  card labels; a 200-task board built within budget.
- `apps/orvlet-cli/packages/bootstrap/test/sessions-index-activity.test.ts`: activity derivation
  (current turn only, bounds) and no-change conflation in `SessionsIndexProjection`.
- Real app: two projects, several tasks against a local model, one waiting for approval; every action
  exercised from the Agents page.

## Remote terminal endpoint lists (row 1439)

The Terminal agents section includes the local pane service and one section per explicit remote
session referenced by the window's workspace tabs. Sections use configured host labels and keep
same-path/same-terminal-ID endpoints separate. They subscribe and dispatch pane actions only through
the registered endpoint accessor; disconnected targets cannot fall back to the local Host. After
production clears a disconnected tab's session ID, its retained remote identity keeps an unavailable
section visible until the normal workspace reconnect restores an explicit route. Reconnect
is the existing workspace transport flow; Retry restarts only a failed pane watch. See `specs/herd.md`
for snapshot/event ordering, generation cleanup and remaining real SSH qualification.
