# Repository Wiki (generated architecture guide) — row 1619 first slice

Ledger row 1619 (Missing), from the upstream product's repository-wiki feature. Acceptance must
cover: catalog-then-pages incremental reading, citation jump-to-line, diagram render-failure
isolation, one job per repo, regenerate/delete, and adverse cases (secret-named file excluded,
symlinked file excluded, model timeout leaves finished pages intact).

## This slice (static analysis only, no model calls)

Pure modules `packages/shared/src/repo-wiki.ts` (catalog, pages, job reducer) and
`packages/shared/src/repo-wiki-refresh.ts` (refresh planner). Callers supply file records
`{ path, text, symlink? }` (the Host/UI file walk is not part of this slice).

- **Exclusions first**: symlinked files and secret-named files (`.env*`, `*secret*`,
  `*credential*`, `*.pem`/`*.key`, `id_rsa*`, case-insensitive) are excluded and reported in
  `excluded[]` with a reason; their text never reaches a page. Binary-looking text (NUL byte)
  and files over 512 KiB are excluded the same way.
- **Catalog then pages**: `buildRepoWikiCatalog(files)` returns the catalog (groups by
  top-level directory, file counts, languages by extension) without page bodies, so a reader
  can show structure before generating pages. `generateRepoWiki(files, options?)` then builds
  one page per group plus an index page. Pages are generated independently: if the optional
  per-page `summarize` callback throws (the model-timeout analogue), that page is marked
  `status: "failed"` with the error and every finished page stays intact.
- **Citations**: exported symbols are found by line scan (`export function/class/const/...`,
  Python `def`/`class`); each citation is `{ path, line, symbol }` with a 1-based line, ready
  for jump-to-line. Page text cites as `` `path:line` ``.
- **Diagram isolation**: each group page may carry a Mermaid diagram source. Diagram text is
  data, not rendered here; a group whose names cannot form a valid node id gets
  `diagram: undefined` + a warning instead of failing the page (render-failure isolation at
  the data level; the renderer must still isolate its own render errors).
- **One job per repo / regenerate / delete**: `repoWikiJobReducer(state, action)` is a pure
  state machine keyed by repo id: `start` while a job for the same repo is running is refused
  (`{ ok: false, reason: "already-running" }`), `regenerate` replaces a finished wiki only on
  `complete`, `delete` clears it. No persistence in this slice.

## Walk-level exclusions (row 1619, second slice)

The catalog builder itself — not only the caller's file walk — refuses walk-level noise, so a
caller that supplies a raw recursive listing cannot leak it into the catalog. All checks are one
pure filter (`repoWikiExclusionReason`) with the secret-name and symlink refusals above; every
refused file is reported in `excluded[]` with its reason and its text never reaches a page.

- **VCS / dependency / build-output directories**: any path with a `.git`, `node_modules`,
  `dist`, `build`, `out`, or `target` segment (repo-relative POSIX path split on `/`) is excluded.
  The match is per segment at any depth (`packages/x/dist/b.js` is excluded; `src/distUtils.ts`
  is not). Reasons distinguish the class: `.git` directory, dependency directory, build output
  directory.
- **Gitignored paths**: a file is excluded as gitignored when any of these caller-supplied ignore
  data says so: the per-file `ignored` flag, the `ignoredPaths` set, or the `gitignorePatterns`
  list (`buildRepoWikiCatalog(files, options)` / `generateRepoWiki(files, options)`). Pattern
  matching is a pure, deterministic subset of gitignore syntax: blank lines and `#` comments are
  skipped, a trailing `/` matches a directory prefix, a leading `/` anchors to the repo root, a
  pattern without a slash matches the basename at any depth, `*`/`?` match within one segment,
  `**` matches across segments, and a leading `!` negates (last matching pattern wins). Negation
  cannot re-include a file refused for any other reason (symlink, secret name, VCS/dependency/
  build directory, binary, oversize) — those refusals are checked first and always win.
- Order of checks: symlink, secret name, VCS directory, dependency directory, build output
  directory, binary, oversize, then gitignored. The first matching reason is reported.

## Change-only refresh planner (row 1619, second slice)

`planRepoWikiRefresh(previousHashes, files, options?)` is a pure, deterministic planner: given
the previous catalog's content hashes (`repoWikiFileHashes(files, options?)`, a map of included
path → FNV-1a 64-bit content fingerprint — change detection only, not a security hash) and a new
file set, it emits the minimal set of pages to rebuild.

- Files are classified `added` / `changed` / `removed` / `unchanged` by comparing the new
  included-file hashes (same exclusions as the catalog, so excluded files never cause a rebuild)
  against `previousHashes`. All four lists are sorted; the plan is identical for any input order.
