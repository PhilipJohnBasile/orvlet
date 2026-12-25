# Visible editor workspace

## Product behavior

Orvlet's built-in editor is a primary working surface. A labeled workspace bar exposes
only Chat and Code; the project tools (Files, Search, Changes, Terminal, Run and Preview)
are direct cards in the side pane's **Tools** landing, without a hover-only control, a
toolbar overflow menu or a trip through Settings. Preferences remain in Settings. The presentation
uses Orvlet's semantic colors, compact typography and existing controls, taking the
user's preference for Panic Nova's clear editor-centered workspace as a design
reference without copying its code or assets.

Code opens the current project's existing Files navigator and gives the existing
editor/tool tab area the full available content width. Chat restores the conversation
and its previous split layout. Both surfaces stay mounted: switching views must not
discard an unsaved file, clear a chat draft, restart a terminal or detach a browser.
The Code view with no open tabs explains how to choose a file and offers Files and
Search. Opening a file uses the existing `openMode: "edit"` route. File tabs, save,
find/replace, conflict handling and diagnostics remain the genuine existing editor.

Code and the docked side pane expose **Split right** and **Split down** using the
same tab groups (`side-pane-layout.md`). A new empty group offers Files and existing
tools, accepts subsequent opens, and resizes by pointer or keyboard in either axis.
Closing a group merges its tabs into the remaining group, preserving unsaved drafts,
terminal sessions and browser identity. Splitting never implicitly starts a tool.

Files explicitly opens the current project's navigator, including when the sidebar
was collapsed. Search, Changes, Run and Preview call the existing pane actions.
The Tools landing's Terminal card opens the existing terminal tab; the Chat bottom
terminal keeps its own existing toggle and shortcut. Selecting a sidebar task in the same workspace while Code
is selected reveals that chat on the right, with Code on the left. Code retains its
original task/draft owner for both tab visibility and commands; the selected chat
has its own session owner. Subsequent sidebar selections replace the displayed chat,
not the editor context. A captured draft becomes a persisted task only when its exact
owner ID matches the newly persisted task; selecting another task never promotes it.
Conversation tab selection and pane focus synchronization preserve the same Code
presentation. Focusing the revealed chat, including its automatic composer focus,
must not be interpreted as an explicit switch to the Chat-only view.
The editor's Side chat action uses its captured task's existing registered controller
and explains when that chat must first be opened. Explicit Chat returns to the normal conversation layout;
Code returns to the full-width editor. New task and cross-workspace task navigation
return to Chat; switching to
another main section does not replace the workspace's editor/tab state. The toolbar
does not repeat the project name (the sidebar and tab strip show it), and it keeps only the Chat/Code selector and the Chat layout
menu so the top of the window stays uncluttered; there is no `workspace-project-tools-menu`
ellipsis in the toolbar at any width. The side pane's Tools landing lists every tool as a
direct card in one scrollable grid — Files, Find in files (Search), Changes, Terminal, Run
and Debug, Preview, New page, Temporary session, Side chat, Background tasks, Whiteboard,
Design canvas and Developer tools, subject to the same availability rules as before — with
no nested **More tools** menu; Manage plugins and Manage MCP servers are direct buttons in
that panel's Plugins and MCP servers section. Each card calls the same owner callback as
before and is `aria-pressed` while its pane is open (Files while the sidebar file tree
shows, the others while their side-pane tab exists for the task); keyboard shortcuts are
unchanged. Capability rules are unchanged: Changes, Terminal and Run and Debug only with
coding enabled (Run and Debug only for a local workspace), Preview only with the embedded
browser. A disconnected project disables the Code selector with the reason as its
description. The Chat/Code selector keeps its labels at every width. The toolbar has no fill or bottom border
of its own and shows the same window surface as the sidebar. The workspace header and the open-task
tab strip at the top of the conversation frame are part of the same top chrome band: the frame has no
fill, so they show the window surface like the sidebar in light and dark, and each main view below
them paints the content surface (`bg-background`); the header's (or tab strip's) bottom border is the
single seam between the top chrome and the content (DESIGN.md). Code
mode is a window/workspace presentation choice, initially Chat;
it grants no filesystem, execution, model or network authority.

The Files pane header carries an **All / Changed** mode switch whenever Git status is
available for the workspace (row 2215). **All** is the usual file tree. **Changed** keeps only
the working-copy changes and their parent folders, with each file showing its status letter
and its added/removed line counts (staged and unstaged totals combined); in both modes the
tree marks changed files and the folders that contain them. The Changed label carries the
number of changed files. A **collapse-all** control in the header closes every folder.
Change paths are matched through their workspace-relative path, so a repository root that Git
resolved physically (for example `/private/var` for a `/var` workspace) never hides a change.
The mode is a view filter only — it changes which rows are shown, never what the tree can
open or edit. The expanded folders and each mode's scroll offset are remembered per workspace
under the identity rule and restored after a mode switch, a workspace switch and a reload;
the lazy children of a restored folder are loaded again.

