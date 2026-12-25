# Sidebar organization: projects, collections and views

## Goal

The sidebar answers "where does this task run?" first and "how did I file it?" second. A task always belongs to exactly one **project** (its workspace folder, or the pseudo-project **No project**). A **collection** is an optional, colored, cross-project list the user curates. The previous vocabulary ("Group", "Project" toggle, "Tasks" section) is retired from the interface.

## Vocabulary

- **Project**: a workspace. Identity is `workspaceIdentity?.trim() || workspacePath`; tasks are keyed by `(workspace_key, task_id)` in `tasks-index.sqlite`.
- **No project**: the pseudo-project for tasks in the default conversation workspace (`~/.orvlet/workspace/default`, workspace purpose `conversation`). Formerly shown as the "Tasks" section.
- **Collection**: a row in `task_groups` with members in `task_group_members`. The table names, column names and group ids are unchanged; only interface text changes. A task is in at most one collection (the existing primary key `(workspace_key, task_id)`).
- **Scheduled**: the system collection `orvlet-default-group-cron`. Automations add their sessions to it. It is read-only in the interface and in the repository.

## Views

One **View** menu in the task toolbar replaces the Group/Project segmented control and the old "View" section of the filter menu. It offers:

| View        | Shows                                                                                  | Stored `organizeBy` |
| ----------- | -------------------------------------------------------------------------------------- | ------------------- |
| Folders     | Default. Projects, each with its tasks nested, then **No project**.                    | `project`           |
| Collections | A collapsible **Collections** section holding the collections and the tasks in no collection, in the user's drag order. Every row shows its project badge. The section header has New collection and a menu. | `grouped`           |
| Timeline    | All tasks by date.                                                                      | `chronological`     |

Sort (Updated / Created) is in the same menu and applies to every view. The preference is persisted as `{ view, organizeBy, sortBy }` in local storage key `orvlet-sidebar-task-preferences`. Reads are tolerant: a stored `view` wins; otherwise the legacy `organizeBy` value is mapped (`grouped`→Collections, `project`→Folders, `chronological`→Timeline); anything else falls back to Folders. The legacy `organizeBy` field is still written so an older build reading the same profile keeps working.

The Archived view hides the View control; only Sort remains there because archived tasks are a flat list.

## Collections

- Task rows in every view show a small chip with the collection color and title when the task is in a collection. The chip is text, not color alone, and carries an accessible label.
- The task context menu offers **Move to collection…** (a submenu of collections, excluding Scheduled) and **Remove from collection** (only when the task is in a non-Scheduled collection). In Folders, Timeline and Pinned rows these call `setTaskCollection`; in the Collections view they reorder the collection view as before.
- Creating a collection inserts it, focuses its name field and selects the text. The color menu is not opened at the same time; color is a separate action (color button or context menu).
- Starting a new task from a collection opens a menu titled **Start in project** listing the open projects and **No project**. The draft row shows the chosen project. There is no silent fallback to the last-used project from a collection.

## New task target

The global **New task** row (and its Cmd/Ctrl+N or menu command) starts in the workspace the window
is showing. When that workspace is **No project** (the active conversation workspace), it starts in
the project the sidebar currently shows as the current project row: the last project that was
active in this window, or the first project in sidebar order when that project was closed. With no
project open at all it starts in **No project**, so choosing No project explicitly still works.
An explicitly focused workbench group or split pane keeps priority. A collection's **Start in
project** menu is unchanged and never silently falls back to the last-used project.

## Worktree projects

A local project and a remote workspace can have the same folder path (for example an SSH workspace on this Mac). They are separate projects: the project row's **New task** and any request that names only a path open the local project when one is open at that path, and never adopt the remote workspace's identity, session or tasks (`findWorkspaceTabForPath`).

A Git worktree opened as a project is named `<parent project> · <branch>` and, in Folders, listed indented directly below its parent project when the parent is open and its identity matches the worktree's recorded `parentProjectIdentity`. Its menu offers **Apply to local checkout…** and **Remove worktree…**; removing the worktree also removes its sidebar entry after a confirmation that says its tasks are kept in the local task history. See `specs/worktrees.md`.

## Project display names (row 2239)

A project can be given a custom display name from its row's menu (**Rename project…**). The name
is presentation only: identity, routing, grouping and the folder on disk are unchanged, and the
row's tooltip keeps showing the folder. It replaces the folder name wherever the project is
named — the sidebar row, the open-task tab strip, the command center, the workbench title and
the Agents page's project labels. Clearing the field (or entering the folder name) restores
the folder name.

Names are stored in user settings as `projectDisplayNames`, keyed by project identity
(`workspaceIdentity?.trim() || workspacePath`), so they apply in every window and survive
restarts; a remote workspace and a local folder at the same path keep separate names. A worktree
row keeps its own `<parent> · <branch>` label and offers no rename of its own.

## Project pin, archive and icon (row 3039)

