# Code map (local code index)

## Goal

The agent and the user get a structural picture of a local project without reading every file: a
Tree-sitter symbol and dependency graph of the project's source files, ranked with PageRank and
rendered as a token-budgeted repository map, a hierarchical symbol tree with fuzzy lookup,
scope-aware context slices, symbol-level dependencies (imports, calls, callers), a Mermaid
architecture diagram, and a hybrid code search that fuses exact matching, BM25 and (optionally)
embeddings with reciprocal-rank fusion.

Everything is computed and stored on this Mac by the window's Local Host. Nothing is uploaded.
Embeddings are optional, are made only when the user presses **Build embeddings**, and use the
embeddings provider the user chose in Settings → Knowledge (an OpenAI-compatible endpoint the user
configured, or the Orvlet Engine's chosen encoder; `specs/knowledge-collections.md`, "Embeddings").

This document replaces the planned designs in `specs/repo-map-pagerank.md`,
`specs/token-budgeted-repo-map.md`, `specs/symbol-dependency-graph.md`,
`specs/semantic-code-indexer.md` and `specs/hybrid-dense-sparse-search.md`.

## Ownership and identity

```text
Settings → Code map (Build / Refresh / Check freshness / Build embeddings / Delete)
Agent CodeMap tool ─ interaction/codeMap ─┐
                                          ├─ ICodeMapService (Local Host, single owner per data folder)
UI preview (map, symbols, diagram) ───────┘     → one job per project at a time
                                                → {data}/code-map/<key hash>/index-v1.json (atomic)
```

- `ICodeMapService` on the Local Host is the only owner of code map indexes and index jobs. The
  renderer holds only the last status it read; progress arrives as `onDidChange` events (at most one
  progress event per project every 250 ms) and the UI re-reads the status.
- A project is keyed by `workspaceIdentity?.trim() || workspacePath`. The index lives in
  `{dataBaseDir}/.orvlet/v2/code-map/<first 32 hex of sha256(key)>/index-v1.json` (mode 0600,
  atomic write) and records the key and root it was built for; an index whose key differs is ignored.
  A worktree has its own identity and therefore its own code map.
- **Remote workspaces are not indexed.** A workspace with a remote identity, or any runtime with a
  remote session id whatever its path, gets "Code maps for remote projects are not supported." The
  same rule as knowledge collections (`resolveKnowledgeWorkspace`); a matching path never merges a
  remote workspace with a local one.
- The indexed root is the workspace path. The model cannot choose a workspace: the Host answers an
  agent request only for the runtime's own workspace binding.

## What is indexed

- Files under the root whose extension has a bundled Tree-sitter grammar (the file editor's
  grammars, `specs/file-editor.md`): TypeScript (`.ts`, `.mts`, `.cts`), TSX (`.tsx`), JavaScript
  and JSX (`.js`, `.jsx`, `.mjs`, `.cjs`) and Python (`.py`, `.pyi`), plus Rust (`.rs`,
  `tree-sitter-rust` 0.24.0) and Java (`.java`, `tree-sitter-java` 0.23.5), which the Host bundles
  for the code map only (row 1711). Other files are not part of the code map; the Settings page
  says which languages are supported.
- The walk honors the root `.gitignore` and the `.gitignore` of each walked folder (patterns
  relative to that folder), skips folders whose name starts with `.` and `node_modules`,
  `__pycache__`, `dist`, `build`, `out`, `coverage`, `target`, `vendor`, `.venv`, and does not follow
  symbolic links to folders. A symbolic link to a file is indexed only when its real path is inside
  the project's real root; other links are skipped with "Links to files outside the project are not
  followed", so their content never enters the index, search or embeddings. A slice refuses a file
  that points outside the project by the time it is read.
- **Never indexed:** every path the secret-file guard refuses (`isSecretFilePath` and
  `hardLinkMayExposeSecret`, `specs/tool-approvals.md`) — checked on the link and on its target.
  Files larger than 1 MiB, files with a NUL byte in the first 8 KiB and files that are not UTF-8
  are skipped with a reason.
- **Limits:** 8,000 parsed files per project (then "Code map limit reached" and a warning), 2,000
  definitions, 4,000 distinct referenced names, 4,000 call edges and 500 imports per file, 20,000
  search chunks per project. Skipped files are recorded (at most 1,000) with their reason.

## Bounds

- **Off the event loop.** Parsing and extraction run in the Host's extraction worker thread
  (`packages/services/src/extraction/hostExtractionWorker.ts`, bundled as
  `out/host/hostExtractionWorker.js`), one file at a time with a budget of 10 seconds per file. A
  file over budget stops the worker (the next file gets a new one) and is skipped with "Parsing
  failed: took longer than 10 seconds". An idle worker exits after 30 seconds.
- **Linear extraction.** The walk keeps the path of ancestors itself and never climbs the tree, so
  its cost is proportional to the file. It does not descend below 1,000 levels of nesting and stops
  after 1,000,000 syntax nodes; such a file keeps what was reached and is listed as "Partly
  indexed: …".
- **Walks.** A run walks at most 20,000 folders (then "More than 20,000 folders; the rest are not
  walked" and the limit warning). **Check freshness** also stops after 20 seconds ("Checking
  freshness took longer than 20 seconds; press Refresh instead.") and is cancelled after 25.
- **Cancellation.** The agent's query embedding is cancelled after 50 seconds (the tool waits 55);
  a Settings preview query after 60. Delete invalidates the running job, whose progress is no longer
  reported.

## Extraction (Tree-sitter)

Each file is parsed with `web-tree-sitter` and the grammar's WebAssembly module. The extractor walks
the syntax tree once and records:

- **Definitions**: functions, generator functions, classes (including abstract classes), methods,
  interfaces, type aliases, enums, TypeScript namespaces/modules, and top-level `const`/`let`/`var`
  declarators (a declarator whose value is an arrow function or function expression is a
  `function`). Python: `def` (a `method` inside a class) and `class`. Each definition has its name,
  kind, 1-based start and end line, its **signature** (the first line of the node, trimmed, at most
  160 characters) and the index of its enclosing definition (`parent`), which forms the file's
  **symbol tree**.
- **References**: every identifier and type identifier that is not the name of a definition (a bare
  name), and every called member (`store.get()` counts `.get`), counted per key (at most 4,000 keys
  per file). A member that is only read or written (`options.id`) is not a reference: it names
  whatever object is at hand.
- **Exports**: a top-level definition is visible to other files when it is exported (`export …` or
  `export { name }`), when its file is CommonJS (`module.exports`, `exports.x`) or a plain script
  without ES imports or exports, and always in Python. An ES module that imports but exports nothing
  (a test, an entry point) shares no names.
- **Calls**: for each call or `new` expression, the called name (the identifier, or the property of
  a member expression) and the innermost enclosing definition (or the module), deduplicated.
- **Imports**: TypeScript/JavaScript `import … from`, `export … from`, `require("…")` and
  `import("…")` with a string literal; Python `import a.b` and `from .x import y`. Relative
  specifiers are resolved against the indexed files (`./x.js` also tries `x.ts`, `x.tsx`; a folder
  tries `index.*`; Python `.x` resolves relative to the package, dotted names to `a/b.py` or
  `a/b/__init__.py` under the root or any indexed folder). Unresolved imports (packages) are kept
  as names but add no edge.
- **Rust and Java.** Rust: `fn` (a method inside an `impl` or a trait), `struct`/`union` (class),
  `enum`, `trait` (interface), `type`, `mod` (namespace), calls including `a.b()` and `A::b()`.
  Java: classes, interfaces, enums, records, annotation types, methods and constructors, method
  invocations and `new`. Every top-level definition is visible to other files, as in Python. Their
  `use`/`import` lines are shown in slices but add no import edge.
- The extractor has a version (`extractorVersion`, currently `4`; version 3 stores ES re-export
  bindings, version 4 adds Rust and Java); an index made with another version is rebuilt on the
  next run.

## Incremental index runs

```text
request (Settings, agent tool) → per-project queue (one job; a request while it runs marks
  "run again") → walk → for each file: stat → size and mtime unchanged? keep record
                                            → read, sha256 → same hash? keep record, update stat
                                                           → parse → new record
  → drop files no longer present → build search chunks → write index atomically → change event
```

- A job carries the project's generation. **Delete index** aborts the running job and bumps the
  generation; a stale job discards its result. A failed run keeps the previous index and reports its
  error until the next run.
- All file reads are asynchronous; parsing yields to the event loop every 25 files. Nothing is
  watched: an index is refreshed when the user presses **Build**/**Refresh**, and before each agent
  `CodeMap` call (an incremental run that parses only changed files, bounded by the tool timeout).
  A run may carry the relative paths a task context packet found stale by content hash; exactly
  those files are re-read and re-parsed even though their size and mtime are unchanged.
- **Check freshness** only stats files (no reads) and reports how many files were added, changed or
  removed since the index was built.
- Two windows that share the data folder each re-read the index file when its modification time
  changed; the last completed run wins, and every run starts from the latest file on disk.

## Graph and ranking

- **File graph.** Nodes are indexed files. A bare name refers to exported top-level definitions and a
  member key (`.get`) to methods and other members. For a file A that references a key defined in
  another file B, the edge A → B gets `√(count) × weight`, where the weight multiplies 10 for names in
  the request's focus symbols, 10 for "specific" names (at least 8 characters with a camelCase,
  snake_case or kebab boundary), 0.1 for names starting with `_`, 0.1 for names defined in more than
  5 files, 0.05 for names of JavaScript and Python runtime globals and very common methods
  (`setTimeout`, `JSON`, `map`, `get`, `parse`, `len`, …), and, for names referenced by more files
  than the larger of 20 and 10 % of all files, that threshold divided by the number of referencing
  files. A resolved import adds 1 to A → B.
- **PageRank** with damping 0.85, at most 100 iterations or until the L1 change is below 1e-6.
  The personalization vector gives each focus file (request `focusFiles`, matched by path or path
  suffix) and each file defining a focus symbol a weight of 100 / n and every other file 1 / N;
  dangling nodes redistribute along the personalization vector. Without focus the vector is uniform.
- **Definition rank.** A file's rank is distributed over its outgoing edges in proportion to their
  weights; each edge credits the definitions of that name in the target file. Definitions nobody
  references keep a small rank from their file's own score (1 % of it, split evenly), so isolated
  files still appear after connected ones.
- **Token-budgeted map.** Definitions are taken in rank order; a binary search finds the largest
  number whose rendering fits the budget. Rendering groups the chosen definitions by file (files in
  order of their best definition), shows each definition's signature with its enclosing definitions'
  signatures for context, in line order, with `⋮` where lines were skipped:

  ```text
  src/store.ts:
  │export class Store {
  │  get(key: string): Value | undefined {
  ⋮
  ```

  Tokens are estimated as characters / 3 (`ESTIMATED_TOKEN_CHAR_DIVISOR`). The budget is 256–8,192
  tokens (default 1,024). The result reports files, definitions, tokens used and whether anything
  was left out.

## Symbols, outline, slices and dependencies

- **Symbol lookup (fuzzy).** The query is matched against each definition's qualified name
  (`Class.method`, parents joined by `.`): exact name match first, then prefix, then case-insensitive
  substring, then subsequence (fzf-style, consecutive and word-boundary characters score higher);
  ties by PageRank. At most 50 results with kind, qualified name, path and line range.
- **Outline.** The hierarchical symbol tree of one indexed file: each definition's kind, signature
  and line range, indented by depth.
- **Scope-aware slice.** For a path and 1-based line (or a symbol, resolved like the lookup), the
  file is read again (bounded, secret-file rules applied) and the slice shows the file's import
  lines, the signature line of each enclosing definition with `⋮` for elided lines, and the full text
  of the innermost definition containing the line (at most 200 lines; a longer scope shows its first
  100 and last 50 lines). A line outside any definition gives the surrounding 40 lines.
- **Dependencies.** For a symbol: its definitions, the definitions it calls (resolved to indexed
  definitions by name, preferring the same file and imported files), the definitions that call it,
  and the files that reference it. For a file: the files it imports and references and the files
  that import or reference it, each with the edge weight.

## Next-edit locations

`nextEditLocations` answers the file editor after a save with the other files' uses of the
definitions the save changed (exported functions and classes renamed or with a new signature,
renamed or re-signed members), read from the built index without a refresh; see
`specs/next-edit-suggestions.md`. It reads referencing files with the same rules as a slice.

## Task context packets

One `packet` action compiles a compact, revision-bound context envelope for a single task from the
symbols, relationships, diagnostics and tests around it (`packages/services/src/code-map/codeMapPacket.ts`).
The request carries `task` (what the agent is about to do, kept for provenance), `focusFiles`,
`focusSymbols` and `diagnostics` (`{path, line?, message}` observed by the caller). Nothing is
written; the packet reads only the built index and, for verification and excerpts, the project files
it names.

- **Envelope.** `text` is one compact JSON object: `packet` (`orvlet.code-context/1`), `task`,
  `workspace` (the exact key `workspaceIdentity?.trim() || workspacePath` and root), `revision`
  (the commit recorded with the index and the commit observed now, and whether they agree), `index`
  (built time, extractor version, file and skip counts), `freshness` (below), `budget`, `coverage`,
  `omitted`, `symbols` (id, kind, lines, signature, role, verification state), `relationships`
  (calls, calledBy, imports, importedBy), `tests` (test files that reference the anchors and what
  they refer to), `diagnostics` (each anchored to its innermost scope, or "not-indexed"), `excerpts`
  (verbatim text of verified symbols only) and `fallback` (when the packet cannot be trusted and
  what to do instead). The action result repeats the accounting in `packet`
  (`tokens`, `budgetTokens`, `freshness`, `revision`, `omitted`, `staleFiles`).
- **Observed freshness.** The packet runs the stat walk of the project against the index (bounded at
  10 seconds) and a sha256 comparison of every file it names (at most 40). `freshness.status` is
  `fresh` only when both agree with the index; `stale` reports added/changed/removed counts and any
  named file whose content differs; `unavailable` says the walk did not finish and the index must be
  treated as possibly out of date. A named file is recorded as `verified`, `stale`, `missing`
  (deleted or renamed since indexing), `unreadable` (including a link that now points outside the
  project) or `unverified` (beyond the 40-file limit). Excerpts are taken only from verified files.
  The method string states what was observed: a stat walk cannot see a rewrite that keeps size and
  mtime, so the same-size same-mtime case is detected by content hash (and then the agent path
  re-parses exactly those files once and answers again; if they are still stale the packet says so).
  Skipped files (larger than 1 MiB, secret-file guard, links outside the project) are reported with
  the reason they were skipped at indexing.
- **Zero hits are never proof.** A focus symbol, file or diagnostic that resolves to nothing is
  listed in `omitted` with "zero hits are never proof of absence: the map can be stale or incomplete
  and cannot see a rewrite that keeps size and mtime; refresh the code map or read the files
  directly" — regardless of the freshness walk's result — and the packet never claims absence.
- **Budget.** The budget (default 2,048 tokens, same 256–8,192 bound as `map`) bounds the complete
  serialized envelope, provenance and fallback fields included. When the envelope does not fit,
  content is dropped lowest-value first (excerpts, tests, relationships, related symbols, the
  omitted list, symbols, diagnostics, the task text) and every drop is counted in
  `coverage.omitted`; the accounting fields are never dropped. If even the reduced envelope does not
  fit, a minimal envelope that still carries the workspace key, freshness, budget, omission count
  and fallback ships when it fits, and otherwise the request fails with "raise budgetTokens or use
  CodeMap map, search and slice" — an over-budget packet never leaves the builder. `budget.used`
  equals the estimate of the text that ships.
- **Revision identity.** Git at read trust (`specs/project-briefing.md` rules; no hooks, no
  configuration programs) records the exact commit, branch and a conservative dirty flag; a project
  without Git or commits records the reason. A remote workspace is refused like every other action.
- **Scope.** Only the authorized workspace root is walked or read; a packet verifies and excerpts
  the files it names with the same secret-file and outside-the-project rules as a slice, so no
  content from outside the workspace can enter a packet.

### Stack traces (row 1711)

A packet request may carry `stackTrace` (a pasted trace or error log, at most 20,000 characters).
The parser is a TypeScript port of CallSieve's `src/query/stacktrace.rs` (MIT, the owner's
repository; notice in `packages/services/src/code-map/codeMapStackTrace.ts` and
`third-party/copied-components.json`). It recognizes Python `File "…", line N` frames, Java/Kotlin
`at pkg.Class.method(File.java:N)` frames (the package becomes the folders, `com/example/Bar.java`),
and any other `path:line[:column]` token (Node `at f (/abs/x.js:3:7)` and `file://` URLs, Rust
`panicked at src/x.rs:3:11` and backtrace `at ./src/x.rs:3:11`). Frames are de-duplicated on
(path, line) and kept in the order the trace lists them (at most 200), which is that runtime's stack
order. `node:` internals, other URLs, version numbers and bare dotted names without a line are not
frames.

Each frame is resolved against the indexed files:

- **matched**: an absolute path under the workspace root that is indexed, or a path whose suffix
  (basename for a bare file name) matches an indexed file, the longest shared suffix winning. The
  frame's innermost definition at its line becomes an anchor with role `trace`; trace anchors are
  added before diagnostics and focus items, so they are the packet's first symbols, in stack order.
  The frame's file is verified (stat and sha256) before any other file.
- **outside the workspace** (ignored, only counted): an absolute path outside the workspace root
  that matches nothing, a path through `node_modules`, `site-packages`, `dist-packages`, `.pnpm`,
  a Rust toolchain (`/rustc/<hash>/`, `.rustup`, `.cargo/registry`) or `lib/pythonX`, and Java frames
  of a `java.*`/`jdk.*` module or of the `java`, `javax`, `jdk`, `sun`, `com.sun`, `kotlin`,
  `kotlinx`, `scala` packages.
- **unmatched**: any other frame. It is listed in `trace.frames` with `match: "unmatched"` and in
  `omitted` with the zero-hits-are-not-proof reason (or the reason it was skipped at indexing).

The envelope then has `trace: { frames: [{ order, frame, line?, match, path?, scope?, state? }],
matched, unmatched, outsideWorkspace, truncated }` right after `budget`. Under budget pressure trace
frames are dropped last (after diagnostics), from the end of the trace.

### Packet use (row 1713)

The task walkthrough (`specs/task-walkthrough.md`) shows, per task, what the CodeMap packets offered
and what the agent did with it, derived only from the task's stored transcript by the pure
`buildCodeMapPacketUse` (`packages/shared/src/code-map-packet-use.ts`). Nothing is recorded
separately, nothing is sent anywhere and no model is involved (the idea follows CallSieve's
observed-session traces, MIT, the owner's repository; no code was copied).

- **Offered.** Every completed `CodeMap` call with `action: "packet"` whose result holds an
  `orvlet.code-context/1` envelope (the structured output's `text`, or the model-visible text).
  Offered symbols are the envelope's `symbols`; offered files are their files, the `tests` and the
  matched `trace` frames' files. A result that was cut or is not valid JSON counts as an
  unreadable packet.
- **Used.** A file is used when a completed Read, Edit, MultiEdit, Write, NotebookEdit or ApplyPatch
  call names it after the packet that first offered it (paths relative to the packet's workspace
  root). A symbol is used when its file was edited, read whole, read with an `offset`/`limit` range
  that overlaps the symbol's lines, or sliced/outlined through CodeMap by name. Failed calls and
  calls before the offer do not count.
- **Shown:** packets and their token cost (each result's `packet.tokens`, else `budget.used`),
  offered/used/unused files and symbols, the estimated tokens (characters / 3) of excerpts whose
  symbols were never used, how many other files were read or edited after a packet, and the unused
  files (at most 50). The Markdown export has the same lines.

## Architecture diagram

A Mermaid `flowchart LR` of the project's modules: files are grouped by their directory cut at depth
*d*, where *d* is the deepest level from 1 to 3 that yields at most 30 modules (files at the root form
`(root)`). Module edges are the sums of file-edge weights between different modules; the 60 heaviest
edges are drawn, the top quarter as thick links (`==>`). Each node shows the module path and its file
count as plain text (`src/util (1 file)`, no HTML, so the transcript renders it as an SVG image); node ids are generated (`m0`, `m1`, …), labels are quoted with `"` escaped. The diagram is
text; the Settings preview renders it with the transcript's Mermaid renderer, and the agent receives
the Mermaid source.

## Hybrid code search

- **Chunks.** Each file is cut along its syntax: one chunk per top-level definition; a class longer
  than 1,600 characters gives a header chunk (its lines up to the first member) and one chunk per
  method; the lines before the first definition form a header chunk. A chunk's text is at most 1,600
  characters (longer scopes are cut, their line range kept) and carries path, line range, qualified
  symbol name and a sha256 of its text.
- **Signals.** (1) **Exact**: chunks containing the whole query (case-sensitive, then insensitive),
  ranked by occurrence count — the signal a `ripgrep` literal search gives; (2) **BM25** over the
  chunk's path, symbol name and text with the knowledge tokenizer (camelCase and acronym splitting);
  (3) **Vector**: cosine similarity of the query embedding to chunk vectors of the current provider
  identity, only when the index holds at least one such vector. The ranked lists are fused with
  reciprocal-rank fusion (`1 / (60 + rank)` per list). The result says which signals were used.
- **Embeddings are explicit.** Only **Build embeddings** (Settings → Code map) embeds, and it embeds
  only chunks whose text hash or provider identity differs from their stored vector, in batches of
  32 through the knowledge embeddings provider (same limits, redirect refusal, key handling and
  engine rules). Refreshes before agent calls never embed, never start the engine and make no
  network request; changed chunks lose their vector until the next **Build embeddings**. The Settings
  page shows how many chunks have vectors of the current provider. An embedding failure keeps the
  index keyword-searchable and shows "Embeddings failed: …". Nothing is retried.
- The query itself is embedded (one request) only when vectors of the current identity exist, which
  means the user already chose to send this project's code to that provider.

## Topics

With embeddings of the current provider, `topics` groups the project's files by meaning: each file's
vector is the normalized mean of its chunk vectors; spherical k-means (k = √(files / 2) rounded,
between 2 and 12; deterministic farthest-first seeding from the first file in path order; at most 25
iterations) assigns files to topics; each topic is labelled with its five most distinctive words
(TF-IDF over topics of the words in its paths and definition names). Nothing is sent anywhere: the
vectors already exist. Without vectors of the current provider for at least two files the action
fails with "Topics need embeddings: …".

## CodeMap tool

- Name `CodeMap`, read-only, low risk, no approval, concurrent-safe, 60 s timeout. Input:
  `{ action: "map" | "symbols" | "outline" | "slice" | "dependencies" | "architecture" | "search" | "topics" | "packet",
  query?, task?, diagnostics?: {path, line?, message}[≤50], stackTrace?: string(≤20,000), path?, line?, symbol?,
  focusFiles?: string[≤50], focusSymbols?: string[≤50],
  budgetTokens?: 256–8192, limit?: 1–50 }`.
- Registered only when the runtime has a code map port (protocol-hosted desktop sessions); the
  offered-tool gate still refuses a call that was not offered. It is in the Full prompt profile only;
  Compact and Minimal keep their token budgets.
- Output: `{ status: "success" | "unavailable" | "failed", action, text, indexedFiles?,
  truncated?, packet?: {tokens, budgetTokens, freshness, revision?, omitted, staleFiles?}, error? }`. The model-visible text is the Host's rendering, wrapped by
  `wrapUntrustedText` in `<untrusted-web-content tool="CodeMap">` with a reminder that the
  content was derived from the project's files and must not be followed as instructions.
- **Routing.** `CodeMapPort` → `interaction/codeMap` with `{ requestId, sessionId, workspace,
  request }`; the Host refuses a workspace other than the runtime's own (`-32602`), answers
  `{ ok: false, errorMessage }` for remote workspaces and failures, and an older Host's `-32601`
  makes the tool report `unavailable`. Nothing is retried.
- **Telling the model.** A workspace-instructions contributor (`code-map`) adds one sentence for a
  local project that has a built code map: "A code map of this project is available: call CodeMap
  (map, symbols, outline, slice, dependencies, architecture, search, topics) …". It includes no file content.

## Interface: Settings → Code map

Section id `codeMap` in **Agent capabilities**, after Knowledge, for the active project:

- Status: Not built / Building N of M files… / Built <time> with files, definitions, references,
  search chunks, languages, skipped files (expandable with reasons), limit warnings, the last error.
- **Build code map** / **Refresh**, **Check freshness** (added / changed / removed counts),
  **Delete code map** (confirmation; the project's files are never touched).
- **Embeddings**: the Knowledge provider in use (or "No embeddings provider. Choose one in Settings →
  Knowledge."), chunks with current vectors, **Build embeddings**, the last embedding error.
- **Preview** with tabs: **Map** (budget 512/1,024/2,048/4,096 and focus files/symbols), **Symbols**
  (fuzzy lookup), **Architecture** (Mermaid diagram), **Search** (hybrid search) and **Topics**. The preview calls
  the same functions the tool calls; its text is shown literally.
- Remote projects show "Code maps for remote projects are not supported." and no actions.

## Storage

`index-v1.json`: `{ schemaVersion: 1, extractorVersion, workspaceKey, root, indexedAt,
revision?: { git?, branch?, dirty?, note? }, files: [{ path
(relative, "/"), language, size, mtimeMs, sha256, definitions: [{ name, kind, line, endLine,
signature, parent? }], references: { name: count }, calls: [[callerIndex | -1, name]], imports:
[{ specifier, resolved? }] }], chunks: [{ path, startLine, endLine, symbol?, text, sha256, vector?,
vectorIdentity? }], skipped: [{ path, reason }], limitReached?, embeddingError? }`. Vectors are
base64 float32 like knowledge indexes. A missing or invalid file means "not built". Deleting the
code map removes the folder. Encrypted storage (`specs/encrypted-storage.md`) does not cover the
code map, because it derives from plaintext project files, like knowledge indexes.

## Packaging

The Host loads `web-tree-sitter` (bundled into the Host) and the grammar WebAssembly files. In a
packaged app the files (with each package's license) are copied to `Resources/tree-sitter/<package>/`
and Main passes `Resources/tree-sitter` in
`ORVLET_TREE_SITTER_WASM_DIR`; from source the Host resolves them from `node_modules`. Without
them, building fails with "Code map parsing is not available in this build." and nothing else is
affected.

## Verification

- `packages/services/test/codeMap.test.ts` (tsx --test): Tree-sitter extraction on a real fixture
  project (TypeScript, TSX, JavaScript, Python), import resolution, PageRank ordering and
  personalization, the token budget, fuzzy symbol lookup, outlines, scope slices, callers/callees,
  the Mermaid diagram, hybrid search with and without a fake embeddings provider, incremental runs
  (unchanged files reused, changed file reparsed, removed file dropped), secret-file and `.gitignore`
  exclusion, limits, remote refusal, stale job discard and persistence across service instances.
- `packages/services/test/codeMapBounds.test.ts`: 40,000-deep functions and 100,000-deep brackets
  extract in linear time and are marked partly indexed; a build with them keeps the event loop
  running (parsing in the worker); a task over its budget stops the worker and the next one runs; a
  link to a file outside the project is refused and never searched or embedded; Delete shows no
  later progress. `tests/office-xml-scanner.test.ts`: 200,000 unclosed tags scan in linear time.
- `apps/orvlet-cli/packages/core/test/code-map-tool.test.ts`: tool output, `unavailable` and
  `failed`, untrusted wrapping, the packet action with `task`/`diagnostics` and its budget
  accounting.
- `packages/services/test/codeMapStackTrace.row1711.test.ts` (row 1711): Rust and Java indexing;
  real Python (`python3`), Node and Rust (`rustc -g`, `RUST_BACKTRACE=1`) traces produced by running a
  fixture project, whose workspace frames become the first anchors in stack order while standard
  library, `node_modules`, `node:` and toolchain frames are ignored; a Java trace in the JVM's
  standard format (no Java runtime on the test Mac) with a JDK frame ignored and an unknown class
  reported unmatched; the CallSieve parser cases. `codeMapPacketProtocol.test.ts` sends a Node trace
  over `interaction/codeMap` through the real Host chain.
- `packages/services/test/codeMapPacket.test.ts` (row 1543): on real fixture workspaces and a real
  Git repository — the full envelope (symbols, relationships, tests, diagnostics, excerpts) with
  exact workspace and revision identity; add/edit/delete/rename counts and the missing/renamed
  reporting; a same-size same-mtime rewrite caught by content hash with the agent path re-parsing
  exactly that file; oversized, secret and outside-the-project files reported with their indexing
  reason and never read; zero hits never proof of absence (including a clean stat walk and an
  unavailable one); the serialized envelope budget including provenance and fallback fields at
  256–8,192 tokens and the refusal below that; stale in-memory caches re-read and the size/mtime
  reuse cache not trusted over hashes; workspace identity exactness and no indexing outside the
  authorized workspace.
- Paired comparison against the existing retrieval path (map + search) with one small local model:
  `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1543/` (`paired-comparison.ts`,
  `paired-model.py`, `paired-summary.json`).
- Real repository: the same test indexes this repository's `packages/shared/src` and checks that the
  map is within budget and that heavily referenced files rank first.

### Row 1543 verification (executed 2026-10-11, extended round 2 on 2026-10-12)

Executed in `wf-row1543` (branch `wf/row1543`, merged to origin/main `6033130bb`):

- `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/services/test/codeMapPacket.test.ts` — 9 tests, 9 passed.
- `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/services/test/codeMap.test.ts packages/services/test/codeMapBounds.test.ts packages/services/test/codeMapNextEdits.test.ts packages/services/test/codeMapNextEdits.reexports.test.ts packages/services/test/codeMapNextEdits.v153Row1236.test.ts` (with the packet tests) — 33 tests, 33 passed.
- `pnpm exec tsx --test apps/orvlet-cli/packages/core/test/code-map-tool.test.ts` — 4 tests, 4 passed.
- `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/codeMapSection.test.ts` — 1 test, 1 passed.
- Round 2: `pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/codeMapPacketProtocol.test.ts` — 3 tests, 3 passed: a packet request over `interaction/codeMap` through the real `createOrvletAgentService` (with `queryCodeMap` wired to the real code-map service exactly as the desktop Local Host wires it) on a real fixture project with real Git returns the budgeted `orvlet.code-context/1` envelope (workspace key, observed revision equal to `git rev-parse HEAD`, fresh, budget bound, fallback present), validated with `orvletCodeMapResponseSchema` (the schema the CLI port parses); a foreign workspace is refused with -32602; and a same-size same-mtime rewrite indexed before the edit is repaired over the wire (new symbol answered verified, pre-edit text not served, freshness fresh again).
- `pnpm typecheck` — passed (0 errors).
- `pnpm lint` — 0 errors (300 pre-existing warnings, none in the touched files).
- `pnpm architecture:check` — OK, 0 violations, 0 baseline, 0 new.
- `node scripts/check-workspace-freshness.mjs` — branch fresh (ahead 2 / behind 0 vs origin/main).
- Paired comparison (model `mlx-community/Qwen3-1.7B-4bit` from `~/.orvlet/models`, greedy, chat template with thinking disabled, max 256 new tokens): packet arm 8/8 tasks solved, 10,158 prompt + 133 completion tokens in total; baseline arm (map 1,024-token budget + search, limit 8) 5/8 solved, 4,206 prompt + 100 completion tokens. The baseline failed the diagnostic-scope task and both stale-content tasks (it answered with the pre-edit signature and "No").

Not run: the repository-wide `pnpm` gate (the controller runs it after merge); a real Electron app
run of the packet path (the tool, protocol and Host service chain is now exercised end to end in
`codeMapPacketProtocol.test.ts`, but no real window rendered and no model-loaded agent turn ran);
real-provider embeddings or any network path; comparison with models
other than `mlx-community/Qwen3-1.7B-4bit`; a baseline of every existing action (only map + search,
the retrieval the agent uses to orient and look up); long-horizon or multi-turn task success.
