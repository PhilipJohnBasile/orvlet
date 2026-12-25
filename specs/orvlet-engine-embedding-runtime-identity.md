# Orvlet Engine embedding runtime identity (row 1540)

Every vector the Orvlet Engine returns carries one compatibility identity. It names what produced
the vector: the encoder's file contents, its preprocessing, and the exact built dependency
revisions. Stored vectors are compared only while that identity matches. A change is rejected with
a clear rebuild action, and the rebuild replaces only the stale vectors. Source files, collections
and unrelated data are kept.

## Owners

- **Native identity.** `KnowledgeEmbeddingIdentity` (provider, model content hash, language,
  revision, dimension, `systemVersion`, pooling strategy, normalization, pipeline) is built by the
  existing selections: `NativeEmbeddingSelection` for BERT/RoBERTa/MPNet (MLX and Core ML) and
  `NativeDecoderEmbeddingSelection` for Qwen3. The model hash covers `config.json`, `modules.json`,
  `1_Pooling/config.json`, `sentence_bert_config.json`, the tokenizer files and the weights, so a
  replaced checkpoint or a changed tokenizer, pooling or configuration changes it. Pooling,
  per-request input policy, checkpoint profile and native adapter revisions are part of `strategy`
  and `pipeline`.
- **Runtime revisions.** `NativeEmbeddingRuntime` (Swift) is the single source of the `systemVersion`.
  MLX vectors use
  `mlx-swift-<version>@<revision>/lm-<revision>/tokenizers-<version>@<revision>`. Core ML vectors use
  `CoreML/CoreML.framework/tokenizers-<version>@<revision>`. Before this row, the MLX sentence
  encoders reported mlx-swift-lm `604fae71…` while the package pinned `ee673d6a…`, and the Qwen3
  selection kept its own copy of the revisions. Both selections now use the shared constant.
- **Wire.** `/v1/embeddings` returns `orvlet.embedding_identity`, and the tensor ring's `tensor` frame
  returns `embeddingIdentity`. Both carry `KnowledgeEmbeddingIdentity.compatibilityKey`: `v1` and every
  field joined by `|`, with `%` and `|` percent-escaped. All vectors of one response share one
  identity; otherwise the request fails.
- **Host.** The knowledge embeddings choice keeps the last observed native identity per engine
  encoder in `<knowledge dir>/engine-embedding-identity-v1.json`. The engine provider's identity is
  `orvlet-engine|<model>|<native identity or "unverified">`. Knowledge collections, the code map and
  MemoryRecall all compare this identity. The behavior is specified in
  `knowledge-collections.md`, "Identity check".

## Build agreement and the patch-set rule

`packages/desktop/scripts/orvlet-engine-runtime-identity.mjs` checks the following, and the engine
build (`build-orvlet-engine.mjs`) runs it before compiling:

- `NativeEmbeddingRuntime.swift`, `Package.swift` (exact version or revision pin),
  `Package.resolved` and `third-party/orvlet-engine/sources.json` name the same mlx-swift,
  mlx-swift-lm and swift-transformers revisions.
- `embedding-runtime-identity.json` (next to `Package.swift`) records the current runtime string and
  `boundPatchSetSha256`, the SHA-256 over every declared local patch manifest.
- When the patch set differs from `boundPatchSetSha256`, the build fails unless one of these holds:
  - The change was reviewed as not affecting embedding numerics. `reviewedPatchSets` then holds
    `{ sha256: <new hash>, embeddingNumerics: "unchanged", reason }` with a non-empty reason.
  - The runtime identity was bumped. The constant changes, and `boundPatchSetSha256` is set to the new hash.

A patch therefore cannot silently change vectors, and a patch that leaves embedding numerics unchanged does
not force every user to re-index. The build writes the verified result as `RUNTIME-IDENTITY.json`
beside the packaged executable. It lists the runtime strings, the dependency revisions and the patch
set with its binding (`bound` or `reviewed-unchanged`). A disagreement, a corrupt manifest or a missing
patch manifest fails the build before anything is compiled.

### Reviewed patch sets

