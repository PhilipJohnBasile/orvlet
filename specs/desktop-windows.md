# Split View, task windows, Quick Entry and Handoff

Desktop-only window features. Ownership does not change (`specs/standalone-desktop.md`): Main owns
native windows, global shortcuts and the user activity; each main window's Local Host owns its
workspaces, tasks and runs. No feature here creates a second owner of task state: a task window
attaches to the Local Host that already owns the task, and Quick Entry hands its text to a main
window's renderer, which starts the task through its own workspace connection.

## 1. View ▸ Split View

The existing split workbench (`packages/ui/src/v4/paneLayoutStore.ts` for draft splits,
`workbenchGroupStore.ts` for session groups; at most 4 panes) gets a native submenu. Every item is a
window-channel entry of `SHORTCUT_COMMANDS` (rebindable in Settings → Shortcuts, listed in the
Keyboard Shortcuts sheet) and runs in the renderer of the focused main window.

Window-level menu commands (these, Command Palette, Settings and the other window-channel items)
go to the focused window when it is a main window (one that owns a Local Host), else to the main
window focused most recently, else to the first main window. The Resource Manager, About and
other auxiliary windows never receive them, whatever their creation order
(`desktopMainWindowFocus.ts`).

| Item                                     | Command                             | macOS menu default | Behavior                                                                                                                                                                           |
| ---------------------------------------- | ----------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New Session on the Right                 | `splitNewSessionRight`              | ⌃⌘\                | Opens an empty draft pane to the right of the focused pane, in the focused pane's workspace; the first message creates the task there.                                             |
| New Session Below                        | `splitNewSessionBelow`              | ⌃⌘-                | Same, below.                                                                                                                                                                       |
| Focus Next Split View                    | `focusNextSplitPane`                | ⌃]                 | Focuses the next pane in layout order (wrapping) and syncs the sidebar selection like a click on the pane.                                                                         |
| Focus Previous Split View                | `focusPreviousSplitPane`            | ⌃[                 | Previous pane.                                                                                                                                                                     |
| Move Split View Left / Right / Up / Down | `moveSplitPane{Left,Right,Up,Down}` | none               | Swaps the focused pane with its nearest neighbor on that side (the neighbor whose rectangle touches that edge and overlaps it most). Tasks, drafts and split ratios are unchanged. |
| Maximize / Restore Split View            | `toggleSplitPaneMaximized`          | none               | Maximizes the focused pane to fill the workbench (the other panes stay open and keep running, hidden), or restores the split layout when a pane is maximized.                     |
| Close Split View                         | `closeSplitPane`                    | ⌃⌘W                | Closes the focused pane (the task keeps running). When the main (leftmost-first) pane is focused and exactly one other pane holds a task, that task stays open alone.              |

- Defaults: these combinations are not expressible with the cross-platform `CmdOrCtrl` format on
  Windows and Linux without colliding with Zoom Out (Ctrl+-), Close (Ctrl+W) and Back/Forward
  (Ctrl+[ / Ctrl+]), so they are macOS menu accelerators (`MACOS_MENU_DEFAULT_BINDINGS`), applied
  while the user has not bound the command and no other command uses the key. Windows and Linux
  have no default; any binding set in Settings → Shortcuts applies everywhere.
- Enabled state: the renderer of each main window reports
  `{ canSplit, canFocusOther, canClose, canMoveLeft, canMoveRight, canMoveUp, canMoveDown, canToggleMaximized }` over
  `orvlet:sync-split-view-menu-state` (runtime-validated, sent only on change). Main keeps it per
  window and applies it to the submenu items of the focused window; a window that has not reported,
  shows Settings or another full-page view, or is a task window has every item disabled. A command
  that arrives while it is not applicable (a custom binding) does nothing.
- Maximized pane: a transient view state of the workbench host (not persisted, not part of the
  split tree): while a pane is maximized it alone is laid out full-size and the dividers are
  hidden; the other panes stay mounted and keep running, rendered hidden and inert, so no draft,
  scroll position or session is lost. Split ratios, bindings and focus are untouched. Maximized
  ends when the command runs again, when another pane is focused (Focus Next/Previous, a click, a
  sidebar selection), when the pane closes, or when the layout's panes change (split, group
  switch); with a single pane there is nothing to maximize and the item is disabled. The Chat
  layout menu carries the same verb (**Maximize pane** / **Restore panes**).
- New Session in a session group: the group gets a draft pane that exists only in that window's
  memory until its first message, when it becomes a regular group pane at the same position. Closing
  it, switching groups or reloading discards the empty draft.
- Split View is not offered in task windows (section 2) or on the web.

### Visible pane controls

Each editable main-window conversation pane exposes **Split right** (two columns)
and **Split down** (two rows). These buttons use the same bounded workbench owner
and actions as View → Split View, including session groups and their one pending
draft. The clicked pane is the split anchor even if another pane previously had
keyboard focus. No message or model request is sent when a split is created.
The controls disappear when creation is unavailable, including read-only and task
windows, hidden workspaces and the four-pane limit. A small in-flow control row
keeps pointer targets out of titlebar drag regions and away from conversation text.
Close pane retains the existing behavior: it removes that view, not the running task.
Editor and tool tab splits use their separate existing projection owner described
in `side-pane-layout.md`; no session tree or file draft is copied between owners.

### Moving panes by drag

