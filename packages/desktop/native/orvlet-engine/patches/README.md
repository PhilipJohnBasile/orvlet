# Pinned MLX Swift LM prepared-logits correction

`mlx-swift-lm-prepared-logits.patch` modifies Apple's `Evaluate.swift` at the exact
revision in its adjacent JSON manifest. Its upstream copyright and MIT license
remain intact; the engine's existing third-party notices continue to ship.

Revision 2 carries raw prepared rows into the first speculation round, preserving
the draft-first sampler draw sequence, verification shapes and first-token
emission. It retains upstream cache-plan/finalizer ownership. The adjacent
`mlx-swift-lm-prepared-logits-v1-to-v2.patch` is an exact-hash upgrade for an
already prepared repository-local revision 1 checkout. The public
`orvletPreparedLogitsRevision` marker prevents Orvlet's replay path from compiling
against an unpatched package. If direct `swift build` or `swift test` reports that
missing member, or an older patched direct build fails the revision guard, use
the supported wrapper from the repository root:

```sh
node packages/desktop/scripts/run-orvlet-engine-swift.mjs test -c release --filter SamplingSpeculativeReplayTests
```

The wrapper resolves pinned dependencies and verifies before/after SHA-256 values
before modifying only `.build/checkouts/mlx-swift-lm` in this package. It refuses
unknown contents and symlinks. The desktop resource build uses the same helper.
No global package cache, user installation or model file is modified. Review and
regenerate the patch deliberately when changing the dependency pin; never apply
it fuzzily or bypass its hash checks.

## In-memory prompt cache serialization (row 1218)

`mlx-swift-lm-prompt-cache-data-row-1218.patch` changes Apple's `KVCache.swift`
at the revision in its adjacent JSON manifest. It moves the existing flatten and
unflatten steps of `savePromptCache(url:)` and `loadPromptCacheSnapshot(url:)`
into private helpers, unchanged, and adds `savePromptCacheData(...)` and
`loadPromptCacheSnapshot(data:)`, which use MLX Swift's own `saveToData` and
`loadArraysAndMetadata(data:)`. The file layout is the same either way. The
engine's sealed cold-tier snapshots (specs/orvlet-engine-cache-and-reasoning.md,
"Encrypted cold snapshots") serialize and parse in memory with them, so no
plaintext snapshot byte is written to disk. The public
`orvletPromptCacheDataRevision` marker makes an unpatched checkout fail to
compile. The upstream copyright and MIT license stay intact.

## Projected image-feature store hook (row 1041)

The eight `mlx-swift-lm-vlm-feature-cache-*-v153-row-1041.patch` files change Apple's MLXVLM
model files at the revision in their adjacent JSON manifests. The Idefics3 patch declares the
`VLMImageFeatureStore` / `VLMImageFeatureStoreAttaching` contract and the
`orvletImageFeatureCacheRevision` marker. That patch and the Qwen2-VL, Qwen2.5-VL, Qwen3-VL,
Qwen3-VL-MoE, Qwen3.5, Gemma 3 and Gemma 4 patches route each vision encoder (plus projector,
where the model has one) through an attached store. With no store attached, every model computes
exactly as before. The engine owns the store (`NativeVLMFeatureCache`,
specs/orvlet-engine-vlm-feature-cache-v153-row-1041.md). The upstream copyright and MIT license
stay intact.

## Task-scoped weight loading hook (row 1207)

`mlx-swift-lm-isq-weight-loading-row-1207.patch` changes Apple's `LLMModelFactory.swift`
at the revision in its adjacent JSON manifest. `_load` keeps building the model, configuration,
tokenizer and processor itself. Only when the task-local `LLMModelFactory.orvletWeightLoading` is bound
does it hand the constructed model and its own selected safetensors files to that loader instead of
`loadWeights`. Orvlet binds it only for load-time weight quantization
(specs/orvlet-engine-in-situ-quantization-row-1207.md), which reads and quantizes one layer at a time.
Every other load is unchanged. Orvlet's use of the hook (and the `orvletWeightLoadingRevision` marker) makes an unpatched
checkout fail to compile. The upstream copyright and MIT license stay intact.

## One safetensors load per file (row 1550 load fix)

