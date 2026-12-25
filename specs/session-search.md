# Session search

## Goal

The agent and the user can find earlier tasks of the same project by what was said in them. The
model gets a `SearchSessions` tool whose results feed the existing `ReadSessionContext` tool; the
command palette's `#` conversation search uses the same index and ranking.

## Index

- The Host's task index (`~/.orvlet/v2/tasks-index.sqlite`, `TaskIndexRepo`) already keeps each
  task's `title` and `searchable_text` (the task's user and assistant text, capped at 200,000
  characters). These remain the only source content for keyword and semantic search; semantic
  vectors are derived from them as described in `specs/session-search-vector-rag.md`.
- Migration `0006_task_search_fts` adds an SQLite FTS5 table `tasks_search_fts(title,
searchable_text)` with external content `tasks` (keyed by the table's `rowid`, tokenizer
  `unicode61 remove_diacritics 2`), three triggers that keep it in sync with inserts, deletes and
  changes of `title` or `searchable_text`, and a one-time `rebuild` that indexes every existing
  row. Existing rows and columns are unchanged; the migration only adds objects. Its SQL is frozen
  like every other task-index migration.
- `tasks` has no `INTEGER PRIMARY KEY`, so a future `VACUUM` of this database must be followed by
  `INSERT INTO tasks_search_fts(tasks_search_fts) VALUES('rebuild')`.
- Temporary chats have no task-index row (`specs/temporary-chat.md`) and therefore are never
  searchable.

## Matching and ranking (`TaskIndexRepo`)

- A query is split into words (Unicode letters and digits). Each word becomes a quoted FTS5
  prefix term (`"word"*`), so user text is never interpreted as FTS5 syntax; all words must
  match (AND). At most 16 words are used.
- Results are ordered by `bm25` with the title weighted five times the text, then by
  `updated_at` (newest first).
- When the query has no words (for example only punctuation) or the full-text match finds
  nothing, the previous case-insensitive substring match over `title` and `searchable_text` runs
  instead, ordered by `updated_at`. The response says which one matched (`fulltext`,
  `substring` or `none`), so a mid-word or non-segmented (for example CJK) query still finds
  what it found before.
- With an accepted local embedding encoder, `SearchSessions` may also return `semantic` for a
  semantic-only result or `hybrid` when keyword and semantic results are fused. The command
  palette continues to use the keyword matching described here.
- Snippets: up to four non-overlapping windows around the whole query, then around each word;
  a task that matched only by title shows the beginning of its text.
- Only rows with `deleted = 0` are candidates. Archived tasks are searchable and marked as such.

## SearchSessions tool

- Input: `{ query: string (1–500 characters), limit?: 1–20 (default 8) }`.
- Output: `{ status: "success" | "unavailable" | "failed", query, match, total, results[] }`,
  where `match` is `fulltext`, `substring`, `semantic`, `hybrid` or `none`. Semantic and hybrid
  matches use the vector retrieval described in `specs/session-search-vector-rag.md`.
  Each result is `{ sessionId, title, createdAt, updatedAt, archived, snippets[] }`
  (ISO-8601 dates). `sessionId` is the task's `sess_*` id, usable as `ReadSessionContext`'s
  `sessionId`. The model-visible text lists each result as one block and tells the model to call
  `ReadSessionContext` for details.
- Read-only, low risk, no approval, concurrent-safe. It is registered only when the runtime has a
  session search port (the protocol server gives every desktop session one); the plain CLI and
  ACP have no task index and do not offer the tool.
- The runtime's own session is excluded from the results.

### Scope and routing

```text
SearchSessions → SessionSearchPort (bootstrap, per session)
  → requestClient("interaction/searchSessions", { requestId, sessionId, workspace, query, limit })
  Host (orvletAgentService): params.workspace must match this runtime's own workspace
  → TaskIndexRepo.searchSessions({ workspaceKey: resolveWorkspaceKey(runtime workspace), ... })
```

- The workspace key is always the runtime's own `workspaceIdentity?.trim() || workspacePath`
  as known to the Host. The model cannot choose a workspace; a request whose workspace differs
  from the runtime's is refused. A remote workspace is searched by its identity only, never by a
  path that happens to match a local folder.
- Only tasks of the Orvlet agent provider with `sess_*` ids are returned.
- A Host that does not implement the method answers `-32601`; the tool then returns
  `unavailable` with "Session search is not available on this Orvlet host." Any other failure
  returns `failed` with the error text. Nothing is retried silently.

## Command palette

`#` (and the Conversations scope) calls `queryTaskList` with a search string as before. In
`TaskIndexRepo.queryTaskList` a non-empty search now uses the same matching and ranking as
above (full-text first, substring fallback), limited to the selected workspaces and kind, and
returns the same snippets. The palette's rendering is unchanged.

