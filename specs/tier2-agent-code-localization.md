# Tier 2 Multi-Turn Agent Code-Localization Retrieval (`orvlet-agent-locator`)

This specification defines Orvlet's Tier 2 out-of-tree agent code-localization crate at `packages/desktop/native/orvlet-engine/rust/orvlet-agent-locator`, implementing Council #10C (`D-54C`) strictly separated from Tier 1 inline FIM retrieval (`specs/tier1-fim-rust-retrieval.md`).

## 1. Ownership and Tier Isolation

- **Single Tier 2 owner**: `packages/desktop/native/orvlet-engine/rust/orvlet-agent-locator` owns out-of-tree SQLite WAL + FTS5 BM25 + Tree-sitter symbol/import/call-graph indexing and multi-file localization for agent tasks.
- **Strict Anchor-0 isolation**: Tier 2 runs only for multi-turn agent localization and never writes into or invalidates `NativeHybridFIMPrefixCache` / Tier 1 Anchor-0 FIM prefix slots (`specs/orvlet-engine-wisp2-mtp.md`).
- **Shared AST & security foundation**: Reuses `orvlet-fim-retriever` for `load_repo_files_safe` (`realpath` containment, `O_NOFOLLOW`, secret/vendor/lockfile/binary/256KiB/2000-char-line exclusions) and `parse_file_ast_facts` (10 allowlisted Tree-sitter grammars, iterative `TreeCursor`, `has_error` recovery) without duplicating parsers or security rules.

## 2. Out-of-Tree Index Invariant (Zero Repo-Local Poisoning)

- Index databases (`*.sqlite` plus SQLite `-wal`/`-shm` sidecars) must reside strictly outside `repo_root`.
- Before opening or creating SQLite, `assert_out_of_tree(repo_root, db_path)` canonicalizes `repo_root` and the nearest existing ancestor of `db_path` (appending non-existent tail components) and fails closed with `repo_local_index_poisoning_refused` if the resolved database path equals or lies inside `repo_root`.
- Indexing opens repository source files read-only via `O_NOFOLLOW` and never creates `.codegraph`, `.sqlite`, lockfiles, or temporary files inside the repository working tree.

## 3. SQLite WAL + FTS5 + Call-Graph Schema and Incremental Sync

- SQLite pragmas: `journal_mode = WAL`, `synchronous = NORMAL`, `temp_store = MEMORY`, `foreign_keys = ON`.
- Core tables:
  - `files(path TEXT PRIMARY KEY, content_hash TEXT NOT NULL, grammar TEXT, symbol_count INTEGER NOT NULL)`
  - `files_fts USING fts5(path, symbols, imports, body, tokenize='unicode61 tokenchars ''_''')`
  - `symbols(id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, qualified_name TEXT NOT NULL, short_name TEXT NOT NULL, start_b INTEGER NOT NULL, sig_end_b INTEGER NOT NULL, end_b INTEGER NOT NULL, signature_text TEXT NOT NULL)`
  - `edges(src_path TEXT NOT NULL, dst_path TEXT NOT NULL, kind TEXT NOT NULL, symbol TEXT NOT NULL, weight REAL NOT NULL)`
- A scan exceeding its file cap fails before touching the database. An index update refreshes
  edges for edited sources and for sources referring to a changed module or to old or new
  symbol names. All source reads and writes of the SQLite update share one write transaction.
- **Incremental indexing**: Each eligible file is hashed with a deterministic 128-bit digest. Unchanged files skip re-parsing and FTS updates; modified files replace their `files`, `files_fts`, and `symbols` rows; deleted files are pruned; cross-file `import` and `call` edges are refreshed atomically inside a single transaction.

## 4. Ranking Modes and Anti-Goodhart Compliance

- **Zero hardcoded repository or benchmark paths**: Scoring uses only query-derived tokens, FTS5 BM25 weights, corpus-computed symbol IDF, lexical path-segment overlap, and repository graph edges. Every source file in Tier 1 and Tier 2 must pass `scanRankerSourceForBenchmarkLookup` (`specs/claim-capsules-and-verifier-receipts.md`) with zero findings.
- **Two explicit query modes**:
  - `bm25_symbol_baseline`: Non-strawman lexical + exact/split-identifier symbol IDF + path-token baseline (zero graph propagation) used as the control arm in blind unseen-repo evaluations.
  - `hybrid_graph` (default): Extends the baseline with 1-hop call/import graph propagation (`callee` and `caller` neighbors weighted by seed score and edge strength) to surface structurally connected files whose identifiers do not literally appear in the issue query.
