# Native desktop edges (macOS)

Orvlet stays Electron + React, and every place where the app touches the operating system behaves
the way a first-party Mac app does: the menu bar, context menus, notifications, the Dock, the menu
bar extra, window placement, login items and drag and drop. This document specifies those edges.
The desktop app ships for macOS only (`specs/standalone-desktop.md`, "Platform support").

Ownership does not change: Main owns native windows, menus, notifications, the Dock, the menu bar
extra and login items; each window's renderer and its Local Host own task and session state. Main never
answers a request, sends a message or reads a transcript on its own. It shows what a renderer told
it and relays what the user chose back to that renderer, which acts through the task's own
workspace connection.

## 1. Edit menu

The Edit menu is built explicitly (no `editMenu` role) so that it can hold Find:

| Item | Shortcut | Implementation |
| --- | --- | --- |
| Undo, Redo | ⌘Z, ⇧⌘Z | roles `undo`, `redo` |
| Cut, Copy, Paste | ⌘X, ⌘C, ⌘V | roles |
| Paste and Match Style | ⌥⇧⌘V | role `pasteAndMatchStyle` |
| Delete, Select All | ⌘A | roles `delete`, `selectAll` |
| Find ▸ Find… | ⌘F | window command `findInTask` (moved here from View) |
| Find ▸ Find Next | ⌘G (macOS) | window command `findNext` |
| Find ▸ Find Previous | ⇧⌘G (macOS) | window command `findPrevious` |
| Spelling and Grammar ▸ Check Spelling While Typing | | checkbox bound to the app session's spell checker (`session.setSpellCheckerEnabled`; Electron's `toggleSpellChecker` role reads its state only from a window focused when the menu is built, so at startup it showed the wrong state) |
| Substitutions ▸ Show Substitutions, Smart Quotes, Smart Dashes, Text Replacement | | roles `showSubstitutions`, `toggleSmartQuotes`, `toggleSmartDashes`, `toggleTextReplacement` (macOS) |
| Speech ▸ Start Speaking, Stop Speaking | | roles `startSpeaking`, `stopSpeaking` (macOS) |

- macOS still appends AutoFill, Start Dictation and Emoji & Symbols to the menu titled "Edit".
- `findNext` / `findPrevious` are window-channel entries of `SHORTCUT_COMMANDS` without a
  default binding (in a browser on another OS, Ctrl+G is the file viewer's Go to Line). The
  menu items carry ⌘G / ⇧⌘G (`MACOS_MENU_DEFAULT_BINDINGS`) while the user has not bound the command
  and no other command uses the key; the Keyboard Shortcuts sheet shows them. Any binding set in
  Settings → Shortcuts replaces them. With the task's find bar open they move to the next or
  previous match (same as its arrow buttons); with it closed they open it, like Find….
- No item sets both a role and a click handler.
- Electron 41 exposes the standard macOS Edit roles above (`undo`, `redo`, `cut`, `copy`, `paste`,
  `pasteAndMatchStyle`, `delete`, `selectAll`, `showSubstitutions`, `toggleSmartQuotes`,
  `toggleSmartDashes`, `toggleTextReplacement`, `startSpeaking`, `stopSpeaking`); Electron has no
  built-in `transformations` role, while macOS supplies AutoFill, Start Dictation, and Emoji &
  Symbols on the menu titled "Edit" and Look Up runs through `webContents.showDefinitionForSelection()`
  in the text context menu.

## 2. Text and link context menu

`packages/desktop/src/main/desktopNativeMenuTemplates.ts` (`buildTextContextMenuTemplate`, wired by
`packages/desktop/src/main/desktopWindowChrome.ts` for main windows, task windows, and side-pane
popout windows) builds the native context menu of an Orvlet window from Chromium's `context-menu`
parameters (pure; unit tested). Custom DOM context menus (file tree, task rows, diff lines,
terminal) suppress Chromium's `context-menu` event via `preventDefault()` and remain untouched;
every native action callback guards against destroyed `webContents`. In order, each group only when
it applies, groups separated:

1. **Spelling** (a misspelled word in an editable field): up to 5 suggestions
   (`replaceMisspelling`), or a disabled "No Guesses Found"; then **Learn Spelling**
   (`session.addWordToSpellCheckerDictionary`).
2. **Look Up “…”** (macOS, non-empty selection; the selection is shortened to 24 characters with an
   ellipsis): `webContents.showDefinitionForSelection()`.
3. **Link**: **Open Link** (default browser, only for `http`, `https` and `mailto`, the same rule as
   window navigation; other schemes do not get the item) and **Copy Link**.
4. **Image**: **Copy Image** (`copyImageAt`) and **Save Image As…** (`downloadURL`, which shows the
   system save panel; nothing is saved without it).
5. **Editing**: Undo, Redo, Cut, Copy, Paste, Paste and Match Style, Delete, Select All in editable
   fields; Copy for a read-only selection.
6. **Services** (macOS, when there is a selection): the `services` role submenu. Electron gives a
   context menu the app-level Services list (it acts on the focused selection) rather than AppKit's
   selection-specific context submenu; after the menu closes Main re-installs the application menu
   so the menu bar keeps its Services submenu.

An empty menu is not shown. Development builds append Inspect Element.

## 3. Help menu

- **Keyboard Shortcuts** (⌘/, window command `showKeyboardShortcuts`, rebindable) opens a searchable
  sheet generated from `SHORTCUT_COMMANDS` and the user's effective bindings (the same labels and
  key formatting as Settings → Shortcuts; commands hidden there are hidden here). Each row shows the
  command and all of its bindings; unbound commands show "Not set". The search field filters by
  command name or key text; Escape closes. It links to Settings → Shortcuts to change bindings.
