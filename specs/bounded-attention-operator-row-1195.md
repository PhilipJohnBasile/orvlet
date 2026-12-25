# Bounded attention operator (ledger row 1195)

## Scope

Orvlet Engine provides one compact, documented attention operator whose whole numeric behavior
fits in one auditable Metal kernel body. It is `EngineBoundedAttention`
(`packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineBoundedAttention.swift`), and its
one-shot caller is `orvlet-engine attention-op`
(`EngineBoundedAttentionCommand.swift`). The kernel is compiled through the pinned `mlx-swift`
`MLXFast.metalKernel` JIT API, the same execution path as the developer `metal-kernel` command
(`mlx-custom-metal-kernels-v153-row-1268.md`), but this is a separate, fixed operator. Callers cannot
supply its source.

This is not a claim that the engine or app has no dependencies, and the operator is not selected for
model inference. Production model attention keeps using MLX's fused attention. The operator exists so
attention numerics, limits, latency, memory and cancellation can be audited and measured in
isolation.

## Operation

Given queries `Q[B, Hq, Lq, D]`, keys `K[B, Hkv, Lk, D]` and values `V[B, Hkv, Lk, D]`, the operator
returns `softmax(scale · Q·Kᵀ + mask) · V` with shape `[B, Hq, Lq, D]` and the input dtype.
Grouped-query attention maps query head `h` to key/value head `h / (Hq / Hkv)`. The causal mask is
bottom-right aligned, matching MLX: query row `i` attends to keys `0 ... i + (Lk − Lq)`. The default
scale is `1/√D`.

One 32-lane SIMD group computes one query row, and each lane owns `D/32` feature columns. Dot
products and the online softmax (running maximum, rescaled denominator and accumulator) are
computed in float32, and the result is rounded once to the output dtype. The kernel source
SHA-256 is reported in every receipt.

## Documented limits

| Limit | Value |
| --- | --- |
| dtype (Q, K and V must match) | `float16`, `bfloat16`, `float32` |
| Rank | 4 for every tensor, matching the declared shape exactly |
| Batch `B` | 1 – 16 |
| Query heads `Hq` | 1 – 128 |
| Key/value heads `Hkv` | 1 – `Hq`, must divide `Hq` |
| Head dimension `D` | 32 – 256, a multiple of 32 |
| Query length `Lq` | 1 – 8192 |
| Key length `Lk` | 1 – 32768 |
| Causal | requires `Lq ≤ Lk` |
| Scale | finite, `0 < scale ≤ 1024` |
| Elements per tensor | at most 2²⁶ |
| Bytes | `(2·|Q| + 2·|K| + |Q|) · dtype size ≤ 1 GiB` (inputs, chunk outputs and their concatenation) |
| Query rows per dispatch (`chunkRows`) | 1 – 1024, default `min(Lq, 256)` |

`validate(_ shape:)` checks all of these on plain integers. The array entry point also checks that
the real arrays have exactly the declared shape and dtype. Both checks run before any output array
is created or any kernel is dispatched. The command validates the shape before it generates inputs,
so a refused request creates no arrays. The process-wide `dispatchCount` lets callers verify that a
refusal dispatched nothing.

## Cancellation and bounded work

Query rows are dispatched in `ceil(Lq / chunkRows)` chunks. Each chunk is evaluated before the
next is encoded. Before each chunk, the operator checks the caller's `shouldCancel` probe and Swift
task cancellation. When cancelled, it throws `cancelled` naming the completed chunk count. At most
one chunk of GPU work is ever in flight, and all partial outputs are released with the call frame.
The command maps SIGINT/SIGTERM to the probe, and `--cancel-after-chunks N` gives a deterministic
in-process cancellation for repeat checks.

## Command

```
orvlet-engine attention-op --batch B --heads Hq --kv-heads Hkv --q-len Lq --kv-len Lk --head-dim D
  [--dtype float16|bfloat16|float32] [--causal] [--scale S] [--chunk-rows N] [--runs 1-50]
  [--warmups 0-10] [--seed N] [--cancel-after-chunks N] [--cpu-reference]
```

