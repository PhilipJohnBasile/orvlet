# App UI refresh (October 2026 comparator refresh, batch J2)

Small desktop UI features from the v537 comparator refresh. Each section names the ledger row, the
existing owner it extends, and the tests that cover it. Nothing here adds a network request, a
telemetry event or a second copy of any state. English only.

Tests: `packages/ui/test/appUiRefresh.test.ts` (run with `pnpm exec tsx --tsconfig
packages/ui/tsconfig.json --test packages/ui/test/appUiRefresh.test.ts`).

## 1. Presentation mode (row 1903)

- Settings → Appearance → **Presentation mode** (`appearancePreferences.presentationMode`, `off` by
  default, `on`). Command palette entry and the same setting apply at once (root attribute
  `data-presentation-mode="on"`), and are stored with the other appearance preferences.
- While on, the interface hides three kinds of identity detail: **email addresses** (any
  `name@host` text and every configured mail account address), **organization names** (the agent
  provisioning organization and any organization the surface passes in) and the **home-folder path**
  (the host's home directory is shown as `~`; a path outside the home directory keeps only its last
  two segments after `…/`). `redactIdentityText` in `packages/ui/src/lib/presentationMode.ts` is the
  only redaction rule; surfaces call `usePresentationRedactor()`.
- Surfaces that know a value call the redactor directly: the workspace context path in the task
  header, mail account rows and trusted contacts in Settings, and the agent provisioning
  organization (organization names are only known to the surface that shows them).
- As a safety net, `PresentationRedactionLayer` (one per window) runs while the mode is on and hides
  email addresses and this host's home-folder path in **any displayed text** of the window
  (`startPresentationRedaction`): text nodes only; typed values (inputs, text areas, editable
  regions, the terminal and the code editor), scripts and styles are never touched. Text drawn
  later or rewritten by the interface is hidden as it appears, and turning the mode off restores
  every node's original text. Attributes (tooltips, labels) are not rewritten.
- The workspace status bar shows a **Presentation mode** item while the mode is on, even when no task
  is open, so the user can see at a glance that it is active. Clicking it turns the mode off.
- Redaction is display only. Stored values, file contents, messages sent to the model and exports
  are not changed.

## 2. Prose width cap (row 1907)

- Settings → Appearance → **Prose width** (`appearancePreferences.proseWidth`): **Full** (default,
  the previous behaviour) or **Readable** (about 72 characters). Readable limits paragraphs, lists,
  headings and block quotes of the conversation to `56ch` (about 72 characters of proportional text); tables, code blocks and images keep the
  full conversation width. The root attribute is `data-prose-width="readable"`; the rule lives in
  `appearance-preferences.css` under `.conversation-content-width`.
- It is independent of **Transcript width**, which sizes the whole column.

## 3. Default terminal location (row 1862)

- Settings → Appearance → **Terminal location** (`appearancePreferences.defaultTerminalLocation`):
  **Bottom panel** (default) or **Right panel**. `resolveTerminalOpenTarget` in
  `packages/ui/src/lib/terminalLocation.ts` is the only rule.
- The terminal shortcut (`toggleTerminal`) toggles the bottom panel when the location is bottom and
  opens a terminal tab in the right panel (the side pane) when it is right.
- Environment actions and other "open a terminal here" requests (`handleOpenTerminalAt`) open in the
  bottom panel only when the bottom panel can serve them: the request has no handoff and its
  directory is the workspace root (the bottom panel is bound to the workspace root). Every other
  request opens a right-panel tab, so no request is dropped or run in the wrong directory.

## 4. Undo and redo of the last app action (row 1833)

- `packages/ui/src/sidebar-tasks/appActionHistory.ts` keeps a bounded (50 entries), per-window,
  not persisted history of app-level actions that already offer Undo toasts (archive, pin and unpin,
  move to or out of a collection, delete collection). `showSidebarUndoToast` records each action with
  its inverse and its forward action.
- **Cmd+Z / Ctrl+Z** (`undoAppAction`) undoes the newest entry; **Cmd+Shift+Z / Ctrl+Shift+Z**
  (`redoAppAction`) redoes the newest undone entry. A new action clears the redo list.
