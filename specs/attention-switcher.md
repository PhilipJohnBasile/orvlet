# Attention switcher (row 2045)

A palette that lists only the tasks that need the user, plus one batched notification that opens it.
It reads state the renderer already holds; it adds no network request, no stored state and no second
copy of any task field.

## Palette

- Command `openAttentionSwitcher`, default `Cmd+K` / `Ctrl+K`, rebindable in Settings →
  Shortcuts. The full command center (`openCommandCenter`) moves to `Cmd/Ctrl+Shift+P`. The
  command toggles a dialog mounted by `TaskQuickCommands`.
- Listed tasks, for every project this window knows (the task cache of every loaded project and the
  live sessions indexes, so projects without an open tab are included): needs input (a pending
  approval or question), failed, unread result, running (including background work). Quiet, archived
  and completed tasks are not listed. Order inside a project and between projects: needs input, failed,
  unread, running; waiting, failed and unread tasks oldest first, running tasks newest first.
- Grouped by project. A project is identified by `workspaceIdentity?.trim() || workspacePath`; a remote
  task and a local task with the same path and id are different rows. The filter matches title and
  project label. Selecting a row opens the task through the normal selection path.
- Pure logic: `packages/ui/src/lib/attentionSwitcher.ts`; dialog: `app-shell/AttentionSwitcher.tsx`.

## Batched notification

- While Orvlet is not focused, notifications that mean "this task needs you" (`failed`,
  `permission_request`, `elicitation_request`) raised by tasks are held in the renderer
  (`deliverTaskNotification`): each new one restarts a 1.5 s hold, so tasks that arrive close
  together are delivered together. The still-lit recheck of the one-second collection window is fed
  by the sessions indexes as well as the open conversation, so background tasks reach the hold.
  One task shows its own notification, unchanged; two or more distinct tasks
  show one notification "N tasks need your attention". Its click carries the reserved id
  `orvlet:attention-switcher`, which opens the palette instead of a task. A focused window delivers at
  once, as before, and every notification is still recorded in the notification center first.
- The batched notification uses the `permission_request` status without a request id, so it offers no
  approval buttons and follows the "Approval needed" level and quiet-hours settings in Main.

## Verification

Executed: see `docs/parity-workstreams/receipts/thinkrail-20261026/row2045/README.md`.
Not run: a real Electron notification click (the unfocused path needs a second focused app).

## Stuck and stale work (row 2904)

The switcher also surfaces work that has waited too long, so a person coordinating many agents sees it without
asking. Each listed task carries an optional one-line note (`resolveStuckNote`, `lib/attentionSwitcher.ts`):

- **STUCK**: a task that **needs input** (a pending approval or question) and has had no update for 30 minutes
  (`STUCK_WAITING_MINUTES`): "STUCK 47 min: waiting for you. Approve, deny or answer to unblock it."
- **Held**: a **running** task with no update for four hours (`STALE_RUNNING_MINUTES`) whose claim on its
  workspace, worktree and background work may be forgotten: "Held 5 h: running with no update. Open it to check,
  or stop it to free what it holds."

The palette lists them first in a **Stuck or held (N)** group, longest first, each with its note
(`attention-switcher-stuck`, `attention-switcher-stuck-note`); the same task also stays in its project group with
a "STUCK 47 min" / "Held 5 h" tag. Notes are computed from the task rows the window already holds (the last update
time, no stored state, no network). Failed and unread tasks never get a note. The limits are fixed constants in
this change. Verified by `packages/ui/test/attentionSwitcherStuck.row2904.test.ts` and the real-app fixture
`tests/fixtures/attention-stuck-real-app.row2904.mjs`.
