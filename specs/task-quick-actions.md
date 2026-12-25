# Task quick actions

Ten small task, navigation and conversation actions. Each one reuses an existing owner and path;
none adds a network request, a background retry or a second copy of any state.

## 1. Turn into skill

- The task menu (context menu and the task header menu, `TaskActionMenuContent`) offers
  **Turn into skill…** for a local task. It asks the local Host's skill suggestion service
  (`ISkillSuggestionService.requestReview`) to review that task now, whatever its tool-call count.
- It is the same review as the automatic one (`specs/skill-suggestions.md`): same model choice, same
  prompt, same validation, same card. **Nothing is written until the user presses Save skill on the
  card.** The automatic setting (Suggest skills after long tasks) does not gate an explicit request.
- The item is disabled with a reason while the task runs ("Wait until the task finishes."), and it is
  absent for remote tasks and temporary chats. A task that already has a suggestion waiting shows the
  existing card instead of starting a second review.
- A requested review is admitted like an automatic one: at most one review runs on the Host; a
  request while another review runs replaces the queued one. The Host records the outcome of the last
  requested review in its state (`lastRequestedReview: { taskId, workspaceKey, outcome, at }`,
  outcome `suggested` | `none` | `failed` | `no-model` | `cancelled`). The renderer shows a toast when
  a request it made settles: "No reusable skill found in this task." / "Skill suggestion ready" with
  **Open** when the task is not the open one. The review indicator ("Looking for a reusable skill…",
  **Cancel**) above the composer is unchanged.

## 2. Auto-archive when a watched PR merges or closes

(Row 1827 extends this to pull requests a task created, with **Auto-archive after PR merge or close**;
see `specs/session-pull-request-links.md`.)

- A watch has an **Archive the task when the PR merges or closes** option (off by default), shown with
  the other watch options in the Git pane. New watches take their initial value from **Settings →
  Automations → Auto-archive after PR merge or close** (`autoArchiveOnPrEnd`, stored
  with the other watch settings in `watches-v1.json`, default off).
- The record stores `autoArchive: { enabled, state?, outcome?, at? }`. When a poll pauses the watch
  with reason `merged` or `closed` (`evaluateWatch`) and the option is on, the Host sets
  `state: "pending"`. Nothing else in the Host archives: archiving is a renderer action because its
  guards and Undo live there.
- The window's `PullRequestWatchCoordinator` handles each pending watch once:
  1. `claimAutoArchive({ watchId })` moves `pending → claimed` under the store's file lock and returns
     whether this caller won. Another window (or a second event for the same change) loses and does
     nothing.
  2. It checks the task with the existing archive guards (`resolveTaskArchiveRisks`,
     `findTasksWithUncommittedChanges`). A running task, a task with uncommitted worktree changes or a
     scheduled task is **not** archived and no confirmation is shown: the toast says why ("PR #12
     merged. The task was not archived because it has uncommitted changes.").
  3. Otherwise it archives through `archiveTaskTarget` and the sidebar's `afterArchived` (closed-task
     stack, 8-second **Undo** toast: "PR #12 merged. Archived ‹title›.").
  4. `reportAutoArchive({ watchId, outcome })` records `archived`, `skipped-running`, `skipped-dirty`,
     `skipped-scheduled`, `task-missing` or `failed` (`claimed → done`). A claim whose renderer died
     before reporting stays `claimed`; it is never retried.
- Turning the option off clears a pending state. Remote tasks are never watched, so never
  auto-archived.

## 3. Mark as completed

