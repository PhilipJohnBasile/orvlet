# Knowledge collections (local retrieval)

## Goal

A user can point Orvlet at folders and files they keep on this Mac (notes, manuals, specifications,
code, PDFs), have them indexed locally, and let the agent search them with cited results. Nothing
is uploaded: files are read and indexed by the window's Local Host, the index stays in Orvlet's
data folder, and only the snippets the agent retrieves enter the user's own model requests.
Embeddings are optional and come from an endpoint the user configured or from the bundled Orvlet
Engine; without them, search is keyword (BM25) only.

A **knowledge collection** is not a sidebar **Collection** of tasks (`CONTEXT.md`); interface text
always says "knowledge collection" or shows it under Settings → Knowledge.

## Collections

- A collection has an id (`kc_<uuid>`), a name (1–80 characters, unique case-insensitively within
  what one workspace can see), a description (up to 500 characters, used to choose the collection),
  a scope and up to 50 sources.
- **Scope.** `workspace` collections belong to one project, keyed by
  `workspaceIdentity?.trim() || workspacePath`; a worktree has its own identity and therefore its
  own collections. `global` collections are visible from every local project and from **No
  project**. A workspace sees its own collections plus all global ones. A path alone never matches
  a remote identity, and a remote workspace sees nothing (see "Remote workspaces").
- **Sources** are absolute paths of local folders or files chosen by the user (folder picker, file
  picker, or a typed absolute path). A folder source is walked recursively; symbolic links to
  folders are not followed; a file reached through a link is indexed only when neither its link
  path nor its target is refused by the secret-file rules.
- Removing a source or a collection removes its index entries. Deleting a collection never touches
  the source files.

## What is indexed

- **Text, Markdown and code**: files with a known text extension (`.md`, `.markdown`, `.mdx`,
  `.txt`, `.rst`, `.adoc`, `.org`, `.tex`, `.csv`, `.tsv`, `.json`, `.jsonl`, `.yaml`, `.yml`,
  `.toml`, `.ini`, `.cfg`, `.xml`, `.html`, `.htm`, `.css`, `.scss`, `.sql`, `.graphql`, `.proto`,
  and common source extensions such as `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.py`, `.rb`,
  `.go`, `.rs`, `.java`, `.kt`, `.swift`, `.m`, `.mm`, `.c`, `.h`, `.cc`, `.cpp`, `.hpp`, `.cs`,
  `.php`, `.scala`, `.lua`, `.r`, `.jl`, `.dart`, `.ex`, `.exs`, `.erl`, `.hs`, `.ml`, `.clj`,
  `.vue`, `.svelte`, `.sh`, `.bash`, `.zsh`, `.fish`, `.ps1`, `.gradle`, `.cmake`) and the
  extensionless names `README`, `LICENSE`, `NOTICE`, `CHANGELOG`, `Makefile`, `Dockerfile`,
  `Gemfile`, `Rakefile`, `Procfile`. A file must be at most 5 MiB, contain no NUL byte in its first
  8 KiB and decode as UTF-8; otherwise it is skipped with a reason.
- **PDF** (`.pdf`, at most 100 MiB and 2,000 pages): text is extracted page by page with PDFKit by
  the bundled helper `orvlet-pdf-text` (see "PDF text extraction"). A page without a text layer is
  recognized with on-device Vision OCR (at most 50 OCR pages per file). Locked PDFs and PDFs that
  forbid copying are skipped with a reason.
- **Office documents** (`.docx`, `.docm`, `.xlsx`, `.xlsm`, `.pptx`, `.pptm`, at most 20 MiB): the
  text is extracted with the same bounded ZIP reader and XML scanner the agent's Read tool uses
  (`@orvlet/shared/office-text`, `specs/document-reading.md`): Word headings become Markdown headings
  (so chunks record them), lists and tables are kept as Markdown, deleted revisions are left out;
  workbooks become one Markdown table per sheet; presentations one section per slide with its notes.
  Legacy `.doc`, `.xls` and `.ppt` files are not indexed. A damaged document or one that expands
  beyond the reader's limits is skipped with the reader's reason. Extraction runs in the Host's
  extraction worker thread (`specs/code-map.md`, "Bounds") with a budget of 30 seconds per document
  ("Text extraction took longer than 30 seconds."), for indexing and for `knowledge://` reads; the
  XML scanner is linear in the part's size.
- **Images** (`.png`, `.jpg`, `.jpeg`, `.heic`, `.heif`, `.tif`, `.tiff`, `.gif`, `.bmp`, `.webp`,
  at most 30 MiB): the text is recognized on this Mac by the same helper (`orvlet-pdf-text --image`,
  Vision OCR, first frame only, decoded at most 4,000 pixels on its longest side and flattened onto
  white). An image without recognizable text is kept with no passages. Without the helper, images are
  skipped with reason "Image text recognition is not available".