- None. The MLX Swift 0.32.3 / mlx-swift-lm 3.32.3 bump (2026-10-17,
  specs/orvlet-engine-mlx-nax-splitk-guard.md) changed MLX itself, so the runtime identity was
  bumped and `boundPatchSetSha256` rebound rather than reviewed as numerics-unchanged: first to
  `71382722…` (18 manifests) on the bump branch, then to `f2077a43…` (20 manifests) when that
  branch was integrated with the patches main had added meanwhile (Gemma 4 rows 586/1205 and the
  row 1591 forward-stage probes rebased to 3.32.3, plus the quantized-kernel parity patch of
  rows 1120/1280). Every existing knowledge collection re-embeds once on its next Reindex. The
  earlier reviewed sets (`4e19df01…`, `588fcce8…`, row 1540 receipts) belonged to the 0.31.6 runtime.
- `df96aecf…` (2026-10-18, reviewed as embedding-numerics unchanged): the patch-set changes since
  `f2077a43…` are the MTP/EAGLE-3 speculation patches (rows 504/603/1114/523: speculative iterator
  depth and shared-KV assertion, recurrent-cache speculative checkpoints, Qwen3/Qwen3.5 rewind and
  depth support, and opt-in EAGLE-3 feature capture that only runs when a caller sets the emit
  flag), the VLM/Qwen3.5 MTP variants, and the memory-mapped safetensors alignment change (row
  1116: unaligned tensors are copied from the same file bytes instead of failing the load; mapped
  and copied values are byte-identical, asserted against the buffered loader by the row 1116
  suite). The remaining diffs are manifest re-pins to the same 3.32.3 bases. None of these touch
  the BERT/RoBERTa/MPNet encoder path, the Qwen3 decoder-embedding forward (the added Qwen3
  overload delegates to the original call unless the emit flag is set), pooling, or normalization,
  so produced vectors are unchanged and stored vectors stay valid.
- `462f1d15…` (2026-10-20, reviewed as embedding-numerics unchanged): adds the row 504
  seeded-sequential MTP verify step to the `MTPSpeculativeTokenIterator.swift` upgrade chain and a
  `SpeculativeDecoding.swift` patch that lets a round record the target forwards it ran. Both are
  confined to MTP speculative decoding; no encoder, pooling or normalization code changes.
- `2d031e93…` (2026-10-20, reviewed as embedding-numerics unchanged): the row 1116
  `Load.swift` manifest gains the row 1550 load-each-file-once upgrade step. Each safetensors file
  is opened once; when the memory-mapped reader has already materialized it, the file's work items
  take their tensors from that load instead of reopening (and re-copying) the file. The buffered
  path still reopens per work item as before. The weights are the same reader's bytes either way
  (values asserted per tensor by `MLXLoadEachFileOnceRow1550Tests`), so encoder weights, pooling
  and normalization are unchanged.
- `42b2016e…` (2026-10-24, reviewed as embedding-numerics unchanged): two manifest upgrade steps
  since `2d031e93…`. The row 1116 `Load.swift` manifest gains the row 1547 skip-streamed-banks step:
  `loadWeights` drops tensors only when `OrvletSkippedWeights` has a predicate registered for that
  model directory, which the engine does only around a streaming-routed-experts load; with no
  predicate the loader returns the same tensors. The row 1194 Qwen3 manifest gains the dynamic
  draft-tree step (MLXLLM `Qwen3Attention`): per-token rotary positions apply only when the cache is
  an `OrvletTokenPositionedKVCache` view, which only the EAGLE-3 draft-tree verifier builds.
  MLXEmbedders does not depend on MLXLLM, and the BERT/MPNet/CLIP encoders and Core ML are not
  touched. MiniLM and CLIP text vectors are bitwise identical to the installed `2d031e93…` engine
  (row 1540 receipts, `patch-review-vectors-42b2016e.json`).
- `75fffb75…` (2026-10-24, reviewed as embedding-numerics unchanged): three new mlx-swift manifests
  carry upstream MLX fixes (row 1708, specs/orvlet-engine-mlx-upstream-fixes-row-1708.md). PR 3922
  changes the row clamp of the sorted-RHS affine NAX `gather_qmm` kernel, reached only by
  mixture-of-experts `gather_qmm` calls; PR 4453 changes when an array's descriptor is released on
  assignment, which affects memory lifetime, not values. The BERT/MPNet/CLIP encoders, pooling and
  normalization are untouched. MiniLM and CLIP text vectors are compared bitwise with the installed
  `42b2016e…` engine (`receipts/1708-mlx-upstream-fixes-20261024/patch-review-vectors-75fffb75.json`).
