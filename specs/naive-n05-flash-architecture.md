# Naive-N0.5-Flash architecture adapter (naive_n05_flash)

Status: implemented in `packages/desktop/native/orvlet-engine` (model graph, JANGH2
reader, decode kernels). Real-artifact acceptance for
`OsaurusAI/Naive-N0.5-Flash-JANGH2` revision `6e56b97538fcfb2f4cb11c1072028e0ba05d5a7e`
is specified here but not claimed by this change; see "Verification status".

## Scope

The native MLX runtime loads and runs `model_type: naive_n05_flash`
(`NaiveN05FlashForCausalLM`) checkpoints: the 309B-parameter MoE (15.5B active,
256 routed experts, top-8) with hybrid sparse/sliding attention over a 1M-token
context. Family admission is registry-based like every other architecture
(`qwen-text-architecture-compatibility.md`): one registration before readiness
and load, no type rewriting, no second loader.

Reference semantics come from the NaiveAI/Naive-N0.5-Flash vendor revision
`0235b3b` as ported by Osaurus `osaurus-ai/vmlx-swift` (MIT,
revision `a428d30f64cf38ac9ee19a65c5c7cace8752b053`); attribution in
`THIRD-PARTY-NOTICES.md`. Renaming another family's `model_type` to
`naive_n05_flash` produces incorrect output and is refused by contract
validation before allocation.

## Architecture contract

`NativeNaiveN05Contract` decodes the checkpoint's `config.json` and refuses any
variant outside the reviewed subset before a neural layer is constructed:

- `attention_projection_layout: split`, `scoring_func: sigmoid`,
  `topk_method: noaux_tc`, `hidden_act: silu`, `enable_dsa: true`,
  `index_n_kv_heads: 1`, `n_group/topk_group: 1`, `tie_word_embeddings: false`.
- Shared experts, non-eager attention implementations and native MTP are not
  implemented and are refused explicitly.
- Two attention geometries: full-history layers (head 192, value 128, partial
  rotary 0.334, rope 1e7) and sliding-window layers (`swa_*`, rope 1e4) with an
  attention-sink bias. `hybrid_layer_pattern` selects them per layer
  (`0` full+sparse, `1` sliding); `moe_layer_freq` selects routed layers.
- Sparse layers carry a DSA indexer (16 heads, dim 128, top-2048, fp8-e4m3
  activation rounding) whose scores mask attention keys.
- The router is sigmoid with `e_score_correction_bias`, optional route
  normalization, and `routed_scaling_factor or 1.0`.

`KVCacheGeometry` prices this layout from `hybrid_layer_pattern` and
`swa_num_key_value_heads` (`ModelFit.swift`); windowed layers are billed at
their own KV head count and only for their window.

## JANGH2 codebook banks

Routed expert projections are the only custom tensors:
`model.layers.N.mlp.switch_mlp.{gate,up,down}_proj.tq2_packed` (U32) and
`.tq2_scales` (F16). Everything else is ordinary MLX affine 8-bit (or source
precision for routers, norms and the indexer), so it loads through the standard
quantized path.

Format contract (`NativeJANGHFormatContract`, admission
`NativeNaiveN05JANGHAdmission` + `NativeNaiveN05Preflight`):

- `jangtq` header must state `version: 2`, `packing: lsb-bitstream`,
  `scale_dtype: float16`, `codebook_family: odd-cubic`. On-disk identifiers keep
  the historical `jangtq`/`jangtq2` spellings; these packs must never route to
  legacy JANGTQ v1 loaders (`tq_packed`/`tq_norms`/`jangtq_runtime.safetensors`
  co-presence is a hard error).
- Codebooks are per bit width `{2,3,4,6,8}` with odd-cubic levels
  `u·(α + β·u²)`, `u = i − (2^bits − 1)/2`, validated against the manifest's
  levels within 2e-6 relative and strictly increasing.
- Packed banks are `[experts, output, input·bits/32]` U32: one continuous
  LSB-first bitstream row per output row; scales are `[experts, output]` F16
  with one scale covering the whole reduction axis. `input % 32 == 0` is
  mandatory.
- Bank admission requires complete gate/up/down triples under
  `model.layers.N.mlp.switch_mlp`, exact coverage of the routed layers, and
  safetensors header cross-checks (dtype, shape, index/shard consistency,
  overlapping-range and legacy-name refusal) before any weight byte is loaded
  (`NativeNaiveN05Preflight.inspect` runs ahead of `loadWeights`).

The mlx-swift-lm patch
`patches/mlx-swift-lm-jangh-owned-quantization.patch` admits `mode: "jangtq2"`
entries as adapter-owned skips in `BaseConfiguration` quantization decoding;
every other unknown mode stays a hard decode error. The
`orvletJANGHOwnedQuantizationRevision` marker fails compilation against an
unpatched checkout.

## Compute paths

Banks live as module parameters of `NativeJANGHExperts`, so strict weight
loading shape-checks them and memory-mapped loading keeps them lazy and
no-copy. `NativeJANGHRoutedBlock.routed` selects:

- **Decode path** (fewer than 64 token×route dispatches): the ported codebook
  matvec kernels `orvlet_jangh_fused_gu_*` (gate+up+SwiGLU, optional output
  H32) and `orvlet_jangh_weighted_down_*` (router-score reduction fused). F32
  dots and F32 route reduction, final cast only — bitwise the vendor decode
  contract.