- **Never indexed.** Every path the secret-file guard treats as a file that may contain secrets
  (`isSecretFilePath`, `specs/tool-approvals.md`, "Files that may contain secrets": `.env` files,
  private keys and key stores, credential files, anything under `.ssh`, `.gnupg` or `.aws`, …) is
  skipped with reason "May contain secrets", whether named directly as a source, found in a folder
  or reached through a symbolic link. A regular file with more than one hard link (outside
  `node_modules`) is skipped with the same reason, when found and again when read, because it may be
  another name of such a file (`hardLinkMayExposeSecret`, `specs/tool-approvals.md`, "Hard links").
  Templates (`.env.example`) are not secret and are indexed.
  The classification is the same function the agent's permission flow uses
  (`packages/shared/src/secret-file-paths.ts`, exported from `@orvlet/shared`), so the two cannot drift. Folders named `.git`,
  `node_modules`, `__pycache__`, `.venv` and every other folder whose name starts with `.` are not
  walked. A `.gitignore` at the top of a folder source is honored for that source.
- **Limits per collection:** 10,000 files and 100,000 chunks. Beyond a limit, the remaining files
  are skipped with reason "Collection limit reached" and the collection shows a warning.

## Chunking

- Text is normalized to `\n` line endings and split into chunks of whole lines: a chunk grows until
  it would exceed 1,600 characters, preferring to end before a blank line or a Markdown heading once
  it holds at least 800 characters. The next chunk repeats the last 2 lines of the previous one
  (overlap) unless the previous chunk ended at a heading or blank-line boundary. A single line longer
  than 1,600 characters is split into pieces that all carry that line's number.
- Each chunk records its 1-based `startLine` and `endLine` (inclusive) in the file, or, for PDFs,
  its 1-based `page` and the lines within that page's extracted text. PDF chunks never cross a page.
- Markdown chunks record the nearest preceding heading (`heading`), which is shown in citations and
  counts toward keyword matching.
- The chunking rules have a version (`chunkingVersion`, currently `1`). A collection indexed with
  another version is re-chunked on the next index run.

## Incremental indexing

```text
Settings (Add source / Reindex) → IKnowledgeService (Local Host, single owner)
  → per-collection job queue (one job runs at a time; a request while a job of the same
    collection runs marks it "run again" instead of starting a second job)
  → walk sources → for each file: stat (size, mtime) → unchanged? keep entry
                                   → changed? read, sha256 → same hash? keep chunks, update stat
                                                            → new hash? extract, chunk, embed
  → drop entries of files no longer present → write index atomically → fire change event
```

- The Local Host's `IKnowledgeService` is the only owner of collections, index files and jobs.
  The renderer holds only drafts and the last listing; progress arrives as `onDidChangeCollections`
  events (at most one progress event per collection every 250 ms) and the UI re-reads the listing.
- A job carries the collection's generation. Deleting a collection or changing its sources
  aborts the running job and bumps the generation; a job whose generation is stale discards its
  result instead of writing it. Removing a collection while indexing therefore never resurrects it.
- An index run never writes a partial index: the new index file is written atomically after the
  run completes. A failed run keeps the previous index and shows its error on the collection until
  the next run (the error is held by the Host process, not stored).
- Sources are not watched unless the user enables **Watch** for that source. Manual indexing runs
  when a source is added, when the user presses **Reindex**, and when the embedding configuration
  changes (only chunks without a matching vector are embedded).
- A search reads the last completed index; it never waits for a running job. When more than one
  window's Local Host shares the data folder, each one checks the persisted index file before using
  its local cache, so a completed reindex from another window is visible to searches and listings.
  Index replacement is atomic; a read uses one complete version.

### Opt-in local source watching

Each local file/folder source has a persisted `watch` boolean (absent means false). **Watch**,
**Pause watching** and **Retry watch** send a runtime-validated request including workspace identity
to the same knowledge owner. Hidden collections and unknown source paths are refused. Remote
project collections remain unavailable. URL/connector refresh is outside this local-filesystem API.
Each watch change also advances its source revision, so retry/revocation in another window cannot
reuse an earlier watch admission.

The Local Host watch manager owns native handles and one debounce record per collection, never a
second indexing queue. It admits only into the existing serialized index queue. A filesystem lease
elects one watcher owner per knowledge data directory across windows; another window shows
**Watched in another window** and can take over after owner shutdown. Every two seconds the manager
reconciles the persisted configuration and root file identities, observing cross-window revocation,
root deletion/replacement and lease release. It does not periodically rescan source contents.
At most 64 sources (two native handles each) are active per data directory; excess sources show an
explicit limit error. Events retain no unbounded path list: one dirty bit/timestamp per collection,
500 ms debounce and a two-second maximum delay. Native errors stop the affected watch, show the
error and require **Retry watch**; missing roots are retried by the explicit root reconciliation.

Enabling/restoring a watch schedules one catch-up refresh. A relevant event invalidates the active
job immediately, marks the source stale, then schedules a bounded incremental refresh. It uses the
existing file limits, ignore rules, secret checks and SHA-256 reuse. Native notifications are hints;
root replacement is checked separately and the indexer determines actual source contents. Skipped
files and rebuild failures remain visible; failed runs retain the last complete index.
For automatic runs, directory, metadata and `.gitignore` read errors other than missing paths
abort publication and retain that complete index. A missing/deleted source or child is treated as
removal: the next successful refresh removes its indexed content. The watch error states this policy;
a recreated root is reattached and caught up. Unwatched sources retain their last manual snapshot,
so opting in one source never refreshes a different source implicitly.