- `d5adaf07…` (2026-10-24, reviewed as embedding-numerics unchanged): the row 1116 `safetensors.cpp`
  manifest gains the parallel-copy step. A memory-mapped load reads its misaligned tensors with
  concurrent `pread` from the same private clone instead of copying them from the clone's mapping;
  aligned tensors, the buffered reader and the loaded bytes are unchanged (byte-for-byte against the
  buffered loader in `MLXMemoryMappedSafetensorsV153Row1116Tests`). MiniLM and CLIP text vectors are
  bitwise identical to the `42b2016e…` engine
  (`docs/parity-workstreams/receipts/engine-perf-20261024/load/patch-review-vectors-d5adaf07.json`).
- `aae7388b…` (2026-10-25, reviewed as embedding-numerics unchanged): the merge of the two reviewed
  sets `75fffb75…` (row 1708) and `d5adaf07…` (row 1116 parallel copy); the merge adds or changes no
  patch. MiniLM and CLIP text vectors of the merged engine are bitwise identical to the installed
  `42b2016e…` engine
  (`docs/parity-workstreams/receipts/engine-perf-20261024/merge/patch-review-vectors-aae7388b.json`).
- `eded2c87…` (2026-10-27, reviewed as embedding-numerics unchanged): the row 504
  `MTPSpeculativeTokenIterator.swift` manifest gains the row 2311 async-eval scheduling step. A
  batched MTP round starts evaluating its draft tokens and its commit's seeded candidate earlier;
  no graph, value or read order changes, and nothing outside MTP speculative decoding is touched.
- Not a reviewed set but a **rebind** (2026-10-29): the owner-approved MLX v0.32.4 / llama.cpp
  b11860 pin bump moved mlx-swift to revision `dbce77f5973f9ac9a4039b18e437e9b6c35f8873` (the
  upstream "mlx v0.32.4" commit; mlx-swift publishes no 0.32.4 tag, so `Package.swift` pins it by
  revision and SwiftPM records no version), changed `NativeEmbeddingRuntime.mlxSwiftVersion` to
  `0.32.4` (the MLX version that revision carries, verified against the checkout's
  `mlx/mlx/version.h`), set the runtime string to `mlx-swift-0.32.4@dbce77f5…`, and rebound
  `boundPatchSetSha256` to `e0d0796e…` (27 manifests). The patch set changed with it: the three
  row-1708 manifests were retired because MLX v0.32.4 carries both upstream fixes
  (specs/orvlet-engine-mlx-upstream-fixes-row-1708.md); a new mlx-swift manifest carries upstream
  #510 (`mlx-swift-module-update-recursion-row-510`) because #418 inside the pin range broke the
  open `update(parameters:)` recursion that Orvlet subclasses override; the four remaining MLX manifests were
  re-based to the new checkout with recomputed before/after hashes (the device.cpp hunk over
  upstream's `end_encoding(bool wait_in_flight)` rename and the renamed Metal warm-archive cache
  directory `mlx-swift-0.32.4/…`; the row-1116 memory-mapped loader ported to MLX v0.32.4's
  move-only `allocator::Data`, same bytes and fallbacks); and one new mlx-swift-lm manifest
  (`mlx-swift-lm-compiled-trace-sendable`) drops the trace's stored `@Sendable` annotation to match
  the new stateful `compile`, mirroring upstream mlx-swift-lm `3d066d3`. Every stored vector
  re-embeds once on its next Reindex, as after the 0.32.3 bump.
- `51af6829…` (2026-11-02, reviewed as embedding-numerics unchanged): the row 2978 patches add
  an `OrvletMTPQwenTargetSource` protocol in MLXLMCommon and resolve the MTP draft heads' target
  embedding and output head through it instead of a concrete Qwen35 cast (MLXVLM and MLXLLM
  Qwen35MTP), so a prompt-boundary wrapper can serve as the MTP iterator's main model. The
  resolved modules are the same objects the casts reached; confined to MTP speculative decoding.
- `55404b42…` (2026-11-09, reviewed as embedding-numerics unchanged): rows 2166/2225 add two
  manifests. The `GatedDelta.swift` chain routes a speculative verify (prefix states, a block
  marked sequential, a tree of slots) through the decode step's own one-step arithmetic; a plain
  forward with no task-local bound and no prefix-state request takes the same dispatch as before.
  The `Qwen35.swift` chain adds a tree forward that runs only while
  `OrvletGatedDeltaKernel.treeParents` is bound, and per-token rotary positions that apply only to
  a cache view carrying them. No embedding model has a Gated DeltaNet layer or binds either
  task-local.
