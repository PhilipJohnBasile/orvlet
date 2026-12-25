# Tier 1 Inline FIM Rust Code-Retrieval Crate (`orvlet-fim-retriever`)

This specification defines Orvlet's Tier 1 inline fill-in-the-middle (FIM) repository code-retrieval crate at `packages/desktop/native/orvlet-engine/rust/orvlet-fim-retriever`, porting the verified reference design (`callgraph_retriever_v21.py`) into a pure-CPU, zero-MCP, `<2,000`-LOC Rust library and CLI inside `packages/desktop/native/orvlet-engine/`.

## 1. Ownership and Tier Isolation

- **Single Tier 1 owner**: `packages/desktop/native/orvlet-engine/rust/orvlet-fim-retriever` owns fast, deterministic sibling discovery, AST symbol/call-graph extraction, Anchor-0 prefix-stable ranking, token-budget enforcement, and packed Qwen repo-FIM context assembly for inline editor completions (`specs/inline-tab-completion.md`, `specs/orvlet-engine-wisp2-mtp.md`).
- **Strict Tier 1 / Tier 2 separation**: Tier 1 runs purely in-process (Rust library / C ABI `orvlet_fim_retrieve_json`) with zero network calls, zero GPU/Metal/MLX dependencies, zero SQLite/background daemon state, and zero MCP hops on the hot path. Multi-file agent localization (Tier 2) remains a separate subsystem and never writes into the Anchor-0 FIM prefix slot.

## 2. Target-Blindness and Anchor-0 KV-Cache Stability

1. **Strictly target-blind API**: Retrieval accepts only `(repo_files, target_path, prefix, suffix)` plus explicit options (`anchor_stable`, `render_mode`, `max_siblings`, `max_sibling_tokens`, `max_prompt_tokens`, `deadline_ms`, `repo_name`). It never accepts `target`, `middle`, `full_source`, or test ground truth.
2. **Pre-index target exclusion**: `target_path` is canonicalized (POSIX separators, Unicode NFC, leading `./` and `/` stripped) and excluded before any parsing, symbol indexing, or feature extraction. Mutating `repo_files[target_path]` produces byte-identical siblings, rankings, scores, packed bytes, and token IDs.
3. **Anchor-0 cache immutability (`anchor_stable = true`, default)**: Scoring and rendering have zero dependence on `prefix` or `suffix`, keeping `NativeHybridFIMPrefixCache`'s pinned structural repository boundary immutable across keystrokes (`specs/orvlet-engine-wisp2-mtp.md`).
4. **Cursor-aware AST call-graph mode (`anchor_stable = false`)**: Parses visible `prefix` and `suffix` independently (never stitching across the cursor hole), ranks siblings via import hits, IDF-weighted callee matches with receiver disambiguation and generic-method stoplist filtering, path proximity, inbound imports, hub in-degree, and language match.
5. **GDN recency ordering**: Top `max_siblings` (default `3`) are reversed to **least-relevant first -> most-relevant last** so the highest-relevance sibling sits immediately before `target_path` for Gated DeltaNet recency.

## 3. Ten Allowlisted Tree-sitter Grammars and Deterministic AST Extraction

- **Allowlisted grammars (10)**: `python`, `javascript`, `typescript`, `tsx`, `go`, `rust`, `c`, `cpp`, `java`, `swift`. `.h` headers disambiguate `cpp` vs `c` via C++ header hints in the first 4,096 characters. Unsupported extensions return an explicit `unsupported_extension` status without failing the query.
- **Iterative cursor & error recovery**: All Tree-sitter walks use an iterative `TreeCursor` (zero recursion DoS), descend through `has_error` ancestors to recover intact sibling definitions while discarding definitions/calls intersecting `ERROR` or `MISSING` nodes, and emit half-open UTF-8 byte spans `[start_b, sig_end_b, end_b]`.
- **Two parity render modes**:
  - `signature_truncate`: shared signature-preserving truncation (`<=1,400` chars) isolating ranking quality.
  - `ast_callee_excerpts`: top import headers plus matched callee signatures in deterministic `(start_b, end_b, qualified_name)` order with top-level signature backfill.