A project's row menu offers **Pin project** / **Unpin project**, **Archive project** and **Project icon…**. All three are presentation only and live in user settings as `projectPrefs`, keyed like `projectDisplayNames` by `workspaceIdentity?.trim() || workspacePath`, so every window shows them, a remote workspace and a local folder at the same path stay separate, and they survive restarts.

- **Pin**: pinned projects lead the sidebar's project list and every project picker (the sidebar's project filter list and the **Start in project** menu), each group keeping its existing order. A project's worktree rows move with it.
- **Archive**: the project leaves the list and the pickers and waits under **Archived projects** (collapsed, with a count), where **Restore** brings it back. Nothing else changes: the workspace stays open, its tasks keep running and stay in the task index, and no setting or file is touched. A worktree row follows its parent project's archive state. Archive is reversible and never deletes.
- **Icon**: an emoji (the short list or any typed emoji), a coloured monogram (the initials of the first two words of the display name on one of the seven task-group colours), or an image (a PNG, JPEG, WebP or GIF scaled in the dialog to at most 64 px and stored as a data URL of at most 24,000 characters). **Use the default icon** restores the folder glyph. A worktree (another checkout of the project) shows the icon of its parent project unless it has its own, so every checkout in the group shares it.

Reads are tolerant: a bad `projectPrefs` value reads as absent, and a bad icon is dropped while pin and archive state are kept.

Executed: `pnpm exec tsx --test packages/ui/src/lib/__tests__/projectPrefs.row3039.test.ts`; real-app proof `tests/fixtures/project-pin-archive-icon-real-app.row3039.mjs`.
Not run: connected phone/browser clients (the settings are shared by the windows of this app; the phone page does not draw project icons).

## Project order (row 2242)

Projects in the sidebar keep the order of their workspace tabs, which persists across restarts.
A project can be reordered two ways:

- **Drag**: dragging a project row (dnd-kit) reorders the project list; conversation workspaces
  keep their own order and are never interleaved by the move.
- **Menu**: the project row's menu offers **Move up** and **Move down**, which swap the project
  with its project neighbour (skipping any conversation workspaces between them). The item is
  disabled at the corresponding end of the project list. This is the keyboard alternative to
  dragging.

Both go through `reorderWorkspaceTabs`, so the resulting order is identical and survives reload.
Worktree rows are nested under their parent project and take part in neither: moving a project
moves its whole arrangement with it.

## Spaces (row 3078)

A **Space** is a named scope over the sidebar. It filters and orders what is shown; it never changes project identity, task ownership, collection membership or any folder on disk, and deleting a Space keeps all of them.

- A Space holds an ordered list of **project identities** (`workspaceIdentity?.trim() || workspacePath`, never a path alone for a remote project) and an ordered list of **collection ids**. Stored per window as presentation preference in local storage key `orvlet-sidebar-spaces` (`{ spaces, activeSpaceId }`); reads are tolerant (blank names, duplicate ids and unknown fields are dropped, at most 20 Spaces, 200 entries each, names up to 40 characters). One owner: `useSidebarSpacesStore` in `packages/ui/src/sidebar-tasks/spaces.ts`.
- The **Space** menu in the task toolbar (left of View) lists **All projects** (no Space, the default) and each Space; it creates, renames and deletes Spaces, and for the active Space ticks the projects and collections it contains. With a Space active the sidebar shows only that Space's projects, in the Space's order, plus No project; Folders, Timeline and Pinned all read the same scoped project list. Hidden projects stay open and keep their tasks.
- **Collections view**: the active Space shows its collections (with their tasks from any project) and the loose tasks of its projects. A task whose project is not in the Space therefore appears there only through a collection of that Space. Other collections are hidden, not changed; reordering still writes the full order.
- **New task target**: the global New task row and its command start in the active workspace when that project is in the Space; otherwise in the remembered project when it is in the Space, else the Space's first project. A Space with no project falls back to No project. Explicitly focused panes keep priority, and a collection's **Start in project** menu is unchanged.
- An empty Space shows the normal "No projects" state; the menu is the way to add projects.

Real acceptance: `tests/fixtures/sidebar-spaces-real-app.row3078.mjs` (two projects, two Spaces, a collection, switch, New task target, restart persistence). Unit tests: `packages/ui/test/sidebarSpaces.test.ts`.
- **Project order in a Space.** The Space menu's **Project order in this Space** lists the Space's projects with Move up and Move down; the sidebar's project order follows the Space's order (`moveProject`). Only the Space's own list changes: the window's project tabs, other Spaces and every project's identity are untouched.
- **Pinned tasks of a Space.** Each Space has its own ordered set of pinned tasks (`pinnedTasks`: project identity, workspace path and identity, task id and the title when pinned; at most 200). With a Space active, a task's context menu offers **Pin in Space "<name>"** / **Unpin from Space "<name>"**, and the sidebar shows **Pinned in <name>** above the global pinned section with Move up, Move down and Unpin per row. A pin is a reference: it never moves the task, changes its project or touches the global pin, and clicking it opens the task through the normal selection of its own project. Another Space, and All projects, show none of them. Verification: `tests/fixtures/sidebar-spaces-order-pins-real-app.row3078.mjs` and `packages/ui/test/sidebarSpaces.test.ts`.

