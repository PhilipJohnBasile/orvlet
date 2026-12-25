# Qwen3.8-Flash-Next Q2_0 expert pack (row 2271)

## Problem

Qwen3.8-Flash-Next is a `qwen4_exp` 180B-A7B model: 512 routed experts, a 4-bit-capable dense trunk
and a large n-gram (PLE) table. On a 64 GB Mac the experts cannot be resident at 4 bits, so the
published route is a mixed pack: 4-bit affine dense trunk plus Q2_0 routed experts, streamed from
SSD. Q2_0 is GGML type 42: 64 weights per block, one FP16 scale `d`, sixteen bytes of 2-bit codes in
MLX order, `w = (code − 1) · d`, 2.25 bits per weight. The engine had no Q2_0 decode, no mixed-pack
import validation and no SSD budget.

## Behaviour

`NativeQwenFlashNextQ2Pack` is Foundation-only:

- `dequantizeBlock`/`dequantize` implement Q2_0 exactly: 18-byte blocks, little-endian FP16 scale,
  four codes per byte least-significant pair first, `(code − 1) × scale`.
- `validate` requires `model_type == qwen4_exp`, a declared expert count and top-k, a non-empty
  index, every routed expert at Q2_0, the dense trunk at 4-bit affine group 64 (norms may be BF16),
  an n-gram table at BF16/FP32, and a layer on every expert tensor. It sums dense, expert, per-layer
  expert and n-gram bytes.
- `plan` fits the dense trunk and the KV cache, counts whole resident expert slots, and prices what
  one token still streams. The public argument `hitRate` is the measured fraction of expert reads
  that find a slot; 0 is the conservative no-cache case, so the 30 tok/s gate is stated as a
  function of both SSD bandwidth and routing locality.
- `meetsDecodeGate` is false unless the plan fits and clears 30 tok/s.

## Admission test (synthetic)

`NativeQwenFlashNextQ2PackRow2271Tests` proves: type 42 / 64 weights / 18 bytes / 2.25 bits; a
packed block decodes to `[−d, 0, d, 2d]` per four codes; an FP16-scaled buffer round-trips; a
synthetic 66.4 GB expert pack with 4-bit dense and a 25 GB n-gram table imports; a 4-bit expert, a
missing n-gram table, a non-`qwen4_exp` model, and an expert tensor with no layer are refused; on a
64 GB budget the cold plan fails the 30 tok/s gate while an 80% hit rate clears it; a Mac that
cannot hold the dense trunk reports `fits == false`.

## Limits (not run)

- No `ISTA-DASLab/Qwen3.8-Flash-Next-GSQ-RCO-GGUF` Q2_0 shard (66.4 GB) or 4-bit dense weights are on
  disk, so no shard import, no real logits/drift comparison and no real decode rate.
- The Q2_0 kernel that consumes these blocks (fused into the expert GEMM) is not built; only the
  decode and the pack admission.
- `hitRate` must be measured on the real pack; the gate is explicitly conditional on it.

The Q2_0 matrix bank, hybrid-pack admission and the working set priced by `ModelFit` /
`KVCacheGeometry` are specified in `specs/qwen-flash-next-q2-bank-row-2271.md` and implemented in
`NativeQwenFlashNextQ2BankRow2271.swift`.

## Executed

Standalone `swiftc` typecheck plus harness (see
`docs/parity-workstreams/receipts/w10-20261030/2271/README.md`). Package tests not built: no
`.build` and the disk floor was not met.

## Verification (2026-10-30)

The merged tree builds and `NativeQwenFlashNextQ2PackRow2271Tests` runs to **11/11 passing** under
`swift test --skip-build` (Q2_0 decode, pack admission, budget). Gates: `pnpm typecheck`, `pnpm
lint`, `pnpm architecture:check`, `pnpm check:english`, runtime identity — pass. Still absent: the
Q2_0 shards, the expert kernel, logit drift and the 30 tok/s measurement.
