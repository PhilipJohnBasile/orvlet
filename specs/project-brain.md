# Project memory and briefs (row 2960)

Source: an earlier project's `projects.py` (MIT, owner-authored); code is Orvlet's (NOTICE.md).
`@orvlet/shared/project-brain` is pure over `GraphMemory` (`specs/graph-memory.md`); a caller persists `graph.snapshot()`.

- **Records.** `createProject`, `rememberTask` (status backlog/todo/in_progress/blocked/done/cancelled, priority
  low/normal/high/critical, owner, due date, `blockedBy`), `setTaskStatus` and `recordDecision` (proposed, accepted,
  rejected, optionally superseding an earlier decision). Each is a node with provenance; the caller names the writer
  (default `model`, so unverified).
- **Verified nodes are never overwritten** here: a node a source adapter ingested is refused with "must be updated by
  their source adapter".
- **Blockers.** `BLOCKED_BY`, `AWAITING` and `NEEDS` edges block a task. Writing a task again replaces its `BLOCKED_BY`
  edges; finishing the blocker alone does not clear the edge.
- **Brief.** `projectBrief` returns task counts, up to 10 next actions (unblocked in_progress/todo/backlog tasks, ordered
  by status, priority, due date, id), up to 10 blocked tasks with the blockers' labels, up to 10 active decisions
  (superseded and rejected ones leave), and a compact `context` text where unverified items carry `[unverified]`.
- **Session handoff & checkpoint workspace diff.** `handoffBrief` (`@orvlet/shared/agent-sessions`, with pure workspace
  snapshot and symbol diff helpers in `@orvlet/shared/workspace-snapshot`) compares the refreshed current workspace
  snapshot against the copied immutable checkpoint workspace marker (or session-start marker before the first checkpoint)
  with file + symbol-level diff across TypeScript, JavaScript, Python, and Swift. Whenever tracked files or symbols
  changed since the checkpoint marker, it emits the deterministic `must_inspect_changed_state` resume action.

## Status
Served by the `brain` MCP server (`specs/orvlet-brain-mcp.md`), with the bounded evidence bundle (`brain_evidence_bundle`) and `brain_session_resume`; the brief and the bundle are proven in a real app run.
