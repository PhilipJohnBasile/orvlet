# Orvlet Engine: Opt-In W4A8 INT8-Activation Prefill on Apple M5 Matrix Units (Row #2152)

## Acceptance Criterion

> On an M5-class Mac an opt-in W4A8 prefill path reads a 4K prompt at least 1.3x faster than the
> half-precision matrix-unit path, gated by a logit-difference check, and stays off by default.

Prior receipt `docs/parity-workstreams/receipts/w37-20261030/2152` and
`specs/orvlet-engine-w4a8-prefill-row-2152.md` established that pinned MLX v0.32.4 contains only
weight-side quantization (`quantizedMM` with FP16/BF16 activations) and zero W4A8 / INT8-activation
dispatch. This specification defines Orvlet's clean-room Metal W4A8 prefill pipeline in
`packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeW4A8Prefill.swift`.

## Strict Default-Off & Chip Eligibility Policy

1. **Default-Off Everywhere**:
   - `EngineOptions.w4a8Prefill` defaults to `false` (absent in JSON decodes as `false`).
   - `ORVLET_ENGINE_W4A8_PREFILL` must equal `"1"` to opt in via environment; any other value or
     absence keeps W4A8 prefill disabled.
   - `NativeFlintRuntimeOptions.w4a8Prefill` defaults to `false`.
   - When disabled (the default), no `QuantizedLinear` layers are wrapped and prefill dispatches the
     existing FP16/BF16 path with zero behavioral or performance change.
2. **Apple M5+ Hardware Gate**:
   - Even when explicitly opted in, W4A8 prefill activates ONLY when `ChipProfile.generation >= 5`
     (`ChipProfile.Family.m5` or `.m6`, explicitly excluding `.a18Pro` / MacBook Neo and
     `.unknown`) and Metal 4 tensor ops are available on the active GPU device (`hasGPUTensorOps`,
     Apple10+ family on macOS 26+).
   - On M1–M4, A18 Pro, or unknown profiles, opt-in requests safely refuse W4A8 activation, record
     the refusal reason in telemetry, and remain on the standard FP16/BF16 prefill path.

## Metal Kernel Architecture

### 1. Dynamic Per-Group INT8 Activation Quantizer (`orvlet_quantize_act_int8_adapt_v1` / `orvlet_quantize_act_int8_v2`)

- **Trigger threshold**: `M >= prefillMinTokens` (`64`). Decode and speculative verify blocks
  (`M < 64`) bypass quantization and W4A8 GEMM completely and execute untouched on FP16/BF16.
- **Inline Threadgroup Unpack for Small/Medium Prefill (`M <= inlineUnpackMaxRows = 384` or non-256-aligned `K`)**:
  - Dense 4-bit affine and MXFP4 prefill dispatches with `M <= 384` (or `K % 256 != 0`) unpack
    packed 4-bit weights directly into `threadgroup int8_t W_tg` inside the MPP `matmul2d` GEMM
    (`orvlet_w4a8_nax_inline_v1` / `orvlet_w4a8_nax_inline_mxfp4_v1`), eliminating the transient
    `[N, K]` global INT8 weight buffer and cutting weight HBM traffic by 2.5x–5x.
  - Large dense affine prefill (`M > 384`, `K % 256 == 0`) retains the adaptive `BK = 256` NAX
    macro-block path where the unpack amortizes across many output row tiles.
- **Exact MXFP4 → INT8 NAX Conversion (`arXiv:2611.00486`)**:
  - `NativeW4A8Prefill.supports` also admits 4-bit `.mxfp4` layers (`groupSize == 32`,
    `biases == nil`, `scales.dtype == .uint8` E8M0, `K % 64 == 0`, `N % 8 == 0`).
  - Every FP4 E2M1 codebook value `{0, ±0.5, ±1, ±1.5, ±2, ±3, ±4, ±6}` scales by exactly `2x`
    into exact `int8_t` `{0, ±1, ±2, ±3, ±4, ±6, ±8, ±12}` with group scale `0.5 * e8m0(scale)`
    (`maxDiff == 0.0` conversion error versus FP32 reference dequantization) and zero affine bias
    overhead.
- **Inputs**: `[M, K]` row-contiguous `half`, `bfloat16_t`, or `float` activations, with group size
  `G` matching the 4-bit weight `groupSize` (`32` or `64`).