With more than one pane, each conversation pane's header shows a dedicated grip
("Drag to move pane"). Dragging it onto another pane swaps the two leaves in the split
tree — including across a row/column boundary — through the same `swapPaneLeaves`
transition as Move Split View Left/Right/Up/Down, so bindings, drafts, split ratios,
mounted content (stable pane ids) and the four-pane bound are unchanged, and focus
follows the moved pane. The whole target pane shows the swap preview while it is a
valid drop; the pane being dragged shows no preview and dropping it on itself does
nothing. Dragging starts only from the grip, never from the conversation surface, so
text selection and scrolling are unaffected. Two drag transports feed the one swap
transition: HTML5 drag (`application/x-orvlet-pane`) and a pointer drag
(`workbenchPanePointerDrag.ts`: grip `pointerdown`, a small movement threshold,
window `pointermove`/`pointerup` hit-testing whole pane rectangles), so a real
mouse, pen or touch drag works where synthesized HTML5 drag events cannot be
produced. The keyboard equivalent remains the Move Split View commands above. A
successful swap (drag or keyboard) announces the moved pane's new position ("Pane
moved. Position N of M.") through the shared polite live region (`liveAnnouncer`);
a self-drop or other no-op announces nothing. A drag carries only the source pane
id; it creates no session, pane or model request, and the resulting tree persists
through the same pane-layout sanitization and task-window rules as every other
split change, so a renderer reload/rerun of the persisted snapshot restores the
swapped leaf order. A full quit/relaunch is a cold start, which by design enters
the primary draft instead of restoring renderer-local pane state
(`paneLayoutStore.ts`); the persisted snapshot (leaf order, ratios and any
`span: "full"` below) remains the carrier that a reload/rerun restores.

### Split-down width

Choosing Split down offers two widths for the new bottom pane: **split only this
pane** (the new leaf shares the anchor's column inside the conversation area) and
**span the full workspace width** (the bottom leaf stretches across the conversation
column and the docked side pane). The visible choices are the Chat layout menu items
"Split down" / "Split down (full width)" and, where pane header controls are shown,
"Split down" / "Split down full width"; an already-open bottom pane switches width
from the same menu ("Bottom pane: full width" / "Bottom pane: this pane only") or
its header toggle. The span belongs in the `PaneLayoutSnapshot`/persisted schema
only (`span: "full"` on a column split node, `paneLayoutPersistence.ts`, sanitized
with the tree, old v2 records defaulting to pane-local; task windows still never
write it), never in the side-pane group tree and never in a parallel layout store.
The pane-layout/group root in the window's own store remains the single owner.

Projection (one owner, pure geometry in `paneFullWidthProjection.ts`): the outermost
column split carrying `span: "full"` divides the workspace body at its boundary.
Its bottom (`second`) subtree is projected across the full body width below the
boundary; every other conversation leaf is projected into the conversation column
above the boundary (stored ratios are unchanged; a leaf that stored geometry would
extend below the boundary is truncated at it in projection only), and the docked
side pane occupies its dock-side strip above the boundary. With the side pane
closed the two widths coincide in body geometry. `projectBodyRects` returns
disjoint body-coordinate rectangles for every leaf and the side pane for dock
left, dock right and closed, at any side-pane width fraction, and is the geometry
contract the shell renders.

Rendering: the shell always renders one stable structure — a top region holding
`WorkspaceBodyPanelGroup` (conversation column + side pane, never reparented, so
the Browser guest is not disconnected) above a full-width bottom host
(`data-v4-full-width-bottom-host`, zero height while inactive). The workbench
reports the projected boundary to the shell, renders top leaves inline with
renormalized rects, and renders bottom leaves through a portal into the bottom
host under their stable pane ids; bindings, focus and other split ratios are
unchanged by a width toggle, and composer draft text stays in its existing
draft-scope store. In full-width mode leaf/divider rects are numeric projections
(divider drags still commit on release through the same ratio owner; the live
CSS-variable preview applies in pane-local mode). Each window projects its own
store root against its own side-pane state, so a second window's geometry is
disjoint from the first; nothing is shared beyond the existing persisted snapshot
rules. Verification: `packages/ui/test/paneLayoutSpan.planned.test.ts` (persistence
round-trip/legacy default), `packages/ui/test/paneFullWidthProjection.test.ts`
(span transitions, disjoint body geometry for both docks/closed/narrow, toggle
and relaunch restore) and the split-controls component tests (choice routing).

Verification: `packages/ui/test/conversationSplitControls.test.tsx` mounts the
visible controls and checks exact callback routing, unavailable actions and close;
the existing split tree/command tests cover bounds, geometry and session ownership.
Real app acceptance must exercise both axes and preserve a neighboring draft.

### Split draft ownership and compact layout

The main unsent composer keeps its existing workspace `__draft__` persistence
scope. An unsent secondary pane has its own pane-local, in-memory composer draft:
it starts with empty content and never reads, writes or clears the main draft.
Creating another split preserves every existing editor and unsent draft. Closing
an unsent secondary pane discards only that pane's temporary draft. The first
accepted task creation promotes that pane's own draft to the real session scope;
existing real-session drafts and remote workspace identities retain their current
storage and routing. No legacy draft is migrated or cleared by opening a split.
Only the primary draft announces workspace draft-side-pane adoption when it
becomes a task. A secondary draft's acceptance preserves the primary draft's
Browser/file tabs, side-region split ownership, and workspace draft agent,
permission-profile and external-agent choices. The existing primary acceptance
resets those choices; secondary acceptance does not reset the workspace owner.

Any split leaf, whether narrower or shorter than the full workbench, uses a compact
empty-state layout. The decorative welcome is omitted in that layout so the input,
model/error notice and complete toolbar have the available pane height. Unsplit
drafts retain the welcome presentation when it fits. Empty drafts observe their
own viewport and composer size: late notices, wrapped toolbar rows and pane resizing
keep the complete composer in view while following. Content that exceeds even the
compact pane remains scrollable; a user's deliberate upward scroll is respected.

Verification: the actual draft-control hook is mounted for simultaneous primary
and secondary panes to check initial content, independent updates, promotion and
real-session restoration. Real app acceptance must verify independent visible
drafts and a reachable complete composer in both upper and lower stacked panes,
including narrow full-height panes at a 1200 × 800 CSS-pixel window.

## 2. Task windows and File ▸ New Window

### Open in New Window

- **Open in New Window** is in a task row's context menu and in the task header's menu (desktop,
  local tasks only; a remote task has no item, because its scoped connection belongs to the window
  that opened the remote workspace).
- The renderer sends `orvlet:open-task-window` `{ taskId, workspacePath, title? }`
  (runtime-validated; title at most 200 characters, used only as the window title). Main resolves
  the owner: the sender's main window, or the owner of the sender when the sender is itself a task
  window. A task window for the same owner, workspace and task is focused instead of opening a
  second one.
- A task window is a `BrowserWindow` with the same security settings as a main window, offset from
  its owner and 960 × 760 points (clamped to the display). It has **no Local Host of its own**: on
  every renderer load Main sends it the owner Host's ready database-startup state and a new service
  port attached to the owner's Host (`attach-service-port`, `clientMode: "desktop-continuous"`,
  local scope, `accessMode: "read-only"`). The Host keeps the mode on that attachment and rejects
  task commands, approval responses, task mutations, workspace file writes, Git changes, terminal
  creation/control and environment actions before their service implementation runs. Read queries
  and live event subscriptions remain available. The renderer disables task controls and shows a
  **Read-only** badge; Host RPC admission is authoritative. Runs, approvals, queues and history
  therefore stay in the one Host that owns the task, and both windows receive the same live events;
  nothing is mirrored or merged. See [read-only task-window lease](task-window-read-only-leases-v153-row-1181.md)
  for the policy, lifecycle and acceptance contract.