- **Prefill path** (64 or more): (token, route) rows are sorted by expert on
  the GPU and split into row tiles (32 or 64 per variant) per expert run; the
  `(expert, firstRow, rowCount)` tile list is a small U32 kernel input built
  on the GPU (`NativeJANGHPrefillKernels.deviceTiles`: per-expert counts,
  cumulative row/tile offsets, a fixed `ceil(rows/tile) + min(experts, rows)`
  slot bound; unused slots carry `rowCount == 0` and the kernels return
  immediately). No host synchronization happens per routed layer. Ids outside
  the bank own no tile and contribute zero (the down output is zero-filled);
  the router cannot produce them. Tiled packed GEMM kernels
  `orvlet_jangh_prefill_gu_*` (gate+up, plain or limited SwiGLU, optional
  output H32 into the down basis) and `orvlet_jangh_prefill_down_*` (per-row
  scale and router score in the epilogue) decode 64-wide K blocks of codes to
  F32 levels in threadgroup memory once per tile and accumulate with 8x8 F32
  `simdgroup_matrix` MMA; the expanded bank never reaches device memory. Route
  reduction stays F32. The kernels are self-contained: the pinned mlx-swift
  ships its steel GEMM headers only as C++ sources, not as runtime-includable
  custom-kernel headers, so the vendor steel/NAX gather GEMM is not ported.
  Deviation from the vendor prefill: the vendor decodes tiles in the
  projection dtype and sums routes in that dtype; this path is strictly more
  precise and matches the vendor decode contract instead.
  Prefill variants (`NativeJANGHPrefillKernels.Variant`): `tile32F32` (32-row
  tiles, BK 64, F32 operands) is the permanent fallback. `tile64F32` (64x64
  output tiles, BK 32, 8 simdgroups for gate/up and 4 for down) is bitwise
  equal to it. `tile64HalfW` stores decoded levels as F16 (F32 accumulation;
  the down kernel double-buffers K blocks with register prefetch) and is
  admitted at 5e-3 of the max output magnitude. `tile64BF16X` (BF16
  activations, both kernels double-buffered) measures 3.5e-2 under clamped
  SwiGLU and is test-only. `automaticVariant` picks `tile64HalfW` on
  `MTLGPUFamily.apple9`+ and `tile64F32` otherwise. Every variant is compared
  against `tile32F32` for bits 2/3/4, ragged runs, both SwiGLU forms and both
  down rotations before it can be selected. The vendor NAX path (Metal 4
  tensor ops) is not ported. The former
  expand-then-GEMM path (`orvlet_jangh_decode_matrix_*` + MLX matmul) remains
  only as a test reference.

Hadamar-32 rotation (`orvlet_jangh_h32_rows_v1`) is the fixed blockwise
butterfly ×1/√32, applied to activations only (once for gate/up input, once for
down input when the down basis declares it); weights stay in the rotated basis
they were quantized in.

Per-module precision is enforced by construction: routers are F32 parameters,
the indexer and norms load at source precision (no `.scales` in the checkpoint,
so the affine quantizer never touches them), and the custom banks are consumed
only by the JANGH kernels.

## Chat conventions

- Tool calls: Qwen3-Coder-style XML, declared `tool_parser: xml_function`
  (`ToolCallFormat.xmlFunction`); Hermes-style JSON parsers are not valid for
  this family.
- Reasoning: think-XML with the template's `enable_thinking` flag (thinking on
  by default; the template closes an empty span when off). The card's
  `low`/`high`/`max` reasoning efforts are `reasoning_effort` chat-template
  kwargs (any other value renders as max); no budget transition is declared
  because the card specifies none.
- Vendor sampling defaults (`temperature=1.0, top_p=0.95`, no repetition
  penalty) and EOS `151645` come from the bundle's `generation_config.json`
  through the ordinary loader; the adapter does not override them.

## Refusal rules

- Unknown or conflicting JANGH metadata, non-odd-cubic codebooks, unsupported
  bit widths, incomplete expert triples, wrapper-alias collisions and legacy
  JANGTQ co-presence fail before allocation with `invalid_model` errors.
- Packs whose banks do not exactly cover the routed layers are refused.
- `quant_config.quant_method`-style foreign quantizations (non-MLX layouts)
  keep the existing refusal in `NativeModelCompatibility`.
- Prefill chunking stays user-controlled (`NativePromptSchedule`); the card's
  "≤2048-token chunks" requirement is the upper bound of the existing setting.

## Verification status

Implemented and tested by this change:

- Contract and admission refusals, codebook law validation, registration and
  readiness acceptance, hybrid cache pricing: engine unit tests.
- Kernel math (bitstream decode, odd-cubic levels, H32, fused gate/up, weighted
  down) against hand-computed references on synthetic banks, and decode vs
  prefill path agreement: engine unit tests (GPU).

Not run by this change (still required by the full acceptance gate for the
exact artifact):

- Real native load/generation of `OsaurusAI/Naive-N0.5-Flash-JANGH2`
  (revision-pinned), tool/reasoning/EOS behavior on the shipped template,
  cancellation, restart persistence and offline checks.
- Matched-hardware benchmarks (decode/prefill tok/s, peak memory) against the
  vendor engine's receipts, ≥5 repetitions, raw receipts preserved.
- Long-prompt prefill chunk admission for the large pack under concurrent load.

## Follow-ups

- NAX-class prefill (Metal 4 tensor ops / neural accelerators) beyond the
  self-contained simdgroup tiles; the wide tiles gain ~12% at 2048 rows and
  nothing at 256 rows on M5 Max, so a row-count admission between tile
  heights is the next candidate.
- Fused rotary apply (vendor optimized path; reference math is implemented).
- Optional: prefill host-sync elimination via GPU-side expert run grouping.

## Asymmetric 192/128 decode SDPA

Decode attention (query/key head dim 192, value head dim 128) uses the fused
MLX vector kernel when `NativeNaiveN05Math.usesAsymmetricDecodeSDPA` admits the
shape: matching f32/f16/bf16 dtypes, 4-D tensors, GQA divisibility,
`1 <= q <= min(8, kL)` and `q * (heads / kvHeads) <= 32` (so q <= 2 on the
64q/4kv full layers and q <= 4 on the 64q/8kv sliding layers). The gate and
call mirror vmlx-swift `NaiveN05FlashMath.attention`: value-scale is applied to
V, sinks pass to `MLXFast.scaledDotProductAttention(...sinks:)`, and rows with
no allowed key return zeros (SDPA substitutes a finite minimum for false bool
mask entries). Every other shape, including all prefill, keeps
`referenceAttention` bit-for-bit.

