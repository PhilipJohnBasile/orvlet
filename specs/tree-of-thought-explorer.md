# Branch tree explorer

A task's alternative lines of work form a tree: the task, the tasks forked from it ("Fork from
here", `forkAssistant`, `specs/conversation-actions.md`), their forks in turn, and inside each task
the turns a checkpoint restore undid (`specs/checkpoints.md`). The branch tree explorer shows that
whole tree for the open task, so the user can see where the alternatives split, inspect each one and
move between them. It reads persisted sessions only; nothing is sent to a model and nothing is
changed.

Design reference: tree-of-thought branch explorers (DeepSeek-style reasoning trees, Msty's branch
view). No code was copied. Model reasoning text is not shown here; a branch is a real conversation
the user or the agent continued.

## Data

- The tree is built in the renderer (`packages/ui/src/v4/branchTreeModel.ts`) from the existing
  read-only query `v4/conversation/checkpoints` of each session (`{ items, forkedFrom }`), through the
  pane's conversation lease (`useV4Conversation().checkpoints`), so owner/lease routing and remote
  identities are unchanged: a remote task's family is read from its own agent, never merged by path.
- **Root.** Starting at the open task, `forkedFrom` is followed upward (at most 16 steps; a session
  seen twice stops the walk) to the task the family started from.
- **Children.** From the root, every `fork` item (`sessionId`, `title`, `createdAt`) becomes a child
  node, breadth first, at most 64 tasks in total (the dialog says "Only the first 64 branches are
  shown." when there are more). Each session is read once.
- **Inside a task.** A node lists the turns of its active branch (`turn` items: turn number, prompt
  preview, time, changed files) and each undone branch (`branch` items: when it was restored, the
  checkpoint it went back to, and the undone turns with their previews). An undone branch is shown
  under the turn it split from (`targetId`); restoring it again is done in the Checkpoints dialog.
- A task whose checkpoints cannot be read (deleted, not reachable) is still shown by its title with
  "Could not read this branch: <reason>" and no children; the rest of the tree still loads.

## Dialog

- **Entry point.** Checkpoints dialog (⌘⇧H, `specs/checkpoints.md`) → **Branch tree** in its
  header. The dialog is owned by the session pane that shows the task, like the Checkpoints dialog.
- A keyboard-navigable tree (`role="tree"`, `treeitem`, `aria-level`, `aria-expanded`,
  `aria-selected`): ↑/↓ move, → expands or goes to the first child, ← collapses or goes to the
  parent, Home/End. The open task is marked "This task" and selected when the dialog opens.
- Details of the selected task: title, when it was forked, its turns (preview and time) and its
  undone branches under the turns they split from.
- Actions: **Open** (the pane switches to that task, as the fork notice link does), **Compare with
  this task** (the branch diff dialog, `specs/conversation-branch-diff.md`), both hidden for the open
  task itself.
- **Delete this branch** (row 2678): offered for a selected task that is neither the open task nor the
  start of the family and that has no forks of its own. It asks for a second click on **Confirm
  delete** naming the task, then deletes that task through the same recoverable task delete the
  sidebar uses (Trash where the platform has one) in the task's own workspace, so a remote task is
  deleted on its own host. The tree is read again afterwards; a failed delete shows its message in
  the details and leaves the tree as it was. A task with forks, the open task and the family start
  show why they cannot be deleted instead of a button. Nothing is deleted without the confirmation.
- Loading shows a spinner; a failure of the open task's own query shows the error with **Retry**.

## Merge a fork back (row 3207)

- Selecting a forked task in the tree offers **Merge back into parent**. It appends the fork's last
  eight turn summaries (with changed-file counts) to the parent task's message box as a quoted note
  and closes the dialog; nothing is sent and no task or run identity changes. The parent can be in
  another pane or not open; if its composer cannot be reached the dialog says so.
- A fork made after an undo already starts from the restored branch (`specs/conversation-actions.md`):
  editing an earlier prompt creates the fork before the later turns are removed. Side chats keep their
  own **Bring back to thread** (row 3199). The two actions use the same composer-append path.

## Verification (delete a branch, row 2678)

- `packages/ui/test/branchDelete.row2678.test.tsx`: `branchDeleteBlocker` for the open task, the
  family start and a task with forks; the dialog shows the button only for a deletable branch, needs
  the confirmation, calls the delete once with the branch's session id and reloads the tree, and keeps
  the tree and shows the error when the delete fails.

## Verification

- `packages/ui/test/branchMerge.row3207.test.ts`: the quoted merge-back note and the empty case.
- `packages/ui/test/branchTreeModel.test.tsx`: the walk (up through `forkedFrom`, down through
  forks), the 64-task cap, a cycle, a failing branch, undone branches placed under their turn, and
  the flattened keyboard order; the rendered dialog selects the open task, moves with the arrow keys
  and calls Open and Compare.
- `apps/orvlet-cli/packages/bootstrap/test/v4-branch-tree.test.ts`: the real protocol agent with a
  scripted model on 127.0.0.1: two turns, a fork of the first answer that continues, a fork of that
  fork, and a checkpoint restore in the first task; the tree built from the real
  `v4/conversation/checkpoints` answers has the three tasks in the right shape, starting from the
  deepest fork, and the undone turn under the turn it split from.