- Its renderer loads the normal app shell with `windowRole=task`, `restoreSession=false`, the
  task's workspace and task id: the task is open, the sidebar starts hidden (⌘B shows it), session
  groups and Split View are off, and it never persists or restores window tabs itself. It does not report
  renderer readiness (so opened folders and links go to main windows), unread counts, window tabs,
  temporary chat counts, the task menu summary, split view menu state or task notifications; the
  owner window already reports them for the same Host.
- The task renderer reports only task-view readiness, over `orvlet:task-window-view-ready`, after
  preload installs its validated view-request listener. This signal never reports generic renderer
  readiness or admits folder/deep-link delivery. Main accepts it only from the exact web contents of
  a live registered task window whose owner remains a live main window with the same current Local
  Host and exact local workspace membership. It then delivers the retained pending view request.
  A request arriving before the listener stays queued; registering again redelivers an unacknowledged
  request, while an acknowledged request is not repeated. Reload clears view readiness until the new
  listener registers. Main handles this signal synchronously after validating its current sender and
  owner, so readiness cannot remain queued across a later reload. Stale, retired and unregistered
  senders cannot make another window ready.
- Closing a task window only detaches its service port (`detach-service-port`); the task, its runs
  and its draft stay in the owner Host and its main window. Closing or reloading the owner window's
  Host closes its task windows. Task windows are not main windows for quit confirmation, the Dock's
  window reveal, deep links or folder delivery.
- **Web workbench status-first document title**: in non-desktop web workbench sessions (`!isDesktop &&
  !isTaskWindow()`), `useStatusFirstWindowTitle` updates `document.title` with live task status
  (`Running`, `Approval needed`, `Input needed`, `Failed`, `Stopped`) and active task title without
  ever overriding Main's explicit detached desktop task window titles.

### Local document proxy (`setRepresentedFilename`, macOS)

Each main desktop window binds macOS's native window document proxy (`BrowserWindow.setRepresentedFilename`)
to the focused local file (while editing or previewing a local file in the side pane) or, when no local file
is focused, to the active local project root:

- **Single owner and IPC boundary**: Main owns `win.setRepresentedFilename(...)` over
  `PlatformChannels.SetWindowRepresentedFilename` (`orvlet:set-window-represented-filename`), strictly
  sender-gated to the sender main window (`isHostOwningWebContents` and `senderWindow.webContents === event.sender`).
  Task windows, Quick Entry panels, and auxiliary windows are ignored. On non-`darwin` platforms the handler is
  a no-op.
- **Async validation and race protection**: For a non-`null` path on `darwin`, Main rejects empty strings,
  non-absolute paths, paths with NUL bytes, and oversized paths, then asynchronously checks existence and
  canonical path with `fs.promises.stat` and `fs.promises.realpath` (zero synchronous I/O; only regular files
  and directories are accepted). Valid paths call `win.setRepresentedFilename(resolvedPath)`; `null`, invalid,
  or missing paths call `win.setRepresentedFilename("")`. A per-window generation counter drops stale async
  validations so a slow earlier check cannot overwrite a newer selection or clear. Main-frame navigation/reload
  also clears the proxy.
- **Renderer sync (`useRootPlatformEffects`)**: `useRootPlatformEffects` derives the target path from the
  active tab, temporary-chat state, and focused local side-pane file, calling `platform.setRepresentedFilename?.(...)`
  only on changes and clearing with `null` whenever the active context is remote (SSH/remote workspace identity
  or remote session), temporary (temporary draft or temporary chat), Settings, unavailable, or closed. The
  existing status-first window title is never modified.
- **Real-macOS verification boundary**: Because Orvlet's macOS windows use `titleBarStyle: "hidden"`,
  accessibility and interactive proxy-icon / titlebar path-menu behavior (Command-clicking or dragging the proxy)
  must be verified on real macOS with a live packaged window; pure-CPU unit tests verify validation, sender
  gating, stale-request ordering, and renderer sync decisions only.

### Restore task windows after relaunch

Main persists the descriptors of open local task windows in `desktopTaskWindows` in the existing
application settings: exact workspace path, task ID, untrusted display title and validated normal
bounds/maximized state. It stores no transcript, draft, run state, Host PID, native window ID or
remote session ID. The existing settings service remains the persistence owner; Main owns only
native-window presentation. Missing or malformed stored descriptors are ignored individually
without resetting other settings. The bounded list contains at most 64 distinct local task targets.

Restoration uses the first currently ready main window that has restored the descriptor's exact
local workspace. The existing complete local-workspace snapshot and that Host's loaded Controller
source must both match; a disk path or task metadata lookup alone is insufficient. A validated,
read-only Main → Host request verifies the existing task's ID and canonical workspace key
(`workspaceIdentity?.trim() || workspacePath`) through the current task service. No request opens a
folder, registers a Controller source, starts a model, resumes a turn or reconnects a machine.
The request and reply are tied to the current Host process and a unique nonce, with a bounded wait;
the owner window, admitted workspace and Host are checked again after awaiting the reply.
Readiness arriving from other eligible windows during a lookup is retained in arrival order; one
unavailable owner cannot discard another ready owner's opportunity, and only one view is restored.

