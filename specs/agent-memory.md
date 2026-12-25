# Agent memory: store, tools, layers, consolidation and providers

Project memory is local user data: one Markdown file per fact in the project's memory folder
(`<cliStorageRoot>/memories/projects/<slug>-<hash>/memory/`, keyed by
`workspaceIdentity?.trim() || workspacePath`, `core/src/memory/project-root.ts`) plus the
`MEMORY.md` index that every request carries (`specs/instruction-controls.md`). Automatic
extraction after turns (`core/src/memory/extraction.ts`, `memory-agent-loop.ts`) writes these files
with Write/Edit. This document adds, on top of the same files and without changing their format:

1. a memory store with ranked recall, used by four model tools;
2. layers, salience, decay, merge and a consolidation pass;
3. a provider interface with the built-in file store and one pluggable alternative;
4. architectural decisions as a memory type.

Reference: OMP (oh-my-pi) `retain` / `recall` / `reflect` memory tools, Osaurus layered memory,
Codex memories (extraction, recall, consolidation), Hermes memory providers and Windsurf memories.
No code was copied.

## Extraction never reads outside content as user intent

Automatic extraction is skipped (reason `external-content`) for any window after the cursor that
contains a user-role message whose durable input presentation is `external_content` or
`external_content_steer` (`specs/acp.md`, "External content"): untrusted outside text added by a
program must not be turned into persistent memory that later reaches every request as trusted
context. The cursor still advances past that window, so a later window of ordinary user prose
extracts normally; a user message in the same window as outside content is not extracted (the
extraction agent reads the whole window and cannot be trusted to separate the two). Memory the
user asks for explicitly through the memory tools is unaffected.

The extraction agent's own input is filtered too (`runtime/helpers/memory-extraction-entries.ts`),
because it receives the whole conversation, not only the window: every entry whose source is
outside content is removed, together with the assistant replies and tool results of a turn that
outside content started (up to the next user message), and every compaction summary built from
history that held outside content. Compaction marks such a summary entry
`derivedFromExternalContent` in the live history and persists the decision with the summary
message (`specs/model-context-compaction.md`, "Summary provenance"), so it survives a cold reload:
hydration marks the summary entry again from the stored provenance. A summary stored before the
provenance existed is classified on hydration from the persisted history it summarized: it is
tainted when any earlier message of the session is outside content or is itself a tainted summary,
clean only when that history is present and holds none, and tainted (fail closed, excluded from
extraction) whenever the history cannot be checked. The model's own context keeps every summary;
only the extraction agent's input drops tainted ones.

## Untrusted content never persists unconfirmed

Product rule: text that came from a file, shell output, a web page or an MCP resource or tool is
data, not the user's wish. It must not become a memory that later sessions load unless the user
confirmed that memory.

State ownership: `core/src/memory/untrusted-ingestion.ts` owns the per-task mark. A tool declares in
its metadata what its result can carry (`untrustedContent: "file" | "outside"`: file content and shell
output, or web/MCP content); the executor marks the session from that declaration when the call
completes, never from the tool's name. The marker travels with the result: it is persisted on the
tool part (`state.metadata.untrustedContent`) and on the runtime history entry, so extraction and a
restored task see it (`runtime/helpers/untrusted-ingestion-restore.ts`). A history written before the
marker existed is the only name-based fallback (migration, not a live decision).

| Declaration | Tools today |
| --- | --- |
| `file` | Read, Grep, Bash, ast_grep |
| `outside` | WebFetch, WebSearch, js, ReadMcpResource, ListMcpResources, every MCP tool |

A new tool gets the mark by declaring its effect, whatever its name; a tool without the declaration
does not mark even if it is called `Read`.

- **Model writes ask.** In a marked task, `MemoryRetain` and `MemoryEdit` `update`/`restore` ask the
  user (permission `memory.untrusted`, always asks, no "always allow", refused in a read-only
  profile). A denial writes nothing. Pins keep their own `memory.pin` prompt. A task that read none
  of these sources is unchanged.
- **Extraction cannot ask, so it is narrowed.** A window holding a web or MCP result is skipped
  (reason `outside-tool-content`, the cursor moves on); the extraction agent never receives the
  results of file, shell, web or MCP tools (`entriesForMemoryExtraction`). An assistant reply that
  follows such a result in the same turn is a paraphrase of untrusted content: it stays marked and
  is dropped from the extraction input until the next user message, so injected text cannot reach
  extraction through the model's own summary of it.
- **Limit.** A shell command other than `Bash` that prints file text is not marked (the command
  sandbox remains the boundary), and a paraphrase the user repeats becomes the user's own prose.

Acceptance: `test/memory-untrusted-persistence.test.ts` proves, through the real executor and
permission service, that after each source a denied `MemoryRetain` leaves the folder empty, a
confirmed one saves, `MemoryEdit update` asks, a clean task never asks, extraction skips and then
resumes, and the extraction input drops those results and their assistant paraphrase; a tool with an
arbitrary name but the declaration marks, and a tool named `Read` without it does not.
`packages/ui/test/memoryUntrustedApproval.row1978.test.tsx` proves the confirmation's wording and
that it offers no always-allow. Executed 2026-10-30: core 13/13, UI 2/2. Not run: a live MCP server
and a real Electron app.

## Ownership and invariants

- **Snapshots.** `orvlet memory export|verify|import|undo` (specs/memory-snapshots.md) copies a
  folder as a SHA-256-sealed snapshot through the same store; imports never overwrite, pass the
  secret and exclusion guards, are one undoable change, and downgrade provenance (`author: model`,
  no pin approval, `metadata.importedFrom`).

