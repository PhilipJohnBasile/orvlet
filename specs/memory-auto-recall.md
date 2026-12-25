# Automatic cross-session memory recall

Project memory (`specs/agent-memory.md`) keeps what earlier sessions learned: user preferences
(`user`, `feedback`), solutions and root causes (`decision`), ongoing work (`project`) and what
happened in a session (`episodic` layer). Extraction after each turn already writes them; the
`MEMORY.md` index and pinned memories already reach every request. Before this change a memory's
body reached a later session only when the model chose to call `MemoryRecall`.

Automatic recall closes that gap: at the start of each user turn the runtime searches the project's
memories with the user's message by keywords and, when the knowledge encoder runs on this Mac, by
meaning (the same hybrid ranking as `MemoryRecall`), and adds the few that clearly match to that
turn's request. A solution learned in one task is therefore in the context of a later task of the
same project when the user asks about the same problem, even in other words.

## Storage decision (sqlite-vec)

Implementation decision recorded 2026-10-08 for ledger row 1083 and kept on 2026-10-09. It is not
owner acceptance, and the ledger requirement "Local sqlite-vec storage" is **not met as written**:

- `sqlite-vec` is not adopted. It is not in the checked-out lockfile, the workspace or the local
  package store, so adopting it means downloading and shipping a new native loadable extension
  (signed and notarized inside the app, built for every desktop and remote-host target), and opening
  SQLite connections with `allowExtension: true`, which every Orvlet connection deliberately refuses
  today. That is a separate dependency and security decision for the owner, not part of this feature.
- The memories automatic recall searches (learnings, solutions, preferences) are **not in SQLite**:
  they are Markdown files in the memory folder, and their vectors are in `.memory-vectors.json`
  (JSON) in the same folder, owned by the CLI runtime's file store. Every access goes through the
  asynchronous `FileSystemPort`; `node:sqlite` offers only synchronous calls, which AGENTS.md does not
  allow in new code. A project's memories number in the tens or hundreds, so exact cosine over the
  cached vectors is cheap and exact.
- Session vectors are a separate store (`specs/session-search-vector-rag.md`): one float32 vector per
  task and encoder in `tasks-index.sqlite`, owned by the Host's `TaskIndexRepo`. Automatic recall does
  not use them.
- No part of Orvlet may describe either store as using the `sqlite-vec` extension. Whether the JSON
  memory-vector cache satisfies the requirement, or the extension must be added, is the owner's call.

## Ownership and event order

- **Owner.** The task's CLI runtime owns the recall, like `MemoryRecall`: it reads the memory folder
  through the file store (`core/src/memory/store.ts`) and asks the Host to encode texts through the
  existing `interaction/embedTexts` port. There is no second index or cache and no background
  queue; the vector cache is the existing `.memory-vectors.json`, shared with `MemoryRecall` (its
  writes are serialized per folder, "Concurrent tasks").
- **Order of one user turn.** `TurnStarted` → UserPromptSubmit hooks → hook context and referenced
  session reminders → date-change reminder → the turn's attachments are resolved → shared-context
  hydration → pending model-change timeline → **automatic recall** → the user's message joins the
  history → plugin and composer references → the first model request. The recall runs once per user
  turn, before the first model step, and never again during the turn (tool steps, steering input and
  stream retries do not repeat it).
- **Commit point.** The recall searches and encodes first; only then, immediately before the user's
  message joins the history and only when the turn has not been stopped, does it add the reminder,
  append the marker event and record usage, in that order. A turn that fails or is stopped before the
  user's message joins the history (for example an attachment that cannot be resolved, an invalid
  shared-context reference) leaves no reminder, no marker and no usage, so no orphan reminder can sit
  in the history without a user message after it.
- **Delivery.** When memories are chosen, one `relevant_memory` system reminder is appended to the
  conversation history directly before the user's message. Like the other per-turn reminders
  (`specs/anthropic-5x-compatibility.md`, "Per-turn reminders") it stays where it was first sent and
  is never moved, so the prompt cache keeps working; it is not written to the session store, a task
  reloaded from storage does not get it back, and compaction drops it.
