# Split side panes and editor groups

## Agent Office tab

The **Agent Office** (`specs/agent-office.md`) is an ordinary task-scoped side pane tab kind
(`agent-office`), one per task like Background tasks: it is owned by `useAppPanels` through
the same open/activate path, is visible only for its own workspace identity and root session,
participates in regions, groups and the stored per-kind lower-region preference like every
other kind, and adds no persistence of its own (its zoom is session-only). It is offered as a
direct primary action on the Tools landing and in the add menu, never only inside "More
tools". Closing or moving it touches no agent, room or process; it is a pure projection.

## Four-group main Code and side layouts

Main Code and the docked side area each expose up to four groups through their
shared existing tab projection. Every group offers Split right and Split down;
the clicked group is the anchor. A second split creates another group rather than
rotating the existing divider. Splitting both columns downward produces a 2×2
layout; nested rows or columns are supported up to the same four-group bound.
At the bound, split controls are disabled. Main Chat retains its separate existing
four-pane workbench owner. Its Split right/down actions live in the workspace
toolbar's Chat layout menu, targeting the focused chat pane, rather than a row
inside each conversation. Pane-local Close and contextual badges remain available.

`useAppPanels` remains the sole owner of side tabs and their placement. The scoped
`regionSplit` projection gains a bounded binary group tree, tab membership and
remembered active tabs. Legacy upper/lower placement is interpreted in memory
without changing or deleting saved user preferences. The scope remains workspace
identity plus task owner; a matching path cannot share another task's groups.
Explicit open actions target the focused group. Background updates do not move a
tab. Closing a group merges its tabs into a surviving group and never destroys
file drafts, terminal processes or browser guests. Individual tab close keeps its
existing confirmation and resource cleanup. Content remains mounted under stable
tab IDs; geometry changes only reposition it.

Each internal divider resizes its own subtree, with pointer and matching arrow
keys, bounded to 20–80 percent. A pointer drag commits the ratio of the dragged
divider only; the parent's and siblings' ratios are untouched. Every group reserves
space for its own tab strip and reachable split/close controls. Geometry must keep
all four content rectangles disjoint at narrow side widths. Groups can be focused
with pointer or keyboard. Tabs remain renderer memory, as before. Existing
per-window dock, direction, ratio and kind preferences remain intact.

### Moving tabs between groups

With explicit groups, every tab's context menu offers one **Move to group N** item
per other group (`data-side-pane-move-target`), so a tab reaches any group in one
move; dragging a tab onto another group's strip moves it there as well. A move
changes only that tab's group and selection; it never reorders, closes or
re-parents other tabs, and the tab's mounted content is only repositioned.
Groups themselves are not reordered; a group leaves the layout only through
**Close group**, which merges its tabs into the neighbouring group.

### Cold restore of explicit group trees

The explicit split tree is stored per window and per scope so a quit and relaunch
restores the same group geometry for the same task. Storage
(`packages/ui/src/lib/sidePaneGroupTreeStore.ts`): localStorage key
`orvlet-side-pane-group-trees:v1:<encodeURIComponent(windowKey ?? "main")>`,
value `{ version: 1, entries: { "<workspaceKey>\n<ownerTaskId>": { tree, usedAt } } }`
where `tree` is `{ target, root, tabRegions, activeTabIds }`. The first main window
uses `main`; task windows and New Windows use the same window key as their layout
record, so a second window's trees never touch the first window's. At most 32 scopes
are kept per window (least recently used first to go). A scope without a workspace
or owner is never stored.

`useAppPanels` remains the sole owner: every commit that changes the explicit tree
of a scope (split, resize, move, close group) writes that scope's entry, merging
back to one group removes it, and restoring another workspace's renderer memory
writes nothing. Removal is the record of that explicit merge only: a commit made
for a different scope (a task or workspace switch, remote disconnect/reconnect
churn) that no longer carries the split never removes another scope's entry. When the side pane scope changes (including the first scope after
launch) and no live explicit tree exists for it, the stored tree of exactly that
workspace and owner is attached; another owner's tree is never adopted and a
matching path alone restores nothing. Stored trees are validated on read: at most
four leaves with distinct regions, unique split ids, valid directions, ratios
clamped to 20–80 percent; anything unusable leaves the scope unsplit. Tabs are not
stored: restored groups come back empty (with the real Files and tool-launcher
actions) unless their tabs are still in renderer memory, and no process, model or
browser is started by a restore. Draft scopes use a per-launch owner id, so a
draft's split does not survive a relaunch until the first message promotes it to
a task.

