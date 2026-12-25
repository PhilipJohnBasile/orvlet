# CLI task deletion admission (row 1399)

The existing session-store public port owns deletion admission. The CLI sends one explicit command;
bootstrap forwards it to the store, and the adapter executes one SQLite transaction. No second
runtime queue, task owner, desktop index or filesystem cleanup is introduced.

The optional `deleteIdleSessionTree(sessionID)` operation returns deleted session ids. It rejects a
missing/nonroot/remote session, any live or unknown connection owner in the descendant tree, and
any tree over 10,000 records. It preserves immutable audit history, settings and all Git files.
Database writer claims are private metadata. Their random tokens never leave the adapter or logs.
Every connection installs its owner functions before migration and installs guards after migration;
loading existing sessions also acquires admission ownership. INSERT/UPDATE/DELETE guards resolve
OLD and NEW references, including indirect workflow runs, activity children and DWF actors. First
guard activation must successfully leave WAL mode under SQLite's exclusive lock boundary: an
existing idle pre-upgrade WAL connection blocks activation. Guard generation is committed only after
all guards install atomically; WAL is then restored. Failed activation preserves task data and remains
unready until the old clients close and the new store retries. Unsupported post-upgrade raw clients
cannot write without the registered owner functions; they are not supported runtime owners. SQLite serialization establishes the
order between a writer load/write and deletion. Claims from definitely dead processes are removed
only inside deletion admission; PID reuse may conservatively refuse, never authorize deletion.

A store whose migration transaction creates the schema in an empty database activates the guards
inside that same transaction, before COMMIT, and does not leave WAL mode: no pre-upgrade client can
hold a database that did not exist, and every other store opening it concurrently waits on the
migration write lock and then observes schema and guard generation together. Two agents starting at
once on a new task database (a freshly connected remote workspace's `cli/db/db.sqlite`) therefore
both open; the waiting store's idle WAL connection must not fail the creator with
`database is locked`. Whether the schema is being created is decided under the write lock, not from
the unlocked preflight.

A tombstone is durable idempotency/stale-write protection, not a task projection. It contains the
removed id only; task history is physically deleted. New links to deleted tasks and writes to tombstoned tasks are refused. A surviving fork's
unchanged parent link records provenance only. When both sides of a session update describe
the same fork, with the same id and parent, admission checks the fork itself and does not
claim or require the parent. An insert or a change of id, kind or parent still checks every
reference. Guard generation 3 installs this rule on both new and existing databases under
the same exclusive activation boundary. Independent audit records remain append-only. Neither archive nor
temporary purge substitutes for this operation. Existing temporary-chat purge behavior is unchanged.

## Deletion by the owning agent

`deleteOwnedSessionTree(sessionID, { workspaceId? })` is the same admission for the agent process
that owns the task's workspace (`specs/task-history-deletion.md`): the caller closes the tasks it
holds open first, then this connection's own read/write claims do not refuse the deletion, while
every other live owner still does. A task recorded under a remote workspace identity is deleted only
when the caller names that identity. After the transaction the write-ahead log is checkpointed
(`TRUNCATE`); the result reports whether it was cleared. The connection runs with `secure_delete`, so
the freed pages are zeroed. `listSessionTree(sessionID)` returns the tree without claiming it.

Acceptance requires two actual disposable writer processes, active-root and active-descendant
refusal, cold durable deletion, late writer rejection, unchanged worktree/neighbor/audit state,
explicit CLI confirmation and exact local identity. Packaged TUI/worktree acceptance stays separate.