## Task menu

- The task context menu and task header share `TaskActionMenuContent` and the grouped layout in
  `specs/workbench-discovery-ui.md`: identity, continuation, sharing/copy, placement, Open in,
  Advanced, and Archive. Developer items (Copy task path, Copy log path, Copy session ID, View
  model trajectory) remain available under Advanced, in a **Developer** submenu.
- A disabled item says why on hover (read-only workspace, still loading, no task file, log file or
  session yet, no pane available). Disabled rows ignore the pointer, so the reason is on a wrapper.
- Copy task path offers only a file that really holds the task. Orvlet Agent tasks live in the
  agent's session database, not in a file of their own, so `OrvletTaskService.getTaskSessionFilePath`
  returns no path for them and the item stays disabled with that reason. It never shows a made-up
  path.
- **Delete task…** (context menu) asks for confirmation, then calls `OrvletTaskService.deleteTask`
  through the workspace's own services (remote identity preserved). The task leaves the task list and
  archive; the agent's session files are kept, as `deleteTask` specifies.

## Stored data and compatibility (no user data is deleted)

- **Scheduled** (`orvlet-default-group-cron`): shown as "Scheduled". It cannot be renamed or deleted, is not a Move target, and its membership cannot be changed by the user. `applyGroupedTaskViewOrder` and `setTaskCollection` ignore or reject attempts to put a task without `cron_automation_id` into it or to change a scheduled task's membership. Its color can still be changed.
- **Idle-time tasks** (`orvlet-default-group-off-peak`): a leftover from the retired idle-time feature. It is displayed as a normal collection. While its stored title is still the internal value `off-peak` it is shown as "Idle-time tasks (legacy)"; the user may rename, recolor or delete it like any collection. The moon icon is removed. The repository no longer backfills idle-time markers or memberships when the database is opened, and no code path adds new members to it; existing membership rows are read unchanged.
- **Project-mirror collections**: an earlier one-time bootstrap created one collection per project (`workspace-group-<hash>`, recorded in `task_group_workspace_bootstraps.group_id`). They stay as normal collections. New profiles no longer get them: the bootstrap now only records its once-marker. A user-triggered action, **Remove collections that only mirror a project**, is offered in the Collections section menu only when such collections exist. A collection qualifies when it is recorded as a bootstrap mirror and every member belongs to that mirrored project (members in other projects mean the user curated it). A confirmation shows the number of collections and the number of tasks that will leave them; confirming deletes only those `task_groups` rows (their `task_group_members` rows cascade, their top-level order rows are removed, and the bootstrap row keeps its once-marker with `group_id` set to NULL). Tasks and every other table are untouched.

## Ownership

- `TaskIndexRepo` (Local Host, `packages/services`) owns collection rows and membership. New repository operations: `setTaskGroupMembership`, `listProjectMirrorTaskGroups`, `removeProjectMirrorTaskGroups`. They are exposed through `OrvletTaskService` (`setTaskCollection`, `previewProjectMirrorCollections`, `removeProjectMirrorCollections`), which emits `workspace_task_list_changed` for the affected scopes.
- The renderer derives collection chips from `listGroupedTaskViewStructure` in a single store (`taskCollectionStore`) refreshed by the sidebar; rows only read it. The grouped (Collections) view keeps its own authoritative view state; both refresh on the task-list membership version, so there is no second writable copy.
- The sidebar owns only presentation preferences in local storage.

## Space