- `rebuildPageIds` is the sorted set of group page ids owning an added, changed, or removed file
  (a removed file's group is included so the caller can drop or regenerate that page). The
  `index` page is added only when the catalog structure changed (any added or removed file); a
  content-only change rebuilds exactly its own group page. An unchanged repo yields zero
  rebuilds. The plan also carries `nextCatalog` and `nextHashes` for the caller to store.
- The planner builds no page bodies and calls no model; executing the rebuild (and deleting
  pages whose group vanished) remains the caller's job.

## Host job runner and storage (row 1619, Host slice)

`IRepoWikiService` (`packages/services/src/repo-wiki/`, channel `repoWiki`) executes the
planner on the Local Host. No UI in this slice; no model is called.

- **Walk**: the runner walks the workspace itself and never writes to it. It prunes
  `.git`/`node_modules`/`dist`/`build`/`out`/`target` directories, prunes gitignored paths
  (root and nested `.gitignore`), never follows symlinked directories, and never reads the
  bytes of a symlinked or secret-named file — those are handed to the pure builder as empty
  records so they appear in `excluded[]` with a reason and no contents. The builder's own
  exclusions remain the second line of defence, and the root `.gitignore` patterns are passed
  to the builder/planner too.
- **Storage**: the wiki, the catalog hashes, and the last-run summary live outside the repo at
  `{appConfigDir}/repo-wiki/<sha256(workspaceKey) prefix>/wiki-v1.json` (app config dir is
  `~/.orvlet/v2`, the same owner the code map uses). The file is private, written atomically
  under a file lock, and runtime-validated (zod) on every read; a missing, unreadable, or
  invalid file means "not built" because the wiki is regenerable. Requests are likewise
  runtime-validated and refused for remote workspaces, non-absolute paths, and folders that
  do not exist.
- **Change-only runs**: each run loads the persisted hashes, calls `planRepoWikiRefresh`, and
  replaces only the pages in `rebuildPageIds`; every other stored page is carried over
  verbatim and pages whose group vanished are dropped. An unchanged tree rebuilds zero pages
  (including across a Host restart, because the hashes are on disk). Persisting the new hashes
  and `lastRun` (`rebuildPageIds`, added/changed/removed/unchanged counts) is part of the run.
- **One job per repo, cancellable**: starts go through `repoWikiJobReducer` (a second start
  for a running repo is refused with `already-running`). `cancel` aborts the walk/build via an
  `AbortSignal`; a cancelled or failed run writes nothing and leaves the previously stored
  wiki intact. `deleteWiki` removes the stored wiki and is refused while a job runs.

## WikiSurface UI (row 1619, UI slice)

Settings → Repository wiki (`WikiSurface`, mounted like Settings → Code map) renders the Host
runner's state for the active project. The Local Host owns the job and the stored wiki; the
surface keeps only the last status/document it read, keyed by
`workspaceIdentity?.trim() || workspacePath` (never by path alone for a remote workspace).

- Shows status (not built / generating / built time / last-run counts), honest empty and
  error states, the page list, and the selected page's body, citations and warnings. Page
  bodies are shown literally as text; a page diagram goes through the transcript Mermaid
  renderer, whose plaintext fallback isolates a diagram render failure from the page.
- Generate/Refresh, Cancel while running, and Delete (with confirmation) are explicit user
  actions only: no timers, no polling, no watchers, and nothing builds at startup — opening
  the surface only reads `status` (which never walks or builds) and the stored document.
  The Host channel has no change event, so a running job's completion is picked up by the
  explicit "Check status" re-read, not by a background poll.
- Remote projects are refused by the Host; that refusal is shown as the surface's error
  state. Citations are listed as `path:line`; clicking one opens the file at that line (see
  "Citation jump-to-line").

## Model-written prose (row 1619, prose slice)

Page bodies remain factual listings first (files, exports, citations). Model-written prose is
an addition on top of a rebuilt page, never a replacement for its listing.

- **Explicit trigger only**: prose is attempted only inside a Generate/Refresh job the user
  started from Settings → Repository wiki, and only for group pages that job rebuilt (never
  the index page, never a carried-over page, never at startup, on a timer, or from a watcher).
  An unchanged tree rebuilds zero pages and therefore makes zero model calls.
- **Existing model owners only**: the Host reads the current model selection from the provider
  runtime (`providerRuntime.modelSelection`) and calls text generation through the workspace
  agent (`orvletAgentService.generateWorkspaceText`, `querySource: "repo-wiki-prose"`) — the
  same path the Git commit-message generator uses. No parallel runtime, endpoint, or credential
  path is added. The selection counts as available only when the provider registry describes
  its provider as local (`describeCompletionProvider(...).local`, the privacy-filter locality
  decision); an unknown or non-local provider is "no local model available", so wiki prose
  never makes a hidden network call.
- **Fallback is the listing, stated plainly**: with no local model, or when a page's prose
  request fails or returns nothing usable, that page keeps its factual listing and the job
  still succeeds. One page's prose failure never discards another page's prose or listing
  (the same failure isolation as the `summarize` hook). The run records the outcome and the
  surface says so (see below). Cancelling the job aborts prose work too and stores nothing,
  leaving the previously stored wiki intact.
- **Bounded**: at most 12 group pages per run, at most 900 output tokens per page, the prompt
  carries at most 8,000 characters of that page's factual listing (data, not instructions),
  stored prose is clipped to 6,000 characters, pages run one at a time, and each request has
  the same 120-second deadline the commit-message generator uses. The prompt restricts the
  model to facts present in the listing and its `path:line` citations, in English unless the run chose another language ("Per-run model and language").
- **Recorded**: each prose page stores `prose: { body, model, generatedAt }` where `model` is
  `providerId/modelId`; the run summary and the status view carry
  `prose: { outcome, pageIds, model?, generatedAt?, detail? }` with outcome
  `generated` / `partial` / `unavailable` / `failed`. `RepoWiki.staticOnly` is false exactly
  when a stored page carries prose (older stored files with `staticOnly: true` and no prose
  fields still validate). The surface shows the prose above the factual listing with its
  model and time, and its status text states when bodies are factual listings only.

## Per-run model and language (row 1619, run-choice slice)

Settings → Repository wiki offers two per-run choices next to Generate/Refresh (native selects,
`repo-wiki-model-select` / `repo-wiki-language-select`). They apply only to the job they start;
nothing is remembered between runs and nothing runs without the button.

- **Request**: `generate({ workspacePath, workspaceIdentity?, model?, language? })`. `model` is
  `{ providerId, modelId, options? }` from the workspace's configured models
  (`useConfiguredModelOptions`, read by `ConnectedWikiSurface` at the Settings mount); `language`
  is one of `REPO_WIKI_LANGUAGES` (`en`, `es`, `fr`, `de`, `it`, `pt`, `ja`, `ko`, `zh`). Both are
  runtime-validated on the Host (`generateOptionsSchema`); an invalid choice is refused before a
  job starts. The surface sends no model for "Current local model" (the default) and sends a
  language only when it is not English or stored prose is in another language, so a default
  refresh of an unchanged tree stays model-free.
- **Model**: without `model`, the default stays as in the prose slice (the current selection,
  only when its provider is local). With `model`, the Host's `resolveRequested` port (node.ts)
  accepts it only when that provider and model are configured in the provider registry and
  records whether the provider is local (`describeCompletionProvider(...).local`). An
  explicitly chosen cloud model is allowed — it is the user's visible choice for this run, not
  a hidden call — and the surface states that factual page listings (never excluded files) go
  to that provider. An unconfigured model leaves listings only with the reason recorded.
- **Language**: the prompt asks for the chosen language and to keep paths, symbols and
  `path:line` citations verbatim. The interface stays English; only prose content changes.
- **Which pages get prose**: pages the run rebuilt (as before), plus stored pages whose prose
  differs from an explicit choice — a different `language` (stored prose without a language
  counts as English), or a different explicit `model`; a factual-only page is re-prosed only
  for an explicit model. For an unchanged tree this rewrites prose on stored pages without
  touching listings, hashes or the catalog (`lastRun.outcome` stays `unchanged`, zero pages
  rebuilt). The per-run cap of 12 prose pages still applies.
- **Recorded**: each page's `prose.language`; the run's and status's prose record carries
  `language`, `modelLocal` and `requested`. The status text names the model, a non-English
  language and an explicitly chosen cloud model; the page attribution names a non-English
  language.

## Staleness check (row 1619, refresh-semantics slice)

`checkStale(ref)` is an explicit, read-only Host call behind Settings → Repository wiki →
**Check for changes** (`repo-wiki-check-stale`). It walks the project with the same exclusions,
runs `planRepoWikiRefresh` against the stored hashes, and returns
`{ exists, checkedAt, upToDate, stalePageIds, added, changed, removed }`. It builds nothing,
writes nothing, starts no job and calls no model. `stalePageIds` lists only pages the stored
wiki has (a brand-new group is reported as an addition; the index is stale when files were
added or removed).

The surface marks each stale page's tab ("out of date", `repo-wiki-tab-stale`) and shows an
out-of-date notice on the page (`repo-wiki-page-stale`), with a summary row; any later
generate, cancel or delete clears the marks. Refresh semantics stay change-only: a refresh
rebuilds exactly what the planner reports, and an unchanged tree rebuilds nothing.

Auto-refresh: upstream refreshes on its own when code changed. Orvlet does not run timers,
watchers or startup builds (see "WikiSurface UI"), so the equivalent is the explicit pair
Check for changes → Refresh wiki, which only ever rebuilds changed pages. A background
auto-refresh is deliberately not built.

## Citation jump-to-line (row 1619, navigation slice)

Each entry in a page's Citations list is a button (`repo-wiki-citation`, labelled
`path:line`). Clicking it opens the cited file in the in-app editor at the cited line:

- The surface sends an app-control surface request
  `{ kind: "open-file", workspaceKey, path, line }` (`requestAppControlSurface`,
  `packages/ui/src/app-control/appControlRequests.ts`). `workspaceKey` is
  `workspaceIdentity?.trim() || workspacePath`; `path` is the workspace path joined with the
  citation's repo-relative path.
- The workspace App that owns that key (`useWorkspaceAppControl`) answers it through the same
  path as the agent's `open_file` app-control command: it returns to the workspace view when
  Settings covers it (`runVisible`), then opens a file code-viewer tab in edit mode with
  `line` + a fresh `lineRequestId`, so the editor (`FileEditor` → `CodeEditorView`
  `revealLine`) moves the cursor to that line and scrolls it to the centre. Opening the same
  citation again scrolls again.
- A citation whose path is empty, absolute (`/…`, `\…`, `C:`) or contains a `..` segment is
  never opened. When no workspace App handled the request (another workspace, a read-only
  project, no mounted App), the surface says "`path:line` could not be opened in the editor
  here." instead of pretending. Nothing is written to the file: edit mode only opens the
  editor; saving stays an explicit user action.
- Prose and listing text keep their `path:line` references as plain text; the Citations list
  is the clickable index.

## Architecture overview (row 1619, guide-topics slice)

