# Discoverable workbench controls

## Behavior

The task header presents a grouped, icon-led task menu, a compact task context
panel, and an accessible entry to the side area's tools. These surfaces expose
the existing workbench commands and user data. They do not create alternate task,
artifact, attachment, worker, plugin, or browser stores.

The task menu groups identity actions (Rename and Pin), continuation and side-chat
actions, sharing and Copy, pane/window placement, Open in, and Archive. Advanced
actions remain available in a secondary group. Continue in separates a new chat
from a new worktree. Copy separates the task link, Markdown and working directory.
Open in uses available platform applications and the existing file-manager path.
Every available item invokes its existing owner. Unsupported actions show their
reason or are omitted; no inert success affordance is added. Existing confirmation,
export redaction, archive Undo, read-only task-window, and remote-task guards apply.
Archive from the task menu asks for confirmation, then archives through the task's
own workspace service and joins the sidebar's closed-task stack and Undo toast
(specs/sidebar-organization.md), keeping the task's workspace identity and remote
session. A failed archive is reported and never offered for Undo.
Add scheduled task opens the existing creation form after its saved-task list has
loaded and the existing limit guard has run. Opening the form never saves a schedule,
copies private chat contents into it, or submits a model request.
Move to right pane places the existing primary task binding in a right-hand pane
and reveals a fresh draft on the left; it does not fork, restart or submit the task.
The shell's existing pane owner performs the transition. A task already in a
secondary pane, a persisted multi-task group, or a full layout reports the action
unavailable instead of duplicating the session. Sidebar Open in right pane retains
its existing placement and focus rules for other tasks.

The context panel shows the workspace name, real change totals, task outputs,
worker activity, and source attachments. Counts are derived from the authoritative
task/conversation projection or existing service queries. Loading, missing and
failed data remain distinguishable from an empty successful result. Completed and
failed workers must not be merged into an invented success count. Output and source
links open the existing preview or detail flow. Add controls use existing explicit
file/attachment actions; they never fabricate transcript-derived output records.

The side area's new-tab surface offers every tool as a direct card — Files, Find in
files, Changes, Terminal, Run and Debug, Preview, New page, Temporary session, Side chat,
Background tasks, Whiteboard, Design canvas and Developer tools as available — with no
nested More tools menu; Manage plugins and Manage MCP servers are direct buttons in its
Plugins and MCP servers section. The landing's heading, and the empty pane group's list heading,
read **Tools**. A card may carry a short description of what it opens: its tooltip is the
disabled reason when there is one, otherwise the description, otherwise the label, and when
the landing is wide enough the description also shows as a muted second line. Suggestions and recents are drawn from real workspace data. The
plugin/MCP list uses installed capabilities; merely opening the page or list never
installs, connects, or invokes a tool. Choosing an entry navigates to its existing
surface or prepares an explicit action through the existing approval path.
Use in chat inserts a structured plugin reference into the selected task composer
without submitting it. Existing chats use an immediate session-scoped request;
a missing composer refuses the request instead of queuing it for a future draft.
Read-only controls expose the same reason as their existing workspace owner.

## Ownership and boundaries

User action -> UI hook / request -> existing workspace or platform owner -> state
transition -> existing event / projection. Local popover and focus state are the only
new UI-owned state. Main still owns windows/processes; the window Local Host and
conversation runtime own task data. Clipboard and file-manager operations use
IPlatformService. UI queries services through workspace hooks.

All requests carry their actual task/session and workspace route. Workspace identity
is workspaceIdentity?.trim() || workspacePath, and remote session identity is retained.
Changing the active task invalidates stale asynchronous results. If the target task was
archived or deleted elsewhere while the menu or a dialog it opened was open, the owning
service refuses the stale write (a title write to an archived task index row is rejected)
and the failure is reported; the task stays archived and no window resurrects it into the
active lists from the stale result. Merely opening a menu
or panel does not execute model or plugin requests or contact suggested websites.
There is no persisted-data migration and no change to authorization or entitlements.

## Presentation and acceptance

Main Chat exposes its split actions through a compact **Chat layout** menu beside
the Chat/Code selector in the workspace toolbar. The menu names **Split right**
and **Split down**; these actions target the currently focused conversation pane.
An empty chat has no standalone split-action row. Pane-local Close, cross-workspace
identity, external-agent and loop controls remain in their existing pane header.
Code and side-pane editor splits keep their own existing controls.

The chat workbench remains the sole split owner. It renders the menu into a toolbar
slot rather than copying its focused pane, scope or capacity into the shell. The
menu uses the same availability as the existing split commands: desktop foreground
workspace, main window, writable focused task, and fewer than four panes. Unavailable
directions are disabled with an explanation. Opening or dismissing the menu creates
nothing; selection invokes the existing focused-pane split path. No persistence,
remote identity, task routing or command admission behavior changes. The trigger
stays beside the view selector; the project tools are direct cards in the side pane's
Tools landing (specs/editor-workspace.md).

Use Orvlet's semantic typography, colors and existing menu/popover controls. Grouped
menus support mouse, keyboard, focus restoration and Escape. Popovers fit the viewport;
narrow panes wrap or stack without covering the composer. Validate dark and light modes.

Required checks: action dispatch and disabled-reason tests, projection/data derivation
with empty/loading/error cases and workspace switching, production typecheck, lint,
architecture and freshness checks. Actual Electron acceptance must exercise the menu
submenus, task panel and new-tab actions with a disposable local profile, including
narrow pane layout. Installation and acceptance are separate from source integration.
Do not promote ledger assessments from visual resemblance or source tests alone.

Implementation-specific ownership and verification are recorded with the UI receipt;
this specification defines requested behavior before its implementation.
