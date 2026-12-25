# Session search vector retrieval

## Goal and ownership

`SearchSessions` may retrieve an earlier task even when its title and transcript use different
words from the query. The Host's `TaskIndexRepo` remains the single owner of the task index and of
session vectors. The existing `createSessionSearchHandler` passes the Host's existing
`KnowledgeService.embedForAgent` port to that repository; no agent process or renderer receives a
second index or writes vectors directly.

The source remains the task title and the searchable transcript already owned by the task index.
Temporary chats, imported providers, deleted tasks, the requesting session and tasks outside the
runtime's exact `workspace_key` are never candidates. A remote workspace is keyed by its trimmed
identity, never by a matching filesystem path.

## Embedding and storage

- The query and candidate session texts use the configured Knowledge encoder only when the Host
  accepts it as local under `specs/agent-memory.md`'s existing rule (Orvlet Engine or a loopback
  endpoint). A loopback proxy can forward elsewhere; Orvlet cannot inspect its destination.
- Each session is represented by its title and up to four evenly spaced transcript excerpts in a
  single text of at most 8,000 characters. The shared embedding protocol accepts at most 32 texts
  per request. A search encodes the query and at most 31 sessions without a current vector;
  subsequent searches continue the newest-first backfill. A failed batch is not cached.
- Cached vectors are read in 64-row keyset pages from a read-only SQLite snapshot. The Host yields
  between pages and stops the semantic scan at its 12-second deadline, falling back to keyword
  search. It scores the full exact workspace-and-encoder corpus incrementally, retains only the
  top semantic candidates needed for reciprocal-rank fusion, and counts the full-corpus semantic
  total without materializing every payload at once. Migration 0015 adds a partial task-order index
  on `(workspace_key, updated_at DESC, created_at DESC, task_id DESC)` for non-deleted tasks. The
  scan walks that index and probes the cached-vector encoder index so SQLite can return each page
  without a temporary sort.
- The Host stores one float32 vector per `(workspace_key, task_id, encoder_identity)` in a table in
  `tasks-index.sqlite`, with the encoder identity and a SHA-256 digest of the source text. Existing
  tasks are not rewritten; vectors are populated during later searches. Updating a title, indexed
  transcript or workspace key invalidates that task's vectors. Deleting a task cascades its vectors.
- With encrypted task content or encrypted task titles, the vector is sealed at rest with the Host's
  current task-storage key and bound to its workspace, task and encoder identity. When the task
  index converts between encrypted and plaintext storage, the source-column update trigger deletes
  derived vectors; they are rebuilt only through a later search. If the key is locked, the Host
  never embeds ciphertext or returns it as text.

No `sqlite-vec` package or loadable extension is in the checked-out dependency/runtime set. This
implementation stores vectors in SQLite and calculates exact cosine similarity in the Host; it must
not be described as using the `sqlite-vec` extension. Installing or vendoring a new native extension
is a separate dependency decision. The implementation decision for ledger row 1083 (2026-10-08,
not owner acceptance) keeps this SQLite table and does not adopt `sqlite-vec`; its reasons are
recorded in `specs/memory-auto-recall.md`, "Storage decision (sqlite-vec)". Past-session
learnings, solutions and preferences reach a later task through project memory, which that spec
recalls automatically into each user turn; those memories are Markdown files with a JSON vector
cache, not rows of this table, and automatic recall does not read this table. The ledger
requirement's "sqlite-vec storage" is therefore not met as written until the owner decides.

## Ranking and failure behavior

The repository keeps the existing FTS5/BM25 and substring matching. When query and stored vectors
share an encoder identity, it takes the union of keyword and semantic candidates and orders it by
reciprocal-rank fusion (`1 / (60 + lexicalRank) + 1 / (60 + semanticRank)`). A cosine similarity
below `0.35` is not a semantic candidate. Ties use the existing newest-task ordering. The response
identifies hybrid, semantic-only, full-text, substring or no match.

If no local encoder is chosen, the endpoint is non-local, encoding fails, vectors are malformed or
the encoder changes during a request, search falls back to the existing keyword path. The Host does
not retry in the background and does not change the selected Knowledge encoder. At most 31 missing
session vectors are encoded per call; until a large workspace is backfilled, older unencoded tasks
remain keyword-searchable only.

## Verification

Focused service tests cover semantic-only recall, hybrid reciprocal-rank ordering, vector reuse and
invalidation, bounded backfill, local-encoder refusal/failure, encrypted-at-rest vectors, locked
storage, and workspace/deleted/current-session isolation. Existing `SearchSessions` tool,
workspace-scope and encrypted-storage suites remain required. A real model is not needed to prove
Host retrieval; real-app model behavior and availability of a `sqlite-vec` extension remain distinct
acceptance gates.