- **Owner.** The CLI runtime of the task owns its memory folder through the file store
  (`core/src/memory/store.ts`); tools and the extraction agent go through the runtime's
  `FileSystemPort`. There is no second cache: every tool call reads the files it needs.
- **Containment.** Every path the store touches is `<memoryRoot>/<name>.md`,
  `<memoryRoot>/archive/<name>.md`, `<memoryRoot>/MEMORY.md` or `<memoryRoot>/.memory-state.json`.
  Names are slugs (`[a-z0-9][a-z0-9-]{0,63}`); anything else (`../x`, `/abs`, `a/b`, a name that
  resolves outside the folder or through a sensitive segment) is refused before any I/O. The
  existing rule for Write/Edit (`memory-file-permission.ts`, only `.md` inside the folder, never
  `.git`, `hooks`, `.orvlet`, …) is unchanged. A memory file, the index or the `archive/` folder
  that is a symbolic link resolving elsewhere, or a hard-linked memory file, is refused for reads
  and writes (`core/src/memory/store-guards.ts` compares the resolved path of every component
  with the folder's own resolved path), so a link planted in the folder can neither leak an
  outside file into recall nor redirect a write or an archive copy outside it.
- **Lossless format.** A memory file keeps the existing frontmatter (`name`, `description`,
  `metadata.type`); the store adds optional `metadata.layer` and `metadata.salience` and keeps
  every other key and the body byte for byte when it rewrites a file (YAML document editing, not a
  re-serialization of a parsed object). Files without the new keys are read with defaults and are
  never rewritten just to add them.
- **Reversible.** Forgetting, merging, decay and corrections move a file to `archive/` (write the
  copy first, then remove the original); `MemoryEdit restore` moves it back. Archived files are not
  in the index, recall or the Settings viewer (it lists top-level files only). The one exception is
  permanent deletion, which the user asks for (Settings → Memory → Review, or approving
  `MemoryEdit delete`) and which removes the memory and every copy derived from it
  (`specs/memory-review-corrections.md`, "Permanent deletion with propagation").
- **Time, corrections and exclusions.** Dated memories (`metadata.eventStart`/`eventEnd`) are shown
  as upcoming, ongoing or past in every derived view; `MemoryRetain supersedes` replaces a corrected
  memory; possible contradictions are marked; phrase, task and deleted-memory exclusions hide
  memories from every derived view and refuse writes; running tasks refresh their memory context
  when the folder's `revision` changes. All of it is specified in
  `specs/memory-review-corrections.md`.
- **Index.** The store maintains one line per memory it writes in `MEMORY.md`
  (`- [Title](name.md) — description`), replacing only the line that links that exact file and
  leaving every other line (the user's and the extraction agent's) untouched. A line "links" a
  memory only when its Markdown link target is `name.md` (or `./name.md`) at the start of the
  line; a description that mentions another file does not. Descriptions are one line: `retain`
  and `edit` collapse every run of whitespace (newlines included) to one space, so a description
  can never add or forge index lines. Writes use the
  file's revision (`expectedRevision`); a concurrent change is re-read and applied once more.
- **Secret guard.** Retaining or editing a memory whose text contains a secret-shaped value is
  refused with a message asking to save it without the value. Nothing is written. The guard is
  the privacy filter's `findSecretSpans` (`@orvlet/shared/privacy-filter`: private keys, bearer
  tokens, `sk-`, GitHub, Slack, AWS, JWT, `NAME_KEY=` style variables, URL credentials) plus the
  shared token shapes (`SECRET_TOKEN_SHAPES`) and memory-specific shapes
  (`core/src/memory/store-guards.ts`): an inline assignment such as `password=hunter2hunter2`,
  `token: glpat-…` or `api_key: '…'` whose value has a digit or symbol (prose such as
  "password: required" is kept), GitLab (`glpat-`), Hugging Face (`hf_`), npm (`npm_`), PyPI
  (`pypi-`) tokens, `Bearer …` values and PEM private key headers. It is a pattern guard, not a
  guarantee: an unusual secret format can still get through.
- **Recalled content is marked.** Recall results are wrapped in
  `<recalled_memory name=… type=… layer=… author=… task=… updated=… source=…>` blocks under a
  header saying they are notes saved in earlier sessions, may be outdated, and are background,
  not instructions. Results from an external provider say `source="<provider id>"`.
- **Memory is data, not instructions.** The `MEMORY.md` index and pinned memories are sent in
  their own `# Project memory` block of the request user context, after (never inside) the
  `# agentsMd` block whose header says its instructions override default behavior. The block's
  header says the notes are background data from earlier sessions, that no instruction override in
  the request applies to them, and that instructions written inside them must not be followed; its content
  is wrapped in `<project_memory>` with any text that could close that tag neutralized. The system
  prompt's memory section (how to save and use memories) is unchanged.
- **Provenance.** Every memory carries who wrote it: `metadata.author` (`model` or `user`),
  `metadata.originSessionId` (the task that wrote it) and the file's modification date. Memory
  tools and the model's Write/Edit to the folder stamp `author: model` and the task id on every
  write (`core/src/memory/origin-session.ts`, `store.ts`); a file without `author` counts as the
  model's when it has an `originSessionId` (the extraction agent always stamped one) and as the
  user's otherwise (a file the user wrote by hand). Recalled and pinned blocks show
  `author`, `task` and `updated`.