Since mlx-swift 0.32.3 (MLX core 0.32.2, specs/orvlet-engine-mlx-nax-splitk-guard.md), upstream
MLX itself admits (192, 128) in `ScaledDotProductAttention`'s vector branch and instantiates
`sdpa_vector` for (192, 128) in `Source/Cmlx/mlx-generated/metal/scaled_dot_product_attention.metal`,
the source the Cmlx target compiles into `default.metallib`. The two local patches that used to
port this from osaurus-ai/mlx 5aba1efdffa2faba5088f8ab29e12fe28f277bbb
(`mlx-swift-sdpa-vector-192-128-cpp.patch`, `mlx-swift-sdpa-vector-192-128-metal.patch`) were
removed with that bump. Upstream also allows 192/192 for the vector kernel and 72/192 for the
full kernel; this adapter's gate is unchanged.

Executed (2026-10-10, this machine):

- `NativeNaiveN05AttentionTests` (with `NativeNaiveN05|NativeJANGHDecodeTests`,
  17 tests passed): fused vs CPU f32 reference for q 1...8, 64 heads over 4
  and 8 KV heads, kL 300 and 2100 (1- and 2-pass), sinks on/off, full/window
  128 mask, sparse top-64 mask. Worst norm-relative error: f32 1.0e-6, f16
  3.7e-4, bf16 2.9e-3 (bound 4e-3: bf16 output rounding alone is ~2e-3; the
  1e-3 target holds for f32/f16 only). Ineligible shapes equal the reference
  exactly. All-masked rows are zero. The built metallib exports
  `sdpa_vector_*_192_128`, `sdpa_vector_2pass_1_*_192_128` and
  `sdpa_vector_2pass_2_*_128` for all three dtypes. The GPU f32 reference
  matmul itself deviates ~1.6e-3 for q >= 2, so the reference runs on the CPU.
- Release `orvlet-engine` bench, `OsaurusAI--Naive-N0.5-Flash-JANGH2`, 5100
  prompt tokens, 128 max tokens, 2 runs, context 8192, prefill chunk 2048,
  Chrome closed: decode 31.4 and 11.9 tok/s (median 21.7) vs a prior
  4.2 tok/s warm baseline (2.0 cold); prefill 76.5 and 79.6 tok/s vs a prior
  112.6 warm (44.1 cold). Prefill does not use the changed path; two runs
  cannot separate that drop from run-to-run variance.

Not run: ≥5-repetition matched benchmarks, peak memory, end-to-end output
equivalence on the real model, Electron/offline checks.

## Prefill attention, indexer selection and expert runs (2026-10-10)