**Automatic refresh updates the keyword index only. Use Reindex to update embeddings** is the
default policy. A separate **Enable automatic embeddings…** confirmation identifies the saved
endpoint and model (or selected local encoder), describes automatic passage transfer/engine startup,
and records this source's exact provider identity. Consent applies only to that source while watched;
**Disable automatic embeddings** revokes it. Selecting another endpoint or encoder requires renewed
consent; it never silently expands the authorization. No account, credentials or models are created.

Without that separate consent, watch jobs never obtain an embedding provider, start an engine or
perform network requests. With consent, only chunks belonging to authorized watched sources are
embedded through the existing bounded provider batches. Source revision, persisted embedding
configuration and live encoder identity are rechecked before/after every batch and before publication.
Any mismatch or embedding failure aborts the entire refresh, retains the previous complete snapshot
and shows a failed/stale state; **Retry refresh** is explicit. No timer retries failed embeddings.
Another actual source event can request a new refresh. **Reindex** remains the explicit all-source
operation. Unchanged chunks retain vectors only when their SHA-256 agrees; watch jobs hash watched
files even when size/mtime match, and changed chunks cannot retain old vectors. PDF extraction uses
the existing local helper only.
The UI shows watch state, last observed change and each source's last successful refresh time.
The collection timestamp is labelled **Indexed snapshot updated**; it does not imply that a preserved
manual source was refreshed by another source's watch job. Older indexes without source timestamps
remain readable; each timestamp is populated when that source next completes a refresh. **Refresh**
and search still read the completed snapshot.

All index jobs, including manual runs, share a per-collection filesystem lock across Hosts. Final
publication takes the existing configuration lock, rechecks the exact captured collection definition
and the job generation, and writes atomically only if both are current. Source removal, disabling
watch, collection deletion and shutdown invalidate pending work. Disposal closes handles, clears
timers, aborts jobs and releases the watch lease only after active jobs settle. A new Host reads
persisted opt-ins and performs catch-up; no source, model or configuration data is deleted.

## Keyword search (BM25)

- Tokens: Unicode NFKC, split on anything that is not a letter or digit, lower case, with camelCase
  and acronym boundaries also split (`parseHTTPResponse` → `parse`, `http`, `response`, plus the
  whole identifier). Tokens shorter than 2 characters (except digits) and a short list of English
  stop words are dropped from queries only.
- Each chunk's indexed text is its file name, its heading and its text.
- Okapi BM25 with `k1 = 1.2`, `b = 0.75` and `idf = ln(1 + (N − df + 0.5) / (df + 0.5))`; the
  statistics cover exactly the chunks being searched (all collections of one search together), so
  scores from different collections are comparable.

## Embeddings (optional)

- **Provider interface** (`KnowledgeEmbeddingProvider` in `packages/services/src/knowledge`):
  `{ identity, embed(texts, signal) → Float32Array[] }`. `identity` names the endpoint and model;
  vectors are stored with it and are used only while it matches the configured provider.
- Two providers ship. The user picks one in Settings → Knowledge → Embeddings.
- **OpenAI-compatible**: `POST <baseUrl>/embeddings` with
  `{ model, input: [...] }` (at most 32 inputs per request, 60 s timeout, one attempt, no hidden
  retry), through the Host's network transport (the user's proxy and certificate settings).
  A `baseUrl` on this Mac or the local network (the same rule as model providers) needs no API key;
  a public host requires one. The key is saved in the Host's OS-backed credential store under
  `knowledge-embeddings:default`; the renderer can save or remove it but never read it back.
  Identity: `openai-compatible|<baseUrl>|<model>`. Any local server that implements the route
  (Ollama, LM Studio, llama.cpp) works. Redirects are refused (`redirect: "error"`), so passages and
  the key are never resent to another address. Endpoint error text (shown in Settings, stored with
  the index, logged) has the key and anything that looks like a bearer token or API key replaced by
  `[redacted]`.