- **Troubleshooting ▸**
  - **Show Logs in Finder**: opens the app's log folder (`{appConfigDir}/logs`).
  - **Generate Diagnostic Report**: writes one text file to the export folder and reveals it. It
    contains the About snapshot (versions, OS, architecture), GPU feature status, whether hardware
    acceleration is on, display count and scale factors, process counts and memory, and the last
    200 lines of the Main log after the export redaction (`sanitizeSensitiveLogContent`) with the
    home folder shown as `~`. The redaction covers sensitive keys at any nesting depth (also in
    escaped JSON), `NAME=value` and `Header: value` pairs after the log line prefix, and well-known
    key shapes (`sk-…`, `ghp_…`, `github_pat_…`, `AIza…`, `xox…-`, `AKIA…`) wherever they appear
    (`tests/desktop-log-redaction.test.ts`). No settings values, provider data, task content or environment
    variables. It is never uploaded; the report says so in its first line.
  - **Disable GPU Acceleration…** / **Enable GPU Acceleration…** (label follows the current
    setting): a sheet explains that Orvlet restarts; Restart writes
    `desktopChromiumHardwareAccelerationEnabled` and relaunches, Cancel does nothing.
  - **Clear Cache and Restart…**: a sheet explains that only cached web data (HTTP cache, compiled
    code cache) of the app and the embedded browser is cleared, never tasks, settings, providers,
    cookies or sign-ins; Clear and Restart clears and relaunches.

### Repeated GPU process crashes

Main's GPU recovery controller listens to Electron's `child-process-gone` event from startup. Three
unexpected GPU exits in a rolling five-minute window trigger recovery. `crashed`, `abnormal-exit`,
`oom`, `launch-failed` and `integrity-failure` count; intentional kills, clean exits, memory eviction,
renderers and other child processes do not. Redelivery of the same event object is ignored. The
counter is bounded and belongs to this process only; no crash history or task data is persisted.

Recovery runs only when hardware acceleration was enabled at startup. It rechecks the existing
`desktopChromiumHardwareAccelerationEnabled` preference before saving `false` through Main's
existing settings service. This writes only that field and preserves other concurrent settings.
The existing early bootstrap applies it on the next launch; no new settings store or synchronous
file read is introduced. An already disabled preference requires no save or recovery prompt.