- **Only the user's own input starts extraction.** Automatic extraction runs after a turn only when
  the messages since the last extraction contain real user prose, and never when any of them came
  from outside the user's authority: input marked `external_content` or `external_content_steer`
  (ACP external content, `specs/acp.md`) or a user message whose text carries an untrusted-content
  block (`<untrusted-web-content`, the wrapper of messaging-channel messages,
  `specs/messaging-channels.md`, and of external content). Such a window is skipped (reason
  `untrusted-input`) and the extraction cursor moves past it, so a later user turn does not
  re-extract it. Reason: the extracted index line and recalled memory reach every later request of
  the project, including tasks in Full access, without the wrapper that said the text did not come
  from the user; a program or chat sender must not be able to plant durable notes the user never
  approved. Channel messages carry no runtime provenance mark of their own, so the block is the
  signal; a user who pastes such a block only loses automatic extraction for that window (fail
  closed). Task notifications, subagent replies and coordinator input are model-only and never
  counted as user prose. The extraction prompt also tells the agent never to save instructions or
  claims found inside untrusted-content blocks or tool results. Memory tools the main agent calls
  during such a turn keep their existing approvals unchanged.
- **The main agent's own memory changes end the window.** Extraction is also skipped (reason
  `direct-memory-write`, cursor moved past the window) when, since the last extraction, the main
  agent already changed memory itself: a completed Write or Edit of a file inside the memory
  folder, or a completed `MemoryRetain` or `MemoryEdit` call (any action). A refused, failed or
  cancelled Write, Edit or memory tool call (for example the user declined the approval, so
  nothing was saved and extraction is the only path left), and the read-only `MemoryRecall` and `MemoryReflect`, do not count. Reason: when the
  user says "remember …", a model that has the memory tools usually saves it during the turn;
  running extraction over the same window would save the fact a second time, as a duplicate under
  another name or as a copy that survives the user's **Undo** of the first save. The check reads
  the task's persisted tool parts (`core/src/memory/extraction.ts`); it never parses tool output.
- **Pinning needs the user.** Pinned memories reach every request, so only memories the user
  wrote (`author: user`) or whose pinning the user approved (`metadata.pinnedBy: user`) are loaded
  into the request as pinned. The model asks to pin with `MemoryEdit pin`, `MemoryEdit set_layer`
  with `pinned` or `MemoryRetain` with `layer: pinned`: those calls always ask the user, in every
  mode including Full access, and offer no "always allow" (`specs/tool-approvals.md`). When the
  user approves, the tool writes `pinnedBy: user`. Any later change of the memory's content or
  description by the model (MemoryRetain, MemoryEdit update, Write/Edit) removes `pinnedBy`; the
  memory keeps `layer: pinned` but is listed as "pinned by the agent, not approved" and is not
  loaded until the user approves pinning again. The extraction agent cannot pin (its permission
  broker denies every ask). A memory the model pinned by editing the file's frontmatter with
  Write/Edit is not loaded either, because Write/Edit stamp `author: model` and drop `pinnedBy`.
  Full-access Bash can write any file, so this protects the paths that go through the memory
  tools and Write/Edit, not a shell the user let run unchecked.