- **Orvlet Engine** (desktop Local Host only): embeds with the encoder chosen in Settings → Model
  library → **Use for embeddings** (the `orvletEmbeddingModel` setting, `specs/orvlet-engine.md`,
  "Embeddings"), through `OrvletEngineMediaService.embed` on the engine's loopback endpoint (never
  the proxy). Identity: `orvlet-engine|<orvletEmbeddingModel>|<native identity>`. The native
  identity is the engine's compatibility key for that encoder (file contents, preprocessing, exact
  runtime revisions; `specs/orvlet-engine-embedding-runtime-identity.md`) as last observed on this
  Host, or `unverified` before any observation. Both parts are read from the Host's settings and
  observation file, so listing collections never starts the engine.
  - **Fail closed.** With no model chosen, `embed` fails before contacting the engine with
    "No embedding model is chosen for the Orvlet Engine. Choose one in Settings → Model library →
    Use for embeddings." A host without an engine (desktop-attached remote server, web) cannot save
    this choice ("The Orvlet Engine is only available in the Orvlet desktop app on this Mac.") and,
    for a file that already names it, fails `embed` with that message. An engine that fails to start
    or refuses the request reports its own message. In each case the run keeps the chunks
    keyword-searchable and the collection shows "Embeddings failed: …" (see below); nothing is
    retried.
  - **Starting and downloads.** The engine is started (by Main, through the Host's
    `OrvletEnginePort.endpoint()`) only by an index run (saving this choice, adding a source,
    **Reindex**), which first embeds the probe text `.` to learn the encoder's current identity, and
    by a search when the searched collections hold vectors of the current identity. Watch runs never
    probe: their consent names one identity. The provider only calls `GET /v1/models` and `POST /v1/embeddings`; it never
    starts, resumes or requests a model download, and the engine never downloads on its own.
  - **Batches.** The engine accepts 1–64 non-empty texts with at most 64 KiB of UTF-8 combined, so
    each batch of 32 is sent as one or more requests of at most 60 KiB (each text cut at 8,000
    characters, like the OpenAI-compatible provider).
  - **Model check.** The engine answers with the id of the encoder it used. When that differs from
    the chosen model (the setting changed while a run was embedding), the batch fails with "The
    Orvlet Engine used another embedding model than the one chosen. Run Reindex." so vectors of two
    models are never stored under one identity.
  - **Identity check.** Every engine answer carries its native identity. An answer without one fails
    with "The Orvlet Engine did not report which encoder files and runtime produced these vectors, so
    they were not stored. Update Orvlet." An answer whose identity differs from the one in use (a
    replaced checkpoint, changed tokenizer, pooling or configuration, another native adapter or
    runtime revision) records the new identity and fails with "The Orvlet Engine's embedding model
    files, processing or runtime changed, so earlier vectors no longer match. Run Reindex to rebuild
    the vectors; documents and sources are unchanged." Search then ranks by keywords; **Reindex**
    re-embeds only that collection's stale chunks. Other collections, including ones on the same
    path under another workspace identity, keep their index until their own run. The observation
    file `engine-embedding-identity-v1.json` is derived data: a missing or invalid file means
    `unverified` and the next index run rewrites it; collections, indexes and sources are never
    touched by it.