Verification covers a 2×2 tree, repeated same-axis splits, the four-group limit,
clicked-group anchoring, independent selection, explicit open placement, close and
merge without resource loss, hidden-task isolation, resizing within each subtree,
and stable mounted content. Actual app acceptance exercises four visible files
and retained edits in both Code and the side area, plus existing terminal/browser
ownership where available. Source tests and these app checks are reported apart.
`packages/ui/test/sidePaneGroupTreeStore.test.ts` covers the stored tree's
validation, per-window keys, scope isolation, removal on merge and the 32-entry
bound. `tests/fixtures/side-pane-groups-real-app.row1580.mjs` is the real Electron
check (isolated profile, loopback model, no live capture): pointer drags of the
root and of a nested divider change only their own ratio; Move to group N and a
pointer drag between strips move one tab; a graceful quit and relaunch restores
the same task's tree, directions and ratios while a New Window's own task and
the first window's layout stay independent.
`tests/fixtures/side-pane-promotion-real-model.row1580.mjs` runs the bundled
Orvlet Engine with a cached local MLX model: a draft's split survives the first
message that turns the draft into a task, is stored under that task, and comes
back when the task is selected again after a New task draft.

## Visible split controls

The two-region rules below describe compatibility with pre-existing layouts.
New explicit splits follow the four-group behavior above.

The pane toolbar exposes **Split right** (two columns) and **Split down** (two rows),
both in the docked side pane and in the full-width Code workspace. These are two
projections of the same existing tab owner, not independent editors. The existing
upper/lower region identifiers mean first/second group regardless of direction.
The per-window layout preference adds a validated `direction` (`horizontal` for
columns, `vertical` for rows); old preferences default to their existing stacked
layout. Dragging the divider resizes the appropriate dimension; Left/Right or
Up/Down and Home/End resize it from the keyboard.

The header adapts to its pane's width, independently of the window. Below 480 px,
both split actions use fixed 28 px icon buttons with their full accessible names
and hover titles; at wider widths the complete text labels are also visible.
The buttons must not shrink, clip, overlap, or push the close-pane action beyond
the 240 px minimum pane. Tab overflow stays in its existing scrollable strip.
This is a presentation change only: the existing split commands, focused group,
four-group limit and layout persistence retain their current owner and behavior.

Splitting explicitly opens a second, possibly empty group for the current workspace
identity and task owner. It selects that group as the destination for file/tool
open actions. Empty groups show real Files and existing tool-launcher actions.
Splitting alone launches no process, model or browser and creates no file. Clicking
a group's content or tab selects it as the destination for subsequent explicit
opens. No other task inherits an empty group from a matching filesystem path.

**Close group** merges its visible tabs into the first group; it does not close a
browser, terminate a terminal or discard an editor draft. Individual tab close keeps
its existing confirmation and resource-release path. Tabs keep their DOM keys and
portal hosts across direction changes and group moves. The existing file draft
store, Host services, task routing and permission checks remain authoritative.
As with moving tabs to the first group, closing the group sets its visible tab kinds
to open in the first group next time. Unrelated kinds and other windows' preferences
are untouched, so opening another file does not immediately recreate a closed split.

This explicit split behavior supersedes the legacy empty-region collapse and
close-region deletion behavior below. Automatically placed legacy groups continue
to collapse when empty; their upper/lower membership remains compatible.

The side pane (the right-hand frame of a workspace window, `packages/ui/src/app-shell/AnimatedSidePanePanel.tsx`)
can show two regions at once, stacked: an **upper** and a **lower** region, each with its own tab
strip and its own selected tab. A common arrangement is the Browser above and Background tasks
(`specs/background-tasks.md`) below. Existing users see no change until they move a tab: with no
tab in the lower region the side pane is a single region, exactly as before.