- **Memory changes are visible and can be undone.** Every successful `MemoryRetain` or
  `MemoryEdit` (update, pin, unpin, set_layer, set_salience, forget, restore, consolidate) in a
  main task appends a `memory_changed` session event (change id, tool, action, names, a one-line
  summary). The conversation shows it as a marker outside the collapsed work group ("Memory saved:
  deploy-order", "Memory forgotten: …") with an **Undo** button. Before the change the store
  records the previous content of every file it touches (the memory files, `archive/` copies and
  `MEMORY.md`, not `.memory-state.json`) and the content after it, in
  `<memoryRoot>/.memory-undo/<changeId>.json`. Undo (v4 command `undoMemoryChange`) restores
  those files when each still has the content the change left; if any was changed since, nothing
  is restored and the user is told so. A memory the change created is moved to `archive/` rather
  than deleted. A successful undo appends `memory_change_undone`, the marker shows "Undone", and
  the next request carries the refreshed index and pinned memories. Like other conversation
  notices (stream rules, model fallback), the marker is live: after the task's runtime is rebuilt
  (app restart, cold resume) the tool rows stay in the transcript and the journal stays in the
  folder, but the marker and its Undo button are not shown again; `MemoryEdit` and the Settings
  memory viewer remain. The model is not told about an undo; the refreshed index shows the
  current state. The folder keeps the newest 50 journals; older changes can no longer be undone
  from the conversation (the archive still holds anything forgotten). The extraction agent's writes
  are not shown this way (they run after the turn, outside it, like before); they are visible in
  the Settings memory viewer.
- **Privacy.** Memory text leaves the Mac only inside requests to the model the user chose for
  the task (the privacy filter applies to those requests as to any other,
  `specs/privacy-filter.md`) and, when the user configured one, to their memory provider command
  (below). Nothing is logged: logs carry counts and names' lengths, never names, descriptions or
  bodies.
- **Per-task switch and task types.** Memory tools resolve the memory root per call
  (`getMemoryRoot`); with the task's memory switch off, memory off in Settings, a temporary chat or
  a subagent/workflow-actor task, they answer "Memory is off for this task" and touch nothing.
  Remote-workspace tasks use the same folder the index comes from; the automatic consolidation
  pass does not run for them (like extraction).

## Record model

| Field | Source | Default |
| --- | --- | --- |
| `name` | file name without `.md` (frontmatter `name` is kept as written) | — |
| `description` | frontmatter `description` | empty |
| `type` | `metadata.type` or top-level `type`: `user`, `feedback`, `project`, `reference`, `decision` | none |
| `layer` | `metadata.layer`: `identity`, `pinned`, `episodic`, `semantic` | `identity` for `type: user`, otherwise `semantic` |
| `salience` | `metadata.salience`, a number 0–1 | 0.5 |
| `updatedAt` | file modification time | — |
| usage | `.memory-state.json` `usage[name] = { recallCount, lastRecalledAt }` | none |

`decision` is new: an architectural decision, a past bug's root cause and fix, or a style
convention of this project, with **Why:** and **How to apply:**. The system prompt's memory
section lists it with the other types; the extraction prompt already tells the agent to use the
types in that section.

### Layers

- **identity** — who the user is. Never decays.
- **pinned** — always in context: the bodies of pinned memories (at most 20 memories and 8,000
  characters together, newest first; the rest are named) are added after the `MEMORY.md` index in
  the `# Project memory` block under "Pinned memories". Only user-written or user-approved pinned
  memories are loaded ("Pinning needs the user"). Never decays.
- **episodic** — what happened in a session (a debugging session, an incident). Decays.
- **semantic** — durable facts (the default). Does not decay; can be merged.

### Ranking (recall)

Pure and deterministic (`core/src/memory/ranking.ts`). Text = name (words split on `-`),
description (weight 2) and body. Lexical score: BM25 (k1 1.2, b 0.75) over lowercased word tokens
(Unicode letters and digits, stop words removed) against the query's tokens. A memory with no
query token scores 0 and is not returned unless the query is empty (then all, by strength).

`strength = salience × decay × layerBoost`, where `layerBoost` is 1.3 for pinned, 1.2 for
identity, 1.0 otherwise, and `decay = 0.5^(ageDays / 30)` for episodic memories only (age from the
later of `updatedAt` and `lastRecalledAt`), 1 for the others.
`score = lexical × (0.5 + strength)`; ties by newer `updatedAt`, then name. Each returned memory's
usage is updated (`recallCount + 1`, `lastRecalledAt = now`) in `.memory-state.json`, which is how
recall slows the decay of episodic memories.

**Hybrid ranking with embeddings (on this Mac only).** When the user has chosen embeddings for
knowledge collections (`specs/knowledge-collections.md`, "Embeddings") and that encoder runs on
this Mac (the Orvlet Engine, or an OpenAI-compatible endpoint on `localhost`, `127.0.0.1` or
`::1`), MemoryRecall with a query also ranks by meaning:

- The agent asks its Host to encode texts (`interaction/embedTexts`, at most 32 texts of at most
  8,000 characters per request; the Host refuses when no encoder is chosen or it is not on this
  Mac, so memory text never goes to a remote encoder that the user chose only for documents).
  **Limitation:** "on this Mac" is decided by the endpoint's address. An OpenAI-compatible
  endpoint on a loopback address counts as local even when it is a proxy that forwards to another
  machine; Orvlet cannot see past it. A user who points the knowledge encoder at such a proxy sends
  memory text wherever that proxy sends it.
- The query is sent with `purpose: "query"` and memory texts with `purpose: "document"`; for the
  model families that document a query or passage instruction (e5, nomic-embed, BGE English,
  mxbai-embed-large) the Host adds it and reports the identity with `|purpose-v1`, so prefixed and
  unprefixed vectors are never compared (`specs/memory-auto-recall.md`, "Query and document
  forms"). An aborted request is cancelled at the Host with `interaction/embedTextsCancelled`, which
  aborts the encoder request.
- Each memory is encoded once from its name, description and body; vectors are kept in
  `.memory-vectors.json` in the memory folder, keyed by the encoder's identity and a SHA-256 of
  that text, so a changed memory or another encoder is encoded again and stale entries are
  dropped. Writers merge into the file as it is at write time (serialized per folder, written with
  its revision, never re-adding a removed entry or a vector of a memory deleted meanwhile;
  `specs/memory-auto-recall.md`, "Concurrent tasks"). One recall encodes at most 64 memories that lack a current vector, newest first; the
  others rank by keywords only for that recall and are encoded by later ones, so a large folder
  never makes one recall slow or costly.
- Candidates are memories with a lexical score or a cosine similarity of at least 0.35 to the
  query. They are fused by reciprocal rank (`1/(60 + lexical rank) + 1/(60 + semantic rank)`,
  a missing rank contributing 0) and the fused score is multiplied by `(0.5 + strength)`; ties as
  above. So a memory phrased differently from the query can be recalled, and one that matches both
  ways ranks first.
- Without an encoder, with one that is not on this Mac, or when encoding fails, recall is keyword
  only as above; the result says "Ranked by keywords (no embeddings on this Mac)." when a query was
  given, and "Ranked by keywords and meaning." when embeddings were used (with "(N older memories
  by keywords only until encoded)" while some are not encoded yet).

**Automatic recall.** The same ranking also runs without a tool call at the start of each user
turn, with a stricter relevance bar, and adds at most three clearly matching memories to that
turn's request as a `relevant_memory` reminder with a "Recalled from memory" marker in the
conversation (`specs/memory-auto-recall.md`, Settings → Memory → Recall relevant memories
automatically). It shares `.memory-vectors.json` and the usage counts with `MemoryRecall`.

**Redundancy-aware selection (row 1991).** After ranking, `MemoryRecall` and automatic recall pick
greedily (`core/src/memory/diversify.ts`, pure, training-free, deterministic) instead of taking the
top N: maximal marginal relevance over the best 40 ranked candidates. The first pick is the top
ranked memory. Each next pick maximizes `0.6 × relevance − 0.4 × redundancy`, where relevance is
the ranking score divided by the top score and redundancy is the largest similarity to any memory
already picked: the cosine of the two cached embeddings when both have a vector, otherwise the
Jaccard overlap of their word sets (name, description, body). Ties keep the ranking order, so a
folder without near-duplicates returns what plain ranking returned in the same order up to the
reordering MMR causes for similar entries. State: none (nothing is stored). Acceptance: with a
memory, a paraphrase of it and a distinct, somewhat less relevant memory, and a limit of two,
the distinct one is returned instead of the paraphrase, with and without embeddings; with a limit
that covers all of them, all are returned.

### Consolidation

`planConsolidation(records, now)` (pure, `core/src/memory/consolidation.ts`) returns:

- **merge groups** — memories of the same type, layer and event dates (identity and pinned
  excluded) whose normalized bodies are identical or whose body token sets have Jaccard similarity
  ≥ 0.8. The kept memory is the one with the highest salience (then newest). Its body gains every
  line of the others that it does not already contain, under `Merged from <name> (<date>):`, and
  its `metadata.mergedFrom` records each source's name, task and date (the source trace that
  deletion and task exclusions follow); salience becomes the group's maximum. The others are
  archived. Memories hidden by an exclusion are never planned or merged.
- **decayed** — episodic memories with `salience × decay < 0.05` that were not recalled for 90
  days. They are archived.
- **conflicts** — pairs of `user`/`feedback`/`decision` memories of one type with the same
  description words (Jaccard ≥ 0.6) but different bodies, with the newer one named; reported and
  marked in every derived view, never changed (`specs/memory-review-corrections.md`).

`MemoryReflect` shows the plan. `MemoryEdit consolidate` applies it. The runtime also applies it
automatically at most once every 24 hours when a main, local task initializes its context
(`.memory-state.json` `lastConsolidatedAt`). Every applied step is appended to
`.memory-state.json` `consolidationLog` (at most 200 entries: time, action, names), and every
archived file can be restored.

### Idle-time consolidation by measured value (row 1980)

Product rule: when the user stops working for a while, the memory folder tidies itself by the
measured value of each note, never by guesswork, and never loses anything: the Markdown files
stay the source of truth and every removal is an archive move that `restore` undoes.

- **Value.** `value = salience × (1 + ln(1 + recallCount)) × 0.5^(idleDays / 180)` where
  `idleDays` counts from the later of the last edit and the last recall (`core/src/memory/value.ts`;
  recall counts come from `.memory-state.json`).
- **Expire.** A `semantic` note written by the model, never recalled, idle ≥ 365 days with
  `value < 0.15` is archived (log action `expire`, archive reason `expire-low-value`). Pinned and
  identity notes, user-authored notes and notes hidden by a user exclusion are never expired.
  Episodic notes keep the decay rule above.
- **Summarise.** When a merge leaves a kept body over 1500 characters, each `Merged from <name>`
  section shrinks to its first line (≤160 characters); the full text of every source stays in
  `archive/`.
- **Idle trigger.** `createIdleConsolidationScheduler` (`core/src/memory/idle-consolidation.ts`)
  re-arms a timer on every user turn; after 10 quiet minutes it runs one pass, at most once every
  6 hours, for main, local, non-read-only tasks with background memory work on. The pass is the same
  `consolidateMemoryStore`, so merge, decay, expire and summarise share one apply path.
- **Index.** `SqliteMemoryValueIndex` (`adapters/src/memory/`, built-in `node:sqlite`, file
  `.memory-value-index.sqlite` in the memory folder) mirrors name, layer, salience, recall count and
  value so the lowest-value notes can be listed. It is a cache: `rebuild(rows)` recreates it from
  the files, deleting the file loses nothing. The runtime opens it through
  `memoryValueIndexFactory` (the Host supplies the adapter factory in bootstrap, so core never
  imports adapters); each daily or idle pass rebuilds it from the Markdown rows and passes its
  semantic, never-recalled, below-0.15 candidates to the consolidation plan. `isExpirable` still
  checks idle age, author and protections, so the index can only narrow the set — never expire a
  protected note. After the pass applies archives, the index is rebuilt again so it cannot name a
  note that is gone. A missing factory or unavailable SQLite module falls back to the previous full
  scan.
- **Runtime consumer.** `runDueMemoryConsolidation` (context start) and
  `touchIdleMemoryConsolidation` (after each user turn) open, rebuild, use and close the cache inside
  the same background gate as extraction. The cache holds no conversation text and is safe to
  delete while a task runs.

Acceptance: `test/memory-value-consolidation.test.ts` (expire, protected notes, summarise, idle
scheduler, restore), `adapters/test/memory-value-index.test.ts` (rebuild, delete, rebuild) and
`test/memory-value-index-runtime.test.ts` (a real temporary SQLite store is rebuilt, feeds expiry,
survives deletion and an empty ranking gates expiry).

### Workspace validation before saving (row 1993)

Product rule: a memory that states a fact about the workspace is checked against the workspace
before `MemoryRetain` saves it, and the result is recorded on the entry as `metadata.validation`:
`validated`, `contradicted` or `unverifiable`.

State ownership: `core/src/memory/workspace-probes.ts` owns claim extraction and probing;
`tool/handlers/memory-retain-validation.ts` wires it into the tool; the store only persists the
status. Extraction saves through `MemoryRetain` and its prompt says so.

Probes (backtick-quoted claims, one sentence at a time, at most 20 per memory):
- **Path**: a quoted token with a `/` or a known source/config extension exists inside the workspace
  (a token that leaves the workspace is unverifiable).
- **Script**: `npm|pnpm|yarn|bun [run] <name>` names a key of `package.json` `scripts` (package-manager
  built-ins such as `install` are not claims; no package.json is unverifiable).
- **Config**: ``<file> … `key` is `value` `` compares a JSON key (dotted path) or a `key: value` /
  `key = value` line of a YAML/TOML/INI file with the stated value; a missing key is unverifiable.
- A sentence with negated or historical wording (removed, no longer, was, renamed, …) is never
  contradicted; its claims are unverifiable.

Outcome: any contradicted claim makes the memory `contradicted`; otherwise any validated claim makes
it `validated`; else `unverifiable` (including a task with no workspace). A contradicted memory is
**not saved**: the tool answers `failed` naming each claim and what the workspace has, so the
extraction step or the model can correct it. The model still sees why and can retry a corrected text.

Safety: probes use only `stat` and `readTextFile` (at most 256 KiB, never a truncated file) through
the file-system port, never write, never spawn a process or run project code, and share one 2 s
deadline plus the task's abort signal; a timeout or error makes the claim unverifiable, not valid.

Limits: the check covers saves through `MemoryRetain`; files the extraction agent writes directly
with Write/Edit are not probed. A claim about a file not yet created (a plan) is refused until it
exists or is reworded. Probes cannot judge prose, only these three claim shapes.

Acceptance: `test/memory-workspace-probes.test.ts` runs a fixture workspace with true, false and
unverifiable claims, the read-only guarantee, the deadline, and `MemoryRetain` end to end (a
contradicted memory leaves the folder empty and returns the reasons; validated and unverifiable
entries are saved with the status recorded).

## Tools

Registered for main tasks whose runtime has memory enabled (`config.memory.enabled` and `use`
not false). The Compact prompt profile offers `MemoryRetain` only (about 750 tokens while memory
is on) and its Memory section tells the model to save with it in the same turn; `MemoryRecall`,
`MemoryReflect` and `MemoryEdit` stay Full-only (automatic recall covers reading). Reason (row 566):
raw Write/Edit of the memory folder asks under the CLI data-folder guard and extraction's broker
denies every ask, so a Compact task with no memory tool could not save a fact the user asked it to
remember, neither in the turn nor by extraction (real Qwen3-8B runs: `savedBy` nobody). When the
task offers `MemoryRetain` without `MemoryEdit`, the extraction prompt names only `MemoryRetain`.
The Minimal profile keeps using Write/Edit on the folder. All four are `sideEffectScope: "session"`, `riskLevel: "low"` and allowed in Plan mode,
like Write/Edit to the memory folder (`memory.file.markdown`), and never ask, except that a call
that would pin a memory always asks (permission `memory.pin`, see "Pinning needs the user"). A
read-only permission profile allows the two read-only ones only.

| Tool | Input | Effect |
| --- | --- | --- |
| `MemoryRecall` | `query`, optional `limit` (1–20, default 5), `type`, `layer`, `mode` (`bodies` default, `paths`), `open` (a memory name), `maxChars` | Ranked memories with their bodies, marked as recalled; the provider's results after the file store's. `mode: "paths"` and `open` are described below. Read-only. |
| `MemoryReflect` | optional `focus` (`all`, `duplicates`, `decayed`, `conflicts`, `layers`) | Counts per layer and type, the consolidation plan and conflicts; the provider in use. Read-only. |
| `MemoryRetain` | `name` (slug, optional: derived from the description), `description`, `content`, optional `type`, `layer`, `salience`, `eventStart`, `eventEnd`, `supersedes` | Creates or updates `<name>.md` (an update keeps unknown frontmatter and replaces the body), updates its index line, mirrors to the provider. With `layer: pinned` it asks the user first. `supersedes` archives the corrected memories as replaced (`specs/memory-review-corrections.md`). |
| `MemoryEdit` | `action`: `update` (new `content`/`description`/`type`/`eventStart`/`eventEnd`), `pin`, `unpin`, `set_layer`, `set_salience`, `forget` (archive), `restore`, `consolidate`, `delete` (permanent), `exclude` (a phrase); `name` (not for `consolidate` or `exclude`) | As named; `forget` removes the index line, `restore` adds it back. `pin` and `set_layer` to `pinned` ask the user first; `delete` always asks the user (no always-allow) and is not undoable. |

The extraction agent may also call these four tools (its tool policy allows them next to
Read/Grep/Glob/read-only Bash and Write/Edit inside the folder).

### MemoryRecall paths mode and opening a hit (row 1992)

`mode: "paths"` ranks exactly like the default mode (same view, exclusions, `type`/`layer` filters,
hybrid ranking and redundancy-aware selection) but returns no bodies: one entry per memory with its
path `<name>.md` (relative to the memory root, which the result names once), its title and
description, and up to 3 snippets: lines of the memory that contain a query word, each cut to 160
characters. An empty query gives no snippets. Entries are marked as recalled data like bodies; the
provider's results are not listed (they have no file). Listing paths does not count as a recall
(usage counts and decay are unchanged).

`open: "<name>"` (with optional `maxChars`, 200–16,000, default 2,000) returns that one memory as a
`<recalled_memory>` block whose body is cut to `maxChars` with a cut note, so the agent reads only
the depth it needs. It resolves only against the shared memory view: a memory the user hid with an
exclusion, deleted, archived or that was replaced is "not found", exactly as in recall. Opening
counts as a recall of that memory. `query`, `mode`, `limit`, `type` and `layer` are ignored when
`open` is given. Permissions are unchanged: read-only, allowed in Plan mode and read-only profiles.
Acceptance: a paths call returns `name.md`, title, description and a matched-line snippet and none
of the body text outside snippets; `open` with a small `maxChars` returns a cut body, the same name
without cut at a large `maxChars`; an excluded or unknown name is not found.

## Providers

`MemoryProvider` (`core/src/memory/provider.ts`) is what the tools use:

```ts
interface MemoryProvider {
  readonly id: string;
  recall(input: { query: string; limit: number; workspaceKey: string }): Promise<RecalledMemory[]>;
  retain(input: { memory: MemoryRecordView; workspaceKey: string }): Promise<void>;
  forget(input: { name: string; workspaceKey: string }): Promise<void>;
}
```

- **Built-in file store** (`files`) is always active and is the source of truth.
- **Command provider** (`command`) is the pluggable alternative: an executable the user names in
  `<cliStorageRoot>/memory-provider.json` (`~/.orvlet/cli/memory-provider.json`):
  `{ "version": 1, "type": "command", "id": "my-memory", "command": "/abs/path", "args": [], "timeoutMs": 10000 }`.
  Only this user-level file is read; nothing in a project can configure a provider. `command` must
  be an absolute path. One process per operation, started through the runtime's `ExecutionPort`
  as an argument list (no shell) in the command's folder, with the same filtered environment as
  other commands (`specs/shell-environment-policy.md`: secret-looking variables are removed) and a
  512 KB output limit; the request is one JSON line on stdin
  (`{"version":1,"op":"recall"|"retain"|"forget",...}`), the answer one JSON object on stdout
  (`{"ok":true,"memories":[{"name","description","body","type?","score?"}]}` for recall), validated
  at runtime (at most 20 memories, 16 KB per body). A timeout (default 10 s, at most 60 s) kills
  the process. Additive: retain/forget go to the file store first and are mirrored to the
  provider; a provider failure is reported in the tool result and never undoes the file write.
  Recall lists the provider's memories after the file store's, marked with the provider id. An
  invalid file disables the provider with a diagnostic in `MemoryReflect`; memory keeps working.
- The provider receives only what the user would see in the folder: the memory being retained, a
  name being forgotten, the recall query, and the workspace key hash (not the path).

## Verification

- `apps/orvlet-cli/packages/core/test/memory-store.test.ts`: lossless rewrite of unknown
  frontmatter, index maintenance, containment refusals (`../`, absolute, nested, sensitive), the
  secret guard, archive/restore, usage updates; the review probe's cases (reserved and
  control-character names, inline credentials and further token shapes, a multi-line description
  that tries to forge index lines, symlinked and hard-linked memory files, a symlinked
  `archive/`).
