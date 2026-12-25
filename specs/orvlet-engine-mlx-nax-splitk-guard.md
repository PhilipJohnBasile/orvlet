# Orvlet Engine: MLX NAX split-K fault (resolved)

**Status: resolved by the MLX Swift 0.32.3 / mlx-swift-lm 3.32.3 bump (2026-10-17); the engine's
guard has been removed.** MLX Swift 0.31.6 (MLX core 0.31.1) had a GEMM path that returned inf/NaN
for bfloat16 and float16 shapes on GPUs with neural accelerators (measured on an Apple M5 Max,
40-core GPU, macOS 27). From 2026-10-11 to the bump the engine kept its dense projections off that
path with a chunking guard. This spec keeps the record of the fault, what was affected and how the
fix was verified, so a later MLX pin can be checked the same way.

## The faulty route

`mlx/backend/metal/matmul.cpp`, `steel_matmul_axpby`, "Case 2", sends a matmul to
`steel_gemm_splitk_axpby_nax` (128 × 128 × 512 tiles, K partitions of 3,072, float32 partial sums)
when all of these hold:

- `batch_size_out == 1`. MLX folds the leading dimensions of `[..., M, K] × [K, N]` into M when the
  weight is shared, so M is every input row (batch × tokens).
- `metal::is_nax_available()` (macOS 26.2+, Apple GPU generation 17+, which includes M5).
- The input is not complex, and is not float32 unless TF32 is enabled.
- M × N ≥ 2048 × 2048, K ≥ 10,240 and K ≥ 3 × max(M, N).

Case 1 (SIMD split-K for small M × N) never applies to these shapes because it needs
⌈M/16⌉ × ⌈N/16⌉ ≤ 2,048. Biased layers (`addMM`) go through the same routing. The quantized
`qmm_nax`, `gather_qmm_rhs_nax` and `gather_mm_rhs_nax` kernels have no split-K stage and are a
different code path (measured below).

The kernel already includes the upstream overflow fix ml-explore/mlx#3092 (int clamping of the
tile edge). Upstream later reworked NAX routing and tuning (ml-explore/mlx#3271, partition sizes
1,024–4,096, per-architecture tiles).

