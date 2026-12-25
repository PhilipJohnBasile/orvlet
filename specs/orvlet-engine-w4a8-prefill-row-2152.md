# Orvlet Engine: opt-in W4A8 int8 prefill on M5 matrix units (row 2152)

## Row text

On an M5-class Mac an opt-in W4A8 prefill path reads a 4K prompt at least 1.3x faster than the
half-precision matrix-unit path, gated by a logit-difference check, and stays off by default.

Owner priority 2026-10-26. The row's notes ask for the path to be implemented as Orvlet Metal
kernels or Swift (no dependency-pin mechanism was required for this row; the 2026-10-29 MLX
v0.32.4 / llama.cpp b11860 bump was separately owner-approved and is not, by itself, this row).

## Status: Implemented (2026-11-20) — See [specs/orvlet-engine-w4a8-prefill-row2152.md](orvlet-engine-w4a8-prefill-row2152.md)

The complete design, Metal kernel contract (`orvlet_quantize_act_int8_v1` and
`orvlet_w4a8_prefill_gemm_v1`), strict default-off / Apple M5+ chip policy, load-time
logit-difference safety gate, and telemetry contract are specified in
[`specs/orvlet-engine-w4a8-prefill-row2152.md`](orvlet-engine-w4a8-prefill-row2152.md) and
implemented in `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeW4A8Prefill.swift`.

## Background Notes (2026-10-29)

Hardware: this Mac is an **Apple M5 Max** (`sysctl -n machdep.cpu.brand_string`), so the row's
hardware gate is met. The comparison baseline — the half-precision matrix-unit path — is the
engine's fused attention/prefill path on this pin (specs/orvlet-engine-matrix-unit-prefill-row-2127.md).

What the approved pin bump does and does not provide, verified against the checked-out MLX
v0.32.4 sources at `packages/desktop/native/orvlet-engine/.build/checkouts/mlx-swift/Source/Cmlx/mlx`:

- MLX v0.32.4 quantizes **weights** (affine `quantize`/`quantizedMM` for bits 1–8) and ships no
  int8-activation (A8) quantized matmul: `grep` finds no `w4a8`/`a8_w4` kernels under
  `mlx/backend/metal/kernels/`, no activation-int8 dispatch in `mlx/backend/metal/quantized.cpp`,
  and `mlx/quantized.h` exposes weight-side quantization only.
- Therefore a W4A8 prefill (4-bit weights, int8 activations through the M5 matrix units) requires
  **new Orvlet Metal kernels or Swift** exactly as the row's notes say: per-group/per-token int8
  activation quantization, a W4A8 GEMM for the prefill shapes, and the engine plumbing below.

## Planned behaviour (unchanged by this note)

- Opt-in (default **off**), e.g. `NativeFlintRuntimeOptions.w4a8Prefill = false` or an engine
  option with the same shape as `matrixUnitPrefill`.
- Eligible prefill GEMMs run the W4A8 kernels only after a **logit-difference check** against the
  half-precision path passes on the loaded model (a load-time probe in the spirit of
  `MLXRowExactQuantizedMatvec.install`), and the run reports which path served it.
- Proof: real weights from `~/.orvlet/models`, 4K prompt, W4A8 time ≥ 1.3x faster than the
  half-precision matrix-unit path, logit difference inside the declared tolerance, default-off
  verified by the same suite with no option set.

## Executed (2026-10-29)

- `sysctl -n machdep.cpu.brand_string` → `Apple M5 Max` (hardware gate met).
- Absence checks against the approved pin's checkout: `grep -rn "w4a8\|a8_w4" mlx/` and
  `grep -rln "a8_w\|activation.*int8\|int8.*activation" mlx/backend/metal/kernels/` → no matches;
  `grep -n "bits == 8" mlx/backend/metal/quantized.cpp` → no matches.
- Receipt: `docs/parity-workstreams/receipts/pinbump-20261029/row2152/` (PARTIAL).

## Not run / what remains

- The int8-activation quantizer and W4A8 GEMM Metal kernels do not exist yet; nothing was
  measured for this row. The 1.3x claim, the logit gate and the default-off state are unproven.
- Decision recorded with the 2026-10-29 lane: this was not implemented in the pin-bump lane
  because the bump does not supply the kernels and a from-scratch Metal GEMM with real-weight
  logit qualification is its own work item; it needs its own spec-first pass (kernel design
  section above) and its own receipt.