The fixed navigation rows are reduced to two: **New task** on its own row, then one row with **Command palette** (label and shortcut; the one name used in the sidebar, the View menu, Keyboard Shortcuts and the palette's own title, which lists each command once with its shortcut). Agents (`specs/agent-manager.md`), Automations, Plugins and the other destinations live in the labeled **Tools** block below the task list (`specs/feature-discoverability.md`); while that block renders, the duplicate pinned-shortcut icon buttons stay hidden, and without the block the stored pinned shortcuts still appear next to the palette. An empty project shows a compact one-line "No tasks" hint instead of a padded paragraph. Keyboard order and focus rings are unchanged.

Work chat (`specs/bot-rooms.md`) is primarily a right side pane tab (`specs/side-pane-layout.md`), toggled from the workspace header; the Tools block also carries a labeled shortcut to it. The task list keeps the full height because the block is a compact footer, not a second task list.

The task toolbar under those rows holds a single control, the View menu. **Expand all / Collapse all** (when the view has groups to toggle) and **Archived** are items of that menu, after Sort and the Needs attention filter. In the Archived view the toolbar shows the Sort menu, the archived list's own actions and a **Close** button that returns to the previous view. The New task row shows its keyboard shortcut on hover and focus (always on touch screens); the tooltip of Command palette keeps its shortcut.

A running task row omits its relative time ("now"); its spinner already says it is active. Other rows keep their time. The sidebar footer (account and Settings) stays outside the sliding task list / file browser panels, so Settings remains one click away while the file browser is open. When the file browser shows the default conversation workspace its heading reads **No project**, not the internal folder name.

The top window controls use the existing sidebar-visibility, task-history and notification owners.
Toggle sidebar and Notifications respond to pointer and keyboard input. Go back and Go forward
use the existing task history; without a destination they remain disabled and show a hover hint
explaining that there is no earlier or later task in this window. Disabled buttons must not swallow
their explanatory tooltip: every top control sits in its own hint wrapper (the tooltip trigger, one
per button), so hovering or focusing that wrapper or its button shows this button's hint, never a
neighbour's. Their hint targets, like enabled buttons, are outside native window-drag
regions. Enabled history controls navigate to the actual previous or next task, not a fabricated
destination. The top controls retain their accessible names, shortcuts and keyboard order.
These passive hints do not keep a hoverable-content pointer corridor: moving directly from
Notifications to either history arrow must show that arrow's reason, including after keyboard
dismissal of the notification panel. Keyboard focus also exposes the disabled reason.

The workspace shell owns one native drag backdrop, before its controls in document order.
Sidebar, conversation and side-pane headers must not add later overlapping drag rectangles:
Electron's native hit test can reclaim those rectangles even above an earlier `no-drag`
button with a higher visual stacking level. A window bar's own drag rectangle is its content row,
inside its padding, never its padded box: with the sidebar hidden the bar's left padding (the
window-controls inset that clears the traffic lights, sidebar toggle, Back, Forward, Notifications
and New task) is left to the backdrop, so those controls stay clickable while blank bar space still
drags the window. The backdrop keeps blank title-bar space draggable;
interactive descendants exclude their hit areas. The top controls remain first in keyboard
order. This changes presentation only, with no task, navigation or preference migration.

Real desktop acceptance is `tests/desktop-toolbar-and-chat-width.electron.mjs`: sidebar hide/show,
notification open/dismiss, disabled history explanations, actual two-task back/forward navigation,
new-chat widths in large and small panes, saved preferences and draft preservation. The second task
must retain text entered as soon as the draft greeting appears. Do not insert a delay before typing. An isolated
synthetic model is sufficient for these UI checks; it does not qualify a native model or a release.
Its layout gate also checks that later drag rectangles never cover the toolbar at normal and
enlarged zoom, with the sidebar open and closed. Browser-injected clicks alone do not qualify
native mouse input: verify coordinate clicks in the signed macOS app as a separate gate.

## New-task project chooser

- The chooser chip in the new-task composer shows the chosen project; when **Work outside a project** is chosen it shows **No project** (with the chat icon), never a "Select project" prompt.
- The menu opens below the chip (Radix flips it upward only without room), so it does not cover the greeting above the composer.
- The search field appears only when there is at least one project; "No matching workspaces" appears only for a non-empty query without results (`resolveWorkspaceMenuListPresentation`).

## Narrow windows

- When a window resize makes the conversation narrower than 360px, the shell collapses the sidebar and records that the collapse was automatic (`resolveSidebarAutoCollapseAction`). When the window is widened so the conversation keeps at least 360px + 48px with the sidebar open, the sidebar re-expands. Any manual toggle clears the record, so a sidebar the user collapsed stays collapsed. The record is local to the window's shell and not persisted.
- In the task header, secondary controls give way before the task title: below a 560px header the "choose app" chevron hides, and with a task open the Help button hides below a 960px header (the empty-task header keeps it down to 560px; Help stays in the application menu); below 520px the open-in-editor split button hides. The title keeps a minimum width instead of a viewport-relative cap.

## Task triage: attention, selection, bulk actions and undo

All code for this section lives in `packages/ui/src/sidebar-tasks/`. Pure rules (ordering, selection, guards, undo windows, stacks, stored preferences) are separate from the React components and have tests in `packages/ui/test/sidebarTaskTriage.test.ts`.

### Sort modes and the Needs attention filter