Ownership does not change. The side pane state (`WorkspaceSidePaneState`,
`packages/ui/src/lib/workspaceSidePane.ts`) stays a renderer projection owned by `useAppPanels`;
the region placement is two optional fields on that same state, and the stored layout preference
is renderer-local. Nothing here adds task state, a service call or a network request.

## Model

`WorkspaceSidePaneState` keeps `tabs` (one ordered list for both regions) and `activeTabId` (the
tab activated last, in either region), and gains:

- `lowerTabIds?: string[]`: the ids of the tabs placed in the lower region. A tab not listed is in
  the upper region. Absent or empty means a single region.
- `upperActiveTabId?` / `lowerActiveTabId?`: the tab each region showed last. They are maintained
  from `activeTabId` after every change and only decide which tab a region shows when the region
  does not hold `activeTabId`.

Rules (`packages/ui/src/lib/sidePaneRegions.ts`, applied in `commitSidePaneState` after every
updater, so every existing open, close, reorder and scope path goes through them):

1. **Resolution.** For the tabs visible to the open task, a region's selected tab is `activeTabId`
   when that tab is in the region, else the region's remembered tab when still visible, else the
   last visible tab of the region. The lower region exists while it has at least one visible tab.
2. **Placement of new tabs.** A tab that did not exist before the change goes to the lower region
   when its kind (`tab.type`) is in the stored `lowerKinds` preference, else to the upper region.
   Re-activating an existing tab never moves it. So a pane toggled closed and opened again (for
   example the Browser from the add menu, or Background tasks from the composer) opens in the
   region it was last moved to.
3. **Move.** `moveSidePaneTabToRegion(state, tabId, region, beforeTabId?)` changes the tab's region,
   optionally reorders it before another tab, makes it the active tab and records its kind in
   `lowerKinds` (added for the lower region, removed for the upper region). Moving the last upper
   tab down is refused (the upper region is never empty while the lower one has tabs); the lower
   region's last tab can always move up, which collapses the split.
4. **Close.** Closing a region's selected tab selects the neighbouring tab of the same region
   (the next one, else the previous one). Closing a region's last tab collapses that region and
   selects the other region's tab. When the upper region loses its last tab while the lower one
   still has tabs, the lower tabs become the upper region (no empty upper region is ever shown).
5. **Pruning.** Ids of tabs that no longer exist are dropped from `lowerTabIds` and the remembered
   tabs. A workspace switch restores that workspace's own placement and places no restored tab by
   the kind preference.

## Dock side

Full-page workspace destinations (such as Work chat, Agents, Automations, Skills, Plugins
and Connectors) hide the docked side pane immediately (`closeInstantly` and a `100 / 0` body split)
so switching from Code mode or an open side pane never leaves an empty half-screen beside the page.
Changing the effective dock while the side pane is hidden preserves the `100 / 0` split until the
user returns to a chat or Code view with an open side pane.

In the Code workspace, selecting a sidebar chat retains the editor's captured
task scope and reveals the conversation alongside it (see `editor-workspace.md`).
The Code presentation supplies an effective dock, initially left, independently of
the normal stored dock below. Both rendering and pane commands use the captured
owner. Dragging the explicitly named Code/Chat area handles changes this effective
dock without remounting either area or transferring tab/session ownership.
Whole-area handles use the transient pointer gesture defined in `editor-workspace.md`; their
left/right preview never participates in individual tab sorting or native file/task drops.

- The side pane (both regions) docks to the **right** of the conversation (default) or to the
  **left**. The command palette's **Move side pane to the other side** switches it.
- `dock: "right" | "left"` is part of the stored layout below; a layout written before docking
  existed has none and stays on the right. Each window's live layout holds its own dock side; main
  windows write it back like the other fields, task windows never do.
