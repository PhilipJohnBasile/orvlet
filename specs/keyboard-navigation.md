# Keyboard task navigation and approval shortcuts

All commands below are window-channel entries of `SHORTCUT_COMMANDS`
(`packages/shared/src/shortcutCommands.ts`): they appear in Settings → Shortcuts, can be rebound or
cleared, and go through the same conflict check (`checkShortcutBindingConflict`).

| Command | Default (macOS / other) | Behavior |
| --- | --- | --- |
| `goToTask1` … `goToTask9` | ⌘1…⌘9 / Ctrl+1…9 | Opens the Nth task row visible in the sidebar, in on-screen order (list and grouped views; collapsed sections are skipped), through the row's own click path, so unread clearing and the temporary chat confirmation apply. No-op past the end. |
| `nextAttentionTask` | ⌥⌘A and ⇧⌘A / Ctrl+Alt+A and Ctrl+Shift+A | Opens the next task that needs the user: waiting approvals (every open project, oldest first), then waiting questions, then unread tasks — the current project's unread first, then the unread tasks of every other open project, oldest first inside each group (the same set the attention palette lists, `specs/attention-switcher.md`). A project is `workspaceIdentity?.trim() \|\| workspacePath`, so a remote project on the same path counts as another project. Repeating walks the list, wrapping. With nothing waiting, a toast says so. |
| `approvePendingRequest` | ⇧⌘Y / Ctrl+Shift+Y | Answers the open task's permission panel with its one-time **Approve**. |
| `denyPendingRequest` | ⇧⌘X / Ctrl+Shift+X | Answers it with one-time **Deny**. |
| `newTemporaryTask` | ⇧⌘N / Ctrl+Shift+N | `specs/temporary-chat.md`. |
| `openCheckpoints` | ⇧⌘H / Ctrl+Shift+H | Opens the checkpoint tree of the open task (`specs/checkpoints.md`). |
| `openChangesPanel` | ⌥⌘D / Ctrl+Alt+D | Shows the Changes (git review) panel: creates or activates its side-pane tab and reveals the side pane, the same show path as the Changes button and the command center's diff entry. It never hides the panel (hiding stays `toggleSidePane`); in a read-only workspace it does nothing, like that button. |
| `openAgentManager` | ⇧⌘E / Ctrl+Shift+E | Opens the Agents page (`specs/agent-manager.md`), or focuses its list when it is shown. While it is shown, `approvePendingRequest` / `denyPendingRequest` answer its selected entry (one-time only). |
| `findNext` / `findPrevious` | none (⌘G / ⇧⌘G as macOS menu accelerators) | Next or previous match of the task's find bar; opens it when closed. Also Edit ▸ Find (`specs/native-desktop-edges.md`). Ctrl+G stays the file viewer's Go to Line off Apple. |
| `cycleTranscriptView` | ⇧⌘D / Ctrl+Shift+D | Cycles the open task's transcript view Normal → Verbose → Summary (`specs/transcript-views.md`); announced politely. With no open task a toast says so. |
| `toggleDictation` / `pushToTalkDictation` | ⇧⌘. / ⇧⌘, (Ctrl+Shift+. / Ctrl+Shift+,) | Start or stop dictation; hold to dictate (`specs/voice-input.md`). Dispatched by the dictation controller on keydown and keyup, not by `useAppKeyboard`. |
| `showKeyboardShortcuts` | ⌘/ / Ctrl+/ | Opens the searchable Keyboard Shortcuts sheet generated from this registry. Also Help ▸ Keyboard Shortcuts. |
| `splitNewSessionRight` … `closeSplitPane` | macOS menu only: ⌃⌘\, ⌃⌘-, ⌃], ⌃[, ⌃⌘W / none | View ▸ Split View (`specs/desktop-windows.md`). Move Split View Left/Right/Up/Down have no default. |
| `newWindow` | macOS menu only: ⌥⌘N / none | File ▸ New Window (`specs/desktop-windows.md`). |
| `clearAllUnread` | ⇧Esc / Shift+Esc | Marks every unread task of the open projects as read, with Undo (`specs/task-quick-actions.md`). |
| `nextRecentTask` / `previousRecentTask` | ⌃Tab / ⌃⇧Tab (Ctrl+Tab / Ctrl+Shift+Tab) | Most-recently-used task switcher (`specs/task-quick-actions.md`). |
| `jumpToPreviousPrompt` / `jumpToNextPrompt` | ⌥⌘↑ / ⌥⌘↓ (Ctrl+Alt+↑ / ↓) | Scrolls the open conversation to the previous or next user prompt. |
| `forkSession` / `openSessionPullRequest` | macOS menu only: ⌥⌘O / ⌥⌘G / none | Fork the open task at its latest turn; open its pull request (`specs/task-quick-actions.md`). |
| `cycleModelForward` / `cycleModelBackward` | ⌃. / none (Ctrl+. / none) | Switches the open task or new-task draft to the next or previous model of the cycle list (`specs/scoped-models.md`, "Model cycling"), with a toast. |

Mouse Back / Forward buttons run `navigateBack` / `navigateForward` (`specs/task-quick-actions.md`).

Back and Forward (the header buttons, shortcuts and mouse buttons) open the history's previous or
next task, including tasks with no project and tasks of other projects: a task counts as present
when the window controller's tasks index lists it, not only when the current project's task list
cache has it. Only a task that neither knows is dropped from the history. A task list's
**Show more** is a real button, reachable with Tab and operable with Enter or Space.

## Conflicts

- ⌘1–⌘9 are unused elsewhere (⌘0 is Reset Zoom). The environment action slots (⌃⌥1–9,
  `specs/project-environments.md`) require Ctrl+Alt and never match a go-to-task binding; on macOS ⌃1…
  is a different key from ⌘1.
- `Tab` and `Escape` are valid keys only with a modifier: bare `Tab` and bare `Escape` are reserved.
  ⌃Tab is not used by the composer or Radix; ⇧Esc does not dismiss dialogs (they close on a plain
  Escape).
- None of the defaults is in the reserved list (`RESERVED_BINDINGS`: clipboard, undo, select all,
  reload, devtools, F-keys, arrows, Enter) or a macOS menu reservation. A unit test checks that every
  default binding is unique and passes the conflict check.

## Approval shortcut safety

- The permission panel's digit keys (1–3) answer only a plain digit: a press with ⌘, Ctrl or Alt, or
  one a window shortcut already handled (`defaultPrevented`), is ignored (`isPlainPermissionDigitEvent`).
  Without this, ⌘1/⌘2 pressed while an option had focus both switched tasks and answered the request.

- The shell sends `{ taskId: activeTaskId, action }` as a window event
  (`packages/ui/src/lib/permissionShortcuts.ts`). Only the `PermissionDialog` of that task answers, and
  only while its options are rendered (`offsetParent !== null`) on an interactive workspace surface
  (`data-root-workspace-surface="interactive"`), and not while a response is in flight. Otherwise the
  shell shows "No approval request is open in this task".
- The option is chosen by `resolvePermissionShortcutOption`: the first *primary* option whose kind is
  one-time allow (approve) or one-time deny (deny). Full access (`PERMISSION_FULL_ACCESS_OPTION_ID`,
  behind "Other options…"), "always" rules and custom choices are never chosen; a request without such
  an option is left untouched.
- The answer uses the panel's own `respondWithOption`, so a deny still carries typed feedback exactly as
  the Deny button would.

## Screen readers

Every control is reachable and operable with the keyboard alone and exposes a role, an accessible
name and its state to assistive technology (VoiceOver on macOS). Visual-only state (a coloured dot,
a spinner, an icon) always has a text equivalent.

### Live announcements

`packages/ui/src/lib/liveAnnouncer.ts` owns two visually hidden live regions per window, created
once on first use: a polite region (`role="status"`) and an assertive region (`role="alert"`), both
`aria-atomic`. Transient events announce through `announce(message, politeness)`; components do not
add their own live regions for them. Announcements that arrive within the same short batching
window are joined into one message, and a message identical to one announced within the last
second is dropped, so a burst of frames never floods the screen reader.

| Event | Politeness | Message |
| --- | --- | --- |
| A run starts (any other phase → `running`, row 1652; `prewarming` alone is not a start) | polite | "‹task› is working" |
| A tool approval request appears in any task of the window | assertive | "Approval needed in ‹task›: ‹tool summary›" (once per interaction) |
| A plan waits for approval (the pending interaction's tool is `ExitPlanMode`, row 1652; the agent delivers plan approval as a question interaction, older agents as a permission interaction) | assertive | "Plan ready for review in ‹task›" (once per interaction, instead of the approval or question message) |
| A question from the agent waits for an answer | polite | "‹task› is waiting for your answer" (once per interaction) |
| A run finishes (`running` → `completedSuccess`) | polite | "‹task› finished" |
| A run is stopped (`running` → `completedInterrupted`) | polite | "‹task› stopped" |
| A run fails (`running` → `error`) | assertive | "‹task› failed" |
| A toast is shown | polite | The toast title and body |

The terminal CLI's screen-reader mode is
specified in `specs/tui-v508-terminal-additions.md`. The VoiceOver pass in the installed app is an
owner check: with VoiceOver on, send a prompt that needs an approval and a plan in plan mode, and
confirm "is working", "Approval needed", "Plan ready for review" and "finished" are spoken.

Streaming assistant output is never announced token by token: the transcript is not a live region,
and the single "finished" announcement replaces per-token speech. The task observer
(`packages/ui/src/lib/taskStatusAnnouncements.ts`) reads the same live sessions indexes as the
waiting-approvals indicator, so it covers every open project, and it only announces transitions it
observes: the first snapshot of an index (reconnection, window load) is recorded silently.

### Roles and states by flow

- With a pending approval inline in the active conversation, Shift+F6 moves from the composer
  to the approval. F6 returns to the composer without answering. Enter the currently tabbable
  choice on first visit and remember focus separately for each pane. A docked card participates
  when visible. Outside the conversation, agent management and modal prompts keep their own
  navigation. Ordinary Tab navigation and the guard on answer keys remain in effect.
- **Approval panel**: a `section` named by its title; the options are a `listbox` of `option`s with
  `aria-selected`, each described by its explanation; arrow keys move, Enter answers, digits 1–3
  answer a plain press (see above). The panel takes focus when it opens, and after it is answered
  focus moves to the composer of the same pane instead of the page body.
- **Plan approval** follows the same return path for both an inline plan and a docked plan.
  When a focused plan card closes, return focus to the composer in that task and pane without
  scrolling. Leave focus alone if the user has moved elsewhere, another request has appeared,
  the pane has changed tasks or the card is still present. Other questions and the Agents page
  keep their own focus behavior. The keyboard acceptance run must reach the file and plan options
  from the composer, move through choices with the arrow keys and answer once after arming.
  Verify the focused accessible option before Enter and the same composer after each decision.
- **Composer**: the text field is a multi-line `textbox` named "Message" (the placeholder is not a
  name).
- **Sidebar task list**: each row is a focusable list item (a `button` row in the Folders view) that
  opens with Enter or Space. The open task has `aria-current="page"`; running, unread, failed and selected states are exposed as
  text inside the row (visually hidden where the visual cue is a dot or spinner), and a pending
  approval or question shows its visible badge text.
- **Pages and landmarks**: every page has one level-one heading (visually hidden where the design
  shows none: the conversation title in the workspace, "Settings" in Settings) and one visible
  `main`. "Back to workspace" returns focus to the control that opened Settings, else the composer.
  The turn navigator is a `list` whose virtualized items carry `aria-posinset`/`aria-setsize`.
- **Settings navigation**: a labelled `nav` whose groups are labelled `group`s; the open page has
  `aria-current="page"`. Opening Settings with focus on the page body moves focus to the current
  section. Model provider rows mark the open provider with `aria-current`; reorderable model rows
  are named `group`s (they contain the model's own buttons); every field has a label.
- **Side pane and review**: the side pane bar is a `toolbar` holding the search, add and collapse
  buttons and a `tablist` of the open tabs (drag-to-reorder keeps the `tab` role); opening a tab from
  the picker focuses it. A tab contains no control: its close button is its sibling, out of the Tab
  order and hidden from assistive technology, and the focused tab closes with Delete
  (`aria-keyshortcuts`) or its context menu (Shift+F10). Expanding or collapsing the side pane moves
  focus to the toggle in its new place. The review scope select, diff layout (`aria-pressed` group) and file rows
  (`aria-expanded`) are named. The status capsule's name is its visible summary ("Changes +2 −0") and
  expanding or collapsing it keeps focus inside the status panel.
- **Command palette and task find**: combobox input with a listbox of options (cmdk); arrow keys
  move, Enter runs, Escape closes and restores focus.
- **Dialogs, sheets, menus and popovers** use the Radix primitives in `components/ui`: focus moves
  into the surface, is trapped in modal dialogs, and returns to the trigger on close (`DialogContent`
  records the element focused at open and returns to it when it is still in the page; the model
  discovery dialog returns to its provider's re-rendered Fetch models button after adding models). Every dialog has
  a title (visually hidden where the design has none). Nothing outside a modal is reachable while it
  is open, and nothing else traps focus.
- **Toasts**: a toast with an action or a close button stays while the pointer is over it or focus
  is inside it, so it can be reached and used before it disappears.
- **Icon-only buttons** have an `aria-label` (or visually hidden text); decorative icons are
  `aria-hidden`.
- **Repeated controls** (Reindex, Remove, Move up/down, Add in lists of collections, keys, cycle
  models or folder rules) include the item in their name ("Move rule docs/** up", "Reindex
  Handbook"), so a list of them is not a list of identical names. Errors that appear after an
  action are `role="alert"`; status lines that change on their own (indexing progress, test search
  counts) are `role="status"`.
- **Scrollable read-only blocks** (MCP inspector schemas and results, the MCP bridge snippet, the
  Engine log and recent-requests table, knowledge passages and skipped files) are named `region`s
  with `tabIndex=0` and a visible focus ring, so keyboard users can reach and scroll them. The Engine
  log is not a live `log`: it refreshes every 2 s and would talk over the user.
- **Tab lists** are named (the MCP inspector's tab list is "<server> details"), and headings inside
  a dialog continue from its title (tool names are level three under the dialog's level-two title).
- **Inline confirmations** that are not dialogs (the MCP inspector's "Run once") are a `group`
  labelled by their title and described by their text, and move focus to the confirming button when
  they appear.
- **Automations list card**: the `ask` policy's "Missed at <time>" notice is a `group` named by that
  text, with **Run now** and **Dismiss** buttons; their clicks and keys never open the card's editor.
  The card is not itself a button (it would nest the card's menu and notice buttons): the pointer
  opens the editor anywhere on the card, the keyboard through the title, which is a button.

Reduced motion and increased contrast follow `DESIGN.md` (Appearance preferences). JavaScript-driven
animation (the thinking shimmer, rolling toolbar labels, flip metrics, queued summaries, the turn
navigator) reads `usePrefersReducedMotion` (`packages/ui/src/hooks/usePrefersReducedMotion.ts`),
which honours both the system setting and Settings → Appearance → Reduce motion; the CSS rule for
the root attribute cannot stop such animation. The shimmer shows still text when motion is reduced.
A collapsed control (the header's hidden New task button) is `inert`, so it is never an invisible
Tab stop.

## Search by keystroke

Settings → Shortcuts has a keyboard button beside the text search. While it is armed the next
valid combination is captured (a bare letter is ignored, Escape leaves, Backspace clears the
captured one) and the table shows only commands with a binding on the same physical key
(`filterShortcutCommands` in `packages/ui/src/settings/useShortcutKeySearch.ts`, compared with
`isSamePhysicalBinding`), combined with the text query. The captured filter stays until cleared.

## Leader key (row 1663, desktop)

Settings → Shortcuts starts with a **Leader key** card. A leader key is one key combination that,
when pressed anywhere in the window, opens a hint list of second keys; pressing one of them runs its
command. The terminal CLI's leader key is specified in `specs/tui-v508-terminal-additions.md`.

- **Setting.** `shortcutLeader` in `setting.json`: `{ key: <binding> | null, bindings: { <char>:
  <command id> } }`. Absent or `key: null` is off; the desktop leader is off by default, so an update
  never takes a key the user already uses. `bindings` maps one lowercase letter or digit to a window
  command of `SHORTCUT_COMMANDS` (not a composer-scoped or menu-only one). Turning the leader on with
  no bindings saved uses the defaults: `s` Open Settings, `b` Toggle Sidebar, `t` Toggle Terminal,
  `f` Find in Task, `k` Keyboard Shortcuts, `a` Next Task Needing Attention, `p` Open command palette.
  Unknown commands and invalid characters in a hand-edited file are ignored.
- **Card.** Shows the leader key (or "Off"), **Set leader key** (records the next combination the
  same way a shortcut row records), **Turn off**, the list of bindings (each with **Remove** named
  for its key), an **Add** row (a one-character key field, a command list, **Add binding**) and
  **Restore default bindings**.
- **Conflicts are reported on save, never resolved silently.** A leader key without Cmd/Ctrl/Alt,
  a reserved key (`RESERVED_BINDINGS`, ⌘M on macOS), or a key on the same physical combination as
  any effective binding of any command (window, composer or menu) is refused with the reason, for
  example "⌘ B is already bound to Toggle Sidebar." or "⌘ C is reserved." (the key in its Settings display form); nothing is saved.
  A second key that is already bound is refused with "B is already bound to Toggle Sidebar.". A
  stored leader key that conflicts (a hand-edited file, or a later rebinding) is not used: the card
  says "Leader key off: ⌘ J is already bound to Toggle Terminal." and the key keeps its other meaning.
- **Overlay.** Pressing the leader key (window capture, before any other shortcut and before the
  composer) opens a "Leader" hint list (`role="dialog"`, named "Leader key ‹key›") listing each second
  key and its command. It stays until a key is chosen, Escape is pressed or the window loses focus.
  While it is open every key press goes to it: a bound key closes it and runs the command through
  the same handler as its shortcut; an unbound key shows "No command on Z." and keeps it open;
  modifier presses are ignored. Shortcut recording disables the leader. Nothing is sent or stored.

## Menus: number keys and composer menu shortcuts (row 1940, extends row 826)

- While any menu or list box is open (`role="menu"` or `role="listbox"`: Radix dropdowns, selects and
  the composer pickers), the keys **1** to **9** choose the Nth enabled, visible item of the top-most open
  menu (`lib/numberedMenuSelection.ts`, mounted once in `App.tsx`). The item takes focus and receives
  Enter, which each item type handles as its own selection, so close behavior, checked state and
  callbacks are exactly those of a click. Disabled items are skipped when counting. A digit typed into a
  field (a search box in the menu), with Cmd, Ctrl, Alt or Shift held, or while no menu is open is never
  taken.
- Three composer-scoped commands open the composer's menus (`v4/composer/composerMenuShortcuts.ts`):
  `composerOpenPermissionModeMenu` (Cmd+Shift+M, Ctrl+Shift+M off Apple), `composerOpenModelMenu`
  (Cmd+Shift+I) and `composerOpenEffortMenu` (Cmd+Shift+E). They act only while the cursor is in the
  composer input, because the same keys have global meanings (Cmd+Shift+E opens the Agents page,
  Ctrl+Shift+I is Toggle Developer Tools off Apple, Ctrl+Shift+M cycles the session mode). Each can be
  rebound or cleared in Settings, Keyboard shortcuts, like every other command, and the opened menu then
  takes the number keys above.
- Tests: `packages/ui/test/numberedMenuSelection.row1940.test.tsx` (a real Radix menu in a DOM: key 2 picks
  the second enabled item; guards; the three shortcuts resolve and a cleared binding opens nothing) and
  `packages/ui/test/shortcutDefaultUniqueness.test.ts`.

## Verification

- `packages/ui/test/shortcutKeySearch.test.ts`: the real hook on window keydown events (unarmed
  presses ignored, a bare letter ignored while armed, a Ctrl combination captured, Backspace and
  Escape) and the table filter matching the default binding, narrowed by the text query, and
  never listing internal commands.

### Numbered task navigation

The sidebar's existing rendered projection is the only ordering authority for numbered jumps;
the shortcut dispatcher keeps no second task list. A pinned task or collection membership is
resolved by that projection before rows render. A drag preview is display-only and is not an
additional numbered row. Remote task selection retains the row's workspace identity, including
when two hosts use the same filesystem path and task ID.

`scripts/verify-numbered-task-shortcuts.mjs` qualifies the existing window keyboard dispatcher,
task row components and Settings → Shortcuts controls in an isolated Electron renderer. Native
keyboard events exercise numbered selection, hidden-row skipping, out-of-range no-op, distinct
remote identities, recording conflict rejection, remapping and clearing. Settings writes use the
real setting service in a disposable home and are read again after renderer reload. The fixture
has synthetic task summaries and records the existing row selection callbacks; it does not
create agent tasks or claim full application, remote connection or packaged-build acceptance.
Permission digit isolation is checked with the production event predicate, not an approval RPC.

`packages/ui/test/leaderKey.test.ts`: leader resolution (off, defaults, ignored entries), the
save-time conflict check (no modifier, reserved, occupied by window, composer and menu bindings,
duplicate second keys) and the overlay dispatch (bound key runs the command, unbound key keeps it
open with the notice, Escape closes) on window keydown events.

`tests/composer-v508-real-app.electron.mjs` (rows 1652 and 1663): in the built app, a recorder on
the two live regions captures "‹task› is working", "‹task› finished" and, in plan mode with a
scripted `ExitPlanMode` call, "Plan ready for review in ‹task›"; Settings → Shortcuts sets a leader
key, refuses a conflicting one, adds a binding, and the leader overlay runs it, refuses an unbound
key and closes on Escape; the setting is read again after a restart.

`tests/announcements-1652-real-app.electron.mjs` (row 1652): in the built app, with the permission
mode on Ask before changes, a scripted `Write` call opens the approval panel and the assertive
region records "Approval needed in ‹task›: ‹tool summary›" exactly once while the panel waits;
Allow once runs the write and "‹task› finished" follows. In the same run plan mode with a scripted
`ExitPlanMode` call records "Plan ready for review in ‹task›" once (never as an approval), so all
four announcements ("is working", "Approval needed", "Plan ready for review", "finished") come from
one asserting run. Check both regions in Chromium's accessibility tree, including their status
or alert role, atomic behavior, politeness and announced text. Confirm keyboard focus on the named
permission control and include an assertive failure followed by a successful retry. Record build
identity on packaged runs. The spoken VoiceOver pass in the installed app remains an owner check.

On macOS, `--native-accessibility` adds an independent Accessibility observer to this run.
It requires an existing Accessibility grant and a Swift compiler. It never requests a grant or
changes system preferences. Enable accessibility support in the disposable Electron process
only. Verify that macOS receives atomic status and alert changes in order for work, approval,
completion, plan review, failure and recovery. Only known fixture phrases can enter the
report. Ignore region creation and empty notifications when counting actual changes.
This verifies delivery to the operating system. The listening check still covers speech,
timing, interruption and whether a VoiceOver user can follow the interaction.

`tests/screen-reader-announcements-real-app.electron.mjs` (row 1652): all four announcements of
the owner's VoiceOver check from one asserting run of the built app. With the permission mode on
Ask before changes, the scripted model makes two `Write` calls; each approval interaction is
announced assertively exactly once as "Approval needed in ‹task›: Change a file" (the sessions
index carries only the tool name, so the summary is the tool's action line) and stays at one while
the panel waits; Allow once writes the file, and the turn ends with "‹task› finished". In plan mode
a scripted `ExitPlanMode` call is announced once as "Plan ready for review in ‹task›", never as an
approval or a question. Chromium's accessibility tree (DevTools protocol `Accessibility` domain)
shows the assertive region as an `alert` with `live` assertive and `atomic` true holding the
message. It does not drive VoiceOver; the spoken pass stays the owner check above.

`packages/ui/test/keyboardNavigation.test.ts`: registry defaults, conflict checks, go-to-task
resolution, attention ordering and wrapping, and the approval option choice (never Full access).

`packages/ui/test/accessibility.test.ts`: axe-core rules run in a DOM against rendered key
components (toast, task status text, approval option list, side-pane tab), plus unit tests for the announcer
(batching, deduplication, politeness) and the task status observer (transitions, silent first
snapshot, once per interaction).

`packages/ui/test/wave7Accessibility.test.ts`: axe-core and role/name checks for the Automations
missed notice, the MCP inspector's tabs and schema blocks, and the task profile fields;
`packages/ui/test/knowledgeSearchCard.test.ts` runs axe on the KnowledgeSearch transcript card. The
real app run (isolated profile) runs axe-core through the DevTools protocol on Settings → Knowledge,
Voice, MCP (with the inspector open), Model library → Engine, the model provider (keys) and the
scoped-model pages.

## Transcript selection (row 2416)

The transcript can be selected from the keyboard without the mouse. **Transcript selection: turn on or off**
(`Ctrl+Alt+T`) switches the mode; a toast says so, and focus leaves a text field so the motions reach the
transcript. While on, the motion commands act on the ordinary text selection of the open task's transcript
(`packages/ui/src/lib/transcriptKeyboardSelection.ts`, the browser's `Selection.modify`), so Copy and the quote
actions work on it. With no caret in the transcript the first visible text gets one.

| Command | Default | Motion |
|---|---|---|
| `transcriptWordBack` / `transcriptWordForward` | Ctrl+Alt+← / → | one word |
| `transcriptLineUp` / `transcriptLineDown` | Ctrl+Alt+Shift+↑ / ↓ | one line |
| `transcriptLineStart` / `transcriptLineEnd` | Ctrl+Alt+Home / End | to the line's boundary |
| `transcriptPageUp` / `transcriptPageDown` | Ctrl+Alt+PageUp / PageDown | scroll a screen, keep the screen position |
| `transcriptSelectionExtend` | Ctrl+Alt+E | switch between moving the caret and extending the selection |

Every command is a window shortcut command: rebindable and listed in Settings → Shortcuts (View). A motion
pressed while the mode is off, or while a text field has focus, does nothing except a toast naming how to turn it
on. In-transcript search is the existing Find in task (`findInTask`, `findNext`, `findPrevious`). Verified by
`packages/ui/test/shortcutDefaultUniqueness.test.ts` (no default collides) and
`tests/fixtures/transcript-keyboard-selection-real-app.row2416.mjs` (real app: word, line-end and page motions select
text, then the mode turns off).

