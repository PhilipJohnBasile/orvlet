# Task links

## Behavior

Task header, task-list and grouped-task menus offer **Copy task link** as a top-level action
beside conversation copying, without requiring the Developer submenu. A link is
`orvlet://shortcuts/open-task?id=<id>&workspace=<key>`,
where the key is exactly `workspaceIdentity?.trim() || workspacePath`. URL encoding preserves
Unicode and punctuation. Links contain no prompt, credential, approval, remote connection
configuration or transient remote session ID. Copying is an explicit clipboard action.

Opening a link selects the saved task in an already open workspace. Main waits for a ready main
window on cold start, asks the existing window relay for its projects, matches the exact key, and
sends the existing `tasks.open` command to that window. The renderer resolves the workspace's
current service connection and reads `orvletTaskService.getTaskMeta`. It verifies both the returned
task ID and canonical workspace key before using the existing task-selection event. This supports
older and archived tasks without depending on the Agents page's recent-task filter. Main focuses
the window only after successful admission; it never owns or reconstructs task state.

No folder is opened, remote connection established, task created, provider request sent, mode
changed or approval answered by link handling. A restored but disconnected remote tab fails
closed. Missing/deleted tasks, unknown workspaces and failed metadata reads show a bounded English
failure. The user can open/connect the workspace normally and try the link again.

## Contracts, ordering and stale work

- The shared shortcut parser validates the task ID, one nonempty workspace key up to 4096
  characters, and rejects duplicate/unknown query parameters, URL credentials, port, fragment and
  control characters for task links. Path-shaped keys are opaque exact identities, never filesystem
  instructions. Existing Ask/Search links retain their contracts.
- The internal Main-to-window `tasks.open` command has a separate runtime-validated schema with
  optional `workspace`. Scoped shortcut requests use the current workspace services and a fresh
  metadata read. The external MCP `tasks.open` method remains ID-only and strictly rejects a
  `workspace` field, so its legacy routing can never silently discard a supplied identity.
- Shortcut-origin `tasks.list` and scoped `tasks.open` are allowed while the external MCP bridge
  switch is off. Only Main creates this trusted origin; no new network listener or capability is
  exposed. A link is navigation, not tool execution.
- The renderer captures the selected project and service connection at admission. Project removal,
  disconnection or service replacement while the read is pending invalidates it. Late results after
  unmount, timeout or invalidation never navigate. Read failure never falls back to a local service.
- The relay retains its request ID, sender-window validation and timeout. Main uses one bounded
  action deadline. Read-only discovery isolates a failed window response; it cannot discard an
  accessible exact owner in another window. Exact-owner candidates are visited front to back,
  sequentially. Main stops at the first accepted navigation and focuses only that window.
- A candidate can be skipped only when the relay knows the request was not delivered or the
  renderer explicitly refused it before navigation. A transport failure or lost/late response
  with uncertain delivery stops the action; it must not cause duplicate navigation in another
  window. No task-open mutation is broadcast, and no retry changes workspace identity.
- Legacy ID-only links remain accepted. Main resolves their task listings across ready windows and
  refuses an ID present under different workspace keys; a unique listed target uses the same
  scoped opening path. If a window's listing fails, uniqueness cannot be established and the
  legacy link is refused. A legacy link to an unlisted old task needs a newly copied scoped link.
- No storage migration or new task cache is introduced. Existing links and persisted tasks remain
  unchanged. Current remote session IDs come only from the window's live service resolution.

## Acceptance

Focused checks cover URL round trips/refusals; exact workspace routing; same ID across Hosts;
same filesystem path with different remote identities; old/archived/deleted metadata; disconnected
and replaced connections; cold-start readiness; bounded timeout and no navigation from stale
reads. Real Electron acceptance must click Copy task link, read the actual clipboard, dispatch
that exact link through the Main parser/controller/relay, and observe the existing task-selection
path using real persisted Host metadata. Text assertions belong to the selected task pane; a
sidebar hover preview of another task cannot satisfy or ambiguously duplicate that assertion. Record unavailable-target refusal and no provider/task
creation side effects. A real remote machine and packaged LaunchServices registration are separate
gates from an isolated source-app fixture.