- The shortcuts never act while focus is in a text field, the composer, a terminal or a code editor
  (`skipInEditable`), so text edits and file edits keep their own undo. Nothing in the history
  touches file contents.
- With nothing to undo or redo the shortcut shows "Nothing to undo" / "Nothing to redo". A failed
  inverse shows "Could not undo" and keeps the entry's position.

## 5. Per-task color tag (row 1899)

- A task can be given one of the existing group colors from the task menu (**Color tag**) or with
  `/color <name>` in the composer (`/color` with no name or `/color none` clears it). The tag is a
  presentation preference in local storage (`orvlet-sidebar-task-decorations`, key `taskColors`),
  keyed by task entity key like task icons.
- A colored task shows a dot next to its name in the sidebar row and tints the composer bar's top
  edge while the task is open. `resolveTaskColorTint` in `taskDecorations.ts` maps a color to its
  CSS variable.

## 6. Bookmarks (row 1803)

Extends session chapters (`specs/session-chapters.md`, row 35): a bookmark is a message pinned as a
chapter, stored by the owning Host with the task, keyed by the project identity
(`workspaceIdentity?.trim() || workspacePath`), the task id and the row key.

- Every finished assistant response has **Bookmark response** (the pin action; it toggles to
  **Remove bookmark**) in its action bar. The bookmark title is the response's first line.
- The chapter rail's panel has two views, **All chapters** and **Bookmarks**. Bookmarks lists only
  the pinned responses (and pinned prompts), in conversation order, each with its first line;
  selecting one scrolls the transcript to that message, loading earlier history first when needed.
  With no bookmarks the view says so.
- `listBookmarks(chapters)` in `packages/ui/src/v4/sessionChapters.ts` is the only filter.

## 7. Interactive feature lessons (row 1849)

- `packages/ui/src/lib/featureLessons.ts` defines the lessons (plan mode, rewind and checkpoints,
  skills, hooks, background tasks): each has a title, a goal and at least three steps, each with an
  instruction and an animated demo (a looping CSS demo with a caption). Finished lesson ids are kept
  in local storage (`orvlet-feature-lessons`); unknown ids and unreadable storage are ignored.
- **Feature lessons…** in the command palette opens the lessons dialog (`FeatureLessonsDialog`): the
  list with a Done mark per finished lesson, a stepper for the chosen lesson, and **Mark lesson
  finished**. The demos stop animating under Reduce motion.

## 8. Purge one project's stored state (row 1859)

Not built in this batch. Deleting every task, transcript, task file, file-history entry and project
config entry of one project needs a Host-side inventory of all those stores (`specs/task-history-deletion.md`
covers only task history) and is reported as a gap in the batch receipt.

## 9. Notes with approval and plan decisions (row 1868)

Extends editable approval scope (row 746) and plan approval (`specs/plan-approval.md`).

- The permission panel's text line is a **note with your decision**. Typed text is sent with
  Allow (once or always) as `approvalNote`, and with Deny as the refusal reason, as before.
  `resolvePermissionDecisionNote` is the only rule; a workflow Refine line is never a note.
- The broker (`attachApprovalNote`) copies the note to the allow decision only: not for a reviewer's
  approval, not for a Full access grant, not for a refusal. The core shows it to the model with the
  tool result as additional context ("The user approved this tool call and added a note: …"),
  bounded to 500 characters.
- Plan approval has a **note with your decision** field above the plan panel (content key
  `planNote`). With Approve, the broker adds `approvalNote` to the ExitPlanMode input and the model
  is told "The user approved with this note: …". With Revise, the note is the revision request. A
  model can never set `approvalNote` itself (it is removed from model-supplied input).

## 10. Per-option previews for agent questions (row 1798)

Extends AskUserQuestion (row 707); the tool schema, the protocol and the answer record already
carried `preview`.

- The question panel shows the highlighted option's `preview` (a mockup or code snippet) in a
  monospace box under the options, and the selected option's preview when none is highlighted.
  Previews apply to single-select questions only; long previews are cut at 8,000 characters.
- After the answer, the transcript keeps the question row listing each question and the chosen
  options (`AskQuestionToolCallBlock`).

## 11. Team onboarding guide (row 1853)

Extends Share my setup (row 1654, `specs/share-my-setup.md`).