Only then does Main use the existing task-window path and service-port attachment to open the
pop-out. The saved placement is clamped to a connected display. Duplicate descriptors for the same
local workspace/task restore one view; previous main-window ownership is not reconstructed, and
the restored pop-out attaches to the current validated owner. Restoring a window never creates,
forks or resumes a task; the existing view keeps its ordinary read-state behavior. A deleted task
is removed from the restore list. An unavailable or not-yet-loaded
workspace remains pending until a genuine workspace/source readiness event; there are no polling
retries or implicit connections. Remote pop-outs remain unavailable, matching the current Open in
New Window capability; remote descriptors are rejected rather than treated as local paths.

Open, move, resize and explicit close update the desired window descriptors through serialized
settings writes. An explicit pop-out close removes that target after its last live view closes.
An unexpected Host exit closes its native pop-outs but retains their descriptors, eligible again
only after a genuine new Host/source readiness event or app relaunch. Intentionally closing the
owner window removes those views, including when Host teardown happens before its closed event.
On approved application quit, Main freezes the descriptors before shutting down Hosts and joins
their serialized write to the existing shutdown barrier; child-window close events cannot erase
them, and the process waits for that write before exit. Cancelling quit does not freeze or
change the open windows. A subsequent launch restores only validated descriptors; loading the
settings file alone is not a successful restoration. Window titles remain plain display text.

Acceptance requires two actual Electron application processes using the same isolated profile:
open a real task in a pop-out, quit, relaunch, and observe the same existing task in a restored
pop-out attached to one current Host. Closing it and restarting must keep it closed. Tests also
cover malformed descriptors, display bounds, duplicate targets, same filesystem path with remote
identity, workspace not admitted, deleted task, Host replacement during lookup, late/foreign
replies and quit-write ordering. No actual remote pop-out support is claimed.

### Always on top (ledger row 1673)

A popped-out task window can float above other apps' windows (an editor or a browser) while the
user works in them.

- **Window ▸ Always on Top** is a checkbox item, enabled only while a task window is focused and
  checked when that window floats. Its default accelerator is ⌥⌘T (`CmdOrCtrl+Alt+T`; no other
  menu item or default window shortcut uses it), overridable through `shortcutBindings` under
  `toggleTaskWindowAlwaysOnTop`. The menu runs the `toggleTaskWindowAlwaysOnTop` desktop command
  for the window it was chosen from; Main ignores it for main windows and auxiliary windows.
- Main applies `setAlwaysOnTop(true, "floating")` (and `setAlwaysOnTop(false)` to clear it). The
  floating level stays above normal windows of other apps without covering menus, the Dock or
  full-screen spaces. Toggling never shows, raises or focuses the window and never activates the
  app, so the app the user is typing in keeps keyboard focus.
- The state is per window. Main keeps it on the task-window record and writes it to that window's
  restore descriptor as `alwaysOnTop: true` (absent means off) through the same serialized
  settings writes; the descriptor schema stays strict and an unknown value is dropped with the
  descriptor's other invalid fields. A restored pop-out applies it before it is first shown. Main
  windows never float, and nothing about the task, its Host or its runs changes.
- Tests: `tests/task-window-always-on-top.row1673.test.ts` (descriptor round trip, strict patch,
  apply/clear on a window double that records focus calls, menu state). Real-app acceptance: a
  pop-out set to Always on top stays above another app's focused window, keeps the setting after a
  quit and relaunch restore, and the other app keeps focus when it is toggled.
  `tests/fixtures/always-on-top-other-app.row1673.mjs` checks the "another app" part with a
  disposable AppKit fixture app (`tests/fixtures/focus-competitor.row1673.swift`) that activates
  itself over the pop-out: the window server's front-to-back list (numbers, pids, layers only; no
  window names, so no Screen Recording grant) must show the pop-out in front on the floating layer
  while the fixture stays frontmost and key, and, as a control, behind it with the toggle off.

### New Window