- Window controls: when the sidebar is hidden (always in a task window), the leftmost bar of the
  window leaves room for the traffic lights and the entire floating top-left control cluster
  (sidebar toggle, back, forward, notification center with any unread badge, active session
  indicators, and new-task button). Docked right that is the conversation header (or the active
  full-page / Settings / Models window bar); docked left with the side pane open it is the side
  pane's upper tab bar, which gets the same left padding (`windowControlsPaddingClass`:
  `pl-[var(--desktop-top-overlay-inset,18.5rem)]` on macOS,
  `pl-[var(--desktop-top-overlay-inset,13.5rem)]` in full screen and elsewhere, driven by
  `DesktopTopOverlay`'s live measured width on `[data-workspace-shell="true"]`), and the
  conversation header then has none. Before this, the tab strip or window bar ran under those
  buttons.
- Rendering: the workspace body's resizable group orders its panels `["browser",
  "conversation-column"]` when docked left (with its own saved sizes, `workspace-body-layout-docked-left`)
  and puts the resize handle between the pane and the conversation. Switching sides changes the
  panels' visual order while keeping their DOM order stable, then restores the destination side's
  saved body size when one exists. The embedded Browser guest stays connected and keeps its page.
- Layouts are kept per window for every window that is restored after a relaunch (see "Layout and
  persistence" below): the main window keeps the main layout, and each task window keeps its own
  layout under its task. A **New Window** is restored with its own window key and keeps its own
  layout as described below.

## Default width and narrow windows

- **Default width.** A side pane opened before the user has dragged it sizes itself from the
  workspace body's real width (`resolveSidePaneDefaultExpandedWidthPx` in
  `packages/ui/src/app-shell/sidePaneLayout.ts`): 45% of the body, reduced so the conversation keeps
  about 600 px, but not below 320 px, and never below the pane's 240 px minimum or above 65%. A width
  the user dragged is remembered and used again, as before.
- **Narrow windows.** After a window resize settles (chat view only), a conversation narrower than
  480 px beside the open pane first hides the sidebar when that gives the conversation 480 px (both
  panels share the freed width by their ratio); otherwise the pane closes. A pane closed this way is
  re-opened when the window is wide enough again (the conversation keeps 480 px plus 48 px beside the
  pane at the share it had when it closed); a sidebar hidden this way re-expands under its existing
  rule. A pane or sidebar the user toggled is never changed by resizing; any opening of the pane ends
  the automatic state.
- **Collapsed content.** After the closing transition the collapsed pane's content is released from
  its locked width and is `visibility: hidden` as well as `inert`/`aria-hidden` (except while a
  browser screenshot needs its surface), so none of its controls lie over the conversation.

## Layout and persistence

- Stored layout (`packages/ui/src/lib/sidePaneRegionLayoutStore.ts`): localStorage key
  `orvlet-side-pane-regions:v1`, `{ version: 1, dock?: "right" | "left", lowerKinds: string[],
  lowerRatio: number, suggestionOffered: boolean }`. It is validated on read (unknown kinds and non-string entries are
  dropped, at most 32 kinds, the ratio is clamped to 0.2–0.8, default 0.5); a missing, corrupt or
  unreadable value yields the default single-region layout. Storage failures are ignored (the layout
  still works for the running window).
- Each window keeps its own live layout in memory. Main windows write the stored layout when it
  changes, so the next window and the next launch start from the last layout a main window chose.
- **Dock per workspace (row 2480).** The side pane (Canvases, Changes, Files, Browser) can be dragged to
  the other side of the window, and the dock is remembered per workspace: `orvlet-side-pane-workspace-dock:v1`
  holds `{ version: 1, entries: [[workspaceKey, "left" | "right"], …] }`, where the key is the workspace
  identity (else its path), at most 64 entries (oldest dropped), corrupt or unwritable storage reads as none.
  When a workspace becomes the shown one its remembered dock is applied; a change of dock while it is shown
  is remembered for it. A workspace that never had its own dock keeps the current dock until the user moves
  the pane. This sits on top of the window layouts below and never writes them.
- **Per-window layouts for task windows.** A task window (`specs/desktop-windows.md`) is restored
  after a relaunch with the same workspace and task, so that pair is its identity: its layout is
  keyed by `task:<initialWorkspacePath>\n<initialTaskId>` (read from the page URL Main loads it
  with), with the same validation as the main layout. A task window starts from its own saved
  record, or from the main layout when it has none, and writes only its own record (see the
  independent-record persistence below). A task window without a task id in its
  URL writes nothing. Popping a task out, docking its side pane left and moving Background tasks down
  therefore survives quit and relaunch in that pop-out, while the main window keeps its own layout.
- **Per-window layouts for New Windows.** A main window opened with File ▸ New Window carries a
  window key (`mainWindowKey` in its page URL, `specs/desktop-windows.md`, "Restore New Windows"),
  and is restored after a relaunch with the same key. Its layout is stored like a task window's,
  keyed by `main:<mainWindowKey>` with the same validation and limit; it starts from its own record,
  or from the main layout when it has none, and writes only its own record. The first window (no key) keeps
  the main layout. So each window keeps its own dock side, lower-region kinds and ratio across quit
  and relaunch.
- **Independent record persistence.** Each window save uses a unique localStorage revision key:
  `orvlet-side-pane-window-layout:v2:<encodeURIComponent(windowKey)>:<revision UUID>`, containing
  `{ version: 2, layout, usedAt }`. The renderer's existing layout store remains the sole live owner
  and its commands remain the only write path. Reading prefers a valid independent record, then
  falls back to the legacy `orvlet-side-pane-window-layouts:v1` entry and finally the main layout.
  The legacy object is never rewritten or removed by new writes. This preserves saved preferences
  while avoiding a read-modify-write race in which one renderer erases another renderer's entry.
  Every save writes a fresh immutable revision key. Reads select the newest valid revision for the
  window; its timestamp advances monotonically even when the wall clock moves backwards. Retention
  deletes only immutable revision keys captured in its snapshot, so it cannot delete a concurrent
  newer save under another key. Old revisions are removed first; the remaining set keeps the 64 most
  recently used windows, always retaining the record just saved. A concurrently published revision
  can temporarily remain above the limit until the next successful save. Legacy records remain
  available during migration.
  Storage failures leave the live layout usable and do not suppress a later explicit save attempt.
  Persistence deduplication compares this storage's current record, rather than a module cache that
  could outlive an eviction or a cleared storage area. No cross-window event or broadcast is added.
- Tabs themselves are not persisted across launches (unchanged); what is restored is where each
  kind of pane opens and the split ratio. After a restart, opening Background tasks while the lower
  preference holds it opens it below, and the ratio is the saved one. Explicit group trees are
  restored per task as described in "Cold restore of explicit group trees" above.

## Interface

- **Upper region**: the existing tab bar (toolbar with search, tab list, add menu, collapse button)
  labelled "Side pane tabs".
- **Divider**: a 4 px horizontal separator between the regions (`role="separator"`,
  `aria-orientation="horizontal"`, `aria-valuenow` in percent, label "Resize side pane regions").
  Dragging it changes `lowerRatio`; with keyboard focus, Up/Down move it by 5 %, Home/End go to the
  limits. Its look follows the workspace resize handles (`DESIGN.md`, Workspace layout).
- **Lower region**: a compact tab bar (a toolbar with its own tab list labelled "Lower side pane
  tabs" and a Close region button) above its content.
- **Context menu** of every tab (pointer or Shift+F10 on a focused tab): Close tab, Close other
  tabs, Close tabs to the right, Close all tabs, then **Move to top** or **Move to bottom** (the one
  that applies). "Move to bottom" is disabled for the only upper tab.
- **Drag**: tabs reorder within a strip as before and can be dragged onto the other strip. While
  a tab is dragged and there is no lower region, a drop zone "Drop here to show below" covers the
  lower half of the side pane; dropping there creates the lower region with that tab.
- **Close region**: the lower bar's Close button closes every tab of the lower region that is
  visible for the open task; the split collapses.
- **Keyboard**: each region's tab list uses the existing tab keyboard model (arrow keys move within
  that list, Delete closes the focused tab and moves focus to the next tab, else the previous one,
  else the task's composer, never to the page body; Shift+F10 opens its menu). The side pane toggle
  (`toggleSidePane`, ⌥⌘B) shows and hides the whole side pane including both regions. Its open and
  close icons point toward the selected dock side in both the conversation header and pane toolbar.
  Commands and
  buttons that open a pane (Browser, Terminal, Review, Background tasks) open it in its current
  region per rule 2. After a move, focus stays on the moved tab in its new strip; closing a
  region moves focus to the upper region's selected tab.
- The divider and the lower bar are drawn inside the side pane frame; the regions share the frame.
- Tab contents are never re-parented when a tab moves: every tab's content stays in one container
  and is positioned into its region, so browser guests, terminals and scroll positions survive a
  move.
- Accessibility: every tab's `id`/`aria-controls` and its panel's `id`/`aria-labelledby` are set
  explicitly, so the pairing holds across both regions.

## Verification

- `packages/ui/test/sidePaneRegions.test.ts`: resolution, placement by kind, move (including the
  refusal and the collapse), close within a region, pruning, the restore path, and the stored
  layout (default and migration from no stored value, sanitizing, ratio clamping, task windows do
  not write).
- `packages/ui/test/sidePaneDock.test.ts`: the dock side's default, validation and round trip.
- `packages/ui/test/sidePaneWindowLayouts.test.ts`: per-window keys from the page URL, a task
  window restoring and writing only its own entry (the main layout unchanged), fallback to the main
  layout, other entries kept on write, the 64-entry limit and corrupt stored values.
- `packages/ui/test/sidePaneWindowLayoutsRow421.test.ts`: interleaved independent renderer writes,
  legacy fallback without rewriting user preferences, cold module reload with both window keys,
  retention, eviction followed by saving the same layout, storage failures and retry. These are
  supporting headless checks; normal Electron two-window quit/relaunch remains a separate gate.
- `packages/ui/test/sidePaneDockRow421.test.tsx`: right/left dock transitions restore their saved
  body widths while preserving the Browser guest's DOM connection; the open/close icon follows the
  selected side in both states.
- Real app (isolated profile): move Background tasks to the bottom under the Browser, drag the
  divider, restart, and confirm the lower placement and ratio are restored.

## Menu naming (ledger row 2119)

Clean-room, behaviour only. Side-pane move menus name the destination group by its contents instead of
its position alone: "Move to group 2 (Changes, Review)" lists at most three tab titles, then "+N" for the
rest ("Files, Changes, Review +2"), and "(empty)" when the group has no tabs. The single-region
"Move to another group" item names the other region the same way. Titles are the tab titles the strip
shows (whitespace collapsed); ids never appear. The pure labels are in `lib/paneMenuLabels.ts`
(`paneContentsSummary`, `paneMenuLabel`) and the menus build them in `AnimatedSidePanePanel`.

Join and split items: "Close group" (the group bar's button, which keeps the group's tabs) names the group
that receives them in its tooltip: "Close group and keep its tabs in group 2 (Review)" (`joinGroupTitle`; the
next group, or the previous one for the last, as `mergeSidePaneRegion` does). The conversation split items
"Move to right pane" (task header) and "Open in right pane" (task list) always create a new pane beside the
focused one, so they read "Move to right pane (empty)" and "Open in right pane (empty)".

Executed: `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/paneMenuLabels.row2119.test.ts packages/ui/test/taskActionMenuGroups.test.tsx`:
10 tests, 10 pass; `pnpm exec tsc -b packages/ui`: no errors. Not run: the menus in a real window (see the receipt).

## Keyboard arrangement (ledger row 2120)

Clean-room, behaviour only. Extends the existing split controls and tab menus; nothing is removed.

- **Ctrl+F6 / Ctrl+Shift+F6** move focus to the next / previous side-pane group in visual order (the group
  tree's first-to-second order), wrapping, and focus that group's active tab. With one group nothing
  happens. They are inert while a dialog or menu is open.
- **Alt+Shift+ArrowLeft / ArrowRight** on a focused tab move it one place within its group. At the first
  or last tab, or in a group with one tab, nothing moves and the reason is announced to screen readers
  ("This is the first tab.", "This is the last tab.", "This group has only one tab.").
- **Unavailable reasons.** Disabled arrangement commands say why through `arrangementUnavailableReason`:
  Split (existing text "Maximum of four groups"), Close other tabs ("This is the only tab."), Close tabs to
  the right ("There are no tabs to the right."), Move to another group ("Open another tab before moving
  this one to a new group.") and Close group ("There is only one group."). The tab menu items show the
  reason under their label and in `title`.
- Rules live in `lib/sidePaneKeyboard.ts`. The chords are four **window shortcut commands** in the shared
  command table (`cycleSidePaneGroupForward` Ctrl+F6, `cycleSidePaneGroupBackward` Ctrl+Shift+F6,
  `moveSidePaneTabLeft` Alt+Shift+ArrowLeft, `moveSidePaneTabRight` Alt+Shift+ArrowRight). They are listed in
  Settings > Keyboard Shortcuts under "View and find" with English labels ("Side Pane: Focus Next Group"
  and so on), can be rebound or cleared like any command, take part in conflict checks, and are dispatched by
  `useAppKeyboard` from `AnimatedSidePanePanel`. A handler that cannot act right now is absent, so the key
  falls through: the cycle commands need two groups and no open dialog or menu, and the move commands need a
  focused side-pane tab (so Alt+Shift+Arrow still selects words in text fields). Ctrl+F6 and Ctrl+Shift+F6 are
  the one exception to the reserved Ctrl+function-key range in `shortcuts/conflicts.ts`.

Remaining: the conversation split panes keep their own focus commands (Ctrl+] / Ctrl+[); the group bar's Close
group button is not rendered when there is a single group, so it has no reason to show.

Executed: `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sidePaneKeyboard.row2120.test.tsx`
(5 model tests) and, from `packages/ui`, `node --import tsx --experimental-test-module-mocks --test
test/sidePaneKeyboardCommands.row2120.test.tsx` (4 tests: table defaults, labels and group, rebinding, fall-through);
`shortcutDefaultUniqueness`, `shortcutKeySearch`, `keyboardNavigation`, `desktopWindows`, `taskQuickActions` and
`uxAuditFixes` still pass. Not run here: see the receipt for the Electron run; macOS may reserve Ctrl+F6 for
system keyboard navigation when full keyboard access is on.

## Edge rail (ledger row 2122)

Clean-room, behaviour only; Orvlet's panes use tab strips and keep them. **Edge rails** are optional narrow toolbars
on three regions, turned on together in Settings > Appearance > Layout presets ("Show edge rails"; a renderer-local
preference, off by default so nothing changes until it is enabled). `app-shell/EdgeRail.tsx` is the one component;
`lib/edgeRail.ts` holds the rules (`buildRailClusters`, `railClickAction`, the preference store).

- **Side pane rail** (right edge when docked right, left edge when docked left): one **cluster** of icons per open
  group, in group order, with a hairline between clusters; empty groups have no cluster. Icons are the tabs' own icons
  with their titles as labels.
- **Sidebar rail** (left edge of the sidebar): one cluster with two tools, Tasks and Files; the pressed icon is the
  view shown.
- **Bottom rail** (bottom edge of the terminal, in the column or in the bottom dock): in the split grid every
  terminal is a pane with its own cluster; otherwise one cluster holds every terminal. The pressed icon is the
  terminal shown.
- **Exactly one pressed icon per pane** (`aria-pressed`): the tool that pane shows, falling back to its first tab.
- **Clicking the pressed icon folds that pane.** Side pane: with explicit groups it closes the group and keeps its
  tabs (the existing Close group), with a single group it hides the side pane. Sidebar: collapses the sidebar.
  Bottom: hides the bottom pane; no terminal is ended. Clicking another icon shows that tool.
- **Dragging an icon onto a cluster boundary creates a new pane there.** A thin drop zone follows every cluster
  (side pane and bottom rails). Side pane: the tool moves into a new group created after that cluster's group (up to
  four groups; no zone is offered at four). Bottom: the split grid turns on and a new terminal opens as the new pane.
  The sidebar rail offers no zone: the sidebar holds one pane whose tools are alternative views, so it has nothing to
  split. A drop that is not a rail icon creates nothing.

Remaining: folding an explicit side pane group merges its tabs into a neighbour rather than leaving a hidden,
restorable pane; the new pane from a drop is placed after the anchor cluster's group (there is no drop zone
above the first cluster).

Executed: `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/edgeRail.row2122.test.tsx`
(clusters, pressed counts, fold, three edges, boundary drop creating a pane); `pnpm exec tsc -b packages/ui`: no
errors. See the receipt for the Electron run.

## Bottom alignment (ledger row 2123)

Clean-room, behaviour only. The bottom pane (the terminal) can be aligned four ways over the window's columns:
**Centre only** (the default; the terminal stays in the conversation column exactly as before), **Centre and left**,
**Centre and right** and **Full width**. Left is the sidebar (and a left-docked side pane), centre is the conversation
and right is a right-docked side pane. A column the mode does not span runs to the bottom of the window beside the
bottom pane and so owns its lower corner. A hidden column contributes nothing, so a mode that names it behaves as the
narrower one (and as Centre only when nothing else is visible). Settings > Appearance > Layout presets has a "Bottom
pane alignment" select; the choice is a renderer-local preference (`orvlet-bottom-alignment:v1`).

`lib/bottomAlignment.ts` holds the rules: `resolveBottomSpan`, `bottomGridAreas`, `normalizeBottomAlignment`,
`describeBottomAlignment`, and for the shell `resolveBottomDockTargets` (which of `sidebar`, `conversation`,
`side-pane` are spanned, or `null` for the in-column pane), `unionDockRect` and the preference store (mode and the
dock height, 140 px minimum, at most half the shell). When the workspace is in Code-only mode
(`conversationHidden: true`, where `conversation-column` is visually hidden while the side pane fills
the body), `resolveBottomDockTargets` always docks the terminal over `side-pane` (or `["sidebar", "side-pane"]`
when the alignment spans left/full and the sidebar is visible) so toggling Terminal in Code mode renders a
live bottom terminal without mounting a second terminal instance. When a mode spans more than the conversation
(or in Code-only mode),
`WorkspaceShellLayout` keeps the in-column panel collapsed (`AnimatedTerminalPanel` with `mountTerminal` false, so the
terminal is mounted once) and renders `BottomPaneDock`: the terminal laid over the bottom of the shell across the
union of the spanned columns, with a top resize handle. The shell carries `data-bottom-dock="<columns>"` and
`--workspace-bottom-dock-height`, and a stylesheet rule gives exactly the listed columns a bottom padding of that
height, so they end above the dock while an unlisted column keeps its full height. Terminal tabs and their processes
belong to the terminal registry, so switching modes remounts only the view.

Remaining: the dock does not animate open and closed (it appears at once); a conversation-pane layout that uses the
full-width bottom host keeps that host inside the main column, which the dock can overlap in a mode that spans only
part of it.

Executed: `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/bottomAlignment.row2123.test.ts`:
8 tests, 8 pass (spans, hidden columns, dock targets per dock side, union rectangle, stored preference);
`pnpm exec tsc -b packages/ui`: no errors. See the receipt for the Electron run.

## Real-app run (second pass)

ROWS=2119, 2120, 2122 and 2123 pass in the window: group menu names, Ctrl+F6 and Alt+Shift+Arrow, edge rails with boundary drops, and all four bottom alignments measured by rectangle.

## Narrow groups (council round 2 close-out, row 1580)

A stored ratio stays within 20-80%, and a divider drag or key step additionally never leaves a group narrower than 140px along
its axis when its parent can hold two (54px of group controls plus a tab that can be seen and grabbed); a pane too small for
two groups keeps the plain bounds. The observed failure (row 1580): at a 332px pane a drag to 90% left the right group 74px
wide, its tab sat under the group controls and the pointer drag grabbed a button instead. The same minimum applies at render time: the effective ratio of every split is the stored ratio clamped to the current size of the
areas (neither side under 140px while both fit), and the stored value is never changed, so a ratio saved earlier or a pane that
narrows later cannot squeeze a group, and widening the pane restores the stored layout. A group's tab strip never extends past its own box: the group bar has no minimum content width, so
the strip's drop area (the target of a tab dragged by pointer) lies inside the group and inside the pane. Below 110px (a container
query on the bar) the two split icons are replaced by one "Group actions" menu with labeled Split right and Split down
items, so the group's tabs keep the width; Close group stays in the bar. Every group's tabs stay reachable by pointer,
keyboard and the tab menus at any width.