After a successful save, a native warning says that repeated GPU crashes were detected, that GPU
acceleration will be disabled after restart, and that running tasks stop if the user chooses
**Restart Now**. **Later** is the default and leaves the current process and tasks running. The
existing orderly application relaunch path owns shutdown. The warning points to **Help →
Troubleshooting → Enable GPU Acceleration…** to re-enable it later; that existing action also
requires restart. This is Chromium window rendering, not the local model engine's Metal backend.

Only one recovery save/prompt can be active. Later crashes cannot open duplicate sheets. A failed
initial read or save shows an error with **Retry** and **Later**, without claiming that anything changed;
only an explicit Retry repeats the operation. A later group of three crashes may try again after
Later. A successful save consumes automatic recovery for this launch, including if the user later
re-enables acceleration. GPU preference changes invalidate outstanding decisions; unrelated
settings updates do not. Before restart the saved preference is read again, and a newer explicit
choice takes precedence. Shutdown/disposal removes listeners and invalidates pending reads and
dialog results. A write already admitted to the settings service may finish during shutdown, but
cannot open another sheet or trigger a relaunch.

Verification distinguishes controller tests, injected event wiring, deliberate crashes of a
disposable Electron instance's own GPU process, and fresh-process bootstrap behavior. A controller
or fake-event test alone does not establish real GPU crash detection or packaged application
acceptance.

## 4. Actionable notifications

Approval and question notifications can be answered without opening the app, within the approval
rules of `specs/tool-approvals.md`:

- **Approval needed**: **Approve Once** and **Deny** buttons (macOS). They map to the request's
  first primary one-time allow / one-time deny option (`resolvePermissionShortcutOption`). A
  notification never offers Full access, an "always" rule or a custom option.
- **Question** (a simple input request that accepts free text, is not sensitive, is not a plan
  approval and has no structured question form) and **Task finished**: a **Reply** field. A reply
  to a question answers it (`resolveInteraction` with `freeText`); a reply to a finished task is
  sent to it as the next message (`sendText`). Other questions have no reply field.
- The renderer decides which actions a notification offers (`actions` on the payload, validated by
  `taskNotificationPayloadSchema`); Main only renders them and rejects actions that do not fit the
  status (approve/deny only on `permission_request`, reply only on `elicitation_request` and
  `completed`).
- When the user acts, Main sends `orvlet:task-notification-action` `{ actionId, taskId, requestId?,
  action: "approve" | "deny" | "reply", text? }` (runtime-validated, reply at most 4000 characters)
  to the window that raised the notification, without focusing it. The renderer finds the task's
  workspace, takes the task's conversation lease through `V4PaneConversationProvider` (the Agents
  page path, routed by `workspaceIdentity?.trim() || workspacePath` and remote session id), waits
  up to 15 s for the snapshot and re-validates:
  - the pending interaction with that `requestId` still exists and is of the right kind;
  - for approve: a one-time allow exists and `classifyHighRiskApproval` returns nothing for it
    (not a sandbox escape, not a high or critical risk request);
  - for deny: a one-time deny exists;
  - for reply: the question still accepts a plain free-text answer.
  It then sends the same command the Agents page sends and reports `{ actionId, outcome }`
  (`done`, `open`, `stale`) over `orvlet:task-notification-action-result`.
- `open` (high-risk approval, no one-time option, a question that needs the full form, a send that
  failed) and no answer within 20 s make Main focus the window and open the task exactly like a
  notification click, so the panel (and the Touch ID step when enabled) is on screen. `stale` (the
  request was answered elsewhere) does nothing.
- A notification click (and a Handoff continue, which reuses it) sends `orvlet:task-notification-click`
  with the task id. The renderer finds the task's project in the sessions indexes the window
  subscribes to (the source of the sidebar), then in the older task caches, then in the task lists
  the window controller answered (the source of the sidebar's Timeline and "No project" sections,
  whose tasks have no subscribed index while a project is active; fixed 2026-09-30), keeping a
  remote task's workspace identity and remote session id, and opens it through the workspace
  shell's normal selection path. Quick Entry's **Open in Orvlet** and the menus that open a task
  use the same path.
  - The controller lookup is by task id alone. Its entries are keyed by remote session, workspace
    identity (`workspaceIdentity?.trim() || workspacePath`) and task id, so equal ids in different
    workspaces never overwrite each other; when two workspaces hold the same id the lookup answers
    nothing rather than guess. At most 2,000 listed tasks are kept (oldest dropped first). A
    registry is looked up only while its task lists are subscribed; a disposed or replaced
    controller's registry is dropped with its entries (fixed 2026-09-30). A window
  that has not subscribed its indexes yet (a Handoff that opened a new window) waits up to 10 s for
  the index that lists the task.