**MLX Swift 0.32.3 fixes the fault** (owner-approved test, 2026-10-11). It bundles MLX core 0.32.2,
mlx-swift revision `19601207e9a0de51e03ee6ec0c3c5f3784275075`. A standalone probe package depends
only on that release. It is recorded with its log in
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1414/nax-splitk-mlx-0.32/`. On
this M5 Max the plain matmul was correct for all 16 engine shapes above, with max error
0.002–0.031 at max |y| 5–9. That includes every shape that 0.31.6 got wrong. MLX core 0.32.2 routes
more shapes to the split-K kernel than 0.31.6: it drops the M × N ≥ 2048² and K ≥ 10,240 thresholds
and keeps K ≥ 3 × max(M, N), or K > 2 × max(M, N) when max(M, N) ≤ 1,024. A further 53 shapes
that only the new rule routes were also correct. They range from single-row decode to unaligned
edges, in bfloat16 and float16.

On 2026-10-11 the engine still pinned 0.31.6, so the guard stayed until the bump (2026-10-17; the
engine now pins MLX Swift 0.32.4, `third-party/orvlet-engine/sources.json`). The bump was a separate
change because:

- All five engine patches to mlx-swift fail exact application on 0.32.3, checked with the
  repository's own `applyExactPatch`: memory-mapped loading, the Metal binary archive
  (`device.h`/`device.cpp`), and SDPA vector 192/128 (`.cpp`/`.metal`).
- The pinned mlx-swift-lm (`ee673d6`) requires `.upToNextMinor(from: "0.31.6")`. It would need a
  newer revision, and its four engine patches would need rebasing.
- Every model family would need a regression run.

## Affected engine shapes

The derived row window for a given K and N is `ceil(4,194,304 / N) ≤ M ≤ K / 3`.

| Projection | K | N | Window (rows) | Real rows |
| --- | --- | --- | --- | --- |
| FLUX.2 Klein 4B single-stream `proj_out` | 12,288 | 3,072 | 1,366–4,096 | 1,536 at 512²; 4,608 at 1,024² (outside) |
| FLUX.1 single-stream `proj_out` (attention + MLP, 3,072 + 12,288) | 15,360 | 3,072 | 1,366–5,120 | dev: 1,536 at 512², 2,816 at 768², 4,608 at 1,024²; schnell (256 text tokens): 1,280 at 512² (outside), 4,352 at 1,024² |
| FLUX.1 double-stream image `ff.proj_out` | 12,288 | 3,072 | 1,366–4,096 | 1,024 at 512² (outside), 4,096 at 1,024² |
| Dense LLM `down_proj`, 7–8B class (Llama 3 8B, Mistral 7B: 14,336 → 4,096; Qwen3 8B: 12,288 → 4,096) | 12,288–14,336 | 4,096 | 1,024–4,778 | prefill chunks of 1,024 or more (the default chunk is 512) |
| Dense LLM `down_proj`, 70B class (28,672 → 8,192) | 28,672 | 8,192 | 512–9,557 | every prefill chunk of 512 or more, including the default |
| T5-XXL `wo` | 10,240 | 4,096 | none (K < 3 × N) | not affected |
| Stable Diffusion 1.x/XL UNet, CLIP text encoders | ≤ 5,120 | — | none (K < 10,240) | not affected |
| Quantized LLM/MoE projections, MoE gather projections | — | — | other kernels | not affected (measured) |

## The former guard and its removal

From 2026-10-11 to 2026-10-17, `MLXNAXSplitKGuard` mirrored 0.31.6's Case 2 for bfloat16/float16 and
split the reduction of routed shapes into float32-summed chunks of at most 8,192. It wrapped FLUX.1's
two wide projections and FLUX.2 Klein's wide projections, and replaced exposed MLX-LM `Linear`,
`LoRALinear` and `DoRALinear` layers after loads and adapter swaps.

MLX Swift 0.32.3 fixed the kernel, and the guard was removed with the bump: FLUX.1, Klein and adapter
swaps call plain `Linear` layers again. Under MLX core 0.32.2 the guard's predicate would no longer
have matched MLX's routing either: 0.32.2 routes more shapes to the reworked kernel. Its K ≥ 3 ×
max(M, N) and small-shape K > 2 × max(M, N) rules have no M × N or K ≥ 10,240 floor.
`MLXNAXSplitKGEMMRegressionTests` keeps every engine shape above, plus shapes only the newer rule
routes, on the plain path against a float32 reference. A future MLX regression therefore fails a
test, not an image.

## Verification

Executed on 2026-10-11 (ledger-q13 worktree, Apple M5 Max `applegpu_g17s`, macOS 27, through
the build lane; `swift.sh` is
`node packages/desktop/scripts/run-orvlet-engine-swift.mjs`):

- `lane.sh build ledger-q13 -- timeout 1800 swift.sh build --build-tests`: exit 0 (after each change).
- `lane.sh run ledger-q13 -- timeout 900 swift.sh test --skip-build --filter
  'MLXNAXSplitKGEMMProbeTests|Flux2KleinGEMMWorkaroundRow1414Tests'`: 7 tests and 21 cases pass.
  Max |error| against a float32 reference, plain MLX call → guarded (max |y| 5–9):

  | Shape | Routed | Plain | Guarded |
  | --- | --- | --- | --- |
  | Klein 4B single `proj_out` 512², 1,536 × 12,288 → 3,072 | yes | inf | 0.029 |
  | FLUX.1 dev single `proj_out` 512², 1,536 × 15,360 → 3,072 | yes | 581 | 0.034 |
  | FLUX.1 schnell single `proj_out` 512², 1,280 × 15,360 → 3,072 | no | 0.019 | 0.019 |
  | FLUX.1 dev single `proj_out` 768², 2,816 × 15,360 → 3,072 | yes | 17,025 | 0.030 |
  | FLUX.1 schnell single `proj_out` 1,024², 4,352 × 15,360 → 3,072 | yes | 10.1 | 0.036 |
  | FLUX.1 dev single `proj_out` 1,024², 4,608 × 15,360 → 3,072 | yes | 9.9 | 0.035 |
  | FLUX.1 image `ff.proj_out` 512², 1,024 × 12,288 → 3,072 | no | 0.016 | 0.016 |
  | FLUX.1 image `ff.proj_out` 1,024², 4,096 × 12,288 → 3,072 | yes | 8.1 | 0.029 |
  | T5-XXL `wo`, 1,024 × 10,240 → 4,096 | no | 0.016 | 0.016 |
  | Llama 3 8B `down_proj`, chunk 512 (512 × 14,336 → 4,096) | no | 0.016 | 0.016 |
  | Llama 3 8B `down_proj`, chunk 2,048 | yes | 578 | 0.031 |
  | Llama 3 8B `down_proj`, chunk 2,048, float16 | yes | 12,041 | 0.0038 |
  | Qwen3 8B `down_proj`, chunk 1,024 (1,024 × 12,288 → 4,096) | yes | 8.2 | 0.028 |
  | Llama 3 70B `down_proj`, chunk 512 (512 × 28,672 → 8,192) | yes | 12.6 | 0.031 |
  | Klein (existing suite) 2,048 / 4,096 / 4,608 × 12,288 → 3,072; 1,024 × 12,288 → 4,096 | yes / yes / no / yes | inf / inf / 0.016 / 556 | 0.030 / 0.030 / 0.016 / 0.028 |

  Every shape the predicate routes was wrong on the plain call. Every shape it does not route was
  correct. 4-bit quantized `quantizedMM` (Llama 3 8B `down_proj` chunk 2,048; FLUX.1 single
  `proj_out` 512²) and sorted `gatherMM` / `gatherQuantizedMM` (2,048 tokens, 12,288 → 3,072)
  were correct, with error 0.016 at max |y| 5.6–6.8.
- `lane.sh run ledger-q13 -- timeout 900 swift.sh test --skip-build --filter
  'ImageParityTests|Flux2Klein|DiffusionLoRA|AdapterHotSwap|AdapterStack'`: 30 tests in 11 suites
  pass. The model-gated cases (image parity references, Klein real/parity, trained adapters)
  skipped because their variables were unset.
- After the adapter and partial-tree changes: `lane.sh run ledger-q13 -- timeout 900 swift.sh test
  --skip-build --filter 'MLXNAXSplitK|Flux2KleinGEMMWorkaround|AdapterHotSwap|AdapterStack|ImageParityTests|DiffusionLoRA|DraftModel|Speculative'`:
  66 tests in 20 suites pass. In `MLXNAXSplitKGuardAdapterTests`:
  - At the routed Klein shape (1,536 × 12,288 → 3,072, rank 8), MLX-LM's `LoRALinear` gave inf
    (42,750 in an earlier run). The guarded layer gave 0.041 and its fused layer 0.031, at max |y| 5.8.
  - The DoRA port matches MLX-LM's `DoRALinear`, both unfused and fused.
  - A `layers` array where only index 1 qualifies is updated without a gap.
  - A bfloat16 tiny Qwen3 with an exposed `down_proj` (10,240 → 64) went through
    `EngineAdapterStack.replacing`: install, swap and detach. After each step its down projections
    were the guarded classes, and its logits matched MLX-LM's own classes on the same weights.
- `lane.sh run ledger-q13 -- timeout 1200 env ORVLET_ENGINE_TEST_FLUX2_KLEIN=<row 1414 kref2>
  swift.sh test --skip-build --filter Flux2KleinParityRow1414Tests`: pass with the real Klein 4B at
  512², 4 steps, unchanged from row 1414. Prompt-embeds cosine 0.99992, first prediction cosine
  0.99974, VAE mean abs error 0.0016, pipeline image mean abs error 0.0408, centred cosine 0.932.

Not run:

- Real FLUX.1 generation (no FLUX.1 pack on this Mac). Real dense bfloat16 LLM prefill through
  `MLXEngine` load (no dense 7B/70B bfloat16 pack is downloaded, and disk is limited). The
  `MLXEngine` load and draft-load calls are covered only by the `install(on:)` tests. The hot-swap
  path is covered by `EngineAdapterStack.replacing` on a tiny model, not by an engine process.
- Klein real generation through `POST /v1/images/generations` (row 1414 ran it with the old helper).
- Speed of the guarded shapes against the plain kernel.
- The engine's own test suite on MLX Swift 0.32.3. The standalone probe ran instead:
  `lane.sh build ledger-q13 -- timeout 1800 swift build -c release` and
  `lane.sh run ledger-q13 -- timeout 600 .build/release/NAXProbe` both exited 0, with 0 of 16
  engine shapes and 0 of 53 newly routed shapes wrong.
- `node scripts/licenses.mjs notices`. The mlx-swift-lm adaptation is recorded in
  `third-party/copied-components.json` with its MIT license file, but `THIRD-PARTY-NOTICES.md` and
  `third-party/inventory.json` were not regenerated.
- `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check` (Swift-only change; the coordinator runs
  the full gate after merging).

### Bump verification (2026-10-17, branch `work/mlx-0.32.3`)

Executed on the M5 Max. The baseline is `main` at MLX
Swift 0.31.6, built in a temporary worktree. Each suite ran in its own process
(`--no-parallel`), because full-suite runs on both builds were cut short. Two pre-existing tests
crash the test process (`NativeGDNRecurrentReplayTests`, and SIGPIPE from an in-process network
test), and a baseline full run stalled on GPU tests.

- Engine build with tests: exit 0. `node packages/desktop/scripts/orvlet-engine-runtime-identity.mjs`:
  bound (`71382722…`).
- `MLXNAXSplitKGEMMRegressionTests` 5/5 on the plain path: all engine shapes, quantized, gather and
  newly routed shapes. `NativeNVFP4HeaderOverflowRow1584Tests` 4/4. `Flux2AdapterTrainingRow1559Tests`
  9/9. `MetalShaderBundleV153Row1208Tests` 2/2 (archive under `mlx-swift-0.32.3`).
- Real FLUX.2 Klein 4B at 512², 4 steps, against the row 1414 diffusers reference, guard removed:
  pass. Prompt-embeds cosine 0.99992, first prediction 0.99975, VAE 0.0016, image mean abs error
  0.0375, centred cosine 0.943. With the guard on 0.31.6 these were 0.0408 and 0.932.
- 43 further suites compared with the baseline: identical outcomes. These include adapters,
  diffusion LoRAs, image parity, the Klein unit suites, embedding identity, GLM-5-Next vision, the
  Naive-N0.5 attention/cache/prefill suites, Prism, megakernel, MTP chain drafter, Qwen
  architecture, ISQ and phase admission. Thirteen of them are real Qwen3-0.6B model suites:
  runtime parity 23/23, serving, sampling, structured output, tool-call constraints, prefill
  chunks, cache and reasoning, adapter stacks, low-bit quantization and stop sequences. The
  failures both builds share predate the bump: consolidation losses in Prism, MTP, GDN, ISQ load
  settings, embedding identity, Naive-N0.5 indexer chunking and two FLUX/GGUF flash tests.
- Fixed for the bump: the ISQ streaming loader now reads through the GPU-stream memory-mapped
  loader. Its CPU-stream copy computed one float16 ulp off the stock loader under 0.32. The
  head-width admission test now uses width 112, which is not fused.

Resolved 2026-10-18 (was: blocks merging): `MLXContinuousBatchV153Row1199Tests` failed only on
0.32.3 — batched greedy output for Qwen3-0.6B-4bit diverged from serial after ~10–35 tokens,
fluent but different, breaking the exact-parity contract in
specs/orvlet-engine-mlx-continuous-batching-v153-row-1120.md. Root cause: MLX 0.32 added a
`qmv_wide` quantized-matmul kernel used only for M≥2 (`dispatch_qmv` in
`mlx/backend/metal/quantized.cpp`; `use_qmv_wide` allows affine on architecture gen ≥ 15). Its
K-reduction order rounds ~1 bf16 ulp away from the M=1 `qmv` kernel, so every batched quantized
projection differed from its serial twin; "quantized matmuls stay on `qmv`" was true only above
the kernel-variant level. Measured with the new `MLXBatchLogitProbeTests` (bf16 scales, as in
the checkpoint): M=3-vs-M=1 quantized delta 0.031–0.063 at |y| 5–11 across all Qwen3-0.6B
projection shapes, plain bf16 matmul delta 0, scalar-vs-array-offset RoPE delta 0; teacher-forced
real-model batched logits differed by up to 0.58. `patches/mlx-swift-quantized-kernel-parity-rows-1120-1280.patch`
disables the `qmv_wide` route so all rows use the M=1 kernel; the probe then measures delta 0
bit-for-bit at every shape and step, and `MLXContinuousBatchV153Row1199Tests` passes
(batched greedy == serial for both survivor rows, cancellation row-local). The probe suite keeps
these as assertions. Cost: M=2–8 quantized decode keeps the pre-0.32 qmv kernel instead of the
wider one; correctness of the parity contract takes precedence.

Also resolved 2026-10-18: `MLXBatchedPrefixReuseV153Row1280Tests` failed on the unpatched 0.32.3
branch (verified with and without the `qmv_wide` hunk): prefix-reuse batched text diverged from
cold serial text. Root cause: MLX 0.32's new `qmm_splitk` prefill route (`QuantizedMatmul::eval_gpu`,
M ≥ vector_limit, transposed, B=1) sums K in split partials, so a prefill row's rounding depends
on its chunk length — cold whole-prompt prefill and prefix-reuse suffix prefill no longer agree
closely enough for exact greedy equality. The same parity patch also disables that route,
restoring the pre-0.32 plain `qmm` prefill; the suite passes. Note plain `qmm` vs `qmv` still
differ by ~1 ulp across the dispatch boundary (true on 0.31.6 as well; printed by the probe's
shape diagnostic) — the accepted contract is the real-model exact-text suites, not op-level
bit-equality across that boundary.

Not run: the full engine suite to completion on either build; Electron; release `bench`; real
dense bfloat16 LLMs; GGUF models.