Every build also produces the page `(architecture)`, "Architecture overview"
(`packages/shared/src/repo-wiki-architecture.ts`; parenthesised like `(root)` so no top-level
directory can take its id). It answers the guide topics from a deterministic line scan of the
included files (exclusions apply first), one section per topic, every entry a `path:line`
citation of the line it was found on, at most 10 entries per topic, one line per file except for
the identity topic:

- **Project identity**: the root README's first `#` heading, and the `name`/`description` lines of
  the root `package.json`, `pyproject.toml` or `Cargo.toml`.
- **Main execution paths**: manifest entry points and scripts (`main`, `bin`, `module`, `exports`,
  `start`, `dev`, `serve`) and program entry lines (`__main__`, `func main()`, `fn main()`, `@main`,
  Electron `app.whenReady`, `createRoot(`, `.listen(<port>`, `program.parse(`, `new BrowserWindow(`).
- **Cross-process and network boundaries**: child processes, workers, Electron IPC and
  `contextBridge`, `postMessage`, `fetch`, HTTP/net servers and clients, WebSockets, `subprocess`.
- **Data and state flow**: file writes/reads, browser storage, databases and SQL, stores and event
  emitters.
- **Configuration boundaries**: environment-variable reads and the first line of configuration files
  (`*.config.*`, `tsconfig*.json`, manifests, root `*.toml`/`*.yaml`/`*.ini`).
- **Extension points**: exported interfaces and abstract classes, `register…` functions, Swift
  protocols, Rust traits, Python `register_…` and ABC/Protocol classes.
- **Risk areas**: `TODO`/`FIXME`/`HACK`/`XXX` markers, `eval`, `new Function`, raw HTML
  (`innerHTML =`, `dangerouslySetInnerHTML`), `shell: true`/`shell=True`, disabled TLS checks,
  `--no-verify`, Rust `unsafe` blocks.