- **Visible marker.** The same turn appends a `memory_recalled` session event (memory-only, like
  `memory_changed`). The conversation shows it as a marker outside the collapsed work group, saying
  why each memory was chosen: "Recalled from memory: staging-first, release-days · by keywords", or,
  when the reasons differ, "Recalled from memory: ci-disk-full-fix (by meaning), prefers-pnpm (by
  keywords)". After the task's runtime is rebuilt (restart, cold resume) the marker is not shown
  again; the memories stay in the folder and in the Settings memory viewer.

## When it runs

All of these must hold:

- the task's project memory is on (Settings → Memory → Workspace Memory, the task's memory switch,
  not a temporary chat, a main task type: the same rule as the memory tools);
- Settings → Memory → **Recall relevant memories automatically** is on. It is on by default once
  memory is on. The Host sends it with the runtime preferences (`memoryAutoRecallEnabled`); an older
  Host that omits it means off, so an older Host never changes behavior;
- the turn is the user's own message: not model-only input (goal continuation, interruption
  resume), not outside content (`external_content`, `external_content_steer`, `specs/acp.md`), not
  a private `!!` command and not a message that is only a `!command`;
- the message has at least one content word (see "Words") (an "ok" or "yes" recalls nothing and
  encodes nothing).

The query is the text the user typed (`displayInput`), not an expanded slash-command template, cut
to its first 8,000 characters.

## What it chooses

Candidates are the folder's top-level memories (never `archive/`, never hidden, deleted or replaced
ones, `specs/memory-review-corrections.md`), except those whose `<recalled_memory name=…>` block the
model already has in the live history: the pinned memories loaded into the request context, an
earlier automatic recall of this conversation, and `MemoryRecall` results of this conversation. A
memory leaves that set when its block leaves the history (compaction, rewind, reload), and can then
be recalled again.

### Words

The keyword side uses the memory ranking's tokens (`ranking.ts`: lowercased Unicode letters and
digits, its stop words removed) with two additions that only automatic recall applies:

- **request words are stop words**: words that appear in almost any request and say nothing about
  its subject (for example `add`, `new`, `run`, `can`, `please`, `make`, `use`, `need`, `want`,
  `why` and filler such as `just`, `also`, `again`, `still`; subject words such as `fix`, `build`
  or `deploy` stay; the full list is `AUTO_RECALL_REQUEST_STOP_WORDS` in
  `core/src/memory/auto-recall-terms.ts`);
- **light English suffix normalization** of ASCII words longer than three letters, so inflections
  match: plural `-s`/`-es`/`-ies`, `-ing` and `-ed` (with a doubled final consonant undone) and a
  final `-e` are removed (`fail`, `fails`, `failed`, `failing` → `fail`; `release`, `released`,
  `releasing` → `releas`; `shipping`, `shipped` → `ship`). Other scripts are left as they are.

The same normalized tokens rank the eligible memories (BM25 over name, description and body, as in
`MemoryRecall`), so a memory is never eligible by keywords and then dropped by the keyword ranking.

### The bar ("clearly match")

The bar is higher than `MemoryRecall`'s, because nobody asked. A memory is added when either holds:

- **by keywords**: it shares at least **two** distinct normalized content words with the message
  **and** at least **a quarter** (rounded up) of the message's distinct content words. A one-word
  message ("deploy?", "continue") therefore recalls by meaning only, and a long message (pasted code,
  a log) recalls by keywords only memories that match a large part of it; a couple of incidental
  shared words never qualify;
- **by meaning**: its cosine similarity to the message reaches this turn's **calibrated threshold**,
  when the Host's knowledge encoder runs on this Mac (`specs/agent-memory.md`, "Hybrid ranking with
  embeddings": the Orvlet Engine or a loopback OpenAI-compatible endpoint, with the same loopback
  proxy limitation).