`mlx-swift-lm-load-each-file-once-row-1550.patch` changes Apple's `Load.swift` after the row 1116
GPU-stream patch. The `mlx-swift-lm-gpu-weight-stream-v153-row-1116.json` manifest carries both as
an exact-hash upgrade chain (pristine → row 1116 → row 1550, and row 1116 → row 1550). The
concurrent weight loader opens each file once. When that load is already materialized (the
memory-mapped reader), the file's work items take their tensors from it instead of each opening the
file again; a lazy buffered load is still reopened per work item, because MLX binds its arrays to the
opening thread's stream. With Orvlet's memory-mapped reader,
which materializes a file when it opens it, the old order cloned, read and copied a misaligned file
once per work item (specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md, "One load per
file"). The patch also adds `orvletLoadWeightArrays(urls:)` for tests and the
`orvletSingleLoadPerFileRevision` marker, which makes an unpatched checkout fail to compile. The
upstream copyright and MIT license stay intact.

## Streamed banks skipped at load (row 1547)

`mlx-swift-lm-skip-streamed-banks-row-1547.patch` changes `Load.swift` after the row 1550 patch;
the same manifest extends its upgrade chains (pristine → 1116 → 1550 → 1547, 1116 → 1550 → 1547,
1550 → 1547). It adds `OrvletSkippedWeights`, a lock-protected registry of per-directory tensor
predicates. `loadWeights` looks up its model directory; when a predicate is registered, the
concurrent loader drops matching tensors as each file is opened (so their mapped buffers are
released with that file's load) and puts a copy-free `broadcast` zero of the same shape and type in
their place, so the strict shape check still passes. The engine registers a predicate only for a
`streaming-routed-experts` load, whose routed banks the expert store serves
(specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md). Every other load is unchanged. The
`orvletSkippedWeightsRevision` marker makes an unpatched checkout fail to compile. The upstream
copyright and MIT license stay intact.

## Measured forward-stage probe (row 1591)

`mlx-swift-lm-forward-stage-probe-qwen3-row-1591.patch` changes Apple's `Qwen3.swift` after the row
1194 layer-device patch; the Qwen3 manifest carries both as an exact-hash upgrade chain (pristine →
row 1194 → row 1591, and row 1194 → row 1591). It declares `OrvletForwardStageProbe` and marks the
Qwen3 forward's stages (embedding, normalization and residual adds, attention, MLP, output head).
`mlx-swift-lm-forward-stage-probe-olmoe-row-1591.patch` marks OLMoE's stages, including the router
and the routed experts. A mark only evaluates and reads the clock while the engine has armed a probe
for that exact model object; disarmed, a forward costs one lock read and builds the same graph as
before (specs/orvlet-engine-request-flow-row-1591.md). The `OrvletForwardStageProbe.revision` marker
makes an unpatched checkout fail to compile. The upstream copyright and MIT license stay intact.

## Native MTP depth 1–3 on Qwen3.5 hybrid targets (row 504)

These changes keep the upstream copyright and MIT license. Already-patched files gain one more
upgrade step in their existing manifests:

- `KVCache.swift`: `mlx-swift-lm-mtp-checkpoints-kvcache-row-504.patch`, the last step of the row-1218
  manifest. `MambaCache` keeps one recurrent checkpoint per verified-prefix length of a speculative
  pass, and `rewindSpeculativePromptCache` rewinds any checkpointed count. The single-checkpoint
  API keeps its one-token meaning.
- `MLXVLM/Models/Qwen35.swift`: `mlx-swift-lm-mtp-rewind-vlm-qwen35-row-504.patch`, the last step
  of the row-1041 Qwen3.5 manifest. It adds per-candidate GatedDeltaNet checkpoints and a
  three-token native rewind. It also reorients an MLX-labelled vision patch embedding that is still
  channel-first (row 1114).

New manifests:

- `mlx-swift-lm-qwen35-hybrid-rewind-row-504` (`MLXLLM/Models/Qwen35.swift`): GatedDeltaNet layers
  checkpoint after each of the first `n` verify tokens, and the target advertises a three-token rewind.
- `mlx-swift-lm-mtp-iterator-depth-row-504` (`MTPSpeculativeTokenIterator.swift`): one checkpoint
  per proposed candidate.
- `mlx-swift-lm-qwen35-mtp-depth-row-504` and `mlx-swift-lm-vlm-qwen35-mtp-depth-row-504`
  (`Qwen35MTP.swift`, text and VLM): the heads chain up to three greedy candidates. They re-run
  their private cache over verified tokens and admit sampled requests.

Behaviour and evidence: specs/orvlet-engine-mtp-speculation.md ("Depth").

## Async evaluation overlap in MTP rounds (rows 2310/2311)

The row-504 iterator manifest gains one more upgrade step,
`mlx-swift-lm-mtp-iterator-async-eval-row-2311.patch`
(`MTPSpeculativeTokenIterator.swift`): a batched round calls `asyncEval` on its draft
tokens as soon as they are drafted, so the GPU runs the draft (and the previous round's
commit) while the CPU builds the verify graph, and on the commit's seeded first candidate
at the end of the round, so it evaluates while the caller drains the round's pending
tokens. Scheduling only: every value, sampler draw and processor notification is read in
the same order as before. The `orvletMTPAsyncEvalRevision` marker makes an unpatched
checkout fail to compile. The upstream copyright and MIT license stay intact. Measurements:
specs/orvlet-engine-mtp-speculation.md ("Round scheduling and measured overhead") and
docs/parity-workstreams/receipts/qwen38-mtp-20261027/.

## EAGLE-3 target features on Qwen3 (row 603)

The Qwen3 layer-devices manifest (`mlx-swift-lm-layer-devices-qwen3-row-1194.json`) adds
`mlx-swift-lm-eagle3-features-qwen3-row-603.patch` after the row-1591 forward-stage probe step. It
adds `Qwen3Model.orvletAuxiliaryHiddenLayers`. When those layers are set and a call opts in through
`mtpEmitFlagKey`, the forward pass also emits the residual streams entering those decoder layers
under `mtpLastHiddenStatesKey`. Every other call, including probe-measured ones, is unchanged. See
specs/orvlet-engine-eagle3-speculation-row-603.md.

The row-504 iterator manifest gains one more upgrade step,
`mlx-swift-lm-mtp-iterator-sharedkv-row-603.patch` (`MTPSpeculativeTokenIterator.swift`): the
stale-shared-K/V assertion returns true when the round carries no shared K/V snapshot, which is
the case for a private-cache drafter such as the EAGLE-3 head. Drafters that require shared target
K/V keep the existing fail-closed passthrough when their snapshot is missing.

## Per-token rotary positions on Qwen3 (dynamic draft trees)

The same Qwen3 manifest then applies `mlx-swift-lm-tree-positions-qwen3-draft-trees.patch`. It adds
the `OrvletTokenPositionedKVCache` protocol and the `OrvletTokenPositions.revision` marker. When a
layer's cache is such a view with a non-nil position list, the attention rotates each token of the
forward at its own position, by moving the tokens onto the batch axis for the pinned RoPE layer's
per-row offset form; the view also supplies the tree attention mask. One forward can then verify a
tree of EAGLE-3 candidates whose siblings share a position. Every other call is unchanged. See
specs/orvlet-engine-dynamic-draft-trees.md. The upstream copyright and MIT license stay intact.

## Upstream MLX fixes carried in the pin (row 1708)

**Retired 2026-10-29 with the owner-approved MLX v0.32.4 bump:** MLX `v0.32.4` (`36969c09`) contains
both fixes (`d73eb752`, PR 3922, and `ae9df567`, PR 4453 are ancestors of the tag), so the three
patch files and manifests below were removed from `sources.json` and `patches/` — the spec
(`specs/orvlet-engine-mlx-upstream-fixes-row-1708.md`) required dropping them when a pin contains the
fixes, and `MLXUpstreamFixesRow1708Tests` still gates the behaviour on the new pin. What follows is
the history of the retired patches.

- `mlx-swift-gather-qmm-nax-rows-above-32k-row-1708.patch` (ml-explore/mlx PR 3922, merge
  `d73eb752`): in `affine_gather_qmm_rhs_nax`, the remaining row count stays `int` through the clamp
  to the tile height, so a sorted MoE `gather_qmm` with more than 32,768 rows no longer leaves rows
  unwritten. MLX Swift compiles its NAX kernels at run time from `Source/Cmlx/mlx-generated/quantized_nax.cpp`,
  so the patch targets that generated copy of `quantized_nax.h`.
- `mlx-swift-array-sibling-release-cpp-row-1708.patch` and `mlx-swift-array-sibling-release-h-row-1708.patch`
  (ml-explore/mlx PR 4453, merge `ae9df567`): copy and move assignment, `overwrite_descriptor` and
  the destructor release the old descriptor through `array::release`, which breaks a multi-output
  primitive's sibling cycle. MLX Swift reaches assignment through `mlx_array_set`
  (`MLXArray._updateInternal`, in-place updates), where the outputs of `split`-like primitives leaked.
  Only the source hunks are carried; the upstream C++ tests are not built by MLX Swift.

Evidence and the negative controls: specs/orvlet-engine-mlx-upstream-fixes-row-1708.md.

## Parallel copy of misaligned mapped tensors (row 1116 load time)

`mlx-swift-memory-mapped-loading-parallel-copy-row-1116.patch` changes the row 1116 memory-mapped
reader in Apple's `safetensors.cpp` at the revision in `mlx-swift-memory-mapped-loading.json`, whose
upgrade chain applies it after the mapped-loading and alignment steps (pristine, alignment-only and
already-aligned checkouts all reach the same final hash). A misaligned tensor was copied with
`memcpy` from the fresh clone's mapping, which faulted the clone's pages in one at a time on one
thread (about 2 GB/s). The clone descriptor now stays open until the header walk ends, and every
misaligned tensor is read with concurrent `pread` in 16 MiB chunks (`F_NOCACHE`) straight into its own
aligned allocation. A failed read releases the partial result and the file takes the buffered reader.
The bytes are the snapshot's bytes either way
(specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md). The upstream copyright and MIT license
stay intact.

## Compiled traces on MLX v0.32.4 (2026-10-29 pin bump)

`mlx-swift-lm-compiled-trace-sendable.patch` changes Apple's `CompiledTrace.swift` at the revision
in its adjacent JSON manifest. MLX v0.32.4's stateful `compile(inputs:outputs:)` takes and returns
a plain closure (mlx-swift 0.32.3 returned `@Sendable`), so the trace's stored compiled function
and `compiled()` drop their `@Sendable` annotation. This mirrors upstream mlx-swift-lm commit
`3d066d3` ("mlx-swift 0.33.0"), which makes the same two-line change: `CompiledFunction` stays
internally synchronized (`@unchecked Sendable`), and the traced body, its declared
`@Sendable` `Body`/`StateProvider` types, the trace lock, the weight-snapshot behavior and the
single-owner precondition are unchanged. The upstream copyright and MIT license stay intact.

## Module update recursion (MLX v0.32.4 pin fallout, row JANGTQ loaders)

`mlx-swift-module-update-recursion-row-510.patch` changes Apple's `Source/MLXNN/Module.swift` at the
revision in its adjacent JSON manifest. It is the verbatim upstream fix **mlx-swift 392aa34,
"fix compatibility issue in update(parameters:) (#510)"** (MIT, Copyright © Apple Inc.): #418,
which sits inside the 2026-10-29 pin range, changed the `update(parameters:)` recursion so it ran
on an internal method and subclass overrides no longer received the walk; Orvlet modules that
override `update` (the JANGTQ runtime module, `NativeJANGTQ.swift`) then failed with
`unhandledKeys` for their own parameter keys. The patch restores the open recursion so overrides
run again; values, shapes, verify modes and every other behaviour are unchanged.

## MLX core fused gated-delta route (row 2448)

`mlx-swift-lm-fast-gated-delta-row-2448.patch` changes Apple's `GatedDelta.swift` on top of the
row 2311 snapshot patch. `hasFastGatedDelta` mirrors mlx core's `use_fallback` admission (no mask,
key and value head dim 128, and a supported `(Hk, Hv)` pair); admitted inputs call
`MLXFast.gatedDeltaUpdate` with `q`/`k` in float32 so mlx core's cast of `g` and `beta` cannot round
a decay just below 1 to 1. Masked steps, a `snapshots` request (mlx core emits no prefix states) and
every other shape keep the Orvlet kernel unchanged. A task-local `OrvletGatedDeltaKernel.useOrvletKernel`
override and `ORVLET_GDN_ORVLET_KERNEL=1` run the Orvlet route for an A/B measurement, and the
`orvletFastGatedDeltaRevision` marker makes an unpatched checkout fail to compile. The upstream
copyright and MIT license stay intact.

## Fused single-token MoE routing for LFM2 (row 2465)

`mlx-swift-lm-lfm2-moe-fusion-row-2465.patch` changes Apple's `LFM2MoE.swift` at the revision in its
adjacent JSON manifest. `Lfm2MoeSparseMoeBlock` calls a public `OrvletLFM2MoEFusion` path only for a
single decode row (`B * L == 1`), 32–256 experts and top-k 1–8: one Metal thread computes the
sigmoid routing weights, selection (including `expert_bias`), top-k, normalization and scaling, and
a second kernel writes the weighted sum of the selected experts' outputs. The expert projections
still run through `SwitchGLU`, so the selected experts and their arithmetic are unchanged.
`ORVLET_LFM2_MOE_FUSION=0` (or the task-local `OrvletLFM2MoEFusion.disabled`) keeps the stock
`route` → `switchMLP` → `weightedExpertSum` path. Upstream copyright and MIT licence stay intact.

## Phi family: LongRoPE short factors and Phi-3.5-MoE routing (row 2913)

`mlx-swift-lm-su-scaled-rope-short-factor-row-2913.patch` changes `Libraries/MLXLMCommon/SuScaledRoPE.swift`. Hugging Face
rotates a sequence within `original_max_position_embeddings` with the checkpoint's `short_factor` table and a longer one with
`long_factor`; the pinned file built only the long table. The patch adds the short table and the same choice, plus
`SuScaledRoPE.orvletRequestSequence`, which the engine sets to the request's prompt length for the whole generation
(`NativeLongRoPEMode`) so every chunk of a chunked prefill uses the same table. The marker
`orvletShortFactorRevision` makes an unpatched checkout fail to compile.

`mlx-swift-lm-phimoe-sparsemixer-row-2913.patch` changes `Libraries/MLXLLM/Models/PhiMoE.swift`: Phi-3.5-MoE routes with
Hugging Face's inference `sparsemixer` (also mlx-lm's) instead of a plain top-k softmax, and reads `router_jitter_noise`.
`orvletPhiMoESparsemixerRevision` is the marker. Evidence: specs/model-family-phi-row2913.md and
docs/parity-workstreams/receipts/n5-20261031/2913/. The upstream copyright and MIT license stay intact.