## Search by branch (ledger row 1881)

Task search (the command palette's `#` and Conversations scope, and `SearchSessions`) also matches the
Git branch a task worked on, so typing `fix/login` finds its task.

- **Recording.** The Host that owns a local workspace reads its branch from Git's own files, with no
  process: the `.git` directory or the linked-worktree `.git` file that names the Git directory, then
  that directory's `HEAD` line `ref: refs/heads/<branch>`
  (`packages/services/src/git/workspaceBranchReader.ts`; the repository is found from the workspace
  folder or the nearest parent, at most 24 levels; every file is at most 4 KiB; two-second cache per
  path). The task index syncer stores it as `gitBranch` in the task's `meta` whenever it syncs a
  snapshot of the task (create, resume, every update). A detached HEAD, a folder that is not a Git
  checkout and a remote workspace this Host does not own give no branch: the branch recorded earlier
  is kept (`TaskIndexRepo` carries it over on any write that has none). A task therefore shows the
  branch it **last** worked on, not a history of branches.
- **Matching.** The query's words (the same word rule as above) must each occur in the branch name,
  ignoring case, so `fix/login`, `FIX/Login` and `login` find `fix/login`. SQL uses
  `json_extract(meta_json, '$.gitBranch')` with `LIKE` (terms escaped); in encrypted mode, where
  `meta_json` is sealed, the branch is read from the decrypted rows of the same scope.
- **Ranking.** Text and title matches come first as before; tasks that matched only by branch follow,
  newest first, without repeating a task the text already found. `total` counts the union. A result
  that exists only because of its branch reports `match: "substring"`.
- **Snippets.** A task whose branch matched gets `Branch: <branch>` as its first snippet.
- **Scope.** Branch search is inside the same workspace key rule as every search; a remote identity
  never matches a same-path local task.
- No migration: the branch lives in the task's `meta_json`. Existing tasks gain it the next time they
  sync.

Verification: `packages/services/test/taskSearchByBranch.row1881.test.ts` (branch reader on a real
repository, a linked worktree, a subfolder, a detached HEAD and a plain folder; palette and
SearchSessions matching, ranking, limits, workspace isolation, carry-over; the syncer recording the
branch from a snapshot).

## Encrypted storage

With encrypted local storage on (`specs/encrypted-storage.md`), the task index keeps no task text in
plaintext: `searchable_text` is empty, the text is stored encrypted in `sealed_text` (migration
`0010_task_sealed_content`) and, when the user chose it, the title is encrypted too. The FTS index
therefore finds nothing, and `TaskIndexRepo` searches in memory instead: it decrypts the candidate
rows of the same scope (the same `where` filters, so workspace isolation is unchanged) and applies
the same rules — every word of the query a prefix of a word in the title or text, case and
diacritics ignored, all words required — ranks title matches five times text matches and keeps
`updated_at` order for ties; with no word match it falls back to the substring match. Snippets are
built from the decrypted text. The decrypted copy exists only for that request. When the key is
not available nothing matches (ciphertext is never searched or shown) and the tasks are listed as
"Encrypted task". SearchSessions, the command palette and `queryTaskList` behave as before.
Verification: `tests/encrypted-storage-conversion.test.ts`.

## Verification

- `packages/services/test/taskSessionSearch.test.ts`: migration on a database that already has
  rows (backfill), trigger sync on insert/update/delete, workspace-key isolation (remote identity
  vs. same path), ranking, prefix terms, FTS5 syntax characters, substring fallback, snippets and
  `queryTaskList` search.
- `apps/orvlet-cli/packages/core/test/search-sessions-tool.test.ts`: tool output, `unavailable`
  and `failed` paths, model-visible formatting.
- Real app (isolated profile): ask a new task about something discussed in an earlier task of the
  same project; the model calls `SearchSessions`, then `ReadSessionContext`; `#` in the command
  palette finds the earlier task by a word from its conversation.

## Same-task historical excerpts

The explicit ReadSessionContext raw-history mode and its own-session, ancestry, privacy and cursor boundaries are defined in `specs/same-task-history-excerpts.md`. Default session search and summarized reads remain unchanged.

## Tool results (ledger row 2500)

The indexed `searchable_text` also holds the output of each **completed** tool call, trimmed and cut at 2,000 characters per call (`TASK_SEARCH_TOOL_OUTPUT_MAX_CHARS`), so a palette `#` search finds a conversation by a word that only appeared in a tool result (a file read, a command's output). Pending, running and failed tool calls add nothing. Private `!!` rows are still never indexed, and the 200,000-character cap is shared with the message text. A task is re-indexed the next time its snapshot is saved, so existing tasks gain tool-result text as they are used again. The palette already shows snippets of the indexed text and opens the task with the in-conversation find at the first match.