- Sort in the View menu offers **Updated**, **Created**, **Needs attention** and **Manual** (the Archived view keeps only Updated and Created). The stored preference adds `sortMode` (`updated` | `created` | `attention` | `manual`) and `attentionOnly` to `orvlet-sidebar-task-preferences`; writes merge into the stored object, and the legacy `sortBy` keeps the last time sort (`created` or `updated`) so an older build still reads a valid value and the Host query order is unchanged. Reads are tolerant: a valid `sortMode` wins, then `sortBy`, then Updated.
- **Needs attention** ranks each task: 0 waiting for an approval or an answer (a pending interaction, or a live permission/input count), 1 errored, 2 unread, 3 everything else. Ties keep the list's own Updated/Created order (running tasks first). The rank is `resolveTaskAttentionLevel` in `sidebar-tasks/taskAttention.ts`; its waiting and unread reasons come from the keyboard navigation's `collectAttentionTasks` (`lib/taskAttentionNavigation.ts`, used by the next-task-needing-attention shortcut), so there is one definition; the sidebar adds live permission/input counts and errored tasks. In Timeline, Needs attention shows one list without date headings.
- The **Needs attention** filter is a separate toggle in the View menu (stored as `attentionOnly`). When on, Folders, Timeline and the No project list show only tasks with rank 0–2 (Pinned is not filtered); a project with no such task shows the compact "No tasks need attention" hint. The Collections and Archived views are not filtered (Collections keeps its own drag order).
- The **project filter** (row 3069) is a multi-select in the View menu, in the same single arrangement owner (`taskArrangement.ts`): each open project is a checkbox item, and the chosen project identities (`workspaceIdentity?.trim() || workspacePath`, never a path alone for a remote project) are stored as `projectFilter` in the same `orvlet-sidebar-task-preferences` key. An empty selection shows every project. `arrangeSidebarTasks` applies it before the Needs attention filter and the sort, in Folders (each project's list) and Timeline; Collections, Pinned and Archived are not filtered, like the attention filter. While a filter is active, one removable chip per chosen project sits under the View toolbar, plus **Clear**, which restores every project; the menu also offers Clear. A stored identity whose project is no longer open simply matches nothing until it is cleared or the project returns. Reads are tolerant: only non-empty strings are kept, de-duplicated, at most 50.
- The sort and filter apply to the tasks the sidebar has loaded (the paged list). "Show more" loads further tasks, which are then ranked too; the ordering is never persisted to the task index.
- **Manual** order applies in Folders, per project. The order is a presentation preference in local storage key `orvlet-sidebar-task-manual-order`, keyed by the project identity `workspaceIdentity?.trim() || workspacePath` (never by path for a remote project). Tasks not yet in the stored order that were sent or active after the order was written (new tasks) appear first, in Updated order; a draft opened before the order was written counts from its first message, not from when it was opened. Other unplaced tasks (older ones loaded by "Show more") follow the placed tasks. Rows can be dragged within their project, and the task menu offers **Move up** / **Move down** as the keyboard path. Collections already has a stored drag order; Timeline is always chronological. At most 500 task ids per project are kept; ids of tasks that no longer exist are dropped when the project's order is next written.

### Mark as completed

- **Mark as completed** in the task menu sets the task's `completedAt` in the task index (and clears
  its unread mark). A completed task has attention rank 3, so it is never in Needs attention; the
  flag clears when the task's next turn starts (`specs/task-quick-actions.md` §3).

### Multi-select and bulk actions