- Deduplication rules, levels, sounds and Dock bounce are unchanged.
- Every notification the renderer raises is also recorded in the window's notification center
  (bell in the top bar, **Window ▸ Notifications**, ⇧⌘K; `specs/notification-center.md`).

## 5. Menu bar extra (macOS) and system tray (Linux)

- Settings → General → **Show in menu bar** (`showInMenuBar`, default off, macOS and Linux desktop).
- On Linux the same setting is labelled **Show in system tray**. The tray item (StatusNotifierItem
  or AppIndicator, which needs a desktop with tray support) uses the app icon, because template
  images are not tinted there, and has no title text; its menu is the menu bar extra's menu.
- A template image (the Orvlet mark as a monochrome glyph, drawn at 18 pt for 1× and 2×) in the menu
  bar; when tasks wait for the user, their count is shown next to it.
- Its menu: **Waiting for You (N)** (showing the total count of waiting tasks across windows),
  **Running** and **Unread** sections (each at most 5 tasks, a task appears once, in that priority; when
  more than 5 tasks wait, a trailing `+M more waiting in Orvlet…` item opens Orvlet), or a disabled
  "No active tasks"; then **New Task**, **Open Orvlet**, and **Quit Orvlet**. Choosing a waiting task
  focuses its window and opens that exact task like a notification click so the user reviews and
  approves safely in Orvlet; the tray and Dock menus never bypass or auto-approve tool permissions.
  When a local Orvlet Engine model is resident, the tray tooltip also notes `Local: <model>`.
- Between the tasks and **New Task**, the Orvlet Engine section: its status line, downloads,
  **Unload Model**, **Start/Stop Orvlet Engine**, and while it runs the memory line, **Load Model**
  and **Recent Log** submenus, then **Engine Monitor…** and **Local Models Settings…**
  (`specs/orvlet-engine.md`, "Local models page and menu bar"). The extra requests no permission.
- While Quick Entry is on, **Quick Entry…** follows **New Task**: it shows the Quick Entry panel,
  where a question is answered in the panel itself (`specs/desktop-windows.md`, section 3).
- After the engine section, **Start meeting transcript…** (or **Stop meeting transcript** while a
  capture lease is live) drives the Meetings recorder (`specs/meetings.md`, "Menu-bar switch", row
  2524). Start confirms participants' consent and the Mac-audio choice in a native dialog; the
  renderer creates the private meeting page and starts the same capture path the Meetings view uses.
  Stop flushes the transcript and leaves the Meetings view open on it. It requests no permission by
  itself and never starts a second capture.
- Turning the setting off removes the item immediately.

## 6. Dock menu (macOS)

**New Task** (followed by **Quick Entry…** while Quick Entry is enabled), then **Waiting for You (N)**
and **Recent Tasks** sections (each at most 5; a waiting task is not repeated under recent; overflow
waiting tasks include a `+M more waiting in Orvlet…` item), and—when a local model is resident on
Orvlet Engine—the engine's status line and a direct **Unload Model** action. Choosing a task focuses
its owning window and opens that exact task like a notification click (never bypassing or
auto-approving tool permissions). macOS adds the window list.

### Dock download progress bar (macOS)

When Orvlet Engine is running and one or more local model downloads are actively transferring or
verifying (`phase === "downloading" | "verifying"`) with a known `totalBytes > 0`, Main computes a
single clamped `[0, 1]` aggregate ratio (`orvletEngineDockProgress` in `desktopEngineMenu.ts`) and
projects it onto the Dock via a live main window's `win.setProgressBar(ratio)`
(`createDockProgressBarProjector` in `desktopWindowLifecycle.ts`, driven by `desktopNativeEdges.ts`).
When no determinate downloads are active (idle, queued-only, paused, completed, failed, cancelled,
unknown total size, or engine stopped/shutting down), Main clears the indicator with
`win.setProgressBar(-1)` and re-homes or clears cleanly when windows close or shut down. This never
alters unread Dock badge counts (`app.setBadgeCount`) or approval Dock bounce policies.