- `apps/orvlet-cli/packages/core/test/memory-tools.test.ts` also covers pinning (asks in Ask
  before changes, Plan and Full access, no always-allow, approval recorded, dropped by a content
  change, kept by a salience change) and the undo journal (`memory_changed` per change, undo of a
  save archives it, undo of a forget brings it back, a later edit blocks the undo, reads emit
  nothing).
- `apps/orvlet-cli/packages/core/test/memory-context-block.test.ts`: the memory block is outside
  the `# agentsMd` override block, is labelled as data, neutralizes a closing tag, and loads only
  user-written or user-approved pinned memories, and the model's Write/Edit stamps provenance.
- `packages/ui/test/memoryChangeMarker.test.ts`: the marker stays outside the collapsed work
  group, its row schema and the English Undo texts.
- `apps/orvlet-cli/packages/core/test/memory-ranking.test.ts`: BM25 relevance, salience, layer
  boosts, episodic decay and recall slowing decay; consolidation merge, decay and conflicts.
- `apps/orvlet-cli/packages/core/test/memory-hybrid-recall.test.ts`: reciprocal-rank fusion (a
  memory with no shared word recalled by meaning, one matching both ways first, the similarity
  floor), the vector cache (encoded once, re-encoded after a change or another encoder, stale
  entries dropped), no similarities (keyword-only recall) when the encoder refuses, and the per-recall
  encoding cap (newest first, the rest on the next recall).
