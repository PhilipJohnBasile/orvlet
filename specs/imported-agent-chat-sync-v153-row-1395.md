# Imported agent conversation synchronization

## Scope and ownership

Instructions, rules, skills and MCP declarations remain owned by the workspace Host's config
inheritance service. That service resolves them again when a task starts or resumes, according to
`specs/config-inheritance.md`. This document covers the separate imported conversation path.

The user selects each external conversation to import. Orvlet stores it as an inert local history;
the imported tool calls, permission decisions, model settings and approvals are never replayed.
Conversation reads stay local and read-only. Orvlet never discovers or imports new conversations
without the user's selecting them.

## Cursor reader boundary

The CLI `/import cursor` command reads the selected machine's Cursor `state.vscdb` from its known
macOS or Linux location. Cursor's `cursorDiskKV` schema is private and may change; unknown tables or
records produce an actionable failure or a skipped-record count. The database is opened read-only
and accessed from a worker thread so a slow or locked database does not block the TUI. Listing is
bounded to the 100 most recently updated composer conversations. Reading a conversation follows
only that conversation's header-referenced bubble keys; it does not scan unrelated files. Cursor's
files are never written.

The worker accepts only a database path, a list request or a validated composer identifier. Its
response is data validated and converted by the existing pure functions in
`packages/shared/src/task-bundle-cursor.ts`. The task bundle then follows the existing atomic,
inert `/import` commit path.

## Changed conversations and duplicates

The imported task needs a stable external source identity before it can be refreshed. The key must
include the source kind and native conversation ID, and its local owner/workspace scope; matching
filesystem paths alone never merge sources. An unchanged source is a no-op. A changed source must
update the same imported task atomically, retaining Orvlet-authored continuation messages and their
parent links. The source revision is committed with the transcript so retrying a failed refresh
cannot duplicate messages. Missing or unrecognized source records leave the last imported history
intact and report the source problem.

Only the source conversation explicitly imported by the user is eligible for automatic refresh on
its next task start or resume. Orvlet must not scan for additional chats. Refresh must not replace a
running session, widen tool approvals, change workspace identity, or overwrite user-authored task
history. If a safe atomic merge cannot be established, the old task stays intact and the refresh
reports that it needs review.

## Verification boundary

Reader tests use a temporary synthetic SQLite database and exercise read-only access, ordering,
limits, inline and split bubble storage, malformed rows, and missing databases. Import tests exercise
the command path and atomic update/duplicate behavior with the actual session-store adapter. These
tests prove the recognized fixtures only; they do not establish Cursor's private schema for every
release or replace real-app acceptance against an installed Cursor database.

Active-accounting fixtures record running and completed turns through the same session store's
public `upsertTurnUsage` method. They retain the store's per-connection write admission and verify
that automatic refresh refuses the running turn without changing imported history.

## Selected Cursor refresh at CLI resume

The bootstrap session store is the sole owner of import provenance, stored on the inert
leading notice in the same transaction as the transcript. Explicit `/import cursor ID`
records the native ID, normalized local home owner and directory, entry count and SHA-256
revision of validated entries. File imports and legacy imports remain snapshots.
Before CLI `--resume`, `--continue` or TUI resume creates the app, the selected source is
read once through the existing bounded read-only Cursor reader. No global scan or timer
is added. A source entry extension appends inert converted messages and advances provenance
in one SQLite transaction. Identical revisions do nothing. Historical edits/deletions,
missing/invalid sources, ownership mismatch, active tool rows or stale transcript snapshots
refuse refresh and preserve the last known good transcript. A CLI warning reports refusal.
Existing titles, settings, permissions, parent links and Orvlet continuations are untouched.
A fresh read after a failed commit can retry; deterministic message IDs and atomic revision
commit prevent duplicate append. Concurrent writers are detected by the complete expected
transcript snapshot inside `begin immediate`; active tool or incomplete assistant rows are refused at the store boundary.

Desktop and protocol resume use the same refresh: the CLI passes its bounded read-only Cursor reader
to `runOrvletProtocolAgent` (`readCursorImportSource`), and the protocol agent calls
`refreshImportedSession` on its own open session store in `activateSessionForResume`, after the
persisted session is found and before its history is read, only for a session without a remote
workspace identity and only when it is not already active. A refusal is logged as
`orvlet_protocol.session_resume.import_refresh_refused`; the saved task is preserved and the resume
continues. Verified through the built `orvlet app-server --stdio`
(`apps/orvlet-cli/packages/cli/test/cursor-import-desktop-resume.row1395.test.ts`).

### Telling the desktop user that sync stopped

A refusal must not be silent on the desktop. The session store owner records the latest refresh
result as one session entry, `runtime/import_sync_status`:
`{ source: "cursor", status: "needsReview" | "ok", message, at }`. A refusal writes `needsReview` with
a short English message (the refusal reason, at most 300 characters, never source content); a later
`refreshed` or `unchanged` result writes `ok`, which clears it. A snapshot-only (file or legacy)
import writes nothing.

The conversation snapshot carries it as `importSync` (additive, optional): cold hydration reads the
entry and seeds `{ source, message, at }` when its status is `needsReview`, otherwise nothing. The
desktop shows a non-blocking banner above the composer: "Cursor sync stopped: <message>" with the
note that the saved task was kept and that importing the conversation again picks up the new
messages. The banner never offers to overwrite the task and grants nothing.

Because a v4 conversation subscribe of a stored task activates it through `activateSessionForResume`,
the refresh and the banner also apply when the desktop opens the task (the path the desktop
actually uses). Verified through the built `orvlet app-server --stdio` with `v4/conversation/subscribe`
(`apps/orvlet-cli/packages/cli/test/cursor-import-desktop-resume.row1395.test.ts`).