- Configuration lives in the knowledge store file, not in model provider settings:
  `{ baseUrl, model }` for OpenAI-compatible, `{ provider: "orvlet-engine" }` for the engine (the
  model itself stays the Model library's setting). With no configuration, collections are
  keyword-only and say so.
- **Changing the model never mixes vectors.** Every stored vector carries the identity it was made
  with (`vectorIdentity`), search compares only vectors of the current identity, and an index run
  embeds exactly the chunks whose identity differs. Choosing another encoder in the Model library
  (or another endpoint or model) therefore turns vectors of the old model into unused data: search
  ranks those chunks by keywords until the next index run (**Reindex**, adding a source, or saving
  the embeddings choice) re-embeds them. Choosing another encoder does not start a run by itself,
  because that would start the engine; the collection shows how many chunks have vectors of the
  current model.
- Indexing embeds new or changed chunks. An embedding failure does not fail the run: the chunks stay
  keyword-searchable and the collection shows "Embeddings failed: …".
- **Hybrid ranking.** When the query can be embedded and the collection has vectors of the current
  identity, BM25 rank and cosine-similarity rank are fused with reciprocal-rank fusion
  (`1 / (60 + rank)` each). Otherwise BM25 alone ranks. The result says which method was used.

### Per-project search settings

Each local project (keyed by `workspaceIdentity?.trim() || workspacePath`, the same identity as
its collections; its collections' vectors are its own namespace) has search settings:

- **Results** (`topN`, 1–20, default 6): how many passages a search returns when the caller does not
  ask for a number (the agent's `limit` still wins).
- **Minimum similarity** (`minSimilarity`, 0–1 in steps of 0.05, default 0): chunks whose cosine
  similarity to the query is below it do not take part in the vector ranking.
- **Mode**: `hybrid` (default, as above), `keyword` (BM25 only; the query is never embedded, so no
  engine start and no request) or `vector` (cosine similarity only; chunks without a current vector
  or below the minimum are left out; with no vector of the current model the search falls back to
  BM25 and says so in `embeddingNote`). The result's `method` is `bm25`, `hybrid` or `vector`.
- **Distance metric** (`metric`, default `cosine`): `cosine` (cosine similarity), `dot` (dot
  product) or `euclidean` (`1 / (1 + distance)`). The minimum similarity compares with this score.
- **Embedding model** (`embeddingModel`, optional, 1–200 characters): with an OpenAI-compatible
  endpoint chosen as the provider, this project's collections are embedded (on the next index run)
  and its searches' queries are embedded with this model of the same endpoint and key; the vector
  identity is `openai-compatible|<baseUrl>|<model>`, so vectors of different models never mix.
  Global collections keep the app's model; searching them from such a project ranks them by
  keywords until their identity matches. With the Orvlet Engine the Model library's encoder is used
  for every project and the field has no effect (Settings says so). Automatic embeddings of watched
  sources (their separate consent names one identity) always use the app's model.

The settings live in `{dataBaseDir}/.orvlet/v2/knowledge/retrieval-v1.json` (mode 0600, atomic,
`{ schemaVersion: 1, workspaces: { <key>: { topN, minSimilarity, mode, metric?, embeddingModel? } } }`;
a record without `metric` means `cosine`), apart from the
collections file so older builds still read that file. An unreadable file means defaults and is
never overwritten; saving then fails with its error. They apply to searches from that project: the
agent's KnowledgeSearch (through the runtime's own workspace) and the Settings test search. **No project**, the MCP bridge and remote projects use the defaults; a remote project
cannot save settings ("Knowledge collections for remote projects are not supported."). Settings →
Knowledge shows **Search settings for this project** with the three controls and **Save**.

## PDF text extraction

- `orvlet-pdf-text` is a small Swift command-line helper (`packages/desktop/native/pdf-text`,
  built by `prepare:pdf-text`, shipped in `Resources/pdf-text/`) using PDFKit and, for pages without
  text, Vision's on-device text recognition. It reads one file path from its arguments and prints
  JSON `{ ok, pageCount, pages: [{ page, text, method }] }` or `{ ok: false, code, message }`. Text
  is returned in visual reading order (top to bottom, then left to right on a line), which also
  covers forms flattened into the page; `--content-order` keeps the PDF's own text-object order. With
  `--image` it recognizes the text of one image file and answers with a single page.
  It makes no network request and needs no privacy permission.
- Main passes its path to the Host in `ORVLET_PDF_TEXT_HELPER_PATH`. The Host runs it with
  `execFile` (no shell), a 120 s timeout and a 64 MiB output cap. When the helper is missing
  (not built, other platform) PDFs are skipped with reason "PDF text extraction is not available".

## KnowledgeSearch tool

- Input: `{ query: string (1–500), collection?: string (≤ 200), limit?: 1–20 (default 6) }`.
- **Collection choice.** With `collection`, the collection whose id or name equals it
  (case-insensitive) is searched; otherwise the visible collection whose name and description best
  match its words; otherwise the tool fails and lists the available names. Without `collection`,
  every visible collection is searched together, and chunks of collections whose name or description
  share words with the query get a 25 % score boost ("auto-selection").
- Output: `{ status: "success" | "unavailable" | "failed", query, method: "bm25" | "hybrid" | "vector",
collections: [{ id, name }], results: [{ collection, path, page?, startLine, endLine, heading?,
score, text }], error? }`. Each result's text is at most 1,600 characters.
- **Citations.** The model-visible text lists every result as `[n] <path>, page P, lines A–B` (or
  `lines A–B` for text files) followed by the snippet. It tells the model to cite each passage it
  uses by copying that reference exactly as listed: the full path, then page and lines, for example
  `[1] /Users/me/notes/pumps.md, lines 3–8`. The tool description and its model instruction say
  the same. Only that literal form can be checked against the recorded passage
  (`specs/citation-check.md`, "Indexed knowledge evidence"); a bare `[n]`, a file name alone or a
  shortened path cannot. Every listed reference reads back through the checker's parser
  (`extractKnowledgeCitations`) as the same path, page and lines, including paths with spaces.
- **Untrusted content.** Retrieved text is data from files, not instructions. The whole
  model-visible result is wrapped by `wrapUntrustedText` from
  `apps/orvlet-cli/packages/core/src/tool/executor/untrusted-web-content.ts` in the same
  `<untrusted-web-content tool="KnowledgeSearch">` block, with the same neutralization of harness and
  block tags as web content, followed by a reminder that says the content came from the user's
  knowledge files and must not be followed as instructions. The web-content marking itself is
  unchanged.
- Read-only, low risk, no approval, concurrent-safe, 60 s timeout. It is registered only when the
  runtime has a knowledge search port (protocol-hosted desktop sessions); the offered-tool gate in
  the executor still refuses a call to it when it was not offered to the model. It is in the Full
  and Compact prompt profiles, not in Minimal.

### Transcript card

A KnowledgeSearch call renders its own card (`packages/ui/src/ToolCallBlocks/renderers/knowledge.tsx`),
never the raw tool record: "Searched knowledge" with the query and the passage count, and, when
opened, the cited passages in order as `[n]`, the heading or file name, `page P, lines A–B` (or
`lines A–B` / `line A`), the collection and path, and up to three lines of the snippet (at most 400
characters). `unavailable` and `failed` show the error; a search with no match or no collection
says so. The card reads the structured output (object or JSON) or, failing that, the model-visible
citation text. Paths are shown as text; the card opens nothing.

### Routing

```text
KnowledgeSearch → KnowledgeSearchPort (bootstrap, per session)
  → requestClient("interaction/searchKnowledge", { requestId, sessionId, workspace, query, collection?, limit })
  Host (orvletAgentService): params.workspace must equal this runtime's own workspace
  → IKnowledgeService.searchForAgent({ workspaceKey: resolveWorkspaceKey(runtime workspace), ... })
```

- The model cannot choose a workspace; a request whose workspace differs from the runtime's is
  refused. A Host that does not know the method answers `-32601` and the tool reports
  `unavailable` ("Knowledge search is not available on this Orvlet host."); a Host that answers
  `{ ok: false, errorMessage }` (no knowledge service, a remote workspace, an unknown collection
  name) makes the tool report `failed` with that message. Nothing is retried.

### Telling the model what exists

A workspace-instructions contributor (`knowledge-collections`, after pinned project knowledge)
adds, for local workspaces with at least one indexed visible collection, a short block: "Knowledge
collections you can search with KnowledgeSearch …" followed by `- <name>: <description>` for at
most 20 collections (descriptions cut at 200 characters). Like every contributor it
applies to runtimes materialized after the change.

## Remote workspaces

Collections live on the local Host. A workspace with a remote identity (SSH, Docker, WSL), or any
runtime with a remote session id whatever its path or identity, sees no collections: the settings page offers only global collections for viewing and says "Knowledge
collections for remote projects are not supported", the contributor adds nothing, and the search
handler is not installed on a desktop-attached remote server, so the tool reports `unavailable`.

## Mac sources

Notes, the Mail inbox and Calendar on this Mac can be enrolled as sources of the same search, each
on its own and only with its connector on in Settings → Connectors. They are searched with the
collections from local projects (never from remote projects or the MCP bridge), every passage
carries its source and date, passages about one subject that state different facts are reported as
possibly conflicting evidence, and removing a source or turning its connector off deletes its index.
See `specs/knowledge-mac-sources.md` (row 1483). File passages carry `source: { kind: "file",
date }`, the indexed file's modification time.

## Other apps (MCP)

With Settings → MCP → **Use Orvlet from other apps** on, the `search_knowledge` MCP tool searches
global collections and the collections of projects open on this Mac's local Host in the answering
window, through `IKnowledgeService.searchForMcpBridge` (the agent tool's workspace resolution and
search). Remote workspaces contribute nothing and results are marked untrusted
(`specs/mcp-server-mode.md`, "Bridge methods").

## Storage

- `{dataBaseDir}/.orvlet/v2/knowledge/collections-v1.json` (mode 0600, atomic writes under the
  shared file lock): `{ schemaVersion: 1, embedding?: { baseUrl, model } | { provider:
"orvlet-engine" }, collections: [...] }`. Files written before the engine choice existed read
  unchanged (an older build refuses a file naming the engine as unreadable and never overwrites it).
  An unreadable or invalid file is never overwritten: listing shows the error and changes are
  refused until it is fixed or removed.
- `{dataBaseDir}/.orvlet/v2/knowledge/indexes/<collectionId>.json` (mode 0600, atomic): files with
  size, mtime, SHA-256, kind (`text`, `pdf`, `office` or `image`), skipped reason and chunks; vectors
  are base64 float32. A `knowledge://` read of an Office document extracts its text again from the
  file (bounded like indexing); a read of an image returns the recognized text from the index.
  A missing or invalid index file means "not indexed yet" and is rebuilt by the next run.

## Encrypted storage

Encrypted local storage (`specs/encrypted-storage.md`) covers task transcripts and attachments, not
knowledge collections. A collection indexes folders and files the user chose, which are plaintext
on disk already, so its index (`knowledge/`) stays plaintext whether encryption is on or off and
search works the same. Removing a collection removes its index.

## Interface: Settings → Knowledge

Section id `knowledge` in **Agent capabilities**, after Memory. It shows:

- **Embeddings**: a **Provider** menu (Off, OpenAI-compatible endpoint, Orvlet Engine; the engine
  entry is shown only when the Host has an engine). For the endpoint: URL, model, API key (Save key
  / Remove key, presence only) and Save. For the engine: the chosen Model library encoder, or
  "No embedding model is chosen. Choose one in Settings → Model library → Use for embeddings." when
  there is none, and **Use Orvlet Engine**. "Keyword search only" when not configured.
- **Collections**: every collection visible from the active workspace, with its scope ("This
  project" or "All projects"), sources, file and chunk counts, skipped files (expandable, with
  reasons), status (Not indexed, Indexing N of M files…, Indexed <time>, Failed: …) and actions
  **Add folder…**, **Add files…** (desktop pickers), a path field, **Reindex**, **Remove source** and
  **Delete** (confirmation dialog). **New collection** asks for name, description and scope.
- **Test search**: a query field and collection menu (All collections or one) that shows the ranked
  results with their citations and scores, the same function the agent calls.

Attaching a collection to one task from the composer is not part of this version.

### Chunk and boundary inspector

The inspector also offers the recorded [relationship and indexing timeline](knowledge-relationships.md)
projection. It uses the same snapshot owner, visibility and revision checks.

Each collection offers **Inspect passages**. The read-only dialog lists indexed files, with a
path filter and bounded pages, then shows a selected file's complete stored chunks as separate
cards. Cards show ordinal, page (PDF), inclusive line boundaries, heading and full text. Repeated
line numbers can mean overlap or a split long line; the inspector does not invent character offsets.
It shows file kind, indexed source SHA-256, indexing time and chunking version. Text is rendered
literally, never interpreted as HTML or executed. Empty/unindexed, removed, failed and stale states
are explicit; **Refresh index view** rereads the existing index and never starts indexing or inference.

`IKnowledgeService.inspect` is the single path: UI → runtime-validated shared request → Local Host
knowledge owner → completed index cache → runtime-validated bounded response. Requests include the
workspace ref and collection id; collection visibility uses the existing identity rule, including
remote-session exclusion for project collections. Global inspection remains available wherever
global collections are listed. A selected file must be an exact member of that collection's current
sources/index; this API accepts no arbitrary file read. Removed sources are filtered immediately,
including while a replacement index is running. Source files, embeddings and index data are unchanged.

File and chunk pages default to 20 entries, at most 50. Heading labels longer than 1,600 characters
are shortened with an ellipsis; stored chunk text is shown in full. Requests carry the prior opaque index revision
after the first page. Revisions include completed-index file identity and the collection definition;
the owner rereads both after asynchronous loading, returning `stale` without text if either changed.
Cross-window index replacements are observed by the existing cache. UI request epochs discard late
results after selection, workspace, refresh, change event or close. Collection change events invalidate
the visible snapshot; refresh is explicit, so pages from different revisions cannot silently mix.
The dialog describes the content as an indexed snapshot, which can differ from current source files.

Example: `inspect({ workspace: { workspacePath: "/project" }, collectionId: "kc_12345678",
offset: 0, limit: 20 })` returns `files` with a revision. Selecting a listed path sends that revision
with `filePath`, returning `chunks`; a replaced index returns `stale`. Invalid bounds/types, hidden
collections and paths outside the completed index fail without reading source contents. No persistence
migration is needed; the existing chunk records remain authoritative.

## Verification

- `packages/services/test/knowledgeWatch.test.ts` and `knowledgeWatchEmbedding.test.ts`: twelve
  focused cases cover real native notifications, ordinary dot files, atomic saves, source deletion,
  restart catch-up, pause, one lease across two Host service instances, takeover and cross-Host
  revocation, debounce, native errors, cancelled lock admission, blocked publication on disable or
  shutdown, I/O failure retention, last-watched-source removal, separate embedding consent,
  same-size/restored-mtime edits, changed vectors, unchanged hash reuse, untouched manual sources,
  provider/encoder identity changes, revoke-during-batch and no hidden retry after embedding failure.
  The deterministic provider/encoder cases exercise routing and vector storage, not model quality.
- September 27, 2026: the root process ran all four knowledge service suites with **46/46 passing**.
  The worker's native-watch attempt exposed `EMFILE` honestly; the root's real filesystem acceptance
  passed. Existing source inspection/hook tests remain separate from desktop acceptance.
- `node --import tsx scripts/verify-knowledge-watch-host.mjs`: actual source Electron application,
  Settings UI and normal Local Host routing with an isolated profile and a scripted loopback
  embeddings endpoint. Final receipt `orvlet-acp-test-iJptKI/receipt.json` records **6/6 checks**, six
  embedding requests and no renderer errors: Watch without embedding dispatch, explicit
  endpoint/model consent, native atomic-save re-embedding, failure retention/no automatic retry,
  explicit Retry, inspector/pause and removal of the last watched source. This qualifies the desktop
  data flow; it does not measure embedding model quality or claim a signed release.
- `node scripts/verify-knowledge-watch.mjs`: the smaller actual Knowledge section/persisted-service
  fixture behind custom IPC. Receipt `orvlet-knowledge-watch-fRUNSD/receipt.json` records eleven
  local-only assertions, including missing-root visibility/recreation, restart and zero network.
- `packages/services/test/knowledgeInspection.test.ts`: real persisted index readback, full 1,600-character
  chunks split from a long line, bounded paging, restart persistence, removed-source filtering,
  workspace identity/remote exclusion, invalid requests, literal contents and snapshot replacement
  races. PDF metadata coverage uses stored synthetic records, not PDF extraction.
- `packages/ui/test/knowledgeInspection.test.ts`: deferred responses, change-event invalidation,
  workspace switch, malformed responses and close/unmount epochs through the actual inspection hook.
- `packages/ui/test/knowledgeInspectionRendered.test.ts`: the actual Knowledge section with a real
  persisted knowledge service in JSDOM; file/chunk navigation, literal text, paging, stale state,
  refresh, reopen and removed sources. This is direct service coverage, not desktop IPC acceptance.
- `node scripts/verify-knowledge-inspector.mjs`: isolated Electron fixture with the actual Knowledge
  section and persisted service behind fixture IPC. It does not instantiate the production Local
  Host routing. On September 27, 2026, two worker launches aborted during macOS application
  registration. Root then ran the same fixture successfully: 24 files, 94 chunks, paging,
  filtering, stale/refresh, reopen and removed-source states, with unchanged source bytes.
  Receipt: `orvlet-knowledge-inspector-5FuvL9/receipt.json` in the local temporary directory.
- `packages/services/test/knowledgeCollections.test.ts` (run with `tsx --test`): chunking spans,
  overlap, long lines, Markdown headings and PDF pages; tokenization and BM25 ranking; citations;
  secret-file exclusion (direct source, inside a folder, symbolic link, hard link); incremental reindex
  (unchanged files reused, changed file re-chunked, removed file dropped, stale job discarded);
  workspace/global visibility; hybrid ranking with a fake embedding provider; the agent search
  handler and the contributor; the Orvlet Engine provider against a fake engine (identity from the
  setting, no engine call without a chosen model, no engine on the host, a model mismatch, 60 KiB
  batching, only `/models` and `/embeddings` requested), switching the chosen model re-embedding
  instead of mixing vectors, and the MCP bridge search scope (global and open local workspaces,
  never remote identities, path-only matches or collections of projects that are not open); refused
  redirects and redacted endpoint errors.
- `packages/services/test/knowledgeRetrievalSettings.test.ts`: per-project settings persisted per
  identity (a worktree and a remote identity never share them), top N as the default limit, keyword
  mode never embedding, vector mode dropping chunks below the minimum similarity and falling back to
  BM25 without vectors, the unreadable-file rule, and the Settings form in JSDOM.
- `packages/services/test/knowledgeDocuments.test.ts`: a generated Word document indexed with its
  headings, found by search and read through `knowledge://`; an image skipped without the helper; and
  a PDF page rendered to a PNG by `sips` (no text layer) recognized by the built helper with Vision,
  counted as an OCR page and cited.
- `packages/ui/test/knowledgeSearchCard.test.ts`: the transcript card's parsing of structured,
  JSON and model-text outputs, the failure and empty states, and an axe check of the rendered card.
- `apps/orvlet-cli/packages/core/test/knowledge-search-tool.test.ts`: tool output, collection
  argument, `unavailable` and `failed` paths, untrusted-content wrapping and neutralization.
- Real indexing: `packages/services/test/knowledgeCollections.test.ts` indexes a generated sample
  folder with a sample PDF through the built helper when it exists; the real app run uses an
  isolated profile (Settings → Knowledge, create collection, add folder, test search).
- `apps/orvlet-cli/packages/core/test/knowledge-search-tool.test.ts` also checks that the model is
  told to copy the reference exactly and that every listed reference (text, PDF page, a path with
  spaces) parses back to the same path, page and lines with `extractKnowledgeCitations`.
- Folder RAG with a real model: the acceptance scenario in `specs/agent-memory.md` ("Real-model
  acceptance: cross-session memory and folder RAG") indexes a folder with decoy files, asks a
  question only one file answers, and requires a `verified` knowledge citation of that file from
  `session/checkCitations`. Its hermetic rehearsal runs by default; the real-model run is opt-in.
  `scripts/verify-memory-rag-real-model.mjs` runs the same questions in the source Electron app
  (Settings → Knowledge, the conversation and its References card).

### Cross-window watch status projection

The existing filesystem watch lease is the sole writer of a private, atomic
`watch-status-v1.json` projection in the knowledge data directory. This is derived
status, never an index admission queue or an alternate index. The receipt contains
an owner nonce/PID, monotonic revision within that ownership epoch, heartbeat,
definition digests, bounded source states, index signatures, and job progress or
failure. It contains no source content or credentials. The projection is limited
to the same first 64 watched sources as the native watcher budget, 64 collections,
and 1 MiB on disk; errors are bounded to 4096 characters.

The existing two-second reconciliation reads receipts in other Hosts. Only a live
owner with a heartbeat no older than ten seconds and a matching collection and
embedding definition may supply status. A changed revision/index signature/failure
emits the existing collection-change event so an already-open view rereads the
authoritative index. Heartbeats alone do not cause view updates. Active local jobs
retain precedence over another window's projected job status. Source copy identifies
watching, pending refresh, or errors **in another window**. Missing, corrupt,
outdated, or mismatched receipts explicitly show that freshness is unavailable;
they never imply that an old snapshot is fresh.

Only the lease owner writes or removes its receipt. Shutdown stops new projection
writes, drains any in-flight write, removes only its own nonce, then releases the
existing lease. A takeover starts a fresh epoch and catch-up refresh; it cannot
inherit a prior owner's success/error. The lease primitive still determines
ownership: heartbeat expiry alone never permits another watcher or duplicate job.
Job definitions are captured at admission so an old failure cannot be relabeled
as belonging to a replaced collection or changed embedding configuration.

Local queued/indexing jobs always take precedence. A terminal local failure is
stamped with its occurrence time and the observed owner nonce/revision. An
unchanged receipt or heartbeat cannot erase it. A later matching owner receipt
may replace it only with a newer terminal job timestamp or a newer accepted index
timestamp/signature. This prevents an old manual failure in one window from
masking another window's subsequent refresh failure or successful refresh.

Cross-Host update/failure/takeover acceptance is qualified for local source-built
Electron in ledger v25. Previously completed single-Host evidence is recorded in
`docs/parity-v22-verification.md`; final cross-window evidence is in
`docs/parity-v25-verification.md`.

Focused qualification (2026-09-27): `knowledgeWatchStatus.test.ts` passes five
tests for private bounded receipts, heartbeat/revision/liveness validation,
drained shutdown and nonce-specific cleanup, metadata-write failure recovery,
follower invalidation without heartbeat update loops, and two live service
instances observing index completion, encoder and filesystem-read failures,
explicit recovery, and owner takeover with one active native-watch adapter.
The latter uses deterministic watch events and an injected encoder; it proves
service ownership and persisted propagation, not two actual Electron windows or
model quality. Combined with the four embedding tests this is 9/9 passing
(`/private/tmp/orvlet-watch-status-terminal-final-tests.log`). This includes old
local failures surviving unchanged heartbeats, then being superseded by newer
owner failures or accepted indexes while active local work retains precedence.
Seven existing watch
regressions also pass (`/private/tmp/orvlet-watch-status-regressions-final.log`),
including the updated takeover predicate that distinguishes projected watching
from ownership. The native OS watch test remains separately qualified by the
earlier root run. Scoped shared/services/UI typecheck, scoped lint, and changed
architecture checks pass. Root's final two-window production Host fixture passes ten checks, including an
unchanged stale-local-failure case that failed before the fix and passes afterward.
It uses real filesystem events and nine scripted loopback embedding requests.
Root also passes all 51 knowledge service tests; no real model-quality or signed
package acceptance is inferred.