- **Adaptive per-group scaling with strict outlier isolation**:
  - For dense `K % 256 == 0` NAX prefill (`orvlet_quantize_act_int8_adapt_v1`), each 32-lane
    simdgroup scans one 256-element macro-block (`4` groups of `64` or `8` groups of `32`) via
    vectorized `uint4` loads and `simd_shuffle_xor` reductions with zero barriers.
  - Normal macro-blocks (`blk_max <= 6 * blk_min`) emit a coalesced `[K / 256, M]` FP32 block scale
    `xs_blk_t` so the GEMM executes one `BK = 256` Neural Accelerator pass per macro-block.
  - Any macro-block containing a channel outlier (e.g., Flint Layer 46 `~3e6` BF16 activations)
    strictly quantizes each `G`-element group with its own scale into coalesced `[K / G, M]`
    `xs_grp_t` and sets `xs_blk_t[b, m] = -1.0f` to trigger exact per-group `BK = G` accumulation
    for that tile block with zero host synchronization.
  - Non-256-aligned `K` and MoE `SwitchGLU` paths quantize strictly per `G`-element group via
    `orvlet_quantize_act_int8_v2`.
- **Outputs**:
  - `qx`: `[M, K]` symmetric `int8_t` in `[-127, 127]` (`1` byte/element), coalesced `uint2` stores.
  - `xs_blk_t` / `xs_grp_t` (or `x_scales`): FP32 scales (`amax / 127.0f`, or `0.0f` when `amax == 0`).
  - `x_sums`: `[M, K / G]` per-group activation sums stored in BF16 (full FP32 exponent range
    `~3.4e38`, zero `half` overflow even at `~3e6`) for the hoisted MPP bias epilogue, or FP32 for
    the `simdgroup8x8` and `SwitchGLU` kernels.

### 2. High-Throughput Adaptive Per-Group W4A8 Tiled Metal GEMM (`orvlet_w4a8_prefill_gemm_v2`)

- **Contiguity & Clamping**: Every W4A8 Metal kernel enforces `ensureRowContiguous: true` and clamps
  quantized INT8 activations to `[-127, 127]`.
- **Zero Resident Weight Expansion & Outlier-Exact 4-Bit Unpack**:
  - Resident model weights remain strictly packed 4-bit affine `uint32` (`NativeW4A8QuantizedLinear`
    and `NativeW4A8QuantizedSwitchLinear` never duplicate weights in resident memory).
  - For dense `K % 256 == 0` NAX prefill (`orvlet_unpack_w4_adapt_i8_v1`), a transient per-call
    simdgroup unpack reads packed 4-bit `uint32` words and signed `w_scales` per 256-weight
    macro-block: normal blocks (`ws_max <= 8 * ws_min`) rescale `[-8, 7]` into `int8_t [-120, 120]`
    (`ws_blk = ws_max / 15`, preserving 5–7 bits of precision for 4-bit weights across both positive
    and negative affine scales), while blocks with large weight-scale jumps unpack exact `q - 8`
    with exact per-group `ws_grp_t` and signal `ws_blk_t[b, n] = -1.0f`.
  - Centered per-group biases `wb = fma(8.0f, ws, float(w_biases))` are emitted in `[N, K / G]`
    BF16 for a single hoisted MPP `matmul2d` bias epilogue.
- **Per-Group FP32 Matrix-Unit Accumulation**:
  - **M5+ Neural Accelerator Path (`naxPerGroup`)**: Uses `BM = 64`, `BN = 64`, `SM = 32`,
    `SN = 32` (`4` simdgroups), 8-wide L2 tile swizzle, `mode::multiply` (zero accumulator clearing),
    and static interior tensor extents. Normal macro-blocks run one `BK = 256` `int8_t x int8_t ->
    int32_t` MPP `matmul2d` pass; any simdgroup tile block where `simd_any(xs_blk_t < 0 || ws_blk_t < 0)`
    seamlessly drops into exact per-group `BK = G` (`64` or `32`) MPP passes using `xs_grp_t` and
    `ws_grp_t`. All scale products accumulate in `float32`, followed by the hoisted BF16→FP32 MPP
    `x_sums @ wb^T` bias epilogue and a single cast to `[M, N]` FP16/BF16 output.
  - **Portable Fallback (`simdgroup8x8`)**: Unpacks exact `q - 8` inline into threadgroup `half`
    tiles (`[-127, 127]` and `[-8, 7]`, never overflowing `half`) via `simdgroup_multiply_accumulate`
    and applies per-group `float32` scaling and bias correction.

