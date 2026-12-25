# Q2_0 routed-expert bank and hybrid pack working set (row 2271)

## Problem

`NativeQwenFlashNextQ2Pack` already decodes GGML type 42 blocks and admits a 4-bit-dense +
Q2_0-expert pack, and it prices a 64 GB Mac's resident slots from a hand-supplied `Budget`. What the
row still needed was the consumer of those blocks — a Q2_0 matrix that decodes and multiplies without
materialising the whole bank — and an admission whose working-set arithmetic is the repository's own
`ModelFit.swift` / `KVCacheGeometry` instead of a parallel set of numbers. The existing plan also
returned `fits == false` without a typed refusal a caller could act on.

## Behaviour

### Q2_0 bank and matvec

`NativeQ2ZeroMatrix.read(rows:columns:data:)` holds a row-major Q2_0 bank: every row is padded to a
64-weight block and each block is 18 little-endian bytes (FP16 scale, sixteen 2-bit code bytes).
Reading requires the buffer to be exactly `rows × ceil(columns / 64) × 18` bytes; a short or long
buffer refuses rather than reinterpreting memory.

`dequantized()` returns the dense reference matrix and `matvec(_:)` multiplies a same-width vector by
the bank. Both decode each block with `NativeQwenFlashNextQ2Pack.dequantize` and accumulate in
ascending column order, so `matvec` and the dense reference agree bit for bit. A mismatched vector
width refuses.

### Hybrid pack admission

`NativeQwenFlashNextHybridAdmission.admit(configuration:entries:)` runs the existing pack validation
(`qwen4_exp`, declared experts and top-k, Q2_0 experts, BF16/FP32 norms, n-gram table) and then
requires at least one 4-bit affine group-64 dense tensor, so a pack that is only BF16 plus Q2_0
experts is not admitted as the hybrid pack the row names. The result counts dense 4-bit, dense
high-precision, expert and n-gram tensors beside the byte totals.

### Working-set budget aligned with ModelFit

`NativeQwenFlashNextWorkingSet.plan(pack:geometry:contextTokens:budget:profile:ssdBandwidthBytesPerSecond:hitRate:)`
prices the load with the shared memory model:

- the KV cache comes from `KVCacheGeometry.cost(profile).bytes(tokens:)` at the requested context,
  clamped to the trained window;
- the turn's working memory is `NativeTurnAdmissionPlan.workingBytes`;
- the usable memory is `NativeMemoryBudget.usableBytes` (physical minus the shared headroom policy);
- dense weights and whole resident expert slots are added; the n-gram table stays memory-mapped and
  is reported, not counted as resident;
- the remainder of the budget becomes whole Q2_0 expert slots, and the token still streams
  `activeExpertBytesPerToken × (1 − hitRate)` from SSD.

`plan` reports `fits == false` with a stated reason when dense weights, cache and working memory alone
exceed the budget. `admit` is the same arithmetic that throws `overBudget(required:usable:)`, so a
caller cannot start a load the budget cannot hold. `streamedBytesPerToken` and
`estimatedTokensPerSecond` keep the row's 30 tok/s gate explicit as a function of SSD bandwidth and
routing locality.

## Admission test (synthetic)

`NativeQwenFlashNextQ2BankRow2271Tests` proves, without shards or a GPU:

- a crafted Q2_0 block decodes to exactly `(code − 1) × scale` in MLX order, and a two-block bank
  decodes to the expected 128 weights;
- `matvec` equals a dense reference over the dequantized bank bit for bit, and a wrong-width vector
  refuses;
- a synthetic 66.4 GB Q2_0 expert inventory with a 4-bit affine dense trunk and a 25 GB n-gram table
  admits as a hybrid pack; a pack with no 4-bit dense tensor is refused;
- the working set's KV bytes equal `KVCacheGeometry`'s own price, its slots and streamed bytes are
  consistent with the import, and a budget that cannot hold the dense trunk reports `fits == false`
  and `admit` throws `overBudget`.

## AX-11: Rotation-free trellis expert matrix