- Deterministic tie-breaking sorts by `(-round_6(score), path_utf8_bytes)`.

## 5. Verification Contract

- Pure-CPU Rust tests (`cargo test`) and Node CI tests (`tests/tier2-agent-locator.test.mjs`) verify:
  1. Combined Tier 1 + Tier 2 non-test Rust source stays `< 3,500` LOC (Tier 2 `< 1,500` LOC).
  2. Zero repo-local files created and fail-closed refusal (`repo_local_index_poisoning_refused`) for in-repo `db_path`.
  3. Zero Wave 5C Anti-Goodhart findings (`FM-BENCHMARK-LOOKUP-MEMORIZATION`) across all Tier 1 and Tier 2 `.rs` files.
  4. Incremental re-indexing across edits and deletions.
  5. Measured `< 50 ms` p95 warm localization latency on a 200-file multi-language repository in `--release` builds.
  6. Positive multi-hop localization lift of `hybrid_graph` over `bm25_symbol_baseline` on synthetic fixtures; promotion to `Have` additionally requires a blind unseen-repo holdout evaluation (`>= 5` unseen repos, `>= 50` post-cutoff PRs) verified by the Wave 5C `retrievalGate`.

The council records source size as a packaging metric. CI enforces functional parity, isolation and timing. Record the line count separately for the ledger and publication decision.

The locator CLI accepts a workspace address for index, locate and bench. Its owner supplies an absolute workspace path and a cache directory outside the repository, plus workspace identity and remote session ID when applicable. The database filename hashes the identity (trimmed, falling back to the path) and session as separate fields. An index request must use the addressed repository. The explicit database-path interface remains available to existing offline benchmarks. The two address forms are mutually exclusive.

## Blind holdout score verification

The evaluator keeps the label manifest outside the repositories and ranker processes.
It freezes the cutoff, ordered case IDs, repository IDs, distinct PR numbers within each
repository, query SHA-256 digests, full pre-fix revisions, relevant relative paths and a
shared per-case token budget. It supplies the exact manifest-byte
SHA-256 separately from the ranking receipt. The receipt records the actual build and
adapter IDs, ordered paths, positive token charges and observed algorithm latency for each
ranker on each case, including the exact query digest each arm observed. The evaluator
rejects duplicate repository/PR pairs, mismatched queries, identities, revisions or manifest bytes,
duplicate paths and either arm exceeding the pinned budget. The scoring process reads the
labels but runs neither ranker and writes no labels into either index.

The offline evaluator recomputes mean reciprocal rank from the first relevant returned path,
precision@5 with a denominator of five even on short rankings, and nearest-rank p95 from
recorded latencies. Candidate eligibility requires at least 0.05 absolute MRR lift over
`ICodeMapService`, candidate precision@5 of at least 0.60, a positive paired-bootstrap
95% lower bound and candidate p95 strictly under 50 ms. It emits the ordered case scores and
their identity digest for the existing Wave 5C receipt. The independent evaluator still
verifies unseen repositories, true pre-fix checkouts, actual ranker and tokenizer provenance,
and custody of the labels. A passing synthetic control qualifies the scoring logic only.

In `packages/services/src/retrieval/tier2HoldoutBakeoff.ts`, `runTier2RetrieverBakeoff` provides the
pure-CPU paired bake-off harness over `INativeRetrievalBridgeService` (`hybrid_graph` and
`bm25_symbol_baseline`) and `ICodeMapService.query({ action: "search" })`, parsing ranked paths from
`ICodeMapService` output (`extractRankedPathsFromCodeMapText`), computing per-case and receipt-wide
SHA-256 provenance digests, and enforcing both paired comparisons (`vsCodeMap` and `vsBm25Baseline`)
plus the `< 50 ms` p95 latency gate and anti-Goodhart source scan before returning `promote_tier2`
versus `delete_unless_threshold_met`.
