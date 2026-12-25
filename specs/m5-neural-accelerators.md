# M5 Neural Accelerators and Apple M5 Max Silicon Unlocking (row 2527)

On an M5-family Mac MLX uses the GPU Neural Accelerators (NAX kernels) for large matmul, quantized matmul,
gated-delta recurrence and attention with no Orvlet setting. Measured speedups over the GPU-only path are
recorded in `docs/parity-workstreams/receipts/row2527-20261105-n4c-media/results.md`. The GPU-only path is
forced with `MLX_METAL_GPU_ARCH=applegpu_g16s` for comparison runs only; Orvlet never sets it.
Media that do not run on MLX (PyTorch-MPS video, ggml music, 3D) have no Neural Accelerator path and no
speedup is reported.

## Verified Apple M5 Max Silicon Capabilities (`applegpu_g17s`, macOS 27)

Live hardware probing on the reference Apple M5 Max (128 GiB unified memory, 40-core `applegpu_g17s`,
18 CPU cores, macOS 27.2.1 / Xcode 27.1) establishes the following active vs. hardware-absent features:

- **GPU Neural Accelerators (Metal 4 / 4.1, `MTLGPUFamilyApple10`)**:
  - Hardware NAX matrix units active in MLX (`is_nax_available() == true`, Metal 4.1 JIT pipelines cached in
    Orvlet's `MTLBinaryArchive`), Orvlet's custom Metal 4 `mpp::tensor_ops::matmul2d` kernels (JANGH
    `nax128SplitX`, opt-in W4A8 `int8_t x int8_t -> int32_t`, Flint matrix-unit prefill), and `llama.cpp`
    (`GGML_METAL_HAS_TENSOR=1` with `fa_tensor.metal` and `mul_mm.metal` on Metal 4.0).
  - Under Metal 4.1 (`macOS 27.0+`), `MTLTensor` + `mpp::tensor_ops::matmul2d` also compiles and executes
    `int4b_format`, `uint4b_format`, `int2b_format`, `metal_fp4_e2m1_format`, `metal_fp8_e4m3_format`, and
    `metal_fp8_e5m2_format` on `applegpu_g17s` (measured 36–48 TFLOPS via NAX lowering, vs. 48–53 TFLOPS
    for `half` and 66–73 TFLOPS for `int8_t`). Because FP8 does not exceed FP16 hardware throughput on
    M5 Max, `ChipProfile.hasNativeFP8TensorOps` remains `false` on M5 (reserved for M6+ native-rate FP8 MMA),
    while Metal 4.1 `MTLTensor` low-bit format availability is reported separately in live hardware capabilities.
- **CPU Matrix and Vector ISA**:
  - Active: `FEAT_SME`, `FEAT_SME2`, `FEAT_SME2p1`, `FEAT_SME_B16B16`, `FEAT_SME_F16F16`,
    `FEAT_SME_F64F64`, `FEAT_SME_I16I64`, 512-bit SME streaming vector length (`hw.optional.arm.sme_max_svl_b = 64`),
    `FEAT_BF16`, `FEAT_FP16`, `FEAT_I8MM`, `FEAT_DotProd`, `FEAT_FHM`, `FEAT_LSE2`, `FEAT_WFxT`, `FEAT_MTE4`.
  - Both MLX (`MLX_USE_ACCELERATE` / BNNS) and `llama.cpp` (`GGML_USE_ACCELERATE`) dispatch CPU dense matrix
    operations through Apple Accelerate on SME/SME2 while keeping static `libggml-cpu.a` portable across
    M1–M6 Apple Silicon Macs (no unguarded M4/M5-only instructions in static archives).
  - Hardware-absent on M5 Max CPU (`sysctl = 0`): `FEAT_FP8`, `FEAT_FPMR`, `FEAT_SME_F8F16`,
    `FEAT_SME_F8F32`, `FEAT_SME_LUTv2`, `FEAT_LUT`, `FEAT_FAMINMAX`.
- **CPU Core Topology**:
  - M5 Max exposes `hw.perflevel0.name = "Super"` (6 cores, 16 MB L2) and
    `hw.perflevel1.name = "Performance"` (12 cores, 8 MB L2), with zero efficiency cores.
- **Precision Policy**:
  - `EngineMain` preserves `MLX_ENABLE_TF32=0` by default when unset because BERT analysis and encoder
    rerankers require full float32 precision (`NativeBertTasks`, `NativeEncoderReranker`). FP16 and BF16
    models always dispatch to NAX regardless of `MLX_ENABLE_TF32`.

## Unlocked MLX v0.32.4 Engine Patches (Pinned `mlx-swift @ dbce77f5973f`)

Orvlet carries exact, SHA-256-verified local patches on top of pinned MLX v0.32.4 for M5 Max performance
and correctness defects discovered in prior MLX work that remain absent from MLX v0.32.4:

1. **Per-op Metal completion-handler elimination (`device.h`, `device.cpp`, `eval.cpp`; upstream PR #4048)**:
   `gpu::eval` previously allocated an `unordered_set` and called `MTL::CommandBuffer::addCompletedHandler`
   on every non-committing GPU op (up to 50 closures per command buffer on M5 Max). Retained input/sibling
   `array::Data` buffers are now deduplicated in `CommandEncoder::hold_buffer` (still excluding donated
   outputs so allocator reuse is unchanged) and released once when `CommandEncoder::commit` completes.
   Output values are bitwise identical.
2. **Unlock `D=512` causal NAX attention (`attention_nax_dsplit`) from 256 query blocks (`scaled_dot_product_attention.cpp`)**:
   In MLX v0.32.4, `ScaledDotProductAttention::use_fallback` hardcodes `min_query_blocks = 1024` for
   `head_dim == 512`, forcing 16-head `D=512` prefill (Gemma 4 global attention) at `qL = 1024..2047`
   (`query_blocks = 512..1008`) onto the unfused `matmul + softmax + matmul` fallback (1.8x–2.2x slower on
   Apple M5 Max and allocating up to 244 MiB of intermediate scores per layer). Lowering the threshold to
   `256` query blocks (`MLX_SDPA_D512_MIN_QBLOCKS`, default `256`) unlocks `attention_nax_dsplit` for
   `H >= 8, qL >= 1024` on M5 Max: measured 1.35x faster at `H=8, qL=1024` (`0.749 ms` vs `1.014 ms`),
   1.79x–2.17x faster at `H=16, qL=1024` (`0.901–1.093 ms` vs `1.957 ms`), and 1.90x–2.12x faster at
   `H=16, qL=2000` (`2.798–3.122 ms` vs `5.942 ms`), with `max|err| < 0.0006` vs float32 reference and
   `0` non-finite values. Can be toggled back to stock `1024` via `MLX_SDPA_D512_MIN_QBLOCKS=1024`.
3. **Sorted `gather_qmm_rhs_nax` remaining boundary & overflow fixes (`mlx-generated/quantized_nax.cpp`, `quantized.cpp`; PR #3922)**:
   - Compute `sgp_sn` in `int` (`min(int(SN), max(0, (N - (y_col + tn))))`) instead of narrowing
     `N - (y_col + tn)` to `short` before `min`, preventing signed-16-bit wrap and unwritten output columns
     when unaligned `N > 32,767`.
   - Guard both `QuantizedBlockLoader::load_safe` specializations against out-of-bounds packed columns
     (`bi >= src_tile_dim.y || bj * pack_factor >= src_tile_dim.x`) for unaligned `K` tails (`K % 64 != 0`).
   - Route group-size-32 non-affine FP modes (`mxfp4` / `mxfp8`) with unaligned `N % 64 != 0 || K % 64 != 0`
     to the bounded non-NAX `gather_qmm_rhs` fallback.
4. **Compiled multi-output trace orphan leak fix (`mlx/compile.cpp`; PR #3932)**:
   Detach replaced multi-output sibling nodes in `compile_dfs` before moving `new_tape` into `tape`,
   breaking the `ArrayDesc::siblings` reference cycle that otherwise permanently leaked captured constants
   across re-traces.
5. **Exact integer-domain `randint` sampling (`mlx/random.cpp`; PR #3955)**:
   Sample `randint` from 64-bit unsigned integer bits with sign-aware exact interval comparison instead of
   routing bounds through `float32` `uniform()`, eliminating precision loss and missing integers above `2^24`.

## Prior M5/MLX Experiments Audited and Intentionally Not Enabled by Default

- **Ragged causal `attention_nax_dsplit` copy-padding (PR #3842)**: Audited and A/B-measured directly on
  MLX v0.32.4 (`applegpu_g17s`). Upstream MLX v0.32.4 already eliminated the unaligned register-spill cliff
  inside `attention_nax_dsplit` (at `qL=2060` where `query_blocks=1040` enters NAX: `D=256` ragged is `0.96x`
  aligned, `D=512` ragged is `0.91x–1.05x` aligned, `3.195 ms` vs `3.054 ms`), so copying ragged `Q/K/V/O`
  into padded scratch buffers slowed ragged `D=512` down by `1.40x` (`4.479 ms` vs `3.195 ms`). Rejected
  under Orvlet's measured keep/reject gate; the actual `qL=2000` slowdown was `min_query_blocks = 1024`
  (fixed by patch #2 above).
- **Allocator size-class rounding (PR #3886 / #3937)**: Even with the `is_donatable()` slack fix (`patch2`),
  measured `mlx-alloc-ab` runs showed a permanent +2.0% to +2.9% active-memory tax on resident model weights
  while Orvlet already preallocates KV caches and memory-maps weights.
- **Multi-row 2-pass vector SDPA for `8 < qL <= 16` (PR #3838)**: Closed unmerged upstream; lives in
  precompiled `default.metallib` with tight GQA threadgroup constraints (`gqa * min_rows <= 32`) and mixed
  model-dependent results.
- **Single-sort MoE (`ORVLET_ENGINE_SINGLE_SORT_MOE=1`, row 3247)**: Already wired opt-in; measured 0.98x in
  SwitchGLU on M5 Max, so kept opt-in.
- **Indirect NAX MoE (`nax_indirect`) & packed projections**: Measured 0.74–0.88x and 0.98–1.036x on M5 Max
  in an experimental prototype; rejected.
- **`qmv_wide` and `qmm_splitk`**: Remain disabled by `mlx-swift-quantized-kernel-parity-rows-1120-1280.patch`
  to preserve Orvlet's row 1120 batched-vs-serial greedy parity and row 1280 prefix-cache reuse parity.


## Wave B4 execution paths

The shared Core ML utility admission is specified in [Hybrid ANE + GPU Accelerator Pipeline](hybrid-ane-gpu-acceleration.md).
The opt-in Metal 4 submission and bounded GPU-buffer file I/O are specified in
[Metal memory bandwidth](metal-memory-bandwidth.md). Multi-query CPU scoring uses Apple
Accelerate's portable SGEMM entry point and explicit GCD QoS, as described in
[Native cosine top-k](native-cosine-topk-row2836.md). The system selects compute kernels and
schedules CPU cores. These paths make no claim about execution on specific cores or speed.