- **File ▸ New Window** (`newWindow`, a menu-channel entry; macOS menu default ⌥⌘N, no default
  elsewhere because ⇧⌘N is New Temporary Chat) opens another main window with its own Local Host,
  exactly like the first window but without restoring the saved tabs (`restoreSession=false`).
  It takes the size of the main window it was opened from and opens 28 points down and right of
  it (restarting at the display work area's top-left corner when that step would leave the work
  area), never exactly on top of it; without a normal-sized source window it uses the saved size
  and position.
  The same local project in two windows uses one agent runtime (row 3366; see "The same local
  project in two windows" below). Remote projects already share their server's runtime. A folder explicitly chosen
  inside a window (Open folder / Open Workspace) opens in that window even when another main
  window already has it, so the same workspace can be open in both windows; a folder delivered
  from outside (Finder, a deep link, a second instance) still focuses the main window that
  already has it instead of opening it twice.
- **Restore New Windows** after relaunch. Every New Window gets a window key (a random UUID) that
  Main passes in its page URL (`mainWindowKey`); the renderer keys the window's side pane layout by
  it (`specs/side-pane-layout.md`). Main persists the open New Windows in the application settings
  as `desktopMainWindows`: `[{ windowKey, bounds: { x, y, width, height }, maximized }]`, at most 16
  (validated at runtime; a malformed entry is dropped without resetting other settings). It stores
  no workspace, tabs, Host PID or native window id. Writes are serialized through the settings
  service: on open, after a move or resize (debounced 500 ms) and on an explicit close (the entry is
  removed). An approved quit keeps the entries: a window closed because the app quits is not
  removed. On the next launch, after the first window is created, Main opens one main window per
  entry with the same key and its saved placement clamped to a connected display, exactly like New
  Window (`restoreSession=false`, its own Local Host). The first window has no key and is not in the
  list. Code: `desktopMainWindows.ts`; tests: `tests/desktop-main-windows.test.ts` (schema, add,
  move, close, quit keeps, restore placement and keys) and `packages/ui/test/sidePaneWindowLayouts.test.ts`
  (the `main:` key). Real check: open a New Window, dock its side pane left, quit, relaunch; both
  windows come back and each shows its own layout.
- On macOS closing the last visible main window hides it (the Dock shows it again); closing a main
  window while another one is visible really closes it and disposes its Local Host, so no hidden
  window keeps a Host running.
  While the last window is hidden its Local Host keeps running, so running tasks continue and
  finish (keep running after the window closes); notifications report them and a Dock click shows
  the window with the results. Code: `desktopDarwinCloseBehavior.ts` decides and
  `desktopWindowCloseLifecycle.ts` (used by `createWindow`) calls `event.preventDefault()` for a hidden
  window, so the window's `closed` handler, which disposes the Host, never runs. The decision checks
  the platform itself: outside macOS (Orvlet ships only for macOS) a close is always a real close.
  Verification: `tests/desktop-windows.test.ts` (hide versus close decisions, per platform, and the
  wiring with a fake window: the hidden last window keeps its Host, a real close disposes it) and
  `tests/desktop-window-close-wiring.test.ts` (`createWindow` itself, with Electron and the window
  chrome replaced by fakes: its Host is kept when the last window hides and disposed, with its remote
  sessions, on a real close or a quit).
  A renderer-initiated `window.close()` is not a user close and does dispose the Host.

### The same local project in two windows

Each main window has its own Local Host, and before row 3366 each Host started its own agent runtime
for a local project. Two runtimes then held the same tasks over the shared on-disk session store, so a
turn started in one window never streamed into the other, and both windows could run the same task.

- **One owner per local project.** The workspace key is `workspaceIdentity?.trim() || workspacePath`; a
  remote identity (`remote:…`) is never handled here, because a remote project already has one runtime
  on its server. The first Host that needs a runtime for a local key asks Main
  (`local-runtime-owner-request`) and becomes its owner. Main remembers only key → owner Host; it holds
  no task or session state.
- **Later windows relay to the owner.** When another Host asks for a key that has a live owner, Main
  creates a `MessageChannelMain`, gives one end to the owner (`local-runtime-peer-attach`) and the other
  to the asker (`local-runtime-owner-result`, role `peer`). The owner serves only its agent channel on that
  port, through the same connection-scope facade a remote server uses for a Host (`trusted-host-relay`):
  each window keeps its own connection ids, subscriptions, flow control and handshake, namespaced by the
  owner. The asking Host wraps its agent service (`localRuntimePeerRouting.ts`): calls and `onDynamic*`
  events whose target resolves to a peer-owned key go to the owner; everything else, including the
  asking window's other projects, stays on its own runtime. The relay strips `subscriberScope`, so the
  router names each of the asking Host's in-process consumers (the task-index syncer, the window's
  sessions observer) as its own downstream connection (`local-peer-host#<scope>`); otherwise they would
  share one connection on the owner and replace each other's subscriptions. Those consumers start on a
  runtime's "available" lifecycle event, which the owner sent before the asking window joined, so when a
  route to a peer is made the router asks the owner for its current runtime identity and replays one
  "available" event for the key; when the owner goes away it reports "unavailable" for the same
  generation. Each window's task-index syncer still writes the shared on-disk task index; when a task
  first becomes visible and the other window's syncer already wrote its row, the syncer still announces
  it to its own window as a new task (`task_created`), so the second window lists it too. Main only
  creates and hands over the ports; it never reads the traffic.
- **What this gives.** New turns, streamed deltas, completion, title and status changes, new and deleted
  tasks reach every window live, because every window subscribes to the one runtime. Approvals are shown
  in every window and can be answered once: the runtime resolves the first answer and rejects a stale
  one. Two windows sending to the same session at once enter the owner's one CommandInbox, so there is
  exactly one ordered result and no double run; owner/lease routing, stale-run defences, tool permissions
  and CommandInbox admission ordering are those of the single runtime.
- **Task list changes while a window is idle.** Archiving, restoring, pinning, unpinning
  or deleting a local task changes the shared task index without requiring a new
  turn. After the index write the Host sends a refresh hint through the existing
  window broadcast channel. Only an opaque digest of the local workspace key
  crosses that channel. A receiving Host refreshes matching, already observed
  lists from its own index. A hint cannot change a task or start a session. It
  carries no task contents, task ID, title or path. No local echo, remote
  identities, re-broadcast or per-token traffic. Test two idle lists in both
  directions, with no incidental stream or user input to force a refresh.