## Exact speculative gated-delta recurrence and tree slots (rows 2166 and 2225)

`mlx-swift-lm-gdn-exact-speculation-row-2166.patch` extends the `GatedDelta.swift` chain. Since row 2448
the one-token decode step of the shipped Qwen3.5-class head layouts runs mlx core's fused primitive,
while a verify pass that asks for prefix states ran the compensated-sum Orvlet kernel and a verify
block past eight steps ran core's chunked kernel; both round differently from the decode step. The
patch adds a core-order variant of the Orvlet kernel (the statements of core's `gated_delta_seq`,
with prefix-state writes and an optional parent index per step) and routes prefix-state requests,
blocks marked `OrvletGatedDeltaKernel.sequentialSteps` and `treeParents` forwards through it on the
fused layouts. `GatedDeltaCoreOrderCheck` compares the variant with the primitive bit for bit once
per head layout; on a mismatch the recurrence is split into calls of the primitive itself. A plain
forward is unchanged. `orvletExactSpeculativeGatedDeltaRevision` makes an unpatched checkout fail.

`mlx-swift-lm-qwen35-tree-gdn-row-2225.patch` extends the `MLXLLM/Models/Qwen35.swift` chain: while
`OrvletGatedDeltaKernel.treeParents` is bound for a forward of that many slots, a Gated DeltaNet
layer runs every slot from its parent slot's conv window and recurrent state and records one state
per slot instead of advancing its cache; `Qwen35Attention` rotates each token at the position an
`OrvletTokenPositionedKVCache` view gives it. Unbound, both are unchanged. The engine side is
`NativeDraftTreeTarget.verify(model:cache: HybridCaches, ...)`
(specs/orvlet-engine-hybrid-row-exact-verify-row-2225.md). The upstream copyright and MIT license
stay intact.

