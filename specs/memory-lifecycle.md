# Memory time travel, forgetting, backups and audit (row 2965)

Source: an earlier project's `audit.py`, `backups.py` and `forget.py` (MIT, owner-authored); code is Orvlet's
(NOTICE.md). `@orvlet/shared/memory-lifecycle` is pure over `GraphMemory` (`specs/graph-memory.md`); the caller persists the
log and the restore points.

- **Audit log.** Append-only entries `{seq, at, actor (model|user|system), action, subject, data, prev, hash}`; `hash`
  is the SHA-256 of the canonical entry including `prev`, the hash before it (the first links to 64 zeros).
  `verifyAudit` walks the chain and reports the first entry whose content, link or sequence number is wrong, so an edited,
  dropped or reordered entry is found.
- **Restore points.** A full graph snapshot with its SHA-256 and counts. `recoverRestorePoint` verifies the checksum first
  and returns a **separate** graph; the live graph is never touched. The newest 10 are kept. A point whose content no
  longer matches its checksum is refused and not written back.
- **Time travel.** `pointAsOf(points, time)` is the latest restore point made at or before the time (none: null; an
  unparsable time is an error). The brain is read as that point held it; nothing is rewritten.
- **Forgetting.** `forgetMemory` removes a memory and its edges and embedding and writes who did it and why. Verified
  evidence needs an explicit override; a refusal is itself audited.

## In the `brain` MCP server (`specs/orvlet-brain-mcp.md`)
The file holds `{version: 2, graph, audit, restorePoints}` (a version-1 bare snapshot still loads). Every write tool
appends an audit entry with actor `model`. Tools: `brain_forget`, `brain_restore_point`, `brain_as_of` (read-only,
project brief at a time), `brain_audit_verify`, `brain_audit_recent`. A broken audit chain on load makes the server refuse
writes and leave the file untouched. Tests: `tests/memory-lifecycle.row2965.test.ts` and
`tests/brain-mcp-server.row2971.test.ts`; real app run: `tests/fixtures/brain-mcp-real-app.row2971.mjs`.