- `41acff84…` (2026-11-14, reviewed as embedding-numerics unchanged): combines `939ab4ec…`
  (row 2465 LFM2 MoE single-row decode exactness) with the row 2311 MTP plain-schedule prefill
  patches (`MTPSpeculativeTokenIterator.swift`, `Libraries/MLXLLM/Models/Qwen35.swift`, and
  `Libraries/MLXVLM/Models/Qwen35.swift`), which forward MTP prompts on plain decoding's chunk
  schedule and emit hidden rows per prefill window. Confined to LFM2 MoE decode and Qwen3.5 MTP
  speculative decoding; no embedding encoder, pooling or normalization numerics change.
- `6b7ba313…` (2026-11-17, reviewed as embedding-numerics unchanged): independent source review
  `f15fdd82-b702-40c4-89e0-87e01c7e2900` compared all 44 manifests against reviewed `41acff84…`.
  Only two Qwen35 manifest chains change, adding residual capture and prepared GDN projection-source
  inspection in `Libraries/MLXLLM/Models/Qwen35.swift`. Capture is opt-in and returns real compiled
  outputs; it does not globally disable compilation. Admitted decoder embeddings require `qwen3`
  and use EmbedderModelFactory, not this Qwen35 implementation. BERT/RoBERTa/MPNet/CLIP, pooling,
  normalization and embedding selection are unchanged. This is a recorded source-review finding,
  not newly executed embedding-vector parity or a prompt-cache compatibility declaration.
- `a8865c59…` (2026-11-22, reviewed as embedding-numerics unchanged): relative to `a2dca46f…`,
  only `mlx-swift` manifests change for Apple M5 Max silicon unlocks (`specs/m5-neural-accelerators.md`)
  and the row-1116 safetensors destination-alignment manifest fix: PR #4048 (`device.h`, `device.cpp`,
  `eval.cpp`, buffer lifetime/scheduling only, bitwise identical outputs), `D=512` causal NAX
  `min_query_blocks` admission threshold (`scaled_dot_product_attention.cpp`, `1024 -> 256` for causal
  `head_dim == 512, qL >= 1024`; no admitted embedding encoder uses `head_dim == 512`), PR #3922
  (`quantized_nax.cpp`, `quantized.cpp`, MoE `gather_qmm_rhs` only), PR #3932 (`compile.cpp`, orphan
  sibling detach lifetime fix only), and PR #3955 (`random.cpp`, `randint` integer-domain sampling;
  deterministic embeddings never call `randint`). No BERT/RoBERTa/MPNet/CLIP/Qwen3 embedding encoder,
  pooling, or normalization numerics change.
- The next patch-set change again fails the build until it is rebound or reviewed.

### Persisted caches

Prompt caches have their own runtime binding. A review entry here covers embedding vectors only.
Persisted MLX key/value caches record the dependency revisions plus the engine build's linker
UUID, so every rebuild invalidates them (specs/orvlet-engine-cache-and-reasoning.md, "Runtime
identity of persisted caches").

## Behavior

- **Changed identity.** A changed tokenizer, pooling, configuration, native adapter or runtime revision changes
  the identity. So does a replaced checkpoint at the same model name. The first engine answer with
  the new identity records it and fails the request with the Reindex message. Search falls back to
  keywords, and the collection reports zero embedded chunks. Reindex probes the identity and then
  re-embeds only that collection's stale chunks.
- **Mid-run change.** The run fails. No vector is stored under an identity other than the one
  that produced it.
- **Restart.** The observation file keeps the bound identity, so stored vectors stay usable without
  starting the engine. A missing, unreadable or invalid file means `unverified`, and the next index
  run rewrites it. An engine answer without an identity is refused, and nothing is stored.
- **Scope.** Rebuilds are per collection. A same-path collection under another workspace identity
  keeps its index until its own run. A remote runtime with the same path sees no local collection and
  never reaches this Host's engine. A remote Host has its own knowledge directory and no engine
  observation.

## Limits

- Existing engine vectors were labelled `orvlet-engine|<model>` and are now stale. Each collection
  re-embeds them once on its next Reindex. Documents and keyword search are unaffected.
- Whether a patch changes embedding numerics is a human review claim, recorded with its reason. The
  checker enforces only that a claim or a rebind exists.
- The local llama.cpp revision is not part of the identity. GGUF encoders are not admitted for
  knowledge embeddings by this selection.
