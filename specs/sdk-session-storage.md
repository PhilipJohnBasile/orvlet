# Pluggable SDK session storage (row 1656)

Programs that embed Orvlet through the Node SDK (`sdk/node`, `OrvletAcpClient`) choose where the
sessions of their embedded agent are stored. Orvlet never uploads a session; every adapter runs in
the embedding program's own process and writes wherever that program writes.

## Choices

`OrvletAcpClient.start(options)` takes at most one of:

- **Nothing (default).** The agent stores sessions in Orvlet's local SQLite session database in its
  data folder, as before.
- **`sessionDatabase: "<absolute path>"`.** The agent keeps its local SQLite session database at
  that path instead (the agent process receives `ORVLET_SESSION_DB_PATH`). Use it to keep an
  embedded agent's sessions in another local folder. A relative path is rejected.
- **`sessionStore: <adapter>`.** A caller-supplied adapter:

  ```ts
  interface OrvletSessionStore {
    load(sessionId: string): Promise<OrvletSessionSnapshot | null>;
    save(snapshot: OrvletSessionSnapshot): Promise<void>;
  }
  ```

  The SDK ships two adapters: `memorySessionStore()` (ends with the process) and
  `jsonFileSessionStore(directory)` (one `<sessionId>.json` file per session, mode 0600, written
  atomically, directory mode 0700). A user adapter may write to any database the user owns.

## How an adapter is used

- With an adapter the agent runs against a **private scratch session database** that the SDK
  creates in a new `mkdtemp` folder (mode 0700) and removes in `close()`. Orvlet's data folder
  gains no session record. The SDK also starts the agent with `ORVLET_ACP_SESSION_FILES=remove-on-exit`:
  when the agent exits normally it removes, for every session of the scratch database (root and
  child sessions), the files it kept beside the database in Orvlet's data folder (the model
  input/output records in `cli/rollout` and `cli/debug`, the per-session folders and profile
  snapshots; the same removal as a deleted task) and the task's scratch folder
  (`specs/task-scratch.md`) while it is empty; a scratch folder holding files the agent wrote is
  the user's work and stays. Diagnostic log lines may name a session id but
  carry no conversation text. If the agent process is killed, those files stay until the user
  deletes them, like any other diagnostic record.
- After every `prompt()` resolves (any stop reason, including cancelled) the SDK asks the agent for
  the session's snapshot (`_orvlet/session/export`) and passes it to `save`. A failed `save` rejects
  that `prompt()` call with the adapter's error; the turn itself has already run and is not retried.
- `resumeSession` and `loadSession` first ask `load`; a returned snapshot is written into the scratch
  database (`_orvlet/session/import`) before the ACP `session/resume` or `session/load` request.
  `null` means "unknown session" and the request fails as for any unknown session.
- `listSessions` still lists only the sessions of the scratch database; listing the adapter's
  sessions is the adapter's own business.

## Snapshot

`OrvletSessionSnapshot` is versioned JSON: `{ version: 1, sessionId, cwd, title, createdAt, updatedAt,
messages, modelSelection? }`, where `messages` are the stored transcript messages with their parts
exactly as the agent's store returns them and `modelSelection` is the session's own model choice
(validated against the provider registry again when the session resumes, like any stored choice).
Todos, goals, usage records, input history and other per-session settings (mode, profiles) are not
part of a snapshot. A snapshot carries no workspace identity; it is a local root session of `cwd`.

## Agent protocol (`orvlet acp`)

Two Orvlet extension methods, available after `initialize`:

- `_orvlet/session/export {sessionId, cwd}` returns `{snapshot}` for a stored local root session of
  exactly that folder (the same rule as `session/load`), otherwise `ResourceNotFound`.
- `_orvlet/session/import {cwd, snapshot}` validates the snapshot at runtime (version 1, the
  session id format, `snapshot.cwd` equal to `cwd`, every message and part belonging to the
  session, at most 10,000 messages and 100,000 parts) and writes the session and its transcript as
  one transaction with the store's task-import path; the model choice entry is written right
  after it. A snapshot whose session already exists in the store returns
  `{imported: false}` and changes nothing; an invalid snapshot is `InvalidParams` and nothing is
  written. Import runs nothing; only a later `session/resume` or `session/load` opens it.

Remote workspace identities are never exported or imported.

## Verification

- `apps/orvlet-cli/packages/bootstrap/test/acp-session-snapshot-row1656.test.ts`: export and import
  over ACP against the real runtime with a scripted model, folder and identity checks, invalid
  snapshots, existing sessions.
- `sdk/node/test/session-store-row1656.test.ts`: an SDK program with a JSON-file adapter runs a two
  turn session against the built `orvlet acp`, a second SDK client (a new agent process) resumes it
  from the adapter and continues it, the scratch folder is removed on close, and the agent's
  default session database never contains the session. `sessionDatabase` redirects the database.