## Ownership and boundaries

`App` owns the window-local Code presentation and its captured task scope;
`WorkspaceShellLayout` projects it and issues presentation transitions. A different
workspace identity never inherits this captured scope, including remote workspaces
with the same filesystem path. Tab activation follows the same identity rule
(`workspaceIdentity?.trim() || workspacePath`): activating by path without an identity
selects only the local workspace at that path, never a same-path remote tab, so a local
task remains reachable from its remote same-path workspace. This presentation is not a
new session or task owner.
`useAppPanels` remains the only
owner of pane/tab state, `WorkspaceSidebar` owns its Files projection, and the
existing file draft store owns unsaved text. The body panel group changes only
visibility and available width; it preserves DOM identity and the saved split sizes.
Code alone keeps the conversation laid out at its last width but out of flow, invisible and inert
(`styles.css`; the width is published while it is shown), so its rows, measurements and scroll offsets are not
reset; inert still drops its focus. The group remembers the last scroll offset of each scrolled
element in the conversation and its last focused element while the conversation is shown; when the
conversation is shown again it restores those offsets (re-applied for 600 ms while the timeline
re-lays out, unless the user scrolls, clicks or types) and returns focus to that element when focus
is nowhere else (`useConversationStateAcrossCodeFocus`). Transcript disclosures (a tool call's
"Worked for…" group, the "Activity & checks" card) keep their expanded state across the switch even
when their virtualized row is re-rendered (`useRememberedDisclosure`, window-local, in memory, keyed by task and row).
Chat/Code and side-pane transitions paint no blank frame: panel visibility is
reported in the same commit as the presentation change that opens it (never a
frame where the conversation is already hidden but the pane is still invisible),
and while Code alone is shown the body panel group keeps the layout identity and
saved sizes it had in Chat, because the effective dock is unobservable until the
chat is revealed beside the editor. A code preview that already rendered its heavy
body keeps it mounted while its pane reopens or Code takes focus; the narrow-width
gate only defers heavy content that has never rendered. The same-commit rule also
covers first-open content and projected split geometry (row 1609): the side pane's
first-open latch is taken during render so the first painted frame of the first
open — including Chat→Code, which opens the pane — already contains its tabs, and
the chat area reports its full-width bottom boundary in the layout phase so the
shell sizes the top/bottom containers before the revealing commit paints. (Root
causes found 2026-10-19: both were passive-effect reports, which painted one
empty-pane frame on first open and one old-sizes frame — bottom pane clipped,
then a jump — when a full-width bottom split crossed Chat↔Code.)
Leaving Code while the side pane is closed in Chat closes the pane as a presentation change,
not as a user close: the pane collapses in the layout phase of the commit that leaves Code,
without the size transition, so Code→Chat is one frame like Chat→Code. (Found 2026-10-20 by
the pixel instruments below: the pane first painted back at its saved Chat width — 928 px to
328 px in one frame — and only then slid shut over ~200 ms, a snap followed by a slide.) A
close the user asks for (side pane toggle) keeps its animated collapse. While the pane is the
Code view's main surface it does not fade: its opacity changes without the 200 ms transition the
side pane next to Chat keeps. (Found 2026-10-20 in the light-theme filmstrips: on every Chat→Code
the pane faded in from opacity 0 over the window's translucent background, so the whole work area
went grey and brightened over 5–7 frames, first open and repeat alike; in the dark theme the
background is near the pane's colour, so the same fade did not register.) The side pane's
content-width lock (which holds the content at its final width while the panel slides open)
is decided in the layout phase and applies only to a panel that still has to grow: a panel
that is already at least the lock width when it becomes visible — the first Chat→Code, where
Code focus shows it full width at once — is not locked. (Found 2026-10-20 in light theme:
the first Chat→Code painted the pane content at the Chat width inside the full-width Code
pane for ~18 composited frames, ~200 ms, with the window frame showing beside it; dark
theme hid it because the frame and the pane share near-black surfaces.)
The hidden conversation and hidden sidebar projections are inert and absent from
accessibility navigation. The collapsed sidebar is likewise inert. Resize
auto-collapse must not hide the Files navigator or editor because Chat is hidden.
The owning Host and `IFileService` retain all read/write behavior described in
`file-editor.md`, including containment, atomic saves and conflict checks. Remote
identity/session routing stays unchanged. No new service, duplicate editor, model
request, automatic command execution, data migration or forced layout reset is added.

## Moving working areas

Code and Chat expose compact header drag handles with equivalent keyboard menu
actions to move an area left or right. Dragging a working area over the left or right
half of the workspace shows a destination preview and moves the existing area on
drop. Moving an area reveals both Code and Chat. Escape or dropping outside cancels.
The normal side-pane dock preference is unchanged by this temporary Code layout.
Tab drags within the editor retain their existing group-movement owner and meaning;
an individual tab drag must not silently move all of its sibling tabs. The two area
headers move whole working areas and are named accordingly. No content is copied,
no file is saved, and no model or tool is run by arranging the workspace.

Whole-area grips use a scoped in-app pointer gesture, not native HTML/OS dragging. A primary
pointer must move at least 8 CSS pixels before the preview opens. The shell-local gesture hook
owns only the pending/active pointer transaction; App remains the owner of accepted Code
presentation. Pointer capture and document listeners keep the gesture continuous over the
preview. Release commits only inside the current work-area bounds, in the same workspace,
while editing is allowed. Other pointer IDs cannot change or finish the gesture. Escape,
pointer cancellation, lost capture, window blur, source unmount, workspace change or a new
read-only state cancels it. Old cleanup callbacks cannot cancel a newer gesture. The grip keeps
keyboard focus; its adjacent placement menu remains the keyboard alternative. Native file,
task and individual tab drag handlers are unchanged.

## Verification

- Visible toolbar actions invoke the correct existing owner callbacks, with accurate
  pressed states, disabled reasons and readable labels.
- Code/Chat transitions preserve mounted contents and prior split widths; focus cannot
  enter the hidden conversation. Left/right docking and narrow windows remain usable.
- Flicker acceptance (row 1609): `tests/fixtures/ui-flicker-real-app.mjs` samples every
  painted frame of Chat→Code, Code→Chat, side-pane open/close/reopen and split, asserting
  no blank frame, no empty-pane first-open frame, stable body-group identity and retained
  conversation/panel DOM nodes; its hide/restore leg
  (`ui-flicker-hide-restore-helpers.mjs`) splits a pane, hides and shows the real window and
  records remount, blank-frame, restore-duration, draft and scroll data (no bound is stated
  for hide/show, so only renderer survival and draft preservation are asserted);
  `ui-flicker-pixels-helpers.mjs` adds, per transition, the compositor's own frames (Chromium
  screencast, every frame): no frame may have more than 8% of its pixels outside that pixel's
  before/after luma range widened by 40 (a white, black or foreign-colour flash), no one-frame
  width bounce or overshoot, no snap inside an animated resize (one step over 40% of the
  travel while the rest animates) and no layout shift without recent input; an unsent
  composer draft survives every transition. `ui-flicker-state-helpers.mjs` adds a panel move
  ("Move to group N" from a side-pane tab's menu) and a Chat→Code→Chat round trip that asserts the
  conversation's scroll offset, composer focus and a tool disclosure's expanded state are kept.
  It runs in light and dark (`ORVLET_FLICKER_THEME`) and with GPU compositing (`ORVLET_FLICKER_GPU=1`);
  `ORVLET_FLICKER_RECORD_ONLY=1` records the numbers without failing (baselines);
  `sidePaneFirstOpenFlicker.row1609.test.tsx`,
  `animatedResizablePanelFlicker.test.tsx` and the boundary-phase test in
  `conversationSplitOwnership.test.tsx` cover the same-commit rules at unit level.
- In an isolated real app, open Code from a new project before sending any prompt,
  choose a source file, edit/save and check actual disk bytes, use search, switch back
  to Chat and Code with an unsaved draft, then verify the draft is retained. Verify
  terminal and review open through the visible controls. Never use the user's files
  as edit fixtures.
- Layout acceptance in the isolated real app
  (`tests/fixtures/editor-workspace-layout-real-app.row1578.mjs`): a Code area narrower than
  578 px in light and dark keeps the Chat/Code selector inside the toolbar without
  clipping or overlap (the toolbar has no tools overflow menu at any width), and the side
  pane's Tools landing offers Files, Find in files, Changes, Terminal, Run and Debug and
  Preview as direct cards; the Files
  navigator and the editor visible, and reveals the chat beside a retained editor; the Code area
  moves right and left through its placement menu, is dragged to its 240 px minimum, is split into
  two groups whose controls stay inside the pane, accepts a file-tab drop from one group onto the
  other at that width, and merges on Close group; a separate task window shows the read-only
  pop-out with Code and Files working, area-move controls disabled and the owner window's layout
  unchanged; the Summary detail level keeps the Changes and Terminal cards visible but disabled
  with their Code-mode reason (Run and Debug is unavailable), and Detailed restores them.
- Run typecheck, lint, architecture and workspace freshness checks. Record source,
  unit, real-app and installed-app evidence separately in the parity ledger.
