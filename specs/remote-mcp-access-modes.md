# Outside-agent access modes and orchestration tools (row 3061)

Extends `specs/remote-mcp-oauth.md`. An approved outside MCP client (a grant) has an **access mode** and a
**scope**. Both are stored on the grant, chosen only by the user in Settings → Remote control → MCP endpoint,
and read again at every tool call, so a change or a revoke applies to the very next call.

## Modes

| Mode | Default | What the client can do |
| --- | --- | --- |
| `read` | yes, for every approval and for grant files written before this row | Tools declared as reads: `list_workspaces`, `list_tasks`, `get_task`, `read_transcript`, `list_models`, `wait_for_task`. Each is `readOnlyHint: true`. |
| `supervised` | no | Reads, plus `start_task` and `send_message`. Each call shows Orvlet's confirmation sheet; nothing happens until the user confirms it. New tasks run in `plan` mode. |
| `full` | no | Everything: also `interrupt_task`, `update_task` (title, pin, archive), `create_batch` (at most 5 tasks), `cancel_batch`, `list_scheduled_tasks`, `manage_scheduled_task` (enable, disable, run now). Starts and messages skip the per-call sheet because the user chose Full; each task's own tool approvals still apply. |

A mode never lists, and never runs, a tool it does not admit (`tools/list` shows only admitted tools; a call to
another tool is an MCP tool error and does not reach the bridge). Read-only passes only tools declared as reads.

## Task-mode ceiling

`supervised` caps a started task at `plan`; `full` at `ask` (Ask before changes). The client's requested mode is
lowered to the ceiling and the answer says so (`mode_lowered_from`). Orvlet never offers Full access or
Edit automatically to an outside client. A message to a task never changes the task's mode.

## Scope

A grant's scope is the projects (workspace keys, `workspaceIdentity?.trim() || workspacePath`) the user turned on
for it, plus the tasks the grant started itself (remembered on the grant). Every tool that starts, steers,
stops, changes or schedules work checks its target against the scope before anything reaches a window:
`start_task`, `create_batch` and the scheduled-task tools check the project; `send_message`, `interrupt_task`,
`update_task` and `cancel_batch` check the task's project as the app lists it, or that the grant started it.
A target outside the scope is refused with a plain message and changes nothing. The read tools keep the
read-only endpoint's behavior: they read what the user has open in Orvlet. A remote project is matched by its
identity, never by a folder path alone.

## Where each part runs

- `packages/shared/src/mcp-access.ts`: modes, tool classes, ceiling, scope checks (pure).
- `remoteMcpTools.ts` (Main): gating, scope, `wait_for_task` (polls `tasks.read` once a second, at most 120 s, and
  stops at settled, a pending approval or question, or revoke), batches (in memory per grant, at most 20).
- The window answers the new methods through the same services the interface uses: `tasks.interrupt` sends the
  conversation's own Stop command through the task's lease; `tasks.update` calls `renameTask`, `setTaskPinned`,
  `archiveTask` / `unarchiveTask`; `automations.list` / `automations.manage` call the agent service's
  `listAutomations`, `setAutomationEnabled`, `runAutomationNow` for the project. These are window-only bridge
  methods: Main asks them in process after mode and scope admitted the call; the socket used by
  `orvlet mcp serve` cannot name them.
- `tasks.start` and `tasks.send` for a full-mode grant go through `McpBridgeController.handlePreApproved`, an
  in-process entry that skips only the confirmation sheet. The socket path is unchanged and always confirms.
- Storage: `access: { mode, workspaces, launched }` on each grant in the sealed grant file. Missing means read only.

## Settings

Each approved client shows Access (Read only, Supervised, Full) and, for the two writing modes, one switch per
project open in this window. Changing either saves at once and returns the refreshed list. Revoke is unchanged.

## Verification

`tests/remote-mcp-access.row3061.test.ts` covers the modes, ceiling, scope on every tool, batches, scheduled
tools, `wait_for_task` and a downgrade between calls. The real-app run is
`tests/fixtures/remote-mcp-access-real-app.row3061.mjs`.
