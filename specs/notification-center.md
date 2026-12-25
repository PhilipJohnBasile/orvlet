# Notification center

System notifications disappear, and a notification that was suppressed because Orvlet was in the
foreground is never seen at all. The notification center keeps the recent ones of a window in one
list so the user can see what happened and jump to the task.

## Entries

- Every task notification this window's renderer raises is recorded: **Task finished**, **Task
  failed**, **Approval needed**, **Question** (including plan approval), pull request watch
  notices (`specs/pull-request-watch.md`) and the task notifications of automation runs (an
  automation's task reports finished or failed like any task).
- The single recording point is `deliverTaskNotification(platform, payload, { source })`
  (`packages/ui/src/notification-center/taskNotificationDelivery.ts`); every renderer caller that
  used `platform.showTaskNotification` goes through it. It records first, resolves per-event
  delivery policy (`deliverWhenActive`, `playSound`, `soundChoice`, `dockBounce`) from stored
  notification preferences, and asks the platform to show the system notification (whose focus and
  level routing in Main is unchanged, `specs/tool-approvals.md`). The Web platform
  (`packages/web/src/webTaskNotification.ts`, wired in `packages/web/src/main.tsx`) honors
  `deliverWhenActive` (delivering even while `document.hasFocus()` is true when explicitly set),
  `playSound`, and `soundChoice` (playing bundled `"default"` or `"classic"`, falling back native
  choices to `"default"`, and staying silent when `playSound === false` or `soundChoice === "none"`).
- An entry is `{ id, taskId, kind, source, title, body, createdAt, read, requestId? }`, with `kind`
  one of `completed`, `failed`, `permission_request`, `elicitation_request` and `source` one of
  `task`, `pullRequestWatch`. Titles and bodies are the notification's own text.
- **Settings are respected.** Nothing is recorded while the master **Task notifications** switch is
  off, and an event whose level is **Never** (Settings → General → Notifications) is not recorded.
  **Only when Orvlet is in the background** still records, because the list is where a notification
  suppressed in the foreground can be found.
- Duplicates: an entry with the same `requestId` (an approval reported both by the open task and by
  the sessions index) is recorded once; the same task, kind and title within 5 seconds is recorded
  once.
- At most 100 entries are kept, newest first; older ones are dropped.

## Ownership and storage

- The list is a presentation log owned by the window's renderer (`notificationCenterStore`,
  in memory). It holds only what was shown and task ids; it is not task state and nothing reads task
  status from it. Task state stays with the Local Host and the sessions indexes; opening an entry
  goes through the normal task selection path.
- Each window has its own list; it is not shared between windows and not persisted, so it starts
  empty when the window opens. No entry leaves the computer.

## Interface

- A bell button in the window's top bar (next to back/forward) with an unread count badge (1–99,
  then `99+`). Its accessible name is "Notifications, N unread".
- **Window ▸ Notifications** (desktop menu) and the command palette entry **Show Notifications**
  run the `openNotificationCenter` window command. Its default shortcut is ⇧⌘K / Ctrl+Shift+K, which
  no other command, menu item or composer binding uses (checked by the shortcut conflict test); it is
  rebindable in Settings → Shortcuts and listed in the Keyboard Shortcuts sheet.
- The panel is a popover listing entries newest first: an icon for the kind, the title, the body
  (two lines), the relative time and an unread dot. Clicking an entry marks it read and opens its
  task exactly like a notification click (`requestOpenTaskFromNotification`, the same handler the
  platform click uses). **Mark all as read** and **Clear** are in the header; an empty list says "No
  notifications yet".
- Opening the panel does not mark entries read; the user decides. A second bell click, an outside
  click or Escape closes it. The shared popover trigger handles pointer dismissal and toggling in
  one event sequence; an outside pointer-down must not close the panel and then immediately reopen
  it in the bell's click handler. Its hover hint is suppressed while the panel is open, so Escape
  dismisses the panel on its first press. The existing notification store remains the single owner.

