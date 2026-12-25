# Nested tasks

A task that Orvlet's agent starts from another task nests under that task in the sidebar and
archives with it. Nesting records where a task came from; it gives the nested task no permissions,
context or approvals of its parent.

## Where the parent comes from

- `OrvletTaskMeta.parentTaskId` is the id of the task whose agent created this task. It is set once,
  when the task is created, by `IOrvletTaskService.createTask({ parentTaskId })`:
  - `app_start_task` and `app_create_task` (`specs/app-control-tools.md`) pass the asking task.
  - Tasks the user creates, forks, automations, attempts and recipes have no parent.
- The Host's task service stores it in the task index (`meta_json`, validated by
  `orvletTaskMetaSchema`). Run-state snapshots of the runtime do not carry it, so a snapshot sync
  keeps the stored value (`TaskIndexRepo.syncTaskMeta`). A task is never its own parent.
- The parent is always in the same workspace (`workspaceIdentity?.trim() || workspacePath`): the Host
  creates the child in the asking task's own workspace. A same-path task of a remote identity is a
  different workspace and never nests or archives with a local task.

## Sidebar

- In a project's task list (`TaskList`, Folders view) and in the date-grouped lists
  (`WorkspaceTimelineTasksSection`: the Timeline view and the Folders view's "No project" section,
  within one date group) a task whose parent is in the same list is
  shown right below its parent, indented one step per level (at most 4 steps), after the list's own
  order and filters are applied (`nestTaskRows`, `packages/ui/src/sidebar-tasks/taskNesting.ts`).
  Siblings keep the list's order.
- A parent shows a disclosure chevron ("Show/Hide N nested task(s)"). Collapsing it hides all its
  descendants. The collapsed set is window-local view state
  (`useTaskHierarchyExpansionStore`), starts expanded and is not saved.
- A task whose parent is not in the list (archived, pinned elsewhere, filtered out, deleted) is shown
  at the top level, and a parent cycle in stored data is shown flat, so no task ever disappears.

## Archive

- Archiving a task (`IOrvletTaskService.archiveTask`, from the sidebar, the task menu or
  `app_update_task`) also archives every task nested under it at any depth in the same workspace,
  each with its own `task_archived` event. Archiving a nested task archives only its own subtree.
- Each task archived by a cascade records the task whose cascade archived it
  (`archivedWithTaskId`, kept in the task index and never carried by run-state snapshots). A task
  the user archives or unarchives directly has no such mark.
- Unarchiving a task (including Undo after archiving) unarchives only the nested tasks its own
  cascade archived; a nested task the user had archived separately stays archived. The family is found with `collectTaskFamilyIds` (`packages/shared/src/taskHierarchy.ts`).
- Delete is not cascaded: deleting a parent leaves its nested tasks, which then show at the top level.

## Verification

- `packages/services/test/nestedTasks.test.ts` (real task service adapter and SQLite task index):
  the parent is recorded and survives a snapshot sync; archiving cascades to all levels with events,
  leaves siblings and a same-path remote identity alone, and unarchiving restores the family;
  archiving a child archives only its subtree; unarchiving restores only what that cascade
  archived and keeps a separately archived child archived.
- `packages/ui/test/taskNesting.test.ts`: order, indentation, counts, collapse, orphans, cycles and
  the depth limit.
- `tests/nested-sessions-hierarchy.test.ts`: the pure helpers of `taskHierarchy.ts`.

## Moving and ordering (row 2711)

The user can nest, un-nest and order tasks by dragging rows in a project's task list (Folders view,
`TaskList`; local projects only, not read-only lists):

- Dropping a row on the **middle** of another row (30%–70% of its height) nests it there as the last
  child. Dropping on the upper or lower part puts it before or after that row **among the target's
  siblings**: the target's parent, or the top level.
- A nested task dropped beside a top-level row leaves its parent. A drop among top-level rows keeps the
  list's own order (time order, or the Manual order when Manual sort is on).
- A task cannot be dropped onto itself or onto one of its own nested tasks.
- `OrvletTaskMeta.siblingOrder` is the order among tasks that share a parent. Children with a
  `siblingOrder` come first, ascending; the others keep the list's order after them (`orderSiblings`).
  A drop renumbers its destination group 0..n-1 (`planTaskTreeMove`).
- `IOrvletTaskService.setTaskTree({ workspacePath, workspaceIdentity?, updates: [{ taskId, parentTaskId |
  null, siblingOrder }] })` applies up to 200 updates, refused as a whole when a task or parent does not
  exist in the workspace, a task would be its own parent, or the change would create a cycle. The task
  index stores `parentTaskId` and `siblingOrder` in `meta_json`; run-state snapshots keep the stored
  values. Each change is announced as `task_meta_changed`.
- Moving a task does not change its permissions, context or archive scope beyond the existing rule that
  archiving a task archives the tasks nested under it.

## Nesting across folders (row 2566)

A task can be nested under a task that lives in **another local folder** (project), and then it keeps using its own
folder: nesting never moves the task, changes its project or merges workspaces.

- **Link.** `OrvletTaskMeta.parentWorkspace` (`{ workspacePath, workspaceIdentity? }`) names the parent's workspace when it
  is not the task's own; absent means the same workspace, as before. It is stored with `parentTaskId` in the task index
  and kept by run-state snapshots like `parentTaskId`. The parent is always found by workspace and task id together, so a
  same-path task of a remote identity is never mistaken for a local parent.
- **Setting it.** `IOrvletTaskService.setTaskTree` updates take an optional `parentWorkspace`. The whole call is refused
  when the parent no longer exists, when the change would create a cycle (the chain is followed across folders), or when
  either workspace is remote ("Nesting across folders works between local projects only."). `parentTaskId: null` clears
  both fields.
- **Menu.** A local task's context menu has **Nest under a task in another folder…** (a dialog: pick one of the other open
  local projects, then one of its tasks) and, for a task with a cross-folder parent, **Promote to top level**.
- **Display.** The task stays in its own project's list; a small badge with the parent's folder name (tooltip: its path)
  shows the link. In lists that hold both tasks (Timeline) the existing nesting shows the child under its parent.
- **Archive.** Archiving a task cascades only within its own workspace; a cross-folder child is not archived with its
  parent (each folder keeps its own lifecycle), and unarchiving restores only what the cascade archived.

Verification: `packages/services/test/nestedTasks.test.ts` (real adapter and SQLite index: link, snapshot keeps it, parent
archive leaves the child, promote, cycle, missing parent, remote refusals) and
`tests/fixtures/nest-across-folders-real-app.row2566.mjs` (real Electron run).