- **Mark as completed** / **Mark as not completed** in the task menu and on the Agents page detail
  panel sets or clears a user flag on the task. It is stored in the Local Host task index
  (`tasks-index.sqlite`, the task's `meta_json.completedAt`), keyed like every task row by
  `(workspace_key, task_id)` with `workspace_key = workspaceIdentity?.trim() || workspacePath`.
- `IOrvletTaskService.setTaskCompleted({ taskId, workspacePath, workspaceIdentity?, completed })`
  writes it. Marking a task completed also clears its unread mark in the same write. Both emit
  `task_meta_changed`.
- Every surface that offers the toggle (the sidebar row menu, the task-header menu and the Agents
  page detail panel) reads the flag from the task-index projection of the task, never from the
  sessions-index snapshot (which does not carry it). After toggling, reopening any of those menus
  offers the opposite action; a surface must never keep offering **Mark as completed** for a task
  the index already marks completed.
- A completed task has attention rank 3 (it is never in **Needs attention**, not sorted up and not
  shown by the filter) and is skipped by "next task needing attention". Its row shows a check icon
  with the text "Completed" for assistive technology.
- The flag is cleared automatically when the task's next turn starts: the task index syncer sees the
  task's sessions-index summary move from a settled phase to `running` and clears `completedAt`
  (`TaskIndexRepo.clearTaskCompleted`, a no-op when the flag is not set). A turn is started by the
  user's message; a follow-up the user enabled (a PR watch reaction, an automation on a linked task)
  also starts a turn and clears the flag, because the task is active again. Snapshot writes keep an
  existing `completedAt`.

## 4. Unread, recent tasks and mouse navigation

- **Mark all as read** (`clearAllUnread`, default ⇧Esc): clears the unread mark of every unread task
  in every open project through each project's own task service (`setTaskUnread` with
  `expectedUnreadAt`, so a task that became unread again meanwhile keeps its new mark). A toast states
  the count with **Undo**, which marks the same tasks unread again. With nothing unread the toast says
  "No unread tasks".
- **Next recent task** / **Previous recent task** (`nextRecentTask` ⌃Tab, `previousRecentTask`
  ⌃⇧Tab on every platform): the window keeps a most-recently-used list of opened tasks
  (`recentTaskStore`, at most 20, window-local, not persisted; entries keyed by the task entity key
  `<project identity>::<taskId>`, so a remote task never merges with a local one). The first press
  selects the previous task and, while the modifier stays down, shows a switcher overlay listing the
  recent tasks (title and project). Each further Tab moves the selection (⇧Tab back, wrapping);
  releasing the modifier opens the selected task through the normal task selection path; Escape or
  leaving the window cancels. A quick press and release switches to the previous task. The overlay is
  a `listbox` with `aria-activedescendant`; it appears after 150 ms so a quick switch does not flash.
  A task that is archived or deleted in this window leaves the list (task lifecycle events).
- **Mouse Back / Forward buttons** run `navigateBack` / `navigateForward` (the same handlers as ⌘[ /
  ⌘]). The renderer handles `mouseup` with `button` 3 (back) or 4 (forward) and prevents the default
  action. A second delivery of the same command within 300 ms is dropped, so one click never
  navigates twice. Clicks inside an embedded browser page stay with that page.

### Read-state receipts (ledger row 1840)

Each local task keeps **one read/unread receipt** in the Local Host's task index (`tasks.read_revision`,
tasks migration `0020_automation_rrule_projects_run_state`): `{ taskId, state: "read" | "unread",
firstUnreadAt?, revision }` (`packages/shared/src/task-read-receipt.ts`). `firstUnreadAt` is when the
first unread result arrived and is present only while the task is unread. `revision` is an opaque token
(`rv1.<base36>`): clients compare it for equality and send it back, nothing else.

- **Who reads and changes it.** The app (every unread mark and clear: opening a task, Mark as read /
  unread, Mark all as read), the CLI (`orvlet read-state <task-id>`, `specs/headless-cli.md`) and protocol
  clients (`orvlet rpc` methods `tasks.readReceipt` and `tasks.setReadReceipt`, `specs/script-rpc.md`;
  bridge methods in `specs/mcp-server-mode.md`). All three reach the same Host service
  (`IOrvletTaskService.getTaskReadReceipt` / `setTaskReadReceipt` / `noteTaskVisibleResult`); the CLI and
  RPC go through the local bridge to the window that holds the task, which asks the task's own Host.
