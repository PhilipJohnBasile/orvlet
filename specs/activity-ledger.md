# Activity ledger

Ledger row 2784. One searchable local list of what agents did on this Mac, owned by the Local Host.

## What is recorded
When a turn of a local task finishes, the Host reads the turn's completed tool calls (`deriveActivityEntries`,
`packages/shared/src/activityLedger.ts`) and appends entries to `<orvlet data root>/activity-ledger.jsonl` (mode 0600):
- **file**: Write, Edit, MultiEdit, NotebookEdit and ApplyPatch paths.
- **page**: WebFetch URLs and URLs in browser-use `node_repl` code, as host + path (credentials, query and fragment dropped).
- **app**: computer-use tools that name an app.
- **message**: Mail drafts, Messages sends, calendar events and similar: recipient and subject only, never the body.
- **command**: Bash commands (secret-redacted, bounded).
An entry has time, task, project key (`workspaceIdentity?.trim() || workspacePath`), tool, one-line summary, subject and an undo note. Remote tasks are never recorded. Ids are stable per task, call and subject, so a repeated read adds nothing.

## Storage and retention
- The ledger keeps the newest 20,000 entries. Older entries are dropped from disk, not only from the list: once the file
  holds more than 20,000 + 5% entries, the next record rewrites it to the newest 20,000. The export signs only what is
  kept, so an entry that has aged out cannot be exported any more.
- Every rewrite (trim or `forgetActivity`) writes a temporary file (mode 0600) and renames it over the ledger, so a reader
  never sees a partial file. Appends and rewrites take the ledger's file lock (`activity-ledger.jsonl.lock`), because each
  window's Local Host may write the same file.
- The Host keeps the parsed file in memory and re-reads it only when the file's inode, size or modification time
  changed, so polling the list does not re-read the whole file and an append by another Host is seen on the next call.

## Search, undo, forget, export
- `IActivityLedgerService` (channel `activityLedger`): `listActivity({ text, kind, taskId, since, limit })` newest first; every search word must match the summary, subject, tool or kind.
- Undo "where possible": a file entry says its change can be put back from the task's checkpoint timeline (`specs/checkpoints.md`); other kinds say plainly that Orvlet has no undo (a sent message cannot be recalled). The ledger does not restore files itself.
- `forgetActivity` deletes the record of one entry, not the action.
- `exportActivity(query)` returns the canonical text (`canonicalLedgerExport`), its SHA-256, and a signature by the audit key (Secure Enclave P-256 when available, else the software Ed25519 key, same store as `specs/audit-log.md`) with the key id and public key; `verifyAuditSignature` checks it. Nothing is sent anywhere.

## Interface
Settings → Audit log → **Activity ledger**: search box, kind filter, count, entries with their undo note and **Forget**, **Export signed**.

## Verification
`packages/shared/test/activityLedger.row2784.test.ts`; `packages/services/test/activityLedgerService.row2784.test.ts` (recorded once, remote skipped, query stripped, signed export verifies and tampering fails, forget, one read for repeated lists, external append seen, trim after record); `tests/fixtures/activity-ledger-real-app.row2784.mjs` (real app).