- In Folders, Timeline and No project (not Pinned or Collections), ⌘-click (Ctrl-click elsewhere) toggles a row in the selection, ⇧-click selects the range between the last clicked row and this row within the same list, and a plain click clears the selection and opens the task as before. **Select all** (the selection bar, the bulk menu, or ⌘A/Ctrl+A while focus is on a task row) selects every task visible in the current view. Escape clears the selection. Selected rows use `bg-selected` and `aria-selected`.
- Keyboard (row 1836): with focus on a task row, **Shift+Space** toggles that row and, once a selection exists, **Space** toggles it (Enter still opens the task); ⌘A/Ctrl+A selects all and Escape clears. The count and the selected rows (`bg-selected`, `data-selected`) show the selection.
- **Move one or several selected tasks to a project (row 1836, Owner Policy Decision 2026-11-20).**
  - Users can move one task (task context menu) or several selected tasks at once (the selection bar's **Move to project…** button, the selection bar More actions menu, or the multi-row right-click context menu) to an open, writable local project.
  - **Metadata-only rebind; folders stay in place.** Moving a task rebinds its project/workspace metadata in the runtime session store (`session/moveWorkspace` → `sessions.sqlite`) and relocates its derived task-index row and scoped tables (`tasks-index.sqlite`: title override, pin/archive state, tags, completed/unread state, read revision, collection membership, chapter pins, suggestions) atomically across restarts. No workspace folder or file on disk is ever moved, renamed, or deleted. Task IDs, history, transcripts, and task-ID-keyed artifacts remain intact; source-project-specific session allow rules are cleared so source allowances never leak into the destination project, while tool approval gates and destination project permissions stay enforced.
  - **Workspace identity and remote/cross-environment refusal.** Workspace identity is `workspaceIdentity?.trim() || workspacePath`. Bulk/sidebar **Move to project…** (`OrvletTaskService.moveTasksWorkspace`) accepts only open, writable local projects as destinations and refuses any remote or cross-environment task or destination (`workspaceIdentity` or `remoteSessionId` present) upfront with a clear English error before any write—never merging or rebinding remote tasks across environments merely because filesystem paths match. Missing, invalid, read-only, or unopened target projects, as well as duplicate colliding task IDs from different source projects targeting the same destination, are refused upfront with a clear English error. Tasks already belonging to the destination project are skipped cleanly without error when other selected tasks move.
  - **One owner and no broadcast loops.** The agent runtime `SessionStore` owns each task's durable workspace binding, and the Local Host `OrvletTaskService` (`orvletTaskServiceAdapter` + `TaskIndexRepo`) owns validation, lease checks, derived index relocation, a single batched destination live-index refresh, and one coalesced `workspace_task_list_changed` event per affected workspace scope (never per-task event storms or renderer→Host echo loops). Main owns native windows/processes, never task/session state. The renderer updates its derived query caches (`applyTaskQueryCacheMutation`), migrates local sidebar presentation keys (icon, color, rest state), clears stale source session state, and clears the selection when at least one task moves.
  - **Bulk Undo.** Moving one or several tasks to a project shows an English result toast (reporting moved count, skipped/failed counts, or refusal reasons) with an 8-second **Undo** (also reachable via Cmd/Ctrl+Z and Redo via Cmd/Ctrl+Shift+Z) that moves each moved task back to its exact original source project through `moveTasksWorkspace`.
  - **Move to collection** remains available alongside **Move to project…** in the selection bar menu and multi-row context menu (`OrvletTaskService.setTaskCollection`, local tasks only, excluding Scheduled, with Undo).
- The selection is window-local renderer state (`taskSelectionStore`), keyed by the task entity key (`<project identity>::<taskId>`). Tasks that leave the visible lists leave the selection. It is never persisted.
- **Mark read and Open in grid (row 2622).** **Mark read…** asks once ("Mark N tasks read?"), then clears the unread mark of every selected task that has one through `setTaskTargetUnread` (each task's own workspace, revision-checked). **Open in grid…** asks once ("Open N tasks side by side?"), then opens up to four selected tasks that the split-pane entry accepts (`useV4SplitPaneEntry().canOpenSession`) together as split panes of this window; it is disabled where the split-pane entry is unavailable (task windows, web remote). Archive and **Delete…** keep their existing single confirmation. Both appear in the selection bar menu and the multi-row context menu (`TaskBulkActionItems`, test ids `sidebar-bulk-mark-read`, `sidebar-bulk-grid`).
- With a selection, a bar under the View toolbar shows the count and **Archive**, **Move to project…** (open writable local projects), **Pin**, **Unpin**, **Move to collection** (local tasks only, never Scheduled), **Delete…**, **Select all** and **Clear**. Right-clicking a selected row when more than one task is selected opens the same actions as a context menu.
- Each action calls the per-task service of the task's own workspace (remote identity and session preserved, `resolveWorkspaceServices`); a disconnected remote task is skipped and counted as failed. The result toast states how many succeeded and failed.
- **Delete…** asks for confirmation with the count; like single-task delete it removes the tasks from the task list and archive and keeps the agent's session files. Delete cannot be undone.
- The project menu offers **Archive all tasks in this project…** and **Archive tasks inactive for 30 days…**. Each confirmation states the number of tasks it will archive, computed from the project's full task list (`listTasks`, which excludes pinned and archived tasks), not only the loaded page. Archive inactive applies the automatic-archive rule (`archiveStaleTasks`: completed, not unread, not updated in 30 days) to that list in the renderer and archives each task through `archiveTask`, so guards, Undo and Reopen apply. The Collections view has no Archive all action and no multi-select; its tasks can be selected in Folders or Timeline.

### Archive guards

Archiving (single, bulk or scoped) first checks each task: **running** (a live phase or background work), **uncommitted changes** (a local task whose Orvlet-managed worktree reports a dirty state), and **scheduled** (a task created by an automation). If any task is at risk, one confirmation lists the reasons with counts ("2 running, 1 with uncommitted changes") and says archiving does not stop the run, discard changes or delete the automation. The dirty check asks the local Host (`listWorktrees` with `includeDirtyState`); if it fails the task is treated as not dirty and the failure is logged, never shown as a false warning. Remote tasks are not checked for worktree state. The confirmation's buttons are **Archive anyway** and **Cancel**; with uncommitted changes it adds "The worktree and its uncommitted changes stay on disk; Unarchive in the Archived list brings the task back with them." Archiving never removes the worktree; the opt-in archived worktree cleanup (`specs/worktrees.md`, "Archived worktree cleanup") may park it later, after a verified snapshot, and Unarchive restores it.

### Undo

- Archive (single, bulk, scoped), rename (Folders), pin/unpin (Folders row and bulk), moving tasks to another project (single and bulk), moving a task to or out of a collection (task menu and bulk) and deleting a collection show a toast with **Undo** for 8 seconds. Undo calls the inverse existing service (`unarchiveTask`, `renameTask` with the previous title, `setTaskPinned`, `moveTasksWorkspace` back to each task's previous project, `setTaskCollection` with the previous collection, and for a deleted collection `createTaskGroup` with the same title and color followed by `setTaskCollection` for each former member). A recreated collection has a new id; its members and appearance are restored, its drag position is not.
- An undo runs at most once; after the window closes or a newer undo toast of the same kind replaces it, the old undo does nothing. Failures show "Could not undo".

### Reopen closed task

- The window keeps a stack (`closedTaskStack`, at most 20 entries, not persisted) of tasks archived from this window's sidebar (Folders, Timeline and No project rows, bulk and project actions). **Reopen closed task** (default ⌘⇧T / Ctrl+Shift+T, command `reopenClosedTask` in the shortcuts registry, rebindable in Keyboard Shortcuts) takes the most recent entry, unarchives it if it is still archived and opens it. Entries whose task was undone, deleted or unarchived elsewhere are skipped. With an empty stack the shortcut does nothing and shows "No recently closed tasks".

### Hover cards

- **Thread details card (row 3196).** The task card is also the thread details card. Besides the rows below it lists the task's **Branch** (`gitBranch`), **Pull requests** (the links in `pullRequests`, as `owner/repo#number`), **Usage** (input and output tokens from the live sessions index; absent until the task has run), **Local servers** (the environment-owned listening ports of `specs/browser-local-servers.md`, read once when the card opens, each with **Stop**; local workspaces only; the list is the window's Local Host, not per thread, because the process table does not say which thread started a server) and **Related tasks** (forked from, parent, and side chats, which are indexed tasks whose `parentSessionId` is this task). **Stop** sends SIGTERM through `terminalService.stopLocalServer` only to a pid that the discovery lists on that port at that moment; a stale entry, another process or Orvlet itself is never signalled, and a server that ignores SIGTERM stays listed. A row with nothing to show is omitted. Right-click a row for **Hide <row>** and **Reset rows**, or use Settings → Appearance → Thread details card (a switch per row and Reset); the choice is the appearance preference `taskDetailsHiddenRows` and the title is always shown. The card stays open while its context menu is open.
- Hovering a task row for 700 ms shows a card to the right with the title, status (Running, Waiting for you, Error, Unread, Done), model, changes summary, the last assistant message preview from the live sessions index (at most 120 characters, when available), project and updated time. It is presentation only and never fetches task content.
- Both cards are pointer previews: keyboard focus on a row (including the focus left by clicking it) does not open them. They open to the right of the sidebar's edge, never over the sidebar's own rows and row actions.
- Hovering a project name shows its running task count and tasks needing attention (from its loaded tasks), the Git branch (from `getRepositorySummary` through the project's own services, fetched when the card opens) and, for a worktree project, its parent project and branch. SSH projects keep their existing connection tooltip instead.

### Task icons and host colors

- The task menu offers **Set icon…** with a short emoji list and **Remove icon**. The icon is shown before the title. It is stored in local storage key `orvlet-sidebar-task-decorations` by task entity key, so tasks with the same id in different projects never share an icon.
- A remote project's menu offers **Host color** with the collection color palette and **None**. The color is keyed by the project's `workspaceIdentity` (never a path; a project without an identity has no host color) and is shown as a small dot with the host name as its accessible label on the project row and on that host's task rows in Timeline. The dot is supplementary: the project name stays visible next to it.

## Destinations

Below the command palette row, the sidebar header shows labeled destination rows — **Studio**,
**Compare models**, **Council**, **Rooms**, **Work chat**, **Schedules**, **Agents**, **Plugins**
(`specs/feature-discoverability.md`) — each an icon
plus its full name, opening the same surfaces as the View menu entries (which stay). A row shows
only when its open handler exists. **Council** is in **Agents & chat** and opens the dedicated session workbench (`specs/model-council.md`). The block is fixed in this slice: it is not part of the
customization below, whose sections and pinned shortcuts are unchanged.

## Customize sidebar

**Customize sidebar…** at the end of the View menu opens a dialog to:

- reorder the sections **Pinned tasks**, **Projects** and **No project** (up and down buttons;
  dragging the Projects and No project headers still reorders them) and hide or show each one;
- pin or unpin the shortcut buttons next to the command palette (**Agents**,
  **Automations**, **Plugins**) and reorder the pinned ones. Unpinning removes only the button; the
  feature and its other entry points stay;
- **Reset to default** (all sections shown in the order Pinned tasks, Projects, No project; all
  three shortcuts pinned in that order).

The order applies in Folders; in Collections, Timeline and Archived, Pinned tasks stays at the top
unless it is hidden. Changes apply at once.

Stored as a presentation preference of the profile in local storage key
`orvlet-sidebar-customization`: `{ version: 1, sectionOrder, hiddenSections, pinnedShortcuts }`
(`packages/ui/src/lib/sidebarCustomization.ts`). Reads are tolerant: unknown ids are dropped,
missing sections are appended, an invalid value falls back to the defaults. Without a stored value
the earlier Projects / No project order from `orvlet-sidebar-purpose-section-preferences` seeds the
order once (that key keeps only the expanded states; its `sectionOrder` is still written for older
builds). Every window of the profile uses the same customization: the window that changes it writes
local storage, and other windows follow the `storage` event (which never fires in the writing
window, so there is no broadcast loop). Reset removes the key. Verification:
`packages/ui/test/sidebarCustomization.test.ts`; a real desktop run changes, reloads and resets it.

## Acceptance

1. Stored `organizeBy` values `grouped`, `project`, `chronological`, unknown values and a new `view` value map as in the table above.
2. Opening a database with idle-time markers does not create idle-time memberships; existing memberships remain readable.
3. Removing mirror collections deletes only qualifying `task_groups` rows; every task row remains and non-mirror collections keep their members.
4. The Scheduled collection cannot gain a non-scheduled task through `applyGroupedTaskViewOrder` or `setTaskCollection`, and cannot be renamed or deleted.
5. The View menu exposes Folders, Collections and Timeline plus Sort; the interface says "Collection", "No project" and "Scheduled", never "Group".
6. Needs attention orders waiting, then errored, then unread tasks before the rest; the filter hides tasks with no attention reason; Manual order is persisted per project identity and new tasks appear first.
7. ⌘/Ctrl-click, ⇧-click and Select all build the selection; bulk Archive, Pin, Unpin, Move to collection and Delete act through each task's own workspace services and report successes and failures.
8. Archiving a running task, a task with uncommitted worktree changes or a scheduled task asks for confirmation first.
9. Archive, rename, pin, remove from collection and delete collection offer Undo for 8 seconds; an undo runs at most once.
10. Reopen closed task (⌘⇧T) unarchives and opens the most recently archived task from this window.
11. Selecting one or several rows by ⌘/Ctrl-click, ⇧-click or Shift+Space/Space, then choosing an open local project in **Move to project…** (selection bar, bulk menu, or single-task context menu) calls `OrvletTaskService.moveTasksWorkspace`, rebinds metadata atomically without moving folders on disk, updates renderer caches without broadcast loops, clears the selection, and offers Undo; remote/cross-environment tasks and invalid/missing targets are refused with clear English errors; **Move to collection** continues to call `setTaskCollection`. Tests: `packages/services/test/taskWorkspaceBulkMove.row1836.test.ts`, `packages/ui/test/sidebarMultiSelectMove.row1836.test.tsx`.

## Undo and redo, color tags (specs/app-ui-refresh-2026-10.md §4, §5)

Cmd+Z / Cmd+Shift+Z undo and redo the last archive, pin or collection move through the same inverse
calls the Undo toasts use (never in a text field or editor). A task can carry a color tag from its
menu or `/color`, shown next to its name and on its composer bar. Row 1841 (archive every task in a
project after confirmation) is the existing **Archive all tasks in this project…** action above.

## Chat tree: re-parent, promote, reorder children (row 2711)

The pure model lives in `packages/ui/src/lib/taskParentTree.ts`; drag-target resolution in
`workspaceSidebarDrag.ts` (`resolveTaskDropIntent`). Behaviour:

- `setTaskParent` re-parents a task under another. It refuses (typed `reason`): unknown task or
  parent, self-parenting, a cycle (the parent is a descendant of the task), a different project
  identity (`workspaceIdentity?.trim() || workspacePath`; never paths alone), and a task or parent
  that has a running owner lease held by another owner (`leasedByOther`), so owner/lease routing is
  never bypassed. The moved task is appended to the end of the new parent's child order.
- `clearTaskParent` promotes a child to a top-level task; it is placed directly after its former
  parent in top-level order and removed from the parent's child order. Same lease refusal applies.
- `reorderChild` moves a child within its parent's persisted child order (a list of task ids per
  parent). Ids that no longer exist are dropped by `normalizeChildOrder`; children missing from the
  order follow in their listed order.
- Drop intents: dropping on the middle of another row re-parents (`reparent`), on its edge reorders
  (`reorder-before`/`reorder-after`) when both share a parent, and dropping on the project header
  area of a child promotes it (`promote`). Anything the model would refuse yields `none`.
- The operations are pure; wiring to the repository/UI is not part of this change.

## Compact task rows

Settings → Appearance → **Compact sidebar rows** (`appearancePreferences.compactSidebarRows`,
off by default) is specified in `specs/t3-community-requests.md`. It shortens task rows in every
section to a single 24 px line through `html[data-compact-sidebar-rows="on"]`; titles, status,
project badges, relative times, hover cards and the task header keep their information.

## Desktop polish controls

Repository icon discovery selects the first known image path in deterministic order from the caller’s existing repository-relative paths (`resolveAutoRepoFaviconCandidate` in `packages/ui/src/lib/projectPrefs.ts`). Root and conventional asset paths outrank the Flutter default at `web/favicon.png`. Only exact allowlisted paths are eligible. The selector performs no filesystem access.

`WorkspaceSidebarItem` calls `useAutoRepoFavicon` (`packages/ui/src/hooks/useAutoRepoFavicon.ts`) only when no explicit `projectPrefs` icon is configured and the row is an available local, non-home, non-worktree project. The hook probes `AUTO_REPO_FAVICON_CANDIDATES` through `IFileService.checkFilesExist` in bounded `<= 15`-path batches, selects the first match via `resolveAutoRepoFaviconCandidate`, reads the icon through `IFileService.readMediaPreview` confined with `withinRoot`, caches results by workspace identity (`workspaceIdentity?.trim() || workspacePath`), and passes the resulting `data:image/*` URL into `ProjectMonogram` (which falls back to the deterministic monogram on missing or unreadable images). Explicit `projectPrefs` icons always take precedence.