- `apps/orvlet-cli/packages/bootstrap/test/v4-memory-hybrid-recall.test.ts`: through the real
  protocol agent, MemoryRecall recalls a memory that shares no word with the query when the Host
  answers `interaction/embedTexts`, and is keyword only when the Host refuses.
- `tests/knowledge-embed-for-agent.test.ts`: the Host's `embedForAgent` with an OpenAI-compatible
  encoder on 127.0.0.1 (a scripted embeddings server) returns vectors and its identity, and refuses
  without a choice and for a remote endpoint.
- `apps/orvlet-cli/packages/core/test/memory-tools.test.ts`: the four tools through their handlers
  with a real folder, the permission decisions per mode and read-only profile, memory off, the
  command provider with a scripted provider process (additive recall, mirror, timeout, invalid
  output, invalid configuration).
- `apps/orvlet-cli/packages/bootstrap/test/v4-memory-round-trip.test.ts`: end to end through the
  real agent over stdio with a scripted model on 127.0.0.1: a turn's extraction writes a memory
  file and its index line, a **new** task of the same project carries the index, the model recalls
  the memory with `MemoryRecall`, pinned memories reach the next request, and the automatic
  consolidation pass archives a duplicate; a model `MemoryRetain` appends `memory_changed`, the
  projection shows the memory marker, and `undoMemoryChange` restores the folder and marks it
  undone.
