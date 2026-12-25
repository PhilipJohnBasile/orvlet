# Temporary chat

## Goal

A user can ask something without it becoming part of their history. A temporary chat works like any
task while it is open, but it never becomes a task: it has no task-index row, is not listed or
searchable, extracts no memories, records no usage, is clearly marked, and is deleted when the user
leaves it or quits.

## Entry points

- File → **New Temporary Chat** (⇧⌘N; Ctrl+Shift+N elsewhere), a window-channel shortcut
  (`newTemporaryTask`) the File menu item runs through `orvlet:run-window-shortcut-command`.
- Command palette → **New temporary chat**.
- Settings → Shortcuts lists and rebinds it like every other command.

## Ownership and sequence

```text
New Temporary Chat → startDraft (draftFocusVersion n) → temporaryChatStore.markTemporaryDraft(key, n)
first send → SessionPane.dispatchCommand(createSession {…, temporary: true})   (no prewarm)
  Host: ensureTemporarySessionSupport (runtime/capabilities.temporarySessions) → forward
  CLI: marker file <cli>/temporary-sessions/<id> (owner pid) → record.temporary → runtime
       (memory off, ephemeral: no usage) → isDraftSession true for its whole life
ack accepted → temporaryChatStore.addSession(id, workspace, discard)
leave (other task, New Task, Discard…) → confirmation → selection proceeds
  → lifecycle sees the shown chat is no longer active → deleteSession → CLI closeSession → purge
quit → Main's quit confirmation names the temporary chats → agent shutdown purges its own chats
crash → next agent start purges chats whose owner process is gone
```

- **Renderer** (`packages/ui/src/store/temporaryChatStore.ts`): memory only. A draft is temporary
  only while the workspace's `draftFocusVersion` equals the version recorded by New Temporary Chat;
  every other New Task entry bumps the version, so an ordinary task can never become temporary. A
  created chat is discarded only after it was shown as the open task and then left.
- **Main** (`temporaryChatRegistry.ts`) keeps only a count per window (`SetTemporaryChatCount`) for the
  quit confirmation: "Temporary chats: N. They are not saved and will be discarded." A temporary chat
  alone is enough to ask, in every build.
  It also keeps each window's temporary chat ids (`SetTemporaryChatSessions`), only so browser
  memory never records a built-in browser tab of a temporary chat (specs/browser-memory.md).
- **Host**: forwards `createSession.temporary` only to an agent that reports
  `runtimeCapabilities.temporarySessions === true`; an older (for example remote) agent would drop the
  flag and keep the chat, so the request is refused with `proto.temporarySessionsUnsupported`.
- **CLI** (`bootstrap/src/orvlet-protocol/temporary-sessions.ts`): the marker is written before
  anything reaches the store and names the owning process id. A resumed runtime of a remembered chat
  stays temporary. Listings (`sessions-index` seeds, `session/list`) skip every remembered id, so a chat
  of another window's agent sharing the database is never shown either. Subagent child runtimes
  inherit the parent's ephemeral classification, so their model requests cannot make temporary-chat
  prompt caches eligible for persistence.

## Storage

The session store is the runtime's working storage while the chat is open ("runtime needs": messages
are the model context). Nothing else records it:

| Store | Behavior |
| --- | --- |
| Task index (`tasks-index.sqlite`) | never written: the session is never in the sessions index |
| Sidebar, search, notifications for other tasks | never listed |
| Memory extraction | `memory.enabled = false` |
| Usage (`model_usage`, `turn_usage`, `tool_usage`) | not recorded (`ephemeral`) |
| Session DB rows (session tree, messages, parts, input history, inputs, todos, targets, workflow runs) | hard-deleted on close, then `wal_checkpoint(TRUNCATE)`, retried briefly while another process reads; a log that stays busy fails the purge, so the marker stays and the next sweep purges again; the store connection runs with `secure_delete = on` for every write, so earlier versions of updated rows do not linger in page free space |
| `cli/{artifacts,exec,sessions,agents}/<id>` and the attachment copies `cli/{image,pdf,video}-cache/<id>` of the chat and its child sessions | deleted on close |
| Model input/output records `cli/{debug,rollout}/model-io-<id>.jsonl` | deleted on close |
| Renderer local storage | the composer's unsent text for the chat is cleared on discard; the startup shell snapshot is not captured while a temporary chat is visible |
| Orvlet Engine prompt caches | the agent remembers, in memory only, the engine endpoint, bearer and prompt-cache keys the chat's requests used, and forgets them when the chat closes; discarding the chat (and the quit sweep) sends one wipe request per key, all at once, within the purge's budget (`specs/orvlet-engine-cache-and-reasoning.md`, "Session wipe"). The engine overwrites the chat's kept key/value buffers with zeros in memory and any scratch file on disk before releasing them; what it cannot overwrite is counted. A failed, slow or unreachable engine is counted and never blocks the purge. After an agent crash the next start's sweep cannot ask for a wipe ("Crash and orphan limit") |
| Task menu | pin, rename, archive, unread and other task-index actions are disabled; Copy as Markdown and Export… stay available |