Inputs are seeded standard-normal tensors (MLX random key `seed`). The command writes one JSON
receipt to the real stdout:

- **Provenance:** operator ID and version, kernel name and SHA-256, engine version, Metal device
  name, OS version and the `MLX_ENABLE_TF32` setting.
- **Shape and dispatch count.**
- **Per-run samples:** status, chunks completed, wall milliseconds including evaluation, MLX peak
  active bytes, and active and cache bytes after the run.
- **Latency:** median, minimum and maximum of completed runs, plus the median for MLX's fused
  attention on the same inputs.
- **Memory:** active bytes before inputs, input bytes, active bytes with inputs, maximum
  after-run and peak bytes, and active and cache bytes after release.
- **Accuracy:** comparison with MLX's fused attention, and optionally with a float64 CPU reference
  (`--cpu-reference`, limited to 2²⁸ multiply-adds).

Timed runs measure only the operator. Before each run, the MLX buffer cache is cleared and the peak
counter is reset. After all timed runs complete, a separate untimed run is compared with the
references and the MLX reference is timed. A SIGINT/SIGTERM stops further runs and skips the check.

A non-finite rejected scale is recorded in the receipt as the string `"nan"`, `"inf"` or `"-inf"`.
If a receipt cannot be encoded, the command reports that on stderr and exits 1; it never drops a
receipt silently. Exit status is 0 when every run completed within tolerance, 1 on an accuracy or execution failure,
2 when the request is refused (the receipt has `refused: true` and `dispatches: 0`), and 130 when a
run was cancelled.

## Reference and tolerance

The comparison reference is MLX's `MLXFast.scaledDotProductAttention` on the same rounded inputs,
with the same scale and mask. The independent float64 CPU reference implements the same formula
directly. The acceptance test is element-wise `|actual − expected| ≤ atol + rtol·|expected|`, fixed
per dtype before measurement:

| dtype | atol | rtol |
| --- | --- | --- |
| float32 | 1e-4 | 1e-4 |
| float16 | 2e-3 | 2e-3 |
| bfloat16 | 1.6e-2 | 1.6e-2 |

These tolerances are part of this spec and must not be loosened to pass a run. MLX's float32
reference uses TF32 matrix products unless the process starts with `MLX_ENABLE_TF32=0`, and its
error then exceeds the float32 tolerance. The engine executable sets that variable before MLX
initializes, and the receipt records it. Float32 MLX comparisons are only valid with it set; the
float64 CPU comparison is unaffected.

## Acceptance

1. Malformed, boundary-exceeding and unsupported tensors are refused before allocation and dispatch:
   unit tests, plus refused command runs reporting zero dispatches.
2. Supported attention matches the references within the tolerances above: unit tests across all
   three dtypes, causal/non-causal, GQA, single and multi-chunk, and `D` from 32 to 256, plus real
   command runs at realistic shapes.
3. The built release command reports real provenance, latency and memory. Repeated cancelled runs
   dispatch only the completed chunks, and active memory returns to its baseline.

Evidence lives in
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1195/`.

## Executed (2026-10-10, Apple M5 Max, macOS 27.0.1)

- `MLX_ENABLE_TF32=0 node packages/desktop/scripts/run-orvlet-engine-swift.mjs test --filter BoundedAttentionTests`:
  6 tests (11 cases) passed.
- `swift build -c release --product orvlet-engine`: succeeded.
- 15 built-command runs (`row1195/acceptance-script.sh`): 5 accuracy/latency shapes within
  tolerance, 8 refusals with exit 2 and 0 dispatches, 5 repeated in-process cancellations (3
  chunks each), and a real SIGINT (exit 130 after 0.052 s). Per-run active memory equals the input
  bytes, and it is 0 after release.

- Verifier-11 follow-up: 8 tests (13 cases) passed, including overflow and non-finite-scale
  regressions; the rebuilt binary refuses both with exit 2, a receipt and 0 dispatches.

## Not run

Repository typecheck, lint and architecture gates; Electron; real-model inference (there is no model
caller); performance comparison beyond the fused-MLX medians in the receipt.