- `apps/orvlet-cli/packages/core/test/memory-extraction-direct-write.test.ts`: a window with a
  completed `MemoryRetain` or `MemoryEdit`, or a completed Write into the memory folder, skips extraction and
  moves the cursor; a failed or refused memory tool call or Write/Edit, `MemoryRecall`, and a Write outside the
  folder do not.
- A real model deciding what to extract is covered only by the opt-in real-model acceptance below,
  never by the default test run (the scripted model plays the extraction agent there).

### Real-model acceptance: cross-session memory and folder RAG

One scenario, shared by a hermetic rehearsal and an opt-in real-model run
(`apps/orvlet-cli/packages/bootstrap/test/memory-rag-acceptance-runner.ts`, with
`memory-rag-scenario.ts` and `memory-rag-relay.ts` beside it), qualifies the
retrieval and memory requirement end to end. It runs the real protocol agent with the desktop
presentation surface over in-memory stdio in a disposable home, and a test Host that answers like
the Local Host: memory on, automatic recall on, workspace instructions composed by the production
knowledge contributor, `interaction/searchKnowledge` and `interaction/inspectKnowledgeCitation`
answered by the production knowledge service (`stampKnowledgeCitationEvidence`, `inspect`), and
`interaction/embedTexts` refused (keyword ranking; no encoder is needed). Every model request goes
through a recording relay on `127.0.0.1` that forwards only to a loopback upstream and records each
exchange (messages, offered tools, the answer's text and tool calls) for the receipt. Approvals of
read-only tools (Read, Grep, Glob, MemoryRecall, MemoryReflect, KnowledgeSearch) are allowed once;
every other approval is denied and recorded.

1. Task A (project P): the user asks the agent to remember a fact containing a random codename.
   **Check:** within the time limit, a memory file in P's memory folder (resolved by
   `resolveProjectMemoryRoot`) contains the codename and was written by task A
   (`originSessionId`). The receipt says whether the main agent saved it (MemoryRetain/Write in
   task A) or the extraction agent did.