## MTP prompt forwards on plain decoding's schedule (row 2311)

Three patches make a native MTP turn start from the cache plain decoding would hold
(specs/orvlet-engine-mtp-speculation.md, "Plain-schedule prompt forwards"):

- `mlx-swift-lm-mtp-plain-schedule-prefill-row-2311.patch` (`MTPSpeculativeTokenIterator.swift`):
  the iterator forced one unchunked prompt forward whenever the head needed a hidden row per prompt
  token. A target that declares `OrvletMTPPromptHiddenOnAnySchedule` now keeps the request's own
  prefill parameters. The `orvletMTPPlainSchedulePrefillRevision` marker makes an unpatched checkout
  fail to compile.
- `mlx-swift-lm-vlm-qwen35-mtp-chunked-prefill-row-2311.patch` (`MLXVLM/Models/Qwen35.swift`): with
  the MTP emit flag set, the windowed prefill runs the same windows as without it and returns the
  hidden rows of every window. Without the flag nothing changes.
- `mlx-swift-lm-qwen35-mtp-plain-forward-row-2311.patch` (`MLXLLM/Models/Qwen35.swift`): an emitting
  forward that takes no recurrent checkpoint calls the same function as a non-emitting forward (the
  compiled decode step for one token) and returns its normalized hidden rows. A forward that takes
  checkpoints (`0 < n < rows`) is unchanged.