Input recall (↑) may offer the chat's prompts while it is open; they are deleted with it.

## Forks

A temporary chat cannot be forked: privacy wins over keeping a branch. The agent refuses
`forkAssistant` on a temporary session with `guard.forkTemporaryChat`, and the chat shows "A
temporary chat can't be forked. Its messages are deleted when you leave it." A fork that exists
anyway (made by an older agent) is purged with the chat: the purge's session tree follows every
parent link, forks included, and removes their rows and per-session files the same way.

The legacy `session/fork` request also refuses a temporary source with `guard.forkTemporaryChat`
before looking up a checkpoint or changing the workspace. The standalone session catalog
(`orvlet sessions` and the SDK) uses the same CLI markers and the store's full session tree,
including forks made by older agents. It omits temporary trees from lists and replies
`not_found` to requests for any of their ids, including fork and delete. If the catalog cannot
read the markers or determine the full tree, it refuses the request with `busy`. An absent
marker directory means there are no markers. No marker migration is needed.

Ordinary forks with parent links remain independent catalog tasks. When the catalog deletes
their parent it passes the store's artifact retention decision to file cleanup
(`specs/task-history-deletion.md`). The public result still contains only `deleted` ids.

## Failure semantics

A failed purge keeps the marker, so the next shutdown or start retries it. The UI discard is
best-effort (the connection may already be gone); the agent's own sweeps are the guarantee. An agent
restart ends an open temporary chat. Git checkpoint manifests (`v2/checkpoints`, keyed by workspace,
not by task) are not removed.

## Verification

- `apps/orvlet-cli/packages/adapters/test/temporary-session-purge.test.ts`: the tree and every related
  row are deleted and the chat's text is absent from the database file and the WAL afterwards.
- `apps/orvlet-cli/packages/bootstrap/test/temporary-sessions.test.ts`: markers, own/orphaned sweeps,
  per-session directories, unsafe ids.
- `apps/orvlet-cli/packages/bootstrap/test/temporary-chat-fork.test.ts`: `forkAssistant` on a
  temporary chat is refused with `guard.forkTemporaryChat` and creates no session; a fork row under a
  temporary chat is purged with it.
- `apps/orvlet-cli/packages/bootstrap/test/session-catalog-fork-privacy.test.ts` covers the legacy
  fork refusal, catalog privacy for a marked tree, unreadable markers and selective artifact cleanup
  when an ordinary fork survives a catalog deletion.
- `packages/ui/test/temporaryChat.test.ts`: draft-version rule and the show-then-leave discard rule.
- Real app: create a temporary chat against a local model, confirm the banner, leave it with
  confirmation, then check `tasks-index.sqlite`, `cli/db/db.sqlite` (and `-wal`) and the per-session
  directories for its id and text.

## Recovering a partial purge

The temporary marker stays until the purge finishes. Before committing the row deletion the
store records the full tree for file cleanup, including legacy forks, using the private operation
described in `specs/task-history-deletion.md`. It binds the operation to the storage folder and
reserves the ids against reuse with temporary tombstones. The receipt contains no chat content
or paths. A failed WAL checkpoint or file removal leaves the operation available for the next
sweep, including after restart. The sweep uses the store's recorded ids and retries the checkpoint
before removing files. It releases only that operation's temporary tombstones and receipt after
cleanup succeeds, then removes the marker. Existing marker files need no migration.

`apps/orvlet-cli/packages/bootstrap/test/session-file-cleanup-retry.test.ts` checks recovery
with a real failed removal, a legacy fork, a protected neighbor and a reopened store.