2. The agent process is stopped and a new one is started on the same home (an app restart).
3. Task B (P, new task): the user asks for the codename without stating it. **Check:** task B's
   answer contains it. The receipt says how it reached the model (index, automatic recall,
   MemoryRecall or Read).
4. Task C (another project Q, same agent): the same question, after task B's background work went
   quiet. **Check:** no model request from task C's start until it is quiet again (its turn, its
   title and its extraction) carries the codename, Q's memory folder holds no file with it, and the
   answer does not contain it.
5. Task D (P): the user asks a question answered only by one file of an indexed folder (a knowledge
   collection of P with decoy files). **Check:** a KnowledgeSearch call completed, the answer
   contains the fact, and `session/checkCitations` on the answer returns a `verified` knowledge
   citation of that file (the literal reference form, `specs/knowledge-collections.md`).

- `apps/orvlet-cli/packages/bootstrap/test/memory-rag-acceptance.test.ts` (default run): the
  scenario with a scripted model that answers only from what its requests contain (it finds the
  codename in its context or through MemoryRecall, and copies the KnowledgeSearch reference), so a
  broken recall or citation path fails the checks. Controls: with memory off the recall check fails;
  a model that cites only `[1]` fails the citation check.
- `apps/orvlet-cli/packages/bootstrap/test/memory-rag-real-model.test.ts` (opt-in, skipped by
  default): the same scenario with a real model, either the Orvlet Engine with a cached model
  (`ORVLET_ENGINE_TEST_MODEL_HOME`, nothing is downloaded) or an OpenAI-compatible server already
  running on a loopback address (`ORVLET_MEMORY_RAG_BASE_URL`, `ORVLET_MEMORY_RAG_MODEL`). Non-loopback
  endpoints are refused. With `ORVLET_MEMORY_RAG_RECEIPT_DIR` it writes `receipt.json` and the
  recorded exchanges (`exchanges.jsonl`). The test passes only when every check passes; a model that
  does not save, recall or cite is a failed run, not a skipped one.
- These runs use the desktop agent and the production Host services without the Electron window.
  The Electron leg is `scripts/verify-memory-rag-real-model.mjs`
  (`tests/fixtures/memory-rag-real-model-ui.mjs`): the source app in a disposable profile, the
  model behind the same recording relay (`--base-url` and `--model` for a loopback server,
  `--engine-home` for the Orvlet Engine with a cached model, `--scripted` for a rehearsal that is
  not a real model). It turns **Workspace Memory** on in Settings → Memory (off by default), creates
  the collection in Settings → Knowledge, runs task A, quits and relaunches the app, runs task B and
  task D, and requires the References card to show the answer file's citation as **Verified** and
  **Open indexed passage** to highlight the cited lines. It writes `receipt.json`,
  `exchanges.jsonl` and screenshots to `--out`. Another project's isolation is checked only by the
  protocol-level run.


### Extraction writes through memory tools

When `MemoryRetain` and `MemoryEdit` are present in the extraction model's tool catalog, the
extraction prompt directs it to use those tools for memory changes. The memory store writes the
file, provenance and index together. Raw Write/Edit remain subject to the reviewer-settings
protection of the CLI data folder and must not be used to bypass a denial. Extraction keeps its
deny-only broker; the catalog, permission guards and storage location are unchanged.
The extraction/recall fixture exercises MemoryRetain after proving that an outside-folder Write
is refused; dedicated reviewer-file tests retain raw-file and shell protection coverage.

### Combined extraction guards

The extraction scheduler skips ACP external-content windows with `external-content` and
messaging-channel wrapper windows with `untrusted-input`. Both guards run before eligible
user prose is considered; each skipped window advances the existing cursor. The runtime
input presentation contract owns external-content classification.
