# View-only subagent sessions

Each subagent run is its own session. The parent transcript links to it, and it opens read-only.

- The Agent tool-call row in the parent transcript shows an "Open on the right" link when the row
  has a `childSessionId` (`ConversationAgentToolCallRow`, test id `TID_V4_SUBAGENT_OPEN_SIDE_PANE`
  plus the child id). Without a child id there is no link.
- Activating it calls `onOpenSubagentSession` with the root, parent and child session ids, the
  subagent type and the row title; `openSubagentSessionSidePane` opens one `subagent-session` side
  tab per child (re-opening focuses the existing tab).
- `SubagentSessionSidePane` mounts the child's `SessionPane` with `readOnly`: no composer, and every
  command dispatch is refused ("This task is read-only."). Workspace file rewind is the only
  allowed exception (`allowWorkspaceFileRewind`).
- The tab carries the workspace identity and remote session id of the parent; it never merges by
  path alone.

## Verification

`packages/ui/test/subagentViewOnlyLink.row2405.test.tsx`: link render and click payload, no link
without a child id, one tab per child, read-only mount. Not run: packaged Electron with a real
subagent run.
