# Per-chat MCP server controls and reconnect (row 2069)

Extends "Connectors for this task" (`specs/composer-controls.md`) and the Session info Connectors section
(`specs/session-info-panel.md`). The runtime still owns the per-task set of turned-off servers
(`setTaskMcpServerEnabled`, `task-mcp-servers.ts`); this adds the actions beside each row and a
Settings action. No new runtime state, no polling and no hidden retry.

## Session info → Connectors

Each connector row (status dot, tool count and status text, unchanged) now offers buttons, in this order
(`connectorRowActions`, `session-info/connectorActions.ts`):
- **Disable in this chat** / **Enable in this chat** on every row. It sends the existing v4 command
  `setTaskMcpServerEnabled { server, enabled }` for the open task's root session. The runtime leaves the
  server's tools out from the task's next model step (a running turn included) and persists the set, so a
  setting reached the chat no later than its next idle point. A rejected command shows its reason in the
  section. Settings and other chats are unchanged.
- **Reconnect** on a failed or disconnected server that does not need a sign-in. It asks the project's Host for the status in
  `connect` mode (`listWorkspaceMcpServerStatuses({ mode: "connect" })`), which retries failed servers, then
  re-reads the rows. It runs only when the user presses it.
- **Sign in** instead of Reconnect when the server's failure is an OAuth one (`oauth_authorization_failed`,
  `oauth_consent_required`, `not_authenticated`) or it carries a pending authorization; **Edit** on a failed
  or untrusted server. Both open Settings → MCP; sign-in and editing stay there.
- A server turned off for this chat offers only **Enable in this chat**.

## Background tasks pane

The task's background-work panel (`BackgroundTasksSidePane`) carries the same Connectors body above
the running/finished lists (`data-testid="background-tasks-connectors"`). It reads the same
status-only listing, joins the task's own switch-offs and tool counts, and runs the same toggle,
reconnect and sign-in/edit actions, so a chat's MCP servers are reachable from the panel the row
names. The connection pool is still per project Host; the per-chat switch changes the task's tool set
and never another chat's.

## Settings → MCP

**Reconnect for open tasks** reconnects the servers for every live task of the window in turn
(`reconnectAllLiveTasks`): local tasks that are running, starting or holding background work or a request
(`collectLiveTaskTargets`). Tasks of one project share its connection pool, so the connect runs once per
project and its outcome is reported against each of that project's tasks. Projects are connected one at a
time. A failure is reported as "<task title>: <message>" for each task it affects; a server still failed
or disconnected after the retry is a failure too ("<server> did not reconnect"), and nothing is retried.
Remote projects are skipped (their connections belong to their own Host).

## Not in this build

Orvlet keeps one MCP connection pool per project Host rather than one per chat, so "Reconnect" reconnects the
project's servers and the Settings action iterates projects, naming their tasks.

## Verification

Executed: see `docs/parity-workstreams/receipts/thinkrail-20261026/row2069/README.md`.
Not run: a real Electron window with a failing MCP server.
