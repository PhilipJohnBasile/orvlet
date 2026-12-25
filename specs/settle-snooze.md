# Settle, snooze and auto-settle (ledger rows 3179, 3180)

A task can rest: hidden from its project's active list, never deleted.

- **Settle** hides the task until the user un-settles it. **Snooze** hides it until a wake time: In 1
  hour, This evening (18:00, or tomorrow if past), Tomorrow morning (09:00), Next week (Monday 09:00),
  Until the usage limit resets (the provider-reported reset time of the task's last response, read with
  `readProviderRateLimits`; refused with a notice when none is known) or Custom… (date and time, or a
  number of minutes). A snoozed task reappears at its time without any message being sent to it.
- Settling or snoozing removes the task's pin. Each action shows a toast with Undo for 5 seconds; Undo
  restores the previous rest state and the pin at its exact previous position. The Host pin flag never
  moves `updatedAt`, so the time-ordered Pinned list returns the task to the same place by itself; a
  Space's manual pinned order (`packages/ui/src/sidebar-tasks/spaces.ts`, the single owner of that
  order) is restored explicitly: the rest action remembers the task's index in the active Space's
  `pinnedTasks` before unpinning, and Undo re-inserts its key (`<workspace key>:<task id>`,
  `buildPinnedTaskKey`) at that index with its title. A plain unpin still drops the key; only Undo of a
  rest action restores a position.
- A snoozed task also wakes early, without any message being sent, when it needs the user before its
  time: an approval request or an unanswered question (attention level `waiting`), a failure (level
  `error`), or a user message newer than the moment it was snoozed. The snooze stores `snoozedAt`
  beside `snoozedUntil` for that comparison; entries stored before `snoozedAt` existed wake early only
  for attention, never for a message, because their baseline is unknown. An unread finished result
  alone does not wake a snoozed task. Settled tasks never wake early. The wake clock
  (`useTaskRestClock`) checks this on the same 15-second tick that expires due snoozes; the pure rule
  is `snoozeEarlyWakeReason` in `taskRest.ts`.
- Selected tasks can be settled or snoozed together from the selection menu (Settle, and Snooze with
  the four presets). Each selected task gets the same settle side effects as the single-task menu
  (pin removed, Resume-at-reset cancelled, rest event, run-on-settle actions for Settle), and one
  5-second Undo restores every task's previous rest entry and pin. Custom… and Until the usage limit
  resets stay single-task menu entries.
- The shelf **Settled** with a count (N), collapsed, at the bottom of each project lists resting tasks. Its
  tooltip keeps the full name "Settled and snoozed (N)". Each row opens its task and offers **Wake now**
  (snoozed), **Un-settle** (settled) or **Reopen** (finished). A task marked completed also rests here
  (clean-pro phase 2b, the T3 Code "Settled" pattern re-implemented): reopening clears the completed mark. The
  task that is open in the window is never moved out of the active list.
- State is `orvlet-sidebar-task-rest` in the window profile's local storage, keyed by task entity key
  (`workspaceIdentity?.trim() || workspacePath` + task id), so it survives relaunch and never touches task
  or run identity. Code: `packages/ui/src/sidebar-tasks/taskRest.ts`, `TaskRestUi.tsx`.
- **Auto-settle** (Settings > General, off by default, 3 idle days by default, clamped 1-365): a clock
  settles tasks whose last update is older than the idle days. It skips a task with a run, background
  work, or a pending approval or question, and a task whose menu says "Never auto-settle this task".
  A task whose watched pull request merged or closed settles at once (the Host's watch status via the
  watch store); a task with an open watch is never settled. "Keep tasks with an open pull request"
  (off by default) stops idle settling of tasks with a linked or watched open pull request. The idle
  clock uses the task's `lastUserMessageAt` (column `tasks.last_user_message_at`, migration 0026), which the
  Host sets when the user's own message is accepted by the task's agent (an accepted `sendText`, or a new task's
  first input, in `orvletAgentService.sendConversationCommandV4`, wired to `TaskIndexRepo.noteUserMessage`): scheduled
  runs (`automationId`), repair prompts and fresh provider sessions never move it, and neither does agent output. A
  message another task delivers through the cross-task path is not told apart from the user's at this command yet. A task that has no
  recorded user message yet (older tasks) falls back to `updatedAt` until the user next writes to it.
  Every task-index read that produces task meta selects the `last_user_message_at` column (the shared
  `TASK_LIST_COLUMNS` and each hand-written select in `taskIndexRepo.ts` alike): a list read that omits
  it silently turns the idle clock back into an agent-activity clock, because the merged sidebar row
  then has no user-message time and falls back to the sessions-index activity time.
  Pinned tasks are never settled: the task list the clock reads excludes pins (`pinned = 0`).
  `autoSettleCandidateForTask` builds each task's view; `packages/ui/test/taskRestAutoSettle.row3180.test.ts`
  covers the merged/closed, watched-open, keep-open, busy, pinned and user-message clauses.

A task settle (from the task menu or the auto-settle clock) also starts the project's actions marked
`run_on_settle` in that task's folder through `IEnvironmentService.runSettleActions`; the Host still
refuses when the environment is not enabled or the folder is not trusted, and Undo does not stop a run
that already started.

A settle also emits a rest event (`packages/ui/src/sidebar-tasks/taskRestEvents.ts`):

- The workspace's terminal tabs that sit at an idle prompt are closed; each is archived exactly as a
  normal close archives it, so its output is kept. A tab with a foreground program is left running.
- An unanswered async question is dismissed from the screen. The question stays with the task (its owner
  still holds the pending request); waking the task shows it again. A permission request is not a question
  and stays visible.

Executed for this section: `packages/ui/test/taskRestSettleCleanup.row3179.test.ts` (rest event and
question dismissal), `packages/ui/test/taskRestEarlyWake.row3179.test.ts` (early wake and pin-position
restore helpers), `packages/ui/test/taskRestAutoSettle.row3180.test.ts` and
`packages/ui/test/taskRest.row3179.test.ts` (auto-settle), the real-app fixtures
`tests/fixtures/settle-snooze-real-app.row3179.mjs` and `tests/fixtures/auto-settle-real-app.row3180.mjs`.

## Not built (open clauses)
Settle of worktree workspaces is the existing Settle shelf (unchanged).