The standalone native matrix and offline local encoder implement the weighted search from
[CurveTQ](https://arxiv.org/abs/2610.09212). A damped expert Hessian is factored in reverse
column order as `H = U D Uᵀ` with unit upper-triangular `U`. The encoder carries decoded residual
between 64-column blocks through `U`. Within a block it minimizes the sum of squared residuals
weighted by `D` with exact Viterbi over a 14-bit bitshift state and four outgoing transitions.
It chooses and stores the block's initial state. This variant uses a signed 8-bit table of 128
standard-normal midpoint quantiles normalized by the largest quantile. The factored block scale
combines a row factor, a column-group factor and a 4-bit residual with a shared scale per
256 residuals. The format is specific to Orvlet.

The little-endian v1 file has an 8-byte `ORVCTQ01` magic and `uint32` row and column counts. Then
come 128 signed table bytes, float16 row factors, float16 column-group factors, and float16
residual scales. Block order is row-major, with `ceil(columns / 64)` groups per row. Two block
residual nibbles share a byte, earliest block in the low nibble. Each block then occupies 18 bytes
with a `uint16` start state and four `uint32` code words. The two high start-state bits are zero.
The earliest code occupies the high pair of its little-endian word. Short final groups are padded
and their padding never contributes to output. The emission hash is the upper seven bits of
`(window ^ (window >> 7)) * 0x9E3779B1` modulo `2³²`, with a 16-bit emission window. The reader
requires the exact payload length and finite positive scale factors. The matrix owns its validated
parameters and reusable packed Metal tensors.

`orvlet_curvetq_2bit_gemv_v1` reads the packed transition window directly, applies the three
scale factors and fuses decoding into each float32 input-row/expert-row dot product. It serves
both a single activation row and a batch. Dense dequantization is an independent reference.
The row 1704 harness qualifies the same Metal source with shape, determinism/canaries, IEEE-class,
float32 accumulation and launch-limit checks. The exact float32 path compares with dense MLX on
`[1,128]`, `[4,256]`, `[1,1024]` and a partial-block width. A Python-produced golden container
checks byte order, scaling and end-to-end Metal decoding.

The local quantizer accepts a NumPy archive with `weights` and `hessian` arrays. The synthetic
comparison reports full Hessian distortion, Frobenius MSE, cosine error and packed bits per weight
against min/max affine 2-bit and Orvlet Q2_0 with signed scale search on deterministic heavy-tailed,
correlated experts. On the default 32 × 512 fixture, CurveTQ uses 2.423 bits per weight including
all metadata and padding. It reduces Hessian distortion by 55.5% against Q2_0 and 78.4% against
affine 2-bit. Python's audit guard blocks socket and subprocess operations during encoding. The
encoder publishes a complete pack and refuses to replace an existing file. The existing GGUF
importer and routed-expert dispatch keep their current formats. Real checkpoint quality, routing,
peak memory and throughput are separate gates.

## Limits (not run)

- No `ISTA-DASLab/Qwen3.8-Flash-Next-GSQ-RCO-GGUF` Q2_0 shards (66.4 GB) or 4-bit dense weights are
  on this Mac, so there is no real shard import, no logits/drift comparison and no measured decode
  rate.
- The fused Q2_0 expert GEMM is not built; the bank here is the exact decode-and-matvec reference the
  fused kernel must match.
- `hitRate` and SSD bandwidth are inputs to be measured on the real pack; the 30 tok/s gate is stated
  as conditional on them, not claimed.

## Verification (2026-11-23)

`MLX_ENABLE_TF32=0 node packages/desktop/scripts/run-orvlet-engine-swift.mjs test --filter "Row2293|Row2271"`
builds the engine and runs **36 tests in 4 suites, all passing**: this file's 8 tests, the existing
`NativeQwenFlashNextQ2PackRow2271Tests` 11, the row-2293 coordinator's 9 and the existing pager's 8.
Gates: `pnpm lint` (0 warnings, 0 errors), `pnpm spec:lint` (1505 specs, 0 findings),
`pnpm architecture:check` (0 violations). `pnpm typecheck` was not run because no TypeScript file
changed.