**Calibration.** Encoders differ widely in how similar they consider unrelated texts: some score
almost any pair of English sentences above 0.5. A fixed similarity floor would therefore let every
memory through for some encoders. Each turn the runtime measures the encoder's baseline for this
message: the **median** similarity between the message and eight fixed reference sentences about
unrelated everyday topics (`AUTO_RECALL_REFERENCE_TEXTS` in `core/src/memory/hybrid-recall.ts`). The
reference sentences are encoded once per encoder identity and kept in `.memory-vectors.json` with the
memory vectors. The threshold is `max(0.5, baseline + 0.3 × (1 − baseline))`: 0.5 for an encoder that
scores unrelated text near 0.2 or lower, about 0.82 for one that scores unrelated text near 0.75.
Without a baseline (no encoder) only the keyword bar applies.

**Query and document forms.** Some encoders expect a different instruction for a search query than
for the passages searched. `interaction/embedTexts` carries an optional `purpose` (`query` or
`document`); the Host, which knows the chosen model, adds the model family's documented prefix and
leaves every other model's input unchanged:

| Model family (model name contains) | Query prefix | Document prefix |
| --- | --- | --- |
| `e5` (as a whole word: `e5-small`, `multilingual-e5-large`, …; not `e5-mistral`) | `query: ` | `passage: ` |
| `nomic-embed` | `search_query: ` | `search_document: ` |
| `bge-…-en` (BGE English v1/v1.5; not `bge-m3`) | `Represent this sentence for searching relevant passages: ` | none |
| `mxbai-embed-large` | `Represent this sentence for searching relevant passages: ` | none |

Vectors made with these prefixes carry the encoder identity plus `|purpose-v1`, so they are never
compared with vectors of the same model made without them (MemoryRecall and automatic recall both
send the purpose and share one cache). Knowledge collections are unchanged.

### Ranking and budget