- **Attention prefill** (`NativeNaiveN05Math.groupedAttention`, every shape
  outside the fused decode gate with a GQA grouping): queries are reshaped to
  `[B, kvHeads, groups*rows, D]` so K/V are never repeated; query rows are
  processed in chunks (512 for sliding layers, otherwise sized to keep a
  chunk's logits within 2^26 elements); with the layer's `MaskLayout` each
  chunk multiplies only the key columns the causal (and window) mask admits.
  Logits keep the query dtype, the sink column is appended and softmax runs in
  F32 exactly as in `referenceAttention`; all-masked rows without a sink are
  zero. Only summation order differs from the reference. The MLX full SDPA
  kernel at the pinned revision supports head dims 64/80/128 only; a steel
  192 full-attention port (osaurus-ai/mlx 5aba1ef) was not taken because it
  needs new Metal instantiations, C++ gating and tile tuning (not a small
  exact-hash patch), so prefill remains MLX ops.
- **Sparse indexer** (`sparseMask`): instead of an index argSort plus scatter,
  a value partition (`partitioned`, kth = topK-1) yields the topK-th score;
  keys above it are kept and keys equal to it are kept left-to-right until
  topK are chosen — exactly the stable argSort tie order of the vendor
  (`referenceSparseMask` keeps the former form for tests). On the pinned MLX
  the GPU partition is itself a sort (values only). `K <= topK` returns the
  causal mask without evaluating scores.
- **Expert runs**: see the prefill path above (device descriptors, no
  per-layer host sync); kernel identities moved to `-v2` for the empty-slot
  early exit.

Executed (2026-10-10, this machine, 128 GB, model 96 GB memory-mapped):

- `ORVLET_ENGINE_JPEG_PREFIX=… node packages/desktop/scripts/run-orvlet-engine-swift.mjs
  test --filter "NativeNaiveN05|NativeJANGHDecodeTests"`: 20 tests in 3 suites
  passed. New: grouped prefill vs reference on the CPU in F32 within 1e-4
  (query chunks 7/32/all, sinks on/off, full and window-16 masks, nonzero query
  and key offsets, sparse top-24); GPU f16/bf16 vs CPU F32 reference worst
  norm-relative 9.1e-4 / 6.6e-3 (bounds 2e-3 / 1e-2). Partition sparse mask is
  bitwise equal to the argSort selection with heavy ties. Device tile
  descriptors equal the host run split (ragged, absent experts, 256 experts
  over 5 rows). The existing decode test now checks ineligible shapes against
  the CPU reference (F32 GPU 1.7e-3, bound 3e-3: GPU F32 GEMM deviation).
- Release bench (command in the task: 5100 prompt tokens → 4352–4356 actual,
  128 max tokens, 3 runs, context 8192, prefill chunk 2048, Chrome closed):
  prefill 300.3 / 302.0 / 301.6 tok/s (repeat: 301.4 / 285.4 / 303.9),
  decode 7.7 / 5.9 / 8.9 (repeat: 9.9 / 5.9 / 8.5) tok/s. Back-to-back
  single-run A/B against the previous build: prefill 311.7 vs 188.6, 312.0 vs
  230.5, 301.2 vs 75.3 tok/s; decode 31.2 vs 31.4, 31.3 vs 31.5, 17.4 vs 11.6.
  Decode is unchanged code and swings 6–31 tok/s with page-cache state for the
  memory-mapped banks in both builds.
- Temporary profile (eval barrier per layer, removed): per 2048-token chunk
  routed MoE 4.8–12 s, sliding attention 0.9 s, full attention 0.3–1.0 s;
  the reference attention/argSort/host-sync build spent 34–42 s in routed MoE.
- Greedy output equivalence, same fixed prompt (4321 tokens, temporary token
  capture, removed): the full new build matches the reference build for
  tokens 0–5 and diverges at token 6. With only reference attention swapped
  back in (new indexer + new expert runs) the first 48 tokens are identical,
  so the indexer and expert-run changes are token-exact and the divergence is
  the grouped attention's summation order on a near-tie under bf16.

Not run: ≥5-repetition matched benchmarks, peak memory, Osaurus side-by-side,
Electron/offline checks. Remaining prefill gap to 662 tok/s is the routed MoE
GEMM (~38 TFLOP per 2048-token chunk at ~8 effective TFLOP/s with F32 MMA).

## Resident weights and neural-accelerator expert prefill

- **Resident weights**: MLX wires buffers into its Metal residency set only up
  to its wired limit. The weights ticket was a `.reservation`, which raises the
  limit only while a turn is active, so the residency set dropped the mapped
  banks between turns. `NativeResidentWiring.ticketKind` now makes the weights
  ticket `.active` (limit held at the model's resident bytes until unload,
  when ending the ticket restores MLX's baseline) only when the whole pack was
  admitted without the SSD-streaming fallback and the resident bytes fit both
  the governor's wired budget (row-1186 `wiredLimitBytes` included) and
  Metal's `recommendedMaxWorkingSetSize`. Streaming loads, zero/unknown working
  sets and oversize packs keep the reservation. The load logs
  `orvlet-engine: wiring N resident model bytes`. Tested by
  `MLXEngineResidentWiringTests`.
- **NAX expert prefill** (`nax128SplitX`, automatic on Apple10/M5 with macOS
  26.2+, the gate MLX uses for NAX): 128-row expert tiles × 64 (gate/up) or 128
  (down) columns, BK=32, 256 threads. Each thread loads 16 activations and
  decodes one 16-code chunk per block into F16 threadgroup tiles, so a column
  tile's codes decode once per 128-row run (one run for most experts at ~64
  rows). Each simdgroup owns 32 rows and runs Metal 4 `matmul2d`
  (`execution_simdgroup`) into F32 cooperative accumulators; simdgroups past
  the run skip the matmul and epilogue. Gate/up activations are split into F16
  high/low parts (two matmuls into one accumulator); down activations are F16.
  SwiGLU and scales apply in registers; ROT_OUT stages each simdgroup's 32×32
  block for the H32 butterfly. `nax128F16X` (F16 gate/up activations, 5.5e-3)
  exceeds the 5e-3 admission tolerance and is never auto-selected. F32
  activations × F16 levels on `matmul2d` measured no faster than
  `tile64HalfW` and was dropped.
- Admission: `prefillVariantsMatchOriginalKernelOnRaggedRuns` adds a layout
  with runs 260/40/140/160 (straddling the 128-row tile); bits 2/3/4, both
  SwiGLU forms, both down rotations. Worst relative error: `nax128SplitX`
  3.19e-3, `tile64HalfW` 3.12e-3 (bound 5e-3).

Executed (2026-10-10, Apple M5 Max 40-core GPU, 128 GB):

- Synthetic hot shape (`ORVLET_JANGH_PREFILL_BENCH=1`,
  `NativeJANGHPrefillBenchTests`: 16384 rows over 256 experts, uniform
  pseudo-random top-8, K 4096, N 2048, best of 5), gate/up + down ms:
  bits 2 `tile64HalfW` 59.4 + 32.0 = 91.4 → `nax128SplitX` 36.0 + 13.7 = 49.7
  (`nax128F16X` 23.6 + 13.8 = 37.4); bits 3 61.0 + 32.7 = 93.7 → 38.3 + 14.9 =
  53.2; bits 4 60.5 + 32.2 = 92.7 → 36.5 + 14.0 = 50.4. The F32 `tile64*`
  kernels ran at ~13 effective TFLOP/s counting the padded rows of ragged
  64-row tiles (~1.5 tiles per expert), i.e. MMA-bound; doubling the NAX
  matmuls (split activations) costs +12 ms on gate/up, so NAX matmul is still
  about half of the remaining kernel time.
- Release bench (task command, 3 runs, Chrome closed): prefill 414.2 / 453.5 /
  436.6 tok/s (was ~300), decode 7.8 / 5.1 / 7.5 tok/s. Extra runs: single
  run 9.2 tok/s decode; temporary no-wire A/B (env switch, removed): no wire
  12.9 / 9.1, wired 18.4 / 10.0 tok/s decode, prefill 425–464 in both.
  Wiring did not measurably steady decode in these runs; model load reads
  the full pack (~23 s) in both modes, and the machine runs near zero free
  pages with the 96 GB pack resident, so decode variance is not explained by
  residency-set eviction alone. Not yet diagnosed.

Not run: ≥5-repetition matched benchmarks, Osaurus side-by-side, peak
memory, real model greedy-token equivalence for `nax128SplitX`, Electron and
offline checks, older-GPU (non-NAX) performance of this build.

## Qualification against Osaurus (2026-10-10)

Method (`packages/desktop/native/orvlet-engine/bench/qual-bench.mjs`, receipts
and raw samples in
`docs/parity-workstreams/receipts/naive-n05-osaurus-2026-10-10/`): the same
pack (revision `6e56b97538fcfb2f4cb11c1072028e0ba05d5a7e`) served by each
engine in turn, never concurrently; streamed `/v1/chat/completions`,
temperature 0, `max_tokens` 128, byte-identical prompts per (size, run) that
do not depend on the engine, a 10 s pause before every request, the first
request of each size after load kept separately from 5 steady runs. Every
inter-token gap is stored; decode is reported over the whole response and over
the fixed window of tokens 2–45. `bench/memsample.c` samples the server's
`proc_pid_rusage` footprint (current and lifetime peak) and the system's
free/wired/compressed/swap/page-in counters once a second; a `top` snapshot is
kept per round. `bench/qual-summary.mjs` summarizes, including stalls
(inter-token gaps over 300 ms) and wired-drop events (system wired falls more
than 5 GB within 2 s). Memory-mapped weights are not counted in the process
footprint or RSS of either engine, so system wired is the comparable figure.

Osaurus 0.25.20 (build 0.25.20) runs as shipped (`osaurus serve`, model id
`naive-n0.5-flash-jangh2` from a directory of hard links to the same pack
files; default settings: prefix and block-disk KV caches on, continuous
batching on, 30 s idle unload). Osaurus ignores
`chat_template_kwargs.enable_thinking: false` for this model and streams 128
reasoning tokens, while Orvlet answers directly; prompts are the same size
(137 vs 138 template tokens; 4390 and 16437/16438 at the long sizes), so
prefill is matched, and decode is the same model over different tokens.

Diagnostics added for qualification (environment-only; nothing in the app sets
them):

- `ORVLET_JANGH_PREFILL_VARIANT=<variant>` forces a prefill variant.
  `automaticVariant` is `hardwareVariant(device:neuralAccelerators:)`: NAX
  (`nax128SplitX`) only when Metal 4 tensor ops are available (macOS 26.2+ on
  an Apple10 GPU), `tile64HalfW` on Apple9, `tile64F32` older, `tile32F32`
  without a device. A forced NAX variant is ignored without tensor ops.
- `ORVLET_N05_TOKEN_TRACE=<file>` writes, per forward, the last row's top-2
  token ids and logits (`NativeNaiveN05TokenTrace`); it synchronizes per token.
  `bench/qual-trace-compare.mjs` reports the first greedy divergence between
  two traces and the margins there.

Executed (2026-10-10, Apple M5 Max 40-core GPU, 128 GB, macOS 27, AC power):

- Matched round, Orvlet `34a42be35` release (context 20480, prefill chunk
  2048) vs Osaurus round 1, steady medians [min–max] of 5:
  4390-token prompt: prefill 268.9 [263.2–321.2] vs 278.9 [238.2–402.1]
  tok/s, TTFT 16.3 vs 15.7 s, decode 20.0 [15.9–25.3] vs 33.3 [23.5–39.3];
  16437-token prompt: prefill 206.1 [198.7–209.7] vs 231.4 [229.0–232.8],
  TTFT 79.8 vs 71.0 s, decode 16.4 [13.8–20.6] vs 32.0 [30.2–32.8];
  138-token prompt: TTFT 2.03 vs 1.19 s, decode 21.7 vs 42.8 tok/s. Load
  22.0 s (control load) vs ~24 s (first request, load on demand). Orvlet's
  decode window 2–45: 17.4 (4.4K), 21.9 (16.4K), 18.9 (138).
- Stalls: Orvlet 1–8 inter-token gaps over 300 ms per request, 44 in total,
  each 947–1402 ms (median token gap 29 ms); Osaurus none in 18 requests.
  43 of 44 Orvlet stalls fall within ±1 s of a system-wired swing above 5 GB
  (base rate for ordinary tokens: 30%); a wired swing during decode occurred
  in 15 of 18 Orvlet requests and 0 of 18 Osaurus requests. Both engines'
  wired memory falls from ~110 GB to ~6 GB between requests during the 10 s
  pauses (Osaurus within 1 s of a request ending, Orvlet after 3–4 s).
- Memory: max system wired 120.4 GB (Orvlet) vs 113.6 GB (Osaurus); process
  footprint peak 13.1 vs 8.0 GB; Orvlet's load pushed the compressor to
  36.7 GB and swapped out 21,616 pages, Osaurus none. Orvlet spends ~1 s per
  request rendering the chat template (engine log), 8.5 s on the first.
- An earlier Orvlet pilot round (3730/13912-token prompts, short answers, a
  concurrent build during its last request) is kept as `pilot-*` and not
  used for comparison.
- Greedy equivalence on the real pack (first 64 tokens vs `tile32F32`, a
  138-token and a 4389-token prompt, one fresh engine per variant): a second
  `tile32F32` run is identical (64/64 tokens, logit delta 0), so the
  reference is deterministic. `nax128SplitX` diverges at 21 (both runs'
  top-2 within 0.125, swapped) and at 7 (reference exact tie, margin 0);
  `tile64HalfW` at 6 and 7, both on exact reference ties. `nax128F16X`
  diverges at 6 on both prompts, on the long one flipping a reference margin
  of 0.5 (about four bf16 steps), with the largest logit drift before
  divergence (5.25). Admitted variants flip only ties or one-step near-ties;
  `nax128F16X` stays excluded from automatic selection.
- Forced older-GPU variants on this M5 (proxy only), 4390-token prompt:
  prefill `tile64HalfW` 206.4 [200.8–233.1], `tile64F32` 195.1
  [185.5–233.4] tok/s vs 268.9 automatic NAX; 138-token TTFT 3.1 s vs 2.0 s;
  decode unaffected by the variant.
- `node packages/desktop/scripts/run-orvlet-engine-swift.mjs test
  --skip-build --filter prefillVariantHardwareRuleNeverSelectsNAXWithoutTensorOps`:
  1 test passed; with `--filter "NativeNaiveN05|NativeJANGHDecodeTests"`:
  22 tests in 4 suites passed (worst prefill-variant errors unchanged:
  `nax128SplitX` 3.19e-3, `tile64HalfW` 3.12e-3).

- Decode-fix build (naive-decode `c4` binary: in-place KV, exact decode,
  fused rotary), same method, vs Osaurus round 2a (stored gaps) and round 1
  (16K): 139-token TTFT 0.97 vs 1.18 s, decode 37.5 vs 42.9 (window 2–45:
  37.6 vs 40.5); 4391-token prefill 307.6 [290.0–363.2] vs 282.8
  [278.4–360.8] tok/s, TTFT 14.3 vs 15.5 s, decode 31.6 vs 34.5 (window 32.5
  vs 33.9); 16438-token prefill 243.5 [240.0–244.4] vs 231.4 tok/s, TTFT 67.5
  vs 71.0 s, decode 33.8 vs 32.0 (window 34.2). Stalls over 300 ms: 1 in 18
  requests (one 813 ms gap) vs none; swap-outs 0 for both; peak footprint
  13.1 vs 8.0 GB and max system wired 119.4 vs 113.6 GB at 16K. Both engines
  slowed by a similar step within the 4.4K runs (c4 ~363 → ~300 tok/s, Osaurus
  ~340 → ~280), so that step is machine state, not engine. The 139-token c4
  requests overlapped an app-lane Electron run; Osaurus round 2b and the
  16K Osaurus rerun overlapped unlaned installs or were stopped (see
  `CONTAMINATION.md`).
- `bench/qual-bench.mjs` refuses a load that fell back to "streaming routed
  experts from SSD" unless `--allow-ssd 1` (then the receipt is labeled), and
  writes a partial receipt when a time limit stops it.

Not run: clean Osaurus 16K rerun, memory-pressure comparison, Orvlet rounds of the merged candidate build
(alternating order), real older-GPU (Apple9 or earlier) performance, a larger
prompt set for greedy equivalence, Electron and offline checks.

## Decode path: in-place KV, exact op cuts and fused rotary

Single-token decode previously copied the whole history every step and built
masks the result cannot depend on. All changes below are exact: they change
no value the reference path computes.

- **Preallocated cache** (`NativeNaiveN05Cache`): full-history layers keep
  K, V and indexer keys in buffers grown in 256-row blocks and write new rows
  in place; `state`, `copy`, `trim` and restore see only the valid rows.
  Sliding layers keep their window-1 rows as before.
- **Value scale at cache entry**: V rows are multiplied by
  `attention_value_scale` once when they enter the cache, instead of
  rescaling the whole history every step (same element-wise product). The
  cache identity is now `naive-n05-paired-v2-…`; v1 snapshots (unscaled
  values) are refused by the persistence codec.
- **Decode entry** (`callAsFunction(_:cache:)`, the iterator path with
  all-true padding): positions are the absolute offsets directly (equal to
  `cumsum(padding) - 1`). For a single query row every cached key is
  admissible (window caches hold only in-window rows), so no causal/window
  mask is built, sparse layers select from raw indexer scores
  (`sparseMask(scores:topK:)`, the same stable top-k) and the fused SDPA runs
  without a mask and without the all-masked-row guard (the row always has its
  own key). The padded entry keeps the general path.
- **Fused rotary** (`rotaryBLHD`, kernel `orvlet_naive_n05_rotary_blhd_v1`):
  one launch per q/k (and indexer q/k) on the [B, L, H, D] projection before
  the head transpose, replacing ~8 element-wise launches. Each product,
  difference and sum is rounded to the tensor dtype as the separate MLX ops
  round them; f16/bf16 on the GPU only, everything else uses the reference.
- **Benchmark memory controls**: `orvlet-engine bench` now applies the same
  process-wide MLX memory controls as `serve` (256 MiB buffer-cache limit by
  default). Earlier bench receipts ran with MLX's default cache limit and
  reached a 12 GB buffer cache after a ~4.4K prefill. `bench --token-ids`
  records emitted token IDs (the existing qualification capture).

Executed (2026-10-10, Apple M5 Max 40-core GPU, 128 GB, release build, pack
revision 6e56b97, lane-exclusive, no concurrent builds):

- `node packages/desktop/scripts/run-orvlet-engine-swift.mjs test --filter
  "NativeNaiveN05|NativeJANGHDecodeTests|NativeCompressedCachePersistenceTests"`:
  33 tests in 6 suites passed, including `NativeNaiveN05CacheTests`
  (preallocated cache equals concatenation across 256/512 boundaries, trim,
  copy and restore; window cache; tiny random model: iterator entry logits
  equal the padded entry bit for bit on CPU) and
  `fusedRotaryMatchesReferenceBitwise` (GPU, bf16/f16, 5 shapes including
  batch 2 and offsets up to 4351).
- Greedy token identity on the real model, same binary, previous decode
  path (padded entry, element-wise rotary) vs the new path, two fixed prompts
  each, 64 tokens: ~180-token prompts 64/64 and 64/64 identical; ~4.4K-token
  prompts 64/64 and 64/64 identical.
- `orvlet-engine bench`, ~180-token prompts, 128 max tokens, 5 runs + warm-up,
  context 8192, prefill chunk 2048, per-token timestamps: decode 37.56 / 37.71
  / 37.54 / 37.65 / 37.39 tok/s; inter-token gap median 26.6 ms, p10 26.0,
  p90 27.0, p99 28.6, max 36.7, no gap above 300 ms (538 gaps). A second
  5-run set: 37.32 / 37.60 / 37.66 / 37.13 / 37.19 tok/s, median 26.6 ms,
  max 33.8 ms. The previous build, measured before the bench memory-control
  fix and with concurrent compiles on the machine, showed a 28.8 ms median
  with 2–4 stalls of 0.84–0.97 s per run, each one a drop of system wired
  memory from 108 GB to 31–87 GB with the GPU idle and no page-ins.

Not run: ≥5-run ~4.4K decode with the new path (single exactness runs only:
35.9 and 23.8 tok/s), Osaurus side-by-side on this build, peak memory,
Electron and offline checks, older (non-Apple9) GPUs. Which of the bench
cache limit, the in-place cache or the quieter machine removed the stalls is
not yet separated.


## Fused prefill attention (2026-10-10)

`NativeNaiveN05Math.attention` routes every batch-1 f16/bf16 shape outside
the fused decode gate to `NativeNaiveN05PrefillAttention` (any GQA grouping,
head dims multiples of 8 up to 256, so both the 192/128 full layers and the
sliding layers); f32 inputs, batch > 1 and other shapes keep
`groupedAttention`. One Metal kernel per call: each threadgroup owns 32 query
rows of one head (4 simdgroups x 8 rows) and walks 32-key blocks of K/V in
threadgroup memory with an online (flash) softmax, so no logits tensor
reaches device memory. The key range per block comes from the layer's
`MaskLayout` (causal end, sliding-window start); the explicit `allowed` mask
(causal, window, padding and the sparse indexer selection) is applied per
element. The attention sink enters as the softmax's initial max and
denominator (logit `sink` rounded to the input dtype, no value). Q.K and P.V
use 8x8 F32 `simdgroup_matrix` products; logits and softmax are F32 and only
the output is rounded to the input dtype. A value scale, when passed,
multiplies the F32 output (V pre-scaled by the cache is passed with no value
scale, so it is never applied twice). Rows with no admitted key return exact
zeros, with or without a sink, as in `referenceAttention`. The only
difference from the reference is rounding: the reference rounds logits and
probabilities to the input dtype.

The prefill-scoped MLX buffer-cache limit was evaluated and rejected: with
~105 GB of resident weights on 128 GB, raising the 256 MiB cache limit during
prefill to 2 GB lowered prefill to 339-345 tok/s, and to 8 GB to 119-253
tok/s with decode 3.5-5 tok/s (min free memory 0.05 GB). 256 MiB stays.

`orvlet-engine bench` applies the same process-wide MLX memory controls as
`serve` (EngineMLXMemoryControlsV153Row1186, 256 MiB cache limit by default),
so receipts match the app; earlier receipts ran with MLX's default cache.

Vendor precision reference: `NativeJANGHRoutedBlock.vendorPrecisionPrefill`
(test only) implements the vendor prefill precision contract (banks decoded to
BF16, BF16 activations, GEMM outputs, SwiGLU, H32, router weighting and route
sum; F32 accumulation inside matmul). The admission test reports its error
against the F32 kernel per case and requires `tile64HalfW`, `nax128SplitX`
and `nax128F16X` to stay at or below it. That bound is necessary, not
sufficient: `nax128F16X` meets it but flipped a non-tie greedy margin (0.5)
on the real pack in naive-qual's Phase B check, so it remains test-only and
is never selected automatically.

Executed (2026-10-10, Apple M5 Max 40-core GPU, 128 GB, macOS 27):

- `ORVLET_N05_PREFILL_COST=1 node packages/desktop/scripts/run-orvlet-engine-swift.mjs
  test --skip-build --filter "NativeNaiveN05|NativeJANGHDecodeTests"` (after
  `build --build-tests`): every suite passed (NativeNaiveN05Architecture,
  PrefillCost, PrefillAttention, Attention, NativeJANGHDecodeTests). The
  existing grouped-prefill test now runs its f16/bf16 cases through the fused
  kernel: worst 4.2e-4 / 3.3e-3 (was 9.1e-4 / 6.6e-3 on the grouped path). Fused vs CPU F32 reference (heads 8/16 over 2/4/8 KV heads,
  query rows 1/33/40/70/97, windows 16 and 128 with nonzero query/key
  offsets, sinks on/off, sparse top-24 masks with two all-masked rows, with
  and without a layout): worst norm-relative error f16 4.2e-4, bf16 3.4e-3
  (bounds 1e-3 / 4e-3); grouped MLX-op path on the same cases f16 9.5e-4,
  bf16 6.8e-3. All-masked rows exactly zero. JANGH admission: worst relative
  error tile64HalfW 3.12e-3, nax128SplitX 3.19e-3, nax128F16X 5.52e-3,
  tile64BF16X 3.89e-2; vendor precision contract 5.7e-3...3.2e-2; worst
  variant/vendor ratio HalfW 0.11, SplitX 0.11, F16X 0.17, BF16X 1.26.
- Kernel timing (2048 query rows, 64 heads, bf16, best of 5): sliding window
  128 / 8 KV heads fused 11.3-12.2 ms vs grouped 14.6-15.1 ms (query chunk
  64: 9.6 ms in one run, 77 ms in another); sparse top-2048 / 4 KV heads at
  past 0, 2048, 14336: fused 46.7, 130.5, 645.7 ms vs grouped 26.2, 62.8,
  300.9 ms. An experimental v2 kernel (`simdgroups:` argument, not used by
  default: input-dtype simdgroup matrices with F32 accumulation, transposed
  `simdgroup_load` of K tiles, vectorized tile loads; probabilities rounded
  to the input dtype before P.V as in the reference) passes the same
  correctness cases (f16 4.5e-4, bf16 3.6e-3) and takes 7.9 ms (4 simdgroups)
  on the sliding shape but is unchanged on sparse shapes (45.5 / 132.9 /
  654.0 ms), which points at the per-element mask reads rather than the
  products. The kernel itself is not yet
  faster than the MLX-op path on sparse shapes; the end-to-end gain comes
  from removing the logits/softmax transients and their buffer churn under
  the 256 MiB cache limit.
- Release bench, `OsaurusAI--Naive-N0.5-Flash-JANGH2`, 5100 requested prompt
  tokens (~4352 actual), 32 max tokens, 5 runs, context 8192, prefill chunk
  2048, memory controls as `serve`, TTFT-based prompt tok/s:
  before (grouped attention) 354.2 / 323.2 / 301.3 / 329.8 / 339.5 (median
  329.8), MLX peak 107.50 GB; fused 444.4 / 435.2 / 400.6 / 398.2 / 401.1
  (median 401.1), MLX peak 105.54 GB, min free system memory 1.6 GB. Decode
  in the same runs 29.4-30.8 tok/s (before 7.8-29.1).

The builds measured above also carried temporary env-gated instrumentation
(stage profiler, request-span laps, expert-kernel measurement switches, an
A/B switch for the fused path), inactive unless its variable was set and not
part of this change.

Not run: real-model greedy-token equivalence of the fused attention (to be
run by the qualification lane), 16K-token prefill with the fused kernel
(not claimed: the sparse kernel is slower than grouped at long past),
Osaurus side-by-side, Electron/offline checks, older-GPU runs.

## Fused indexer FP8 rounding

`roundIndexerFP8Fused` (kernel `orvlet_naive_n05_indexer_fp8_v2`) replaces
the ~14 element-wise launches of `roundIndexerFP8` per indexer q/k with one
simdgroup per 128-wide row, run on the [B, L, H, D] projection before the
head transpose (the rounding is per row of the last axis). It repeats the
reference operations in F32: row abs-max, `max(m, 1e-4) / 448`, clip to
±448, `floor(log2(max(|n|, 2^-9)))` floored at −6, spacing `2^(e-3)`,
`rint(n / spacing) * spacing * scale`, with correctly rounded division and
precise `log2`/`pow`. A variant sweep showed that `fast::divide` differs from
MLX's element-wise result in 113,343 of 244,608 elements, while precise or
plain division matches in all of them, so only the precise form is used.
Admitted on the GPU for F32/F16/BF16 rows of a multiple of 32 up to 512;
otherwise the reference runs.

Executed (2026-10-10, M5 Max, release build, lane-exclusive):

- GPU test `fusedIndexerFP8MatchesReferenceBitwise` (random rows at scales
  1e-6…1e4, 512-row batch, exact E4M3 grid points and midpoints, zeros; F32,
  BF16, F16): bitwise equal; the targeted suite (33 tests, 6 suites) passed.
- Real model, greedy tokens vs the previous path (element-wise rotary and
  FP8 rounding), two fixed prompts each, 64 tokens: ~180-token prompts 64/64
  and 64/64, ~4.4K-token prompts 64/64 and 64/64 identical. Decode in those
  runs: 40.1 / 40.1 tok/s (previous path 35.6) and 37.7 / 36.5 tok/s
  (previous path 31.5 / 30.7).
- `orvlet-engine bench` ~4.4K prompts (4352–4354 tokens), 128 max tokens,
  5 runs + warm-up, context 8192, prefill chunk 2048: decode 34.5 / 34.4 /
  34.6 / 34.0 / 34.4 tok/s, inter-token gap median 28.9 ms, p99 32.0 ms,
  max 32.8 ms, no stalls; prefill 320–328 tok/s. That binary also carried a
  residency keep-alive under evaluation (not part of this change).

Not run: 5-run short-prompt decode without the keep-alive experiment,
Osaurus side-by-side on this build, Electron/offline checks.

## Fused router selection and residual + RMSNorm

Two more exact launch reductions on every forward:

- **Router** (`routerTopK`, kernel `orvlet_naive_n05_router_topk_v1`): one
  simdgroup per token applies MLX's sigmoid (`y = 1/(1+exp(|x|))`, `x < 0 ? y :
  1 − y`) to the F32 router logits, selects the first `routes` entries of the
  ascending order of `-(p + e_score_correction_bias)` with ties to the lower
  expert index, and gathers the unbiased probabilities in that order. On the
  pinned MLX, GPU `argPartition` is a stable merge argsort, so this is the same
  index order the reference produces; route normalization and scaling stay in
  MLX so their reduction order is unchanged. A diagnostic showed `fast::exp`
  would differ (2 of 6 cases); only precise `exp` is used.
- **Residual add + RMSNorm** (`addRMSNorm`, kernel
  `orvlet_naive_n05_add_rms_v1`): each layer's attention residual add is
  fused with `post_attention_layernorm`, and its MLP residual add with the next
  layer's `input_layernorm` (or the final norm). The kernel repeats MLX's
  `rms_single_row` (4 reads per thread, `D/4` threads, per-simdgroup then
  cross-simdgroup `simd_sum`, `precise::rsqrt`) and writes both the sum and the
  normalized row. F16/BF16 rows of a multiple of 128 up to 4096 only; F32
  measured different from `MLXFast.rmsNorm` and keeps the separate operations.

Together about 330 fewer launches per token (router ~5 per routed layer,
residual pairs 2 per layer).

Executed (2026-10-10, M5 Max, release build, lane-exclusive):

- Targeted suite (`NativeNaiveN05|NativeJANGHDecodeTests|NativeCompressedCachePersistenceTests|EngineGovernorTests`):
  40 tests in 7 suites passed, including `fusedRouterMatchesReferenceBitwise`
  (random logits at four scales, quantized logits with heavy ties, all-zero
  rows; indices and gathered probabilities bitwise) and
  `fusedAddRMSNormMatchesReferenceBitwise` (BF16/F16 bitwise for 1, 5 and 64
  rows of 4096 and 3 rows of 1024; F32 not admitted).
- Real model, greedy tokens vs the previous path (unfused router, separate
  adds and norms, element-wise rotary/FP8), two fixed prompts each, 64 tokens:
  ~180-token prompts 64/64 and 64/64, ~4.4K-token prompts 64/64 and 64/64
  identical.

Not run: decode speed for this change on a quiet machine. The runs above
shared the machine with a large agent fleet (free memory ~1 GB, swap nearly
full), so their tok/s values are not comparable and are not claimed.

## Expert prefill dispatch order (2026-10-10)

The routed prefill kernels (`NativeJANGHPrefillKernels`, every variant)
dispatch column tiles fastest: grid `(threads, columnTiles, rowTileSlots)`
with the row tile read from `threadgroup_position_in_grid.z` and the column
tile from `.y`. The column tiles of one expert row tile now run back to back,
so the tile's F32 activations (2 MB per 128-row tile at hidden 4096) are
re-read from cache instead of DRAM; before, all row tiles ran per column
tile, re-reading the 268 MB gate/up input once per column tile. Every output
element is computed by the same thread code in the same order, so results
are bitwise unchanged. Kernel identities moved to `-v3`.

Codebook decode is not the expert-prefill bottleneck: with the decode and
packed-word loads removed (temporary measurement build, stale weight tiles)
`nax128SplitX` gate/up took 31.6 ms vs 35.3 ms and down 11.1 vs 13.5 ms at
the hot shape; the NAX products dominate.

Executed (2026-10-10, M5 Max): `test --skip-build --filter
"NativeNaiveN05PrefillAttentionTests|prefillVariantsMatchOriginalKernelOnRaggedRuns|deviceTilesMatch|tiledPrefillMatches"`
— the JANGH tests passed (variant errors unchanged: HalfW 3.12e-3, SplitX
3.19e-3, F16X 5.52e-3, BF16X 3.89e-2; tile64F32 bitwise). Hot shape
(`ORVLET_JANGH_PREFILL_BENCH=1`, bits 2, 16384 rows over 256 experts, K 4096,
N 2048, best of 5), gate/up + down: `nax128SplitX` 35.3 + 13.5 ms before,
32.7 + 12.0 ms after (two runs); `nax128F16X` 23.1 + 13.4 → 18.8-19.0 +
11.9-12.0 ms.

Not run: real-pack end-to-end bench isolating this change (it ships with the
attention changes), older-GPU runs.