- **Change only with the revision seen.** `setTaskReadReceipt({ read, revision })` runs in one SQLite
  write transaction: when `revision` is not the current one, nothing changes and the result is
  `{ status: "conflict", receipt: <current receipt> }` (the CLI prints it and exits with 2). Otherwise the
  state is applied and the result is `{ status: "ok", receipt }`. Asking for the state the task already has
  is accepted and changes nothing, so the receipt keeps its first unread result and its revision. A
  revision that was never issued never matches. A client that has no revision (an older Host) falls back to
  the earlier compare-and-clear by `unreadAt`.
- **The receipt advances only when the read state changes.** The revision (`read_revision`) increases
  whenever `unread_at` changes: a client marks a task read or unread, or a new visible result reaches a
  task that was read (`noteTaskVisibleResult`, which `setTaskUnread({ unread: true })` also uses). A new
  result delivered to a task that is already unread keeps its first unread result and its revision, so a
  second result never moves `firstUnreadAt`. Titles, pins, archive state, model changes and other task
  metadata never touch the receipt.
- A late "mark read" from a client that read the receipt before a newer result arrived conflicts, so the
  newer unread result is not hidden. Receipts are per task and per workspace identity: a remote task with
  the same path and id is another task with its own receipt.
- The task list carries `readRevision`, so the app has the revision for every row it shows; the change
  made by a client is followed by the Host's `task_meta_changed` event in every window.