## Verification

- `packages/ui/test/notificationCenter.test.ts` (run from `packages/ui`): recording from each
  source, the master switch and per-event Never filters, request-id and time-window deduplication,
  the 100-entry cap, unread counting, mark read, mark all read, clear, the open-task request path,
  and that the new default binding is conflict-free and used by no other command.
- Real app: after a task finishes on a local model, the bell shows 1 unread and clicking the entry
  opens the task.

## Background work holds the terminal edge (row 2049, ThinkRail parity)

A session whose turn finished but whose `hasBackgroundWork` is true is still working: the task list already
keeps it in the running layer (`isTaskListRowActive`), and `effectiveTerminalStatus`
(`packages/ui/src/lib/taskNotificationOrchestrator.ts`) now suppresses its completed/failed notification until
the background work ends, when the held edge fires once. Needs-input (permission and question) notifications
never pass through this gate and are never held back.

Executed: `tsx --test packages/ui/test/backgroundWorkNotification.row2049.test.ts`. Not run: Electron.

## Result acknowledged by being seen (row 2050, ThinkRail parity)

`packages/ui/src/lib/seenAcknowledgement.ts` defines the rule: a finished task's unread mark clears only when
its chat is the focused visible tab, the result row has rendered, the transcript is at the latest edge and
the window has focus (`isResultSeen`). An unfocused window keeps the mark, and a hand-marked unread survives
the visit that was open when it was marked and clears on the next visit (`nextUnreadMark`). The rule is
implemented and tested as pure logic; hooking the four signals into the existing read-clearing path
(`useWorkspaceTaskNavigation`) is not yet done.

Executed: `tsx --test packages/ui/test/seenAcknowledgement.row2050.test.ts`. Not run: Electron.

## One-second collection window (row 2105, ThinkRail parity)

`createNotificationBatcher` (`packages/ui/src/notification-center/notificationBatcher.ts`) collects attention
edges for one second and flushes them as a single batch; the latest event per task wins; and each edge is
rechecked with `stillLit` at flush time, so an edge whose task was answered before the flush is dropped
rather than notifying. The existing synchronous `deliverTaskNotification` path is unchanged: routing the
renderer's notification hooks through the batcher, with a `stillLit` backed by pending-interaction state, is
not yet done.

Executed: `tsx --test packages/ui/test/notificationBatcher.row2105.test.ts`. Not run: Electron.

## Second pass: wiring

- **Seen acknowledgement.** `useSeenAcknowledgement` (mounted in `SessionPane`) replaces clear-on-select: it
  clears a task's unread mark only when `isResultSeen` holds (pane focused and visible, result rendered,
  timeline `data-following` at its latest edge, window focused). `unreadVisitStore` remembers marks the user made
  by hand from the task menus; they stay lit through that visit and clear on the next.
- **Held unread signal.** `orvletTaskIndexSyncer` does not fire the terminal unread signal for a turn that ended
  while `hasBackgroundWork` is true and fires it when the work ends.
- **Batching.** Both renderer notification hooks queue through `createNotificationBatcher` (one second, latest
  per task, still-pending recheck for approvals and questions). The recheck is fed by both sources: the open
  conversation snapshot and every sessions-index session's `pendingInteraction`, so a background task's
  approval is still lit at flush time and is delivered (row 2045's batched attention notification depends on
  this); an approval answered before the flush has its id removed by the next index or snapshot update and is
  dropped, and a session that leaves the index drops its ids.

Executed: `tests/fixtures/thinkrail-unread-real-app.row2050.mjs` in the source Electron app (no unread while the
background command ran, unread after it ended, kept while the window was blurred, cleared when seen, hand mark
kept then cleared on the next visit, a fast-answered approval produced no notification-center entry and a pending
one produced one), and `packages/services/test/taskIndexBackgroundUnreadRow2049.test.ts`. The window blur in
that run is simulated in the renderer, not an OS focus change.