- **Host-only operations stay local.** Terminal handoff tokens and profiled or task-bound automations
  (the agent's internal port) refuse a project whose runtime is in another window, with "This project's
  agent runs in another Orvlet window; use that window for this action."
- **Owner window closes or its Host crashes.** Main stops handing out that Host's keys and tells each
  peer (`local-runtime-owner-lost`) as soon as it starts closing the Host, or when the process exits or
  crashes, so no peer is handed a port to a Host that is going away; the peer port also closes. A turn
  running in the lost runtime ends with it: its pending approval ends with the turn and cannot be
  answered later, and a send the old runtime had not admitted is not replayed.
- **Never two agents for one project.** The key is not free while the old runtime can still write.
  Main tracks positive agent PIDs reported by the Host, including late spawns up to Host exit.
  During handover it waits for the Host exit event and confirms that its remaining agents have
  exited. After eight seconds waiting for a Host or four seconds waiting for agents, pending
  requests receive an explicit unavailable result. The key stays reserved until the exit
  checks succeed. The broker never kills processes by cached PID. The Host shutdown path and
  its child watchdog own shutdown. A failed port transfer, an unanswered request or a stale
  Host exit cannot authorize a second writer. A replacement Host has its own registration even
  if it uses the same window ID. Transfer happens in request order.
- **Separate the peer ports.** Only a registered local Host is offered this protocol. Each
  attachment serves one workspace through its owner's local agent. It filters lifecycle events
  and rejects other workspace keys, remote targets and Host-wide methods. It cannot chain
  traffic through a second peer. The internal Host port must obtain local ownership even when
  it is the first call. Closing a peer releases its subscriptions. Traffic logs contain counts
  and timings without user paths or message text.
- **Takeover.** The peer router forgets the route, reports the runtime unavailable and fires a runtime
  restart for the key, then asks Main again at once; when Main answers (after the drain) the first asker
  becomes the new owner and starts its own runtime for the key (`initialize`), whose "available" event
  makes every subscriber in that window resubscribe and resync from the session store (the existing
  restart and resync path, which also covers missed events). Per-workspace event subscriptions made
  while relaying (`onDynamic*`, such as conversation frames) follow the route, so after the takeover they
  receive the new owner's events instead of staying bound to the closed port.
- **No loops, no duplicates.** Routing happens once, in the asking Host; the owner serves the peer with
  its own service, which is never routed back, so a call cannot bounce between Hosts. Rows come from the
  one runtime's session store, so no task is listed twice.
- **Measurement and the bus flush interval.** With `ORVLET_TRACE_STREAM_DELIVERY=1` each end of a peer
  port logs, once a second while there is traffic, `[local-runtime] peer port traffic` with message
  counts, bytes (the encoded RPC buffers as posted), the largest message and the time spent posting;
  never content (`localRuntimePeerTraffic.ts`). A local project's second window receives its stream over
  this port, not over the task realtime bus, so the bus's 1,000 ms stream-mirror flush interval does not
  delay it and stays unchanged; the bus trace of a two-window run is kept with the row's evidence.
- Code: `packages/services/src/orvlet-agent/localRuntimePeerRouting.ts` (router),
  `packages/desktop/src/main/localRuntimeOwners.ts` (Main broker),
  `packages/desktop/src/host/localRuntimePeers.ts` (Host broker and peer attachment). Tests:
  `packages/services/test/localRuntimePeerRouting.row3366.test.ts`,
  `tests/local-runtime-owners.row3366.test.ts`. Real checks:
  `tests/fixtures/ui-live-cross-window-local.row3366.mjs` (two windows, scripted model, disposable profile)
  and the queue-edit lease tests for row 3465. Both windows must observe the same queue item,
  respect its edit lock, and converge on its saved value after the editor releases it.

### Opt-in native macOS window tabbing (MAC-15)

Independent main windows can opt into AppKit's native macOS window tabbing so users who want
Window ▸ Merge All Windows can group independent Local Host windows into native OS tabs without
affecting users who rely on Orvlet's in-workbench tab bar:

- **Opt-in, default off**: native window tabbing defaults to `false`. While off, `tabbingIdentifier`
  is omitted from every `BrowserWindow` constructor call so existing users' window geometry, chrome,
  and single visible workbench tab bar remain completely unchanged. Opt-in is controlled by the
  desktop preference `nativeWindowTabbing` (read asynchronously, never with synchronous I/O;
  malformed or missing values fail closed to `false`) or the testing override
  `ORVLET_MAC_NATIVE_WINDOW_TABBING=1` (`0`/`false` forces off even when the preference is set).
  Non-macOS platforms always omit `tabbingIdentifier`.
- **Single owner and strict main-window scope (`desktopNativeWindowTabbing.ts`)**:
  `MACOS_MAIN_WINDOW_TABBING_IDENTIFIER = "tools.orvlet.main-window"` is assigned ONLY to macOS
  **main application windows** (`windowKind === "main"`). `tabbingIdentifier` is ALWAYS omitted on
  Task windows (`windowRole: "task"`), Quick Entry panels, Resource Manager, Floating Preview,
  Companion Pet, and all other auxiliary windows, even when `nativeWindowTabbing` or
  `ORVLET_MAC_NATIVE_WINDOW_TABBING=1` is active.
- **Native `+` tab creation (`registerNativeWindowTabbingHandler`)**: on macOS, Main handles
  `app.on("new-window-for-tab")` strictly when opt-in native tabbing is enabled, the app is not
  quitting, and App Lock is not active. Clicking macOS's native `+` button in a merged main-window
  tab bar spawns a new independent main window with its own Local Host (`restoreSession=false`), a
  fresh UUID `mainWindowKey`, clamped source-frame placement (`resolveTabbedWindowPlacement`, zero
  cascade jump so the tab group frame stays steady), and attaches it to the source main window via
  `addTabbedWindow`.
- **Shortcut boundary**: `⌘T` stays strictly owned by the in-workbench tab bar. Native window
  tabbing never binds `⌘T` in the application menu or registers a global shortcut for it; File ▸
  New Window keeps its existing macOS default (`⌥⌘N`).
- **Multi-window restoration (`desktopMainWindows.ts`)**: tracked New Window records stay keyed
  strictly by `windowKey` and update in place (preserving window/tab order) across tab merges,
  tab detachments (`move`/`resize` and macOS `moved`/`resized` completion events), and independent
  tab closes. Transient zero or non-finite bounds reported during native tab transitions preserve
  the window's last valid bounds instead of corrupting the record; closing one tab removes only its
  own `windowKey` while leaving sibling tabbed windows intact; approved quit retains all open
  tabbed main windows without erasing records. When restoring previously merged windows outside
  native tabbing (`separateIdenticalBounds: true`), identical non-maximized bounds are separated
  via `cascadeDesktopWindowPlacement` so restored windows never stack invisibly.
- **Verification boundary**: `tests/desktop-windows-tabbing.test.ts` verifies opt-in resolution,
  non-main window exclusion, `createBrowserWindow` constructor wiring, `new-window-for-tab`
  lifecycle, placement, and multi-window restoration on pure CPU without launching Electron. Live
  AppKit tab-bar chrome, drag-to-merge, and drag-to-detach require real macOS packaged-app
  verification.

## 3. Quick Entry

- Quick Entry is one of the owner's own views: its conversation panel shows a task's private
  `!!command` turns like the main window does (`specs/composer-context-references.md`, "Sharing").

- Settings → General → **Quick Entry** (desktop): a switch (`quickEntryEnabled`, default off) and a
  shortcut (`quickEntryShortcut`, an Electron accelerator; default ⌥Space on macOS and Ctrl+Alt+Space
  on Windows and Linux, where Alt+Space opens the window menu).
  Nothing is registered while the switch is off.
- The shortcut is recorded in place (press the keys; Escape cancels). It needs Command/Ctrl or
  Option/Alt (Shift alone is not enough) and a letter, digit, Space, punctuation or F-key. It is
  rejected when it is a system combination (⌘Space, ⌃Space, ⌘Tab, ⌥Tab, ⌘Q, ⌘W, ⌘H, ⌘M on macOS;
  Ctrl+Alt+Delete, Alt+Tab, Alt+F4 elsewhere) or equals one of Orvlet's own effective shortcuts
  (same physical keys, `isSamePhysicalBinding`), naming that command.
- Main registers it with `globalShortcut` only while enabled. When the operating system or another
  app already owns it, registration fails, the setting stays as chosen and Settings shows "Another
  app is using this shortcut" (`orvlet:get-quick-entry-status`). While a shortcut is being
  recorded anywhere in Orvlet, the global shortcut is suspended. It is unregistered when turned off,
  when changed (before the new one is registered) and on quit.
- Pressing it (or choosing **Quick Entry…** in the menu bar extra, `specs/native-desktop-edges.md`)
  toggles a floating panel window (606 × 212 points, frameless, a non-activating panel
  with vibrancy on macOS, kept loaded while Quick Entry is on and destroyed when it is turned off,
  floats over other apps and full-screen spaces, centered horizontally near the top of the display
  with the pointer). The panel has a multi-line field ("Ask anything or describe a task…") and names
  the target project: the project of the main window whose active workspace was reported last
  (`orvlet:sync-quick-entry-target`, `{ workspacePath, workspaceIdentity?, label }`; a remote
  workspace is reported with its identity and label only). Return starts the task, Shift+Return
  inserts a line break, Escape or clicking elsewhere closes the panel (the text is dropped).
- Starting: the panel sends `orvlet:submit-quick-entry` `{ text }` (1–20000 characters, validated).
  Main closes the panel, queues the entry with the target, focuses the target main window (creating
  the first window when none exists) and tells it `orvlet:quick-entry-available`. That renderer
  takes the queue (`orvlet:take-quick-entries`) and, for each entry, starts a new task in the target
  workspace (or the active one when the target is no longer open) exactly like New Task with the
  text as the draft (the temporary-chat confirmation still applies), and submits it once the draft
  composer is ready, as if the user pressed Return there. If the draft cannot be sent (no model
  configured, attachment limits), the text stays in the composer with the usual error.
- **Conversation in the panel** (decided 2026-09-29; Osaurus-style menu bar chat). The footer offers
  two ways to start: **Return** asks here and **⌘Return** (Ctrl+Return elsewhere) opens in Orvlet,
  which is the start described above. Asking here:
  - The panel stays up, grows to 606 × 480 points and shows the conversation: the question, then the
    task's status and replies as they arrive. Main queues `{ kind: "ask", conversationId, text,
target }` for the target main window and tells it `orvlet:quick-entry-available` **without**
    bringing it forward (a window is created when none exists).
  - That window's renderer starts the task with the same `createSession` command the composer sends,
    in the target project (the active one when the target is no longer open; the "No project"
    workspace when there is none), with the first input in **Ask before changes** without plan
    mode, and the project's default model. It reports `orvlet:quick-entry-conversation-report`
    `{ conversationId, taskId }` (or an `error`) to Main, then watches the task through a
    conversation lease and reports its bounded projection (the remote-control task detail:
    messages, tool activity, status, whether it can reply, a pending approval or question) at most
    every 250 ms while the conversation lasts. A named project that is not open in that window,
    or no project at all, starts the task in "No project"; it never falls back to another open
    project. Without a "No project" workspace in the window the panel says "Open the project in
    Orvlet first." and nothing starts (fixed 2026-09-30). Main validates every report
    (`remoteTaskDetailSchema`), keeps only the latest, and forwards it to the panel
    (`orvlet:quick-entry-conversation`).
  - A follow-up typed in the panel is sent with Return as `{ kind: "send", conversationId, text }`.
    Main routes it to the window that owns the task; the renderer re-validates it against the live
    snapshot like a chat follow-up (`decideChannelFollowUp`): it is sent only when the task has
    settled, in Ask before changes, and never to a task set to Edit automatically or Full access
    ("Continue this task in Orvlet"). A refusal is shown in the panel; the text stays in the field.
  - Approvals and questions are never answered in the panel: it says "Waiting for you in Orvlet"
    with **Open in Orvlet**, which focuses the owning window and opens the task like a notification
    click. **New chat** ends the conversation (the task stays in the sidebar like any other).
  - Escape or clicking elsewhere hides the panel; the conversation continues and is shown again
    the next time the panel opens, until **New chat**. There is one panel conversation at a time.
    A window that closes ends the conversation ("The Orvlet window of this chat was closed").
- The panel has no service connection and no Local Host; it never reads tasks, transcripts or
  settings beyond the target label, the ask presets, a bounded status context from Main
  (`orvlet:get-quick-entry-context`: waiting count and first waiting title—zero/absent while app-locked—
  plus the currently resident Orvlet Engine model name read-only from Main's cached state without
  starting the engine), and the bounded projection of its own conversation's task, which Main relays
  from the owning window.
- **Header indicators**: while the panel is open, its header row can show two compact, non-bloating
  indicators without increasing the panel height:
  - A subtle **loaded local model** pill when the Orvlet Engine already has a resident model in memory.
  - A **waiting-approval jump badge** (`N waiting`) when one or more unlocked tasks await the user.
    Clicking it sends `orvlet:open-quick-entry-waiting`, hides Quick Entry, and focuses/opens the first
    waiting task in its owning main window through the same safe notification-click path (never
    bypassing or auto-approving tool permissions).
- **Markdown answers** (row 2451): an assistant reply in the panel is rendered with the transcript's
  own Markdown renderer, not as plain text, and a reply still streaming shows the caret.
- **Ask presets** (`/command`, row 2451): Settings → General → Quick Entry holds up to 24 presets, each
  a command (lower-case letters, digits and dashes), a custom agent profile and optionally one
  provider model. Typing `/` at the start of the field lists the matching commands; picking one
  writes `/command ` and the footer shows the preset. Return on `/review why does this fail?` sends
  the question `why does this fail?` with the preset: the task starts with the preset's model
  (when one is chosen) and with the profile resolved as `custom:<name>`, whose instructions are the
  task's system prompt system section (`specs/agent-profiles.md`). Main resolves the command against
  the presets it was told (`orvlet:get-quick-entry-presets`); an unknown or removed command starts
  nothing instead of a task with the wrong prompt. A preset applies to **Ask here**; ⌘Return opens
  the text in a main window as before.
- **Pasted image** (row 2451): pasting a PNG, JPEG, WebP or GIF into the field attaches it to the
  question (one image, up to about 6 MB, shown with its file name and removable). The owning window
  creates the task first, uploads the image through the same chunked attachment transaction the
  composer uses and sends the question with it, so a vision model answers about the image; an image
  without text asks "Describe this image.". In an existing panel conversation the image is uploaded
  and attached to that follow-up the same way, not dropped. A failed upload says so in the panel and
  leaves the task for **Open in Orvlet**. The engine's model must declare image input; a text-only
  model receives the runtime's usual unsupported-image note.
- The footer has a mic button for on-device dictation into the field (`specs/voice-input.md`). The
  panel gets the dictation shortcuts from Main (`orvlet:voice-preferences`), and Escape during
  dictation cancels it instead of closing the panel.

## 4. Handoff (macOS)

- While a main or task window is focused and shows a task, Main sets the current user activity
  (`app.setUserActivity`) to type `app.orvlet.task` with `userInfo: { taskId }` only (no title,
  prompt or path). Without an open task the activity is invalidated. Main learns the open task
  from `orvlet:sync-active-task-session` (main windows) and from the task a task window was opened
  for.
- `continue-activity` of that type (another Mac signed in to the same Apple Account with Handoff on)
  focuses a main window (creating one when needed) and opens the task like a notification click;
  an unknown task shows the usual "task not found" handling of that path. Other activity types are
  ignored.
- The packaged app declares `NSUserActivityTypes = ["app.orvlet.task"]`. Handoff is governed by the
  operating system's Handoff setting; Orvlet adds no network request.
- Spotlight indexing (Core Spotlight `CSSearchableItem`) needs a native module that this build does
  not ship; it is not implemented.

## 5. Quit guard

Every quit that reaches `before-quit` (Cmd+Q, the menu's Quit, the Dock) and every close of the
last visible main window asks before it would interrupt work: agent sessions still running, or
temporary chats (every build; temporary chats are discarded only by quitting, so a window close
does not ask for them). The detail names the running tasks the Hosts report (up to three titles,
then "and N more") and falls back to the count for untracked prompt turns; Cancel is the default
and the Escape answer, and only Quit/Close proceeds. Settings → General → **Ask before closing
while tasks run** turns the running-task question off; temporary chats still ask. Each Host
reports its running sessions and their titles (`AgentRunningTaskCountChanged`, from its workspace
task tracker); Main keeps one report per Host in `HostRunningTaskCounts`
(`packages/desktop/src/main/appQuitGuard.ts`), drops a Host's report when it exits, and the
decision and dialog text live in the same module. Closing the last window still hides it on macOS
(its Host keeps running); Cancel keeps it visible.

When another main window is visible, closing the window that owns an active local agent can
interrupt a turn in both windows. Ask on the window being closed, name only its Host's running
work and explain that other windows can be affected. Cancel remains the default and the Escape
answer. Closing a window that only observes the same task must not report a second running
task or stop the owner. The confirmation and the decision to hide use the same visibility
snapshot. The existing preference controls this question.

A window holding only peer routes can read the current profile's aggregate usage through one
of its already connected runtimes if it has no local one. It cannot start an agent for this
read. Only the runtime owner publishes shared turn milestones. Releasing idle workspace
preparation must leave a project in use by another window running. Explicit restarts continue
to follow the task service contract.

## Verification

- `tests/desktop-quit-guard.test.ts`: two Hosts' task trackers feeding the per-Host reports (a
  task counted once, a remote workspace keyed separately, titles and finished tasks removed, an
  exited Host removed), the decision for idle, running, a turned-off setting and temporary-chat
  states, the dialog text naming the running work for both Quit and Close, Cancel keeping the
  app/window and the action proceeding, and no dialog when nothing would be lost.
- Unit: `packages/ui/test/desktopWindows.test.ts` (split command resolution: neighbor search,
  swap, close rules, menu state; registry defaults and conflicts; Quick Entry shortcut validation)
  and `tests/desktop-windows.test.ts` (IPC payload schemas, Split View submenu template and state
  application, task-window owner resolution, Quick Entry registration lifecycle with a fake
  `globalShortcut`, Handoff activity decisions). `tests/quick-entry-conversation.test.ts`: the
  panel conversation in Main (ask queued without focusing, reports validated and relayed only for
  the current conversation and its owning window, follow-ups routed to the owner, New chat, a
  closed owner window ending it) and in the renderer (start in Ask before changes, follow-up
  decisions against a snapshot), and the panel's rendering of a conversation.
- Real app (isolated profile): Split View through the renderer command path and the native menu
  state, a task window attached to the owner Host (task visible and live in both windows, closing
  it leaves the task in the main window), Quick Entry panel opened by invoking the registered
  handler and submitting into a local model, and the Handoff activity type set for the open task.
  Global key presses and cross-device Handoff that were not performed by a person are reported as
  such.

With `ORVLET_TRACE_STREAM_DELIVERY=1`, Main records local stream batch timing from
first admitted operation through IPC dispatch, separately for owner and observer.
Each diagnostic contains the delivery purpose, operation count and elapsed milliseconds.
It excludes event contents and workspace, host and task identifiers. The measurement
ends at dispatch and does not measure renderer paint.

The optional trace includes the UTF-8 JSON payload size of the batch and time spent
measuring it. Replay retains each length with its event and enforces its byte and
batch limits at insertion. UTF-8 text uses its encoded byte length for the quota.