A topic without a match says "No match found by the static scan."; nothing is inferred. The page
gets model prose like a group page (its listing is the prompt's data), so a model writes the guide
narrative only from these cited facts. Because the scan covers every included file, the refresh
planner rebuilds `(architecture)` whenever any page is rebuilt; an unchanged tree still rebuilds
nothing. The index lists the overview first.

## Grounding check (row 1619)

Model prose is stored only when it passes a deterministic check against its own page
(`packages/shared/src/repo-wiki-grounding.ts`): every `path:line` it cites must be a citation of the
page's listing, and every backticked file path it names must be a file of that page. Prose that
fails is not stored; the page keeps its factual listing, the run counts it as a prose failure, and
the run detail names the first offending citations or paths ("the grounding check refused prose for
N page(s)"). Stored prose records `grounding: { citations, grounded, ungrounded, unknownPaths }`,
and the page states "Grounding check: all N cited lines are in the listing, and no file outside this
page is named." Prose must also cite at least one listing line: only pages whose listing has a
`path:line` citation are sent for prose (`repoWikiPageHasLineCitations`), and grounded prose that
cites none gets exactly one reminder request (`REPO_WIKI_PROSE_CITE_REMINDER`); if the reply still
cites none it is refused like ungrounded prose, so every stored prose page cites lines. The prompt tells the model to support
each statement with a `path:line` copied from the listing and that prose citing anything else is
discarded. The check proves the references are real; it does not prove that each sentence is
true of the cited line.

Inline `path:line` citations inside stored prose are buttons (`repo-wiki-prose-citation`) that
open the file at that line through the same open-file request as the Citations list.

## Not in this slice (honest remainder)

- Upstream's 180s cap / Chat-Completions-only constraints are not copied.
- No background auto-refresh (by design; see "Staleness check").
- `path:line` references inside the factual listing text stay plain text (the Citations list under
  each page is their clickable index; prose citations are links).

## Verification

`packages/services/test/repoWiki.test.ts`: catalog-before-pages shape, citations with exact
lines, secret/symlink exclusion (text absent from every page), walk-level exclusion (`.git`,
`node_modules`, `dist`, and a gitignored file never reach the catalog), refresh minimality
(unchanged repo rebuilds nothing; one changed file rebuilds only its page), one failing
`summarize` page leaving others intact, diagram omission warning, and the job reducer (second
start refused, regenerate/delete).

`packages/services/test/repoWikiArchitectureGroundingRow1619.test.ts` (guide-topics and grounding
slices): every topic heading with exact citations on a synthetic repo, empty topics stated, the
grounding verdicts, the inline-citation split, and ungrounded model prose refused while grounded
prose stores its counts. The UI suite's "inline prose citations" test clicks a prose citation and
checks the exact `open-file` request and the grounding line.

`packages/ui/test/repoWikiSurface.row1619.test.ts` (UI slice): the real `WikiSurface` in
JSDOM with the Host channel mocked at the `ServiceProvider` boundary — status render,
generate sends the trimmed-identity workspace ref, running offers Cancel, a document view
renders the page list and the selected page with citations, and a Host refusal (remote
project) is the error surface with a retry.

`packages/services/test/repoWikiHost.test.ts` (Host slice): against a synthetic on-disk repo in
a temp dir — excluded paths (`.git`, `node_modules`, `dist`, gitignored, secret-named,
symlinked) never reach storage, a second run over an unchanged tree rebuilds zero pages even
across a fresh service instance (persisted hashes), one changed file rebuilds exactly its
group page, a cancelled run stores nothing and can be restarted, and the source tree is
byte-identical afterwards.

`packages/services/test/repoWikiProse.test.ts` (prose slice): with a scripted model port (no
live model) — prose is stored with its model and time while the factual listing stays, no
model and a failing model both fall back to the listings and record the outcome, one page's
prose failure leaves the other page's prose intact, an unchanged rerun and a status read make
zero model calls, a changed file re-proses exactly its rebuilt page, and the prompt/output
bounds hold. The UI suite covers the prose block, its attribution, and the factual-only
status text.

`packages/services/test/repoWikiRunChoice.row1619.test.ts` (run-choice and staleness slices,
scripted port): the language reaches the prompt and is recorded per page and per run; an
unchanged tree re-proses stored pages only on a language change (listings and index
untouched, zero rebuilds) and is model-free otherwise; an explicit model is resolved through
the port, used for every request and recorded with `requested` / `modelLocal`; an unknown
model leaves listings with the reason; an invalid choice is refused before a job; and
`checkStale` marks exactly the changed page (and the index on additions), leaves the stored
file byte-identical, makes no model call and starts no job. The UI suite adds the per-run
selects reaching `generate` (nothing sent by default) and the stale tab/page marks.

Navigation slice: the UI suite clicks a citation and checks the exact `open-file` request
(trimmed identity as the key, absolute path, line), the "could not be opened" notice when no
App handles it, and that absolute or `..` citations send nothing. The Electron fixture clicks
a citation and checks that the editor opened that file with the cited line active.

The Electron click-through fixture is
`tests/fixtures/repo-wiki-real-app.row1619.mjs` (run solo through the machine lane; its
scripted loopback model doubles as the local model, so it needs no live model).