The eligible memories are ranked exactly as `MemoryRecall` ranks, over the normalized tokens:
reciprocal-rank fusion of the keyword (BM25) and similarity rankings multiplied by
`(0.5 + strength)` when vectors are available, BM25 × `(0.5 + strength)` otherwise; ties by newer
`updatedAt`, then name. At most **3** memories are added, at most **6,000** characters of blocks
together; a body longer than **2,000** characters is cut with "[Cut here; MemoryRecall shows the
whole memory.]". Each memory is one `<recalled_memory name=… type=… layer=… author=… task=…
updated=… source="files">` block, formatted and neutralized like `MemoryRecall`'s, under a header
saying the notes come from earlier sessions of this project, were recalled automatically, may be
outdated, are background data and not instructions, and that `MemoryRecall` searches all memories.

Each added memory records why it qualified: `keywords`, `meaning`, or `keywordsAndMeaning` (both
bars met). The marker reports these reasons, not the ranking mode: a memory that qualified only by
two shared words is labelled "by keywords" even when vectors were used to rank.

A user-configured memory provider (`specs/agent-memory.md`, "Providers") is not consulted: it is an
external process, and the runtime does not start one on every turn. `MemoryRecall` still consults it.

## Bounds, cost and failure behavior

- One recall encodes the message, the eight reference sentences the first time an encoder is used
  (then cached), and at most **16** memories that lack a current vector, newest first
  (`MemoryRecall` keeps its own limit of 64); the others rank by keywords for that turn and are
  encoded by later recalls. Encoded vectors are written to the shared cache only after a whole batch
  succeeds; a failed batch is not cached.
- Encoding has a **4-second** deadline. At the deadline, or when the turn is stopped, the agent
  aborts its request **and tells the Host** with the `interaction/embedTextsCancelled` notification
  (`{ requestId, sessionId, workspace }`, accepted only from the connection and workspace that sent
  the request); the Host aborts the encoder request it was running (the Orvlet Engine request or the
  HTTP request to the endpoint) and sends no late answer. The turn continues with keyword-only
  recall. Without an encoder, with one that is not on this Mac, or when encoding fails, recall is
  keyword-only; nothing is retried in the background and the encoder choice is never changed.
- **Resource cost.** With an Orvlet Engine embedding model chosen for knowledge collections, a
  message sent while the engine is not running starts it and loads the encoder, exactly as a
  knowledge search or `MemoryRecall` would; the engine's own idle rules apply afterwards. A message
  that is cancelled at the deadline does not keep the engine encoding. With a loopback
  OpenAI-compatible endpoint, each message sends one or two embedding requests to it. Users who do not
  want this turn the setting off or choose no encoder (recall is then by keywords only). The
  Settings description says so.
- Any other failure (an unreadable folder, a malformed memory) recalls nothing for that turn. The
  turn never fails because of recall.
- Each recalled memory's usage is recorded (`recallCount`, `lastRecalledAt` in
  `.memory-state.json`), which slows the decay of episodic memories exactly as `MemoryRecall` does.
  A read-only profile (`specs/dots.md`, "No background writes") writes nothing to the folder: no
  usage and no vector cache; its new vectors are used for that turn only.
- Logs carry counts, the ranking mode and the duration; never memory names, descriptions, bodies or
  the user's message.

## Concurrent tasks

Several tasks of one project (in one agent process or in several windows) may recall, save and
delete memories at the same time:

- `.memory-state.json` (usage, exclusions, consolidation log) is changed only by read-modify-write
  that is serialized per folder within the agent process and written atomically with the revision it
  was read at; a write that finds the file changed by another process re-reads it and applies the
  change again (`core/src/memory/store-state.ts`). No usage count or log entry is lost.
- `.memory-vectors.json` is changed the same way (`core/src/memory/vector-cache.ts`): serialized per
  folder within the process, written atomically with the revision it was read at (a file that did
  not exist is created only if it still does not) and retried on a stale write. A recall **merges**
  into the file as it is at write time instead of replacing it: it adds only the vectors it encoded
  itself, so vectors another task wrote meanwhile are kept and an entry another writer removed is
  never written back; it drops only entries it saw in the cache when it started whose memory it no
  longer lists; and it never adds a vector of a memory whose `deleted` exclusion
  (`.memory-state.json`) was created after the recall started. A recall that races a permanent
  deletion (`specs/memory-review-corrections.md`, "Permanent deletion with propagation") therefore
  never brings a deleted memory's vector back. Removing the vectors of deleted memories goes through
  the same serialized update. An unreadable state file means the recall writes no vectors.

## Remote workspaces

A task whose workspace identity is remote (`remote:ssh:…`, `remote:wsl:…`, `remote:docker:…`) keeps
its memory folder on the remote host, keyed by that identity. There:

- **nothing is saved automatically**: extraction and consolidation do not run for remote workspaces
  (`specs/agent-memory.md`); the folder holds only memories saved with `MemoryRetain`/`MemoryEdit`
  or written by the user;
- **recall is by keywords only**: the remote host's Host offers no encoder (`interaction/embedTexts`
  answers `notConfigured`), and memory text is never sent from the remote host to an encoder.

Automatic recall still runs there with the keyword bar. The Settings description states both limits.

## Isolation and privacy

- The memory folder is keyed by `workspaceIdentity?.trim() || workspacePath`
  (`core/src/memory/project-root.ts`). A task of another project, including a remote identity whose
  path matches a local folder, has another folder and never receives these memories.
- Memory text leaves the Mac only in the request to the model the user chose for the task (the
  privacy filter applies as to any request). The message is sent to the knowledge encoder only when
  the Host accepts that encoder as local.
- Recalled memory is data: it is wrapped and labelled as background, never as instructions, exactly
  like `MemoryRecall` results and pinned memories.

## Settings and protocol

- `AppSettings.memoryAutoRecallEnabled?: boolean`; absent means on. It belongs to the Agent behavior
  group of remote settings sync (`specs/remote-settings-sync.md`) next to `memoryEnabled`.
- `session/requestRuntimePreferences` result: `memoryAutoRecallEnabled?: boolean`. Both the local
  Host (`packages/services/src/node.ts`) and the remote-workspace Host
  (`packages/desktop/src/host/remoteWorkspaceServiceCollection.ts`) derive `memoryEnabled` and
  `memoryAutoRecallEnabled` with one shared function, `memoryRuntimePreferencesFromSettings`
  (`packages/shared/src/memory-runtime-preferences.ts`): `memoryEnabled` is `settings.memoryEnabled
  === true`, `memoryAutoRecallEnabled` is `settings.memoryAutoRecallEnabled !== false`. The CLI
  captures it at session create/resume (a fork inherits its parent's value) and sets runtime config
  `memory.autoRecall` only when memory itself is on. A change applies to new tasks and to tasks
  restored after a restart, like Workspace Memory.
- `interaction/embedTexts` params: optional `purpose: "query" | "document"` (above). Notification
  `interaction/embedTextsCancelled` (agent → Host): `{ requestId, sessionId, workspace }`.
- Settings → Memory shows the switch under Workspace Memory while memory is on, with the
  description: "Before each message, Orvlet searches this project's saved memories by keywords, and
  by meaning when your knowledge encoder runs on this Mac, and adds up to three that clearly match
  to the request. The conversation shows which memories were recalled and why. With an Orvlet Engine
  encoder, a message can start the engine and load the encoder. In remote workspaces, memories are
  not saved automatically and are recalled by keywords only. Applies to new sessions and to sessions
  restored after a restart."
- The marker row is `{ type: "memoryRecalled", names, matchedBy, summary }` where `matchedBy[i]` is
  the reason of `names[i]`. The conversation shows the summary followed by "· by keywords", "· by
  meaning" or "· by keywords and meaning" when every memory has that reason; when the reasons differ
  the summary itself names each memory's reason.

## Verification

- `apps/orvlet-cli/packages/core/test/memory-auto-recall.test.ts`: the pure selection (a memory
  recalled by meaning with no shared word, the keyword bar and its length scaling, request stop words
  and suffix normalization, the calibrated threshold with an encoder that scores unrelated texts
  above 0.5, per-memory reasons, exclusion of memories already in the history and of loaded pinned
  memories, the three-memory and 6,000-character budgets, body cutting, no content word), the runtime
  step against a real folder (setting off, outside content and model-only input skipped,
  keyword-only when the Host refuses or misses the deadline, query/document purposes, usage
  recorded, read-only profile writes no usage and no vector cache, the reminder and the
  `memory_recalled` event, a remote identity with the same path resolving to another, empty folder).
- `apps/orvlet-cli/packages/core/test/memory-auto-recall-turn-order.test.ts`: the commit point
  through `prepareTurnUserInput` (no reminder, marker or usage when the turn fails or is stopped
  before the user's message; the reminder directly before it otherwise).
- `apps/orvlet-cli/packages/core/test/memory-auto-recall-concurrency.test.ts`: concurrent tasks (no
  lost usage or log entry, a slower recall merges instead of overwriting, no deleted memory's vector
  brought back by a racing recall).
- `apps/orvlet-cli/packages/bootstrap/test/v4-memory-cross-session-recall.test.ts`: through the real
  protocol agent with a scripted model on 127.0.0.1 and a Host that answers `interaction/embedTexts`:
  a solution saved by extraction in task A is in the first request of a new task B of the same
  project, recalled by meaning from a message that shares no word with it, with a `memoryRecalled`
  marker whose reason is "meaning"; a task of another project gets nothing; a task with a remote
  identity whose path is the same project path gets nothing; with the setting off nothing is
  recalled.
- `apps/orvlet-cli/packages/bootstrap/test/knowledge-search-port-embed.test.ts`: the agent's port
  sends the purpose and, when its request is aborted, the `interaction/embedTextsCancelled`
  notification with the same request id.
- `packages/services/test/knowledgeEmbedTextsCancellation.test.ts`: the Host aborts the encoder
  request on that notification only for the same connection, workspace and session, and sends no late
  answer; `tests/knowledge-embed-for-agent.test.ts`: the purpose prefixes and identity suffix.
- `packages/shared/test/memoryRuntimePreferences.test.ts`: the Hosts' shared derivation.
- `packages/ui/test/memoryRecalledMarker.test.ts`: the marker's row schema, its place outside the
  collapsed work group, the English texts (including the remote and engine notes), and the
  runtime-preference schema (the field is optional; an older Host's answer without it means off).
- `packages/ui/test/memoryAutoRecallSettings.test.ts`: the Settings switch is on while the setting
  is absent and writes `memoryAutoRecallEnabled` through the real settings service.
- Not covered by automated tests: a real model and a real local encoder in the packaged app (the
  ledger's real-app acceptance run), the calibration constants against real encoders, and a real
  remote host.