Tests: `tests/task-read-receipt.row1840.test.ts` (receipt rules on a real task index and the real task
service, persistence across restart, per-identity receipts, the app's client and its fallback) and
`tests/mcp-bridge-read-receipt.row1840.test.ts` (`orvlet read-state` and the JSON-RPC caller through the
real bridge socket, controller and relay to a window answering from the real Host service, conflict exit
code, refusals).

## 5. Jump to previous / next prompt

`jumpToPreviousPrompt` (⌥⌘↑ / Ctrl+Alt+↑) and `jumpToNextPrompt` (⌥⌘↓ / Ctrl+Alt+↓) scroll the open
task's conversation to the previous or next user prompt, relative to the prompt at the top of the
viewport, with the same scrolling as the turn navigator (`scrollToQuery`). At the first or last
prompt the command does nothing. Only the conversation of the open task (the focused split pane)
responds. The composer uses no ⌥⌘↑/↓ binding; plain ↑/↓ (prompt history) and ⌥↑/⌥↓ (paragraph
movement on macOS) are unchanged. On GNOME, Ctrl+Alt+↑/↓ switch workspaces; the bindings can be
changed in Settings → Shortcuts.

## 6. Transcript width

Settings → Appearance → **Transcript width**: **Narrow** (at most 42rem), **Medium** (default, the
previous responsive width: up to 56rem, 72rem in wide windows) or **Wide** (the full conversation
column). Stored in `appearancePreferences.transcriptWidth` with the other appearance preferences and
applied as `html[data-transcript-width]`; the conversation content and the composer dock share the
width class (`getConversationContentWidthClassName`). The centered new-task composer uses the same
responsive column and preference as an existing conversation: Medium restores the previous 56rem
and 72rem limits, Narrow retains its 42rem limit, and Wide removes the maximum. No inner composer
may impose another 42rem cap. Small panes continue to fit their available width. The greeting may
keep its own reading width. Existing preferences and unsent drafts are preserved; there is no migration.

The separate **Full width composer** and **Assistant reply size** preferences are specified in
`specs/t3-community-requests.md`; they do not change the transcript width behaviour above.

## 7. Read aloud

- A finished assistant turn's action bar has **Read aloud**. It speaks a cleaned plain-text rendering
  of the turn, using the same inline Markdown text rules as Copy, with the Web Speech API
  (`speechSynthesis`). Only voices with `localService === true` are used, so no text leaves the
  computer. The preferred voice is the system default local voice for the interface language, else
  the first local English voice.
- The button toggles **Read aloud** → **Pause** → **Resume**; its accessible name follows. One turn
  speaks at a time: starting another turn stops the first. Long text is spoken in sentence-sized
  chunks (a Chromium utterance stops after about 15 seconds otherwise).
- Read aloud keeps the source Markdown until deterministic local structure rules have run: headings
  and explicitly labeled `Warning:` / `Error:` callouts use a slower, slightly lower-pitched voice;
  list items use a faster, slightly higher-pitched voice; ordinary prose uses the default settings.
  Fenced and indented code is summarized as “Code block omitted.” and its contents are never sent to
  speech. The rules do not infer emotion or urgency from ordinary prose. The Web Speech path applies
  both rate and pitch. The Orvlet Engine path applies the same rate through its existing `speed`
  parameter; it has no pitch control. See `specs/expressive-read-aloud-row-1143.md` for the presets
  and cases.
- Speech stops when the open task changes, when the turn leaves the page, and when the window
  unloads. Without a local voice the button is disabled with "No local system voice is available".
- **Orvlet Engine voice** (desktop): Settings → Voice → **Read aloud voice** can name an installed
  Apple voice served by the Orvlet Engine (`readAloudEngineVoice`, the voice identifier from
  `GET /v1/audio/voices`; the list is loaded only when the user presses **Show engine voices**, which
  starts the engine). With it set, Read aloud asks Main (`IPlatformService.synthesizeEngineSpeech`)
  to render each chunk (up to 600 characters) as a 24 kHz WAV, plays the chunks in order with an
  `<audio>` element from `blob:` URLs, renders the next chunk while one plays, and revokes each URL
  after use. Pause and Resume pause the element. A failed render stops reading and shows the engine's
  message as a toast; it never falls back to another voice silently. Empty (default) keeps the Web
  Speech path above.
- **Neural voice** (desktop): Settings → Voice → **Voice type** → **Neural voice** makes Read aloud and
  voice mode render through the same IPC with the downloaded neural model, the chosen speaker and
  speaking style (`readAloudVoiceSource`, `readAloudNeuralVoice`, `readAloudNeuralEmotion`;
  specs/neural-voice-synthesis.md). Before the user downloads the model, reading fails with the
  engine's "not installed" message; it never switches voices.

## 8. Fork session and Open session PR

- `forkSession` (macOS menu default ⌥⌘O) forks the open task at its latest finished assistant turn
  through the same `forkAssistant` command as the turn's Fork button, then opens the fork.
- `openSessionPullRequest` (macOS menu default ⌥⌘G) opens the open task's pull request in the system
  browser: the watched PR's URL when the task has a watch, otherwise the PR of the project's current
  branch (`getPullRequest`, the Git pane's source). Without one a toast says "No pull request for this
  task".
- Both are File menu items and rebindable window commands. They have no default off Apple: Ctrl+Alt+O
  and Ctrl+Alt+G are AltGr+O / AltGr+G, which type letters (for example ó) on several keyboard
  layouts. ⌥⌘N (New Window), ⌥⌘B (side pane) and the other ⌥⌘ bindings are different keys.

## 9. Send in background

- In the new-task composer, `composerSendInBackground` (composer scope, default ⌘Enter / Ctrl+Enter)
  starts the task exactly like Send but keeps the new-task page open: the draft is cleared, the task
  appears in the sidebar, and a toast "Task started" offers **Open**.
- In an existing task the binding is not consumed: ⌘Enter keeps its current behavior (the opposite
  follow-up delivery while the task runs, otherwise send).
- Conflict with the send key: when **Send messages with** is ⌘Enter, ⌘Enter is Send everywhere and
  Send in background moves to ⇧⌘Enter / Ctrl+Shift+Enter (the send-key row writes both bindings;
  choosing Enter restores the default). When both bindings match one key press, Send wins.

## 10. Annotate page

- The Browser pane toolbar menu and the Preview pane header offer **Annotate page**. It captures the
  visible pane (the window capture `captureWindowScreenshot`, cropped to the pane's bounds in device
  pixels) and opens the composer's sketch editor (`SketchEditorDialog`) with the capture as the
  background. **Attach** adds the annotated PNG to the composer of the task the pane belongs to;
  **Cancel** discards it. Nothing is uploaded.
- The request is the window event `orvlet:annotate-image-for-chat` (`{ workspaceKey, imageUrl,
  imageName }`), handled by the focused composer of that project, like "Add to chat" from the
  whiteboard. When no composer can take it a toast says "Open a task to attach the annotation".
- Capture is available on the desktop app only; elsewhere the item is absent.

## Shortcuts summary and conflicts

| Command | macOS | Web UI in a non-Apple browser | Channel |
| --- | --- | --- | --- |
| `clearAllUnread` | ⇧Esc | Shift+Esc | window |
| `nextRecentTask` / `previousRecentTask` | ⌃Tab / ⌃⇧Tab | Ctrl+Tab / Ctrl+Shift+Tab | window |
| `jumpToPreviousPrompt` / `jumpToNextPrompt` | ⌥⌘↑ / ⌥⌘↓ | Ctrl+Alt+↑ / ↓ | window |
| `forkSession` | ⌥⌘O (menu) | none | window |
| `openSessionPullRequest` | ⌥⌘G (menu) | none | window |
| `composerSendInBackground` | ⌘Enter (⇧⌘Enter with ⌘Enter send) | Ctrl+Enter | composer |

`Tab` and `Escape` become valid binding keys; bare `Tab` and bare `Escape` are reserved (never a
global binding) so focus movement and dialog dismissal are unaffected. A unit test checks every
default against the conflict check and the other defaults.

## Verification

`packages/ui/test/taskQuickActions.test.ts` (pure parts: registry defaults and conflicts, MRU list,
switcher stepping, prompt jump target, clear-all-unread selection, transcript width class, read-aloud
chunking and voice choice, background-send key resolution, capture crop rectangle, completed
attention rank). `packages/services/test/skillSuggestions.test.ts` (requested review ignores the
threshold and records its outcome), `packages/services/test/pullRequestWatch.test.ts` (pending on
merge, claim once, report) and `packages/services/test/taskIndexCompleted.test.ts` (set, clear on
the next turn, preserved by snapshot writes).

`packages/ui/test/expressiveReadAloud.v153-row1143.test.ts`: explicit structure segmentation,
code omission, system voice rate/pitch, and ordered engine rendering with its existing speed field.

`tests/task-attention-state.test.ts`: Mark as unread and Mark as completed through the Host's task
service on a temporary task index (a stale `expectedUnreadAt` keeps a newer mark, completing clears
the unread mark, the state survives reopening the index, the workspace task-list event fires), the
renderer's Dock badge count from the same metadata (a remote task kept under two keys counted once),
Main summing the windows' counts and setting the badge on macOS only, and the waiting-approvals list
built from the real agent's sessions index while two tasks wait for a Write approval (oldest first,
"Open next" visiting both).

## Prompt outline rail (row 2553)

The conversation shows a rail along its left edge (`ConversationTurnNavigator`, two or more prompts, wide
panes only) with one entry per prompt the user sent (`origin: "realUser"`, steering prompts inside one turn
each get their own entry). Hovering an entry opens a card with the prompt text and the start of the reply;
clicking scrolls to that prompt (`onJumpToQuery`, smooth unless the user prefers reduced motion).
Executed: `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/turnNavigatorRail.row2553.test.tsx`
2/2 (item builder over real render units; rendered rail with a mouse hover showing the prompt text; click jump).
Real Electron session: `tests/fixtures/prompt-rail-real-app.row2553.mjs` (three prompts, hover preview,
click jump) passed in the fixture queue on 2026-11-02 (run `20261102151808-prompt-rail-real-app.row2553-e3f0ad`,
12 s); receipt `docs/parity-workstreams/receipts/w48-20261030/2553/`.