## 4. Security, Sandboxing, and Fail-Closed DoS Bounds

- **Disk loading (`load_repo_files_safe`)**: Enforces canonical root containment, rejects intermediate and leaf symlinks, opens files strictly with `O_RDONLY | O_NOFOLLOW` + `fstat` bounds, and never opens the canonicalized `target_path`.
- **Path & content exclusions**: Rejects path traversal (`..`, `.`, empty segments), skipped build/VCS directories, secrets (`.env*`, `id_rsa*`, `id_ed25519*`, `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, `*.pem|key|p12|pfx|jks|keystore`), vendor/generated/lockfiles, binary/NUL bytes, files `> 256 KiB`, and minified lines `> 2,000` characters.
- **Bounded compute**: Per-file AST traversal caps at `50,000` visited nodes with deterministic regex fallback (`status = "regex_fallback"`). Exceeding `deadline_ms` fails closed with `status = "budget_exceeded"` and empty `siblings` / `ranked_paths_all` (no silent partial ranking).
- **Special-token sentinel neutralization**: Neutralizes all Qwen, Mellum, `<think>`, `<tool_call>`, and FIM structural sentinels plus NUL bytes, and enforces a post-assembly guard rejecting any non-structural token ID `>= dialect.first_special_id()` across the concatenated sibling headers and any emitted header token ID `>= dialect.vocab_size()`. DeepSeek full-width delimiters are also neutralized. Lowest-ranked siblings are dropped first until the emitted header, including structural IDs, fits. Siblings are dropped when remaining prompt budget `< 64` tokens (`max_prompt_tokens - hdr_len - 4 < 64`).
- **Dual tokenizer dialect support (`FimTokenizerDialect`)**:
  - `qwen3_wisp_2_0` (default; aliases `wisp_2_0`, `qwen3`, vocab `248,320`): `FIRST_SPECIAL_ID = 248,044`, `TOK_FIM_PREFIX = 248,060`, `TOK_FIM_MIDDLE = 248,061`, `TOK_FIM_SUFFIX = 248,062`, `TOK_REPO_NAME = 248,064`, `TOK_FILE_SEP = 248,065`.
  - `qwen25_coder` (Track B `Wisp-2.1-1.5B-Pro` / `Wisp-2.1-0.5B-Fast`; aliases `wisp_2_1`, `qwen2_5_coder`, vocab `151,936`): `FIRST_SPECIAL_ID = 151,643`, `TOK_FIM_PREFIX = 151,659`, `TOK_FIM_MIDDLE = 151,660`, `TOK_FIM_SUFFIX = 151,661`, `TOK_REPO_NAME = 151,663`, `TOK_FILE_SEP = 151,664`.

## 5. In-Process `OrvletEngine` Swift FFI Linkage

The editor may own one opaque in-process index for a workspace identity and active target.
On creation the editor may supply visible text before the cursor. Extract bounded import
hints once and weight matching outbound modules in Anchor-0 ranking. Keystrokes cannot
change the hint set. Create a fresh handle when its workspace, target or import anchor changes. Only canonical relative sibling paths enter an
update. An update replaces supplied files, removes named deletions, and excludes the active
target before parsing. Parse edited siblings once and rebuild derived graph edges from
retained facts. Queries send only visible cursor text and options. Readers see one complete
revision. The owning Swift object releases its handle after its last operation. The existing
one-shot ABI remains available.

- `packages/desktop/native/orvlet-engine/Sources/COrvletFIMRetriever/` exposes the C ABI header (`orvlet_fim_retrieve_json`, `orvlet_fim_string_free`) and statically links `liborvlet_fim_retriever.a` in `Package.swift` (overridable via `ORVLET_ENGINE_FIM_RETRIEVER_LIB`, prepared by `packages/desktop/scripts/prepare-orvlet-fim-retriever.mjs` during `build-orvlet-engine.mjs`).
- `Sources/OrvletEngine/NativeFIMRetriever.swift` provides the pure-CPU Swift wrapper (`NativeFIMTokenizerDialect`, `NativeFIMRetriever.retrieve`, `NativeFIMRetriever.neutralizeUserText`, `NativeFIMRetriever.assembleQwenFIMPrompt`, `NativeFIMRetriever.assembleQwenFIMTokenIDs`) with zero MLX/Metal imports and zero MCP hops:
  - Neutralizes NUL bytes and reserved control sentinels in raw cursor `prefix` and `suffix` before template assembly so untrusted editor/repo text cannot inject reserved IDs (`>= 151,643` for `qwen25_coder`, `>= 248,044` for `qwen3_wisp_2_0`).
  - Places the immutable Anchor-0 retrieved repo header (`packedRepoContext`, `0..<anchor0Offset`) immediately before the FIM body.
  - Uses native Qwen/Wisp-2.1 FIM layouts:
    - PSM: `[fimPrefixID] E(cleanPrefix) [fimSuffixID] E(cleanSuffix) [fimMiddleID]` (`<|fim_prefix|>{cleanPrefix}<|fim_suffix|>{cleanSuffix}<|fim_middle|>`)
    - Warm-cache SPM: `[fimPrefixID, fimSuffixID] E(cleanSuffix) [fimMiddleID] E(cleanPrefix)` (`<|fim_prefix|><|fim_suffix|>{cleanSuffix}<|fim_middle|>{cleanPrefix}`)
  - `assembleQwenFIMTokenIDs` validates that every encoded non-template payload ID lies strictly within `0..<dialect.firstSpecialID`, enforces the prompt token cap (dropping siblings if `< 64` payload tokens remain, then applying suffix-first 35% overflow capping), and returns `anchor0Offset` and `controlPositions`.

The desktop Local Host derives an opaque index owner for the workspace identity and target.
The authenticated native FIM route accepts a bounded snapshot of already admitted relative
sibling names and text. It reconciles removals and changes with the retained target-blind
index before ranking that snapshot. A rename removes the old key. Separate Local Hosts
and distinct workspace identities have separate owners. The Engine reads no files for
this operation. A bounded in-memory cache releases evicted handles. Remote editors retain
their existing local-filesystem refusal. Tier 2 receives no data from this route.

## 6. Verification Contract

- Pure-CPU Rust unit tests (`cargo test`) verify all 10 grammars (including TypeScript `interface`/`type`, Rust `pub struct`/`trait`/`fn`, Swift `struct`/`protocol`/`func`), target-blindness, Anchor-0 invariance, GDN ordering, security/symlink/secret exclusions, AST node fallback, `deadline_ms` fail-closed behavior, sentinel neutralization, both `qwen3_wisp_2_0` (`< 248,044`) and `qwen25_coder` / `wisp_2_1` (`< 151,643`, vocab `< 151,936`) post-assembly guards, packed-byte assembly, and C ABI entrypoints.
- Pure-CPU Swift unit tests (`NativeFIMRetrieverTests` in `OrvletEngineTests`) verify in-process `COrvletFIMRetriever` staticlib linkage, dialect selection, Anchor-0 invariance, and sentinel/budget fail-closed guards without initializing Metal or MLX.
- Cross-language CI parity tests (`tests/tier1-fim-rust-parity.test.mjs`) verify bit-exact packed-byte and token-ID parity against frozen golden fixtures (and live against `callgraph_retriever_v21.py` when present) plus `< 2 ms` warm lookup latency in release builds.

The council records source size as a packaging metric. CI enforces functional parity, isolation and timing. Record the line count separately for the ledger and publication decision.