Each is the last step of its file's exact-hash upgrade chain. The upstream copyright and MIT
license stay intact.

## Apple M5 Max silicon unlocks on MLX v0.32.4 (specs/m5-neural-accelerators.md)

Five exact, SHA-256-verified patch chains carry performance and correctness fixes over pinned
MLX v0.32.4 (`mlx-swift @ dbce77f5973f`), plus an alignment fix for the existing row-1116
safetensors coalesced-copy manifest (`mlx-swift-memory-mapped-loading-dest-align-row-1116.patch`):

- **Per-op Metal completion-handler elimination (PR #4048)**:
  `mlx-swift-device-h-hold-buffer-pr4048.patch` and `mlx-swift-device-cpp-hold-buffer-pr4048.patch`
  extend the row-1208 `device.h`/`device.cpp` upgrade chains, paired with
  `mlx-swift-eval-no-per-op-handler-pr4048.patch` (`mlx/backend/metal/eval.cpp`). Retained
  non-donated `array::Data` buffers are deduplicated on `CommandEncoder` and released once on
  `CommandEncoder::commit` completion instead of allocating an `unordered_set` and registering a
  Metal completion block per op. Output values are bitwise identical.
- **`D=512` causal NAX attention admission threshold (`mlx-swift-sdpa-d512-nax-threshold.patch`)**:
  In `mlx/backend/metal/scaled_dot_product_attention.cpp`, lowers `min_query_blocks` for `D=512`
  causal NAX `attention_nax_dsplit` from `1024` to `256` (`MLX_SDPA_D512_MIN_QBLOCKS`, default `256`).
  On Apple M5 Max, 16-head `D=512` prefill (Gemma 4 global attention) at `qL=1024..2000` previously
  fell back to unfused `matmul + softmax + matmul` (1.8x–2.2x slower and up to 244 MiB extra score
  memory per layer). (PR #3842's ragged copy-padding was also A/B tested and rejected because MLX
  v0.32.4 already eliminated the unaligned spill cliff inside `attention_nax_dsplit`, making copy
  padding 1.40x slower at `qL=2060`.)
- **Sorted `gather_qmm_rhs_nax` boundary and overflow fixes (PR #3922)**:
  `mlx-swift-gather-qmm-nax-boundaries-pr3922.patch` (`Source/Cmlx/mlx-generated/quantized_nax.cpp`)
  keeps `sgp_sn` in `int` before clamping to `SN` (preventing signed-16-bit wrap for unaligned
  `N > 32,767`) and guards both `QuantizedBlockLoader::load_safe` specializations against packed
  column overreads (`bj * pack_factor >= src_tile_dim.x`).
  `mlx-swift-quantized-cpp-gather-fp-tail-pr3922.patch` extends the row-1120/1280 `quantized.cpp`
  chain so group-size-32 non-affine FP modes (`mxfp4`/`mxfp8`) with unaligned `N` or `K` tails
  fall back to the bounded non-NAX `gather_qmm_rhs` kernel.
- **Compiled multi-output trace orphan leak fix (PR #3932)**:
  `mlx-swift-compile-detach-orphans-pr3932.patch` (`mlx/compile.cpp`) detaches replaced multi-output
  sibling nodes in `compile_dfs` before moving `new_tape` into `tape`, breaking the
  `ArrayDesc::siblings` cycle that otherwise permanently leaked captured constants across re-traces.
- **Exact integer-domain `randint` sampling (PR #3955)**:
  `mlx-swift-randint-integer-domain-pr3955.patch` (`mlx/random.cpp`) samples `randint` directly
  from 64-bit unsigned integer bits with sign-aware exact interval arithmetic instead of routing
  through `float32` `uniform()`, eliminating precision loss and missing integers above `2^24`.

Upstream MIT copyrights and licenses stay intact. Verified by `M5MaxSiliconUnlocksTests`.

The D=512 NAX manifest also applies `mlx-swift-steel-attention-d192-dispatch.patch`
to its previously verified output. The matching upstream and generated Metal table
patches select two column SIMD groups for float32 D=192 with either mask type.
The kernel then allocates 4 bytes for Q and 15,360 bytes for KV.