- Settings → Share my setup → **Team onboarding guide**: **Write guide** asks the Host
  (`ISetupShareService.buildOnboardingGuide`) for a Markdown ramp-up guide built from the project's
  own setup: conventions (bullet lines and opening sentences of `AGENTS.md`), the commands and tools
  used most (the local insights analysis of the project's saved tasks, aggregates only), skills,
  saved workflows, MCP server names, hook events and permission-rule counts. It is deterministic
  (no model), local, and every text passes the shared secret redaction.
- The guide is shown in an editable box with what it was written from and how many secret-like
  values were removed. **Save as Markdown…** asks for a folder and writes
  `onboarding-<project>.md` through `writeOnboardingGuide`, which re-applies redaction, adds `.md`,
  refuses relative paths and never overwrites an existing file. Nothing is written before that.
- Remote projects are not offered (their history lives on their host), as for Insights.

## 12. Notification sound per event (row 1843)

Extends the notification sound of row 1018 (`specs/tool-approvals.md`, "Notifications").

- Settings → General → Notifications: each of the four events (Task finished, Approval needed,
  Question, Error) has a **sound choice** next to its level and sound switch: **Default sound**,
  **Classic sound**, **No sound**, a **System sound** (macOS: the files of `/System/Library/Sounds`)
  or an **Imported sound**, and **Import an audio file…** to add one. A **Play** button previews the
  choice. The choices are stored as `notificationPreferences.soundChoices`; a value that is not valid
  reads as Default and never resets the other settings.
- A choice is `default`, `classic`, `none`, `system:<Name>` or `file:<id>.<ext>`
  (`@orvlet/shared/notification-sounds`). **None** silences the event's sound but still shows its
  notification (`resolveAttentionDelivery` returns `sound: false`).
- Main plays the choice when the notification is shown (`playNotificationSound`): Default and
  Classic are sent to the window (`PlatformChannels.TaskNotificationSound` with the sound name; the
  preload relays `{ channel, sound }`; anything but `classic` plays Default). A system sound or an
  imported file plays with macOS's `afplay` (`/usr/bin/afplay <file>`, stopped after 15 seconds);
  when it cannot (another platform, a file that is gone) the window plays Default instead.
- Imported files: `PlatformChannels.NotificationSoundOp` (`list`, `import`, `remove`, `preview`,
  validated by `notificationSoundRequestSchema`). **Import** takes the path the user picked with the
  file picker and copies a regular, non-empty audio file (wav, mp3, m4a, aiff, aif, caf, aac, at most
  5 MB, no link or folder) into `<app data>/notification-sounds/<generated id>.<ext>`, remembers the
  original name in `index.json`, and keeps at most 10. A choice never carries a path: it names a
  system sound or a generated id, each resolved inside its own folder. The original file is never
  changed; **Remove** deletes only the copy.
- Classic is a bundled, original two-note chime (`classic-chime.wav`, synthesized for Orvlet).
- The web build offers Default, Classic and None only (no desktop sound operations).

## Verification

- `packages/ui/test/appUiRefresh.test.ts`: preferences, redaction, terminal location rule, action
  history, task color command and storage, Bookmarks filter, lessons progress, option preview rule,
  decision notes.
- `packages/ui/test/appUiRefreshRender.test.tsx`: the real chapter rail Bookmarks view, option
  previews in the question panel, the permission note, the plan note.
- `packages/ui/test/appUiRefreshDialog.test.tsx`: the real lessons dialog and onboarding panel.
- `apps/orvlet-cli/packages/core/test/approval-note-app-ui-refresh.test.ts` (the real tool
  executor with a note, the plan output) and
  `apps/orvlet-cli/packages/bootstrap/test/approval-note-app-ui-refresh.test.ts` (broker rules).
- `packages/services/test/onboardingGuide.appUiRefresh.test.ts`.
- `packages/ui/test/notificationSounds.appUiRefresh.test.tsx` (choice rules, patch schema, players,
  the Settings picker), `tests/notification-sounds-catalog.test.ts` (system sounds, import,
  resolution, native playback, request handler) and `tests/notification-sound-trigger.test.ts` (Main
  sends the chosen sound, None is silent, native playback with fallback, the preload relay).