### Task summary (shared by 5 and 6)

Each window's renderer sends `orvlet:sync-window-task-menu-summary` `{ waiting, running, unread,
recent }` (arrays of `{ taskId, title }`, at most 10 each, titles at most 80 characters),
runtime-validated in Main. It is derived from the window's live sessions indexes and task list cache
(the same sources as the waiting-approvals indicator), sent only when it changes (debounced
250 ms). Main keeps the latest summary per window, drops it when the window closes, and merges
windows in window order. Titles are shown in menus only and never logged.

## 7. Window placement and login

- The main window restores its last position as well as its size (`desktopWindowSize.x`/`.y`). The
  saved rectangle is used only when it overlaps a connected display's work area by at least 64 × 64
  points; it is then clamped inside that display's work area. Otherwise the window is centered on
  the primary display. A window restored as maximized uses the work area of the display it was on.
- Settings → General → **Open at login** (desktop): reads and writes the OS login
  item (`app.getLoginItemSettings` / `app.setLoginItemSettings({ openAtLogin })`). The OS is the
  only source of truth; nothing is stored in the settings file. On macOS 13+ a status of "requires
  approval" is explained under the switch ("Allow Orvlet in System Settings → General → Login
  Items"). Unpackaged development builds never
  register a login item: the row is disabled and says it is available in the installed app.
- On Linux, Electron has no login item API: the packaged app writes an XDG autostart entry,
  `$XDG_CONFIG_HOME/autostart/orvlet.desktop` (or `~/.config/autostart/`), marked
  `X-Orvlet-Autostart=true`, whose `Exec` is the AppImage file when running from one, else the app
  binary (`desktopLinuxAutostart.ts`). The entry's presence is the state. Turning the setting off
  removes only an entry Orvlet wrote. Development builds never write one.

## 8. Diff viewer

- **Unified / Side by side** segmented control and **Hide whitespace changes** in the Review pane
  toolbar; both persisted per viewer in the code preview settings (`diffStyle`,
  `diffIgnoreWhitespace`) and applied to the Review pane's diffs (permission and artifact diffs keep
  the unified layout of their narrow panels).
- The inline diff of an agent's file edit in the conversation (the Edit/Write tool block) has its
  own **Unified / Split** toggle (remembered per window in local storage, unified by default). Split shows the edit's hunks side by side in a read-only
  `@codemirror/merge` view (MIT, loaded only when Split is chosen): the old text of each hunk on the
  left, the new text on the right, changed lines tinted and the changed characters inside them
  highlighted; unchanged context between hunks is collapsed. Hunks are rebuilt from the tool's patch
  (context and removed lines on the left, context and added lines on the right, one block per hunk
  separated by a "⋯ line N" gap), so no file is read. The diff is display-only; accepting or
  reverting changes stays in the Review pane.
- Hide whitespace works on Git's patch, like `git diff -w`: `filterWhitespaceOnlyChanges` turns
  pairs of removed/added lines that are equal ignoring all whitespace into context, recounts hunk
  headers and drops hunks left without changes. While it is on, the Review pane renders the file's
  patch (not the before/after file view, whose diff library only ignores leading and trailing
  whitespace). A diff with only whitespace changes says "Only whitespace changed".
- Right-clicking a diff line (or a selected line range) opens a menu: **Copy** (the selection, or
  the line's code), **Copy Path** (`path:line` or `path:start-end`), an **Open with** group with
  **New tab** and **Editor**, and **Comment…**. **Editor** is the old Open in Editor (the preferred
  editor, same as the viewer's button). **New tab** (row 1786) opens the whole file in an app tab of
  the side pane (the code viewer, `CodeViewerSource` `file`, in the diff's own workspace including a
  remote one) scrolled to the line the pointer is on, or to the first line of the selected range
  (`openWithNewTab`, `newFileLineForDiffRange`, `buildDiffLineTabSource`). The line is the file's
  current line: an added or unchanged line keeps its number; a removed line (left side) opens at the
  line that follows it in the new file, mapped from the patch; a removed line in a before/after view
  without a patch, and a deleted file, have no line to open, so New tab is disabled or absent.
  Choosing the same line again scrolls again (a fresh `lineRequestId`). New tab is offered wherever
  the Review pane can open tabs (not in a read-only task window). Comment opens a small field;
  sending posts to the open task, as a steer (`sendText`, `requestedDelivery: "guide"`), the same
  code comment block the composer uses (`buildPromptWithCodeComments`: file, lines, quoted code,
  comment). Comment is offered only when a task is open in that workspace; a failed send keeps the
  text and shows an error.
- A changed file row in the Review pane can be dragged out of the app (Finder, Mail, another
  editor): the renderer calls `startFileDrag(absolutePath)`, Main checks that the path is absolute
  and an existing regular file and calls `webContents.startDrag` with the file's system icon. Local
  workspaces only (a remote workspace's path is not a file on this Mac); deleted files cannot be
  dragged.

## Verification

- Unit: `tests/desktop-native-edges.test.ts` (menu templates: Edit, Help and Troubleshooting, Dock,
  menu bar extra; context menu builder; window placement clamp; diagnostic report redaction;
  login-item gate; notification action mapping in Main; menu bar icon rasterizer) and
  `packages/ui/test/diffLineOpenInTab.row1786.test.tsx` (line mapping, the tab source and the rendered
  menu) and `packages/ui/test/nativeEdges.test.ts` (notification action decisions, payload actions, task menu
  summary derivation, whitespace filter, diff line extraction, shortcut defaults and conflicts).
- Real app (isolated profile): application menu and Dock menu inspected through the main process;
  notification actions exercised by invoking the Notification handlers in Main against a task
  waiting for approval on a local model. What was not clicked by a person is reported as such.
- GPU recovery: `tests/gpu-crash-recovery.test.ts` covers the window/threshold, reason filtering,
  deduplication, save failure and Retry, concurrent settings, stale decisions, shutdown, copy and
  the real settings service plus early bootstrap. `node scripts/verify-gpu-crash-recovery.mjs`
  launches three isolated Electron processes: it signals only the first instance's GPU PIDs
  obtained through `app.getAppMetrics()`, requires three real crash events and a persisted fallback,
  then verifies disabled acceleration in a fresh process and enabled acceleration after an explicit
  preference update in another fresh process. It checks listener disposal and preservation of an
  unrelated setting. Dialog choices are automated; it does not qualify a human menu/sheet click,
  full task shutdown or the packaged application.

## macOS haptics and native task alert delivery

Settings → General → Desktop integration stores machine-local `hapticFeedback` (enabled
by default on macOS) and `timeSensitiveApprovalAlerts` (disabled by default). Main mirrors the
effective settings and validates IPC against the known AppKit haptic patterns. The app
requires a focused, unlocked window to play a detent. System Reduce Motion and Orvlet's Reduce
Motion preference both suppress feedback. A sent allow choice and a completed task use brief
detents independently of banner settings. Unsupported hardware and platforms can silently
leave feedback out.

Main uses an optional in-process UserNotifications bridge for signed macOS bundles.
The bridge groups alerts by task, supports an optional bounded image from the notification
payload, and sets Time Sensitive interruption for blocking tool approval alerts with a specific request when both the user preference and macOS `timeSensitiveSetting` permit it (a provisioned build with `com.apple.developer.usernotifications.time-sensitive`; unprofiled Developer ID builds omit the restricted entitlement so macOS AMFI permits launch and deliver standard alerts). Orvlet quiet hours, alert levels, deduplication,
redaction and sound policies still apply. An unavailable bridge or a submission error falls back to Electron's Notification API.
The app honors the system notification authorization decision. Either delivery path relays clicks and offered actions to the
original live window using the existing lease and stale-request checks. Notification content
and attachments are redacted when locked. No response survives a Main process restart.