### 3. Opt-In MoE `SwitchGLU` W4A8 Prefill Support (`NativeW4A8QuantizedSwitchLinear`)

- `NativeW4A8QuantizedSwitchLinear: SwitchLinear, Quantized` wraps eligible 4-bit affine
  `QuantizedSwitchLinear` modules inside `SwitchGLU` / `FusedGateUpSwitchGLU` layers (e.g., Flint
  and Qwen3-MoE routed experts) sharing the original packed `weight`, `scales`, `biases`, and
  optional `bias` arrays with zero weight duplication.
- **Prefill-Only Threshold**: Only engages W4A8 when `sortedIndices == true` and total routed rows
  `totalRows >= NativeW4A8Prefill.prefillMinTokens` (`128`) on GPU FP16/BF16; decode and short
  sequences bypass W4A8 completely and call `MLX.gatherQuantizedMM` directly.
- **Zero-Sync GPU Grouped Dispatch**:
  - `orvlet_w4a8_switch_tiles_v1`: binary-searches sorted `indices` across all `numExperts` on GPU
    and emits compact `(expert, row0, count)` tile descriptors (at most `ceil(totalRows / BM) + numExperts`)
    with zero GPU→CPU synchronization.
  - `orvlet_w4a8_switch_gemm_v1`: runs the identical per-group inline-unpack MPP W4A8 GEMM over
    each active expert tile, reading each expert's 4-bit weights directly into threadgroup `W_tg`.
- **Gate Coverage**: `installIfEnabled` probes every distinct `QuantizedLinear` AND
  `QuantizedSwitchLinear` shape before replacing modules, then runs the 128-token full-model
  forward logit gate; any failure reverts both `QuantizedLinear` and `QuantizedSwitchLinear`
  wrappers cleanly back to their originals.

## Load-Time Logit-Difference Safety Gate

Before enabling W4A8 prefill on a loaded model:

1. Run a bounded per-shape calibration pass comparing W4A8 prefill outputs against the FP16/BF16
   reference path (`quantizedMM`) per unique weight shape at `M >= 128`.
2. When loaded inside `MLXEngine` with a tokenizer, additionally run a **full-model forward logit
   gate** on a deterministic `M = 128` token prompt, comparing final-token logits before and after
   installing `NativeW4A8QuantizedLinear` across all model layers (catching cross-layer drift and
   real-activation outliers that synthetic per-layer Gaussian probes cannot see).
3. Verify all three gate criteria on both per-shape probes and the full-model forward check:
   - Finite outputs (no `NaN` or `Inf`),
   - Maximum absolute logit difference `<= maxLogitDifference` (default `0.5`) and mean absolute
     logit difference `<= meanLogitDifference` (default `0.05`),
   - Top-1 argmax token preservation (`top1Match` on clear-margin rows and full-model final logits).
4. **Fail-Closed Fallback**: If any per-shape or full-model criterion fails (or an exception
   occurs), any tentatively wrapped layers are immediately reverted back to their original
   `QuantizedLinear` modules, the measured max/mean drift, top-1 agreement, and failure reason are
   recorded in `NativeW4A8Prefill.Status` telemetry, and the model stays on the FP16/BF16 prefill
   path.

## Engine & Model Plumbing

- `EngineOptions.w4a8Prefill` (`@AbsentAsFalse var w4a8Prefill: Bool = false`, mirrored in
  `packages/shared/src/orvlet-engine.ts` `orvletEngineOptionsSchema`).
- `EngineEffectiveFlags.known` includes `"ORVLET_ENGINE_W4A8_PREFILL"`.
- `EngineStatus.LoadedModel.w4a8Prefill` (`NativeW4A8Prefill.Status`) reports `{ optedIn,
  eligibleChip, active, gatePassed, wrappedLayers, probedShapes, maxLogitDiff, meanLogitDiff,
  top1Match, fallbackReason }`.
- `NativeW4A8QuantizedLinear: QuantizedLinear` wraps eligible 4-bit affine `QuantizedLinear`
  modules via `EngineOQQuantizer.replaceModules` inside `MLXEngine.loadModel` only after opt-in,
  chip eligibility, and the load-time logit-difference gate succeed, and updates
  `NativeFlintRuntimeOptions.w4a8Prefill`.
