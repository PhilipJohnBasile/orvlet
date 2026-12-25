# ModelOpt NVFP4 and FP8 checkpoint import (parity row 2016)

## Goal

Pointing Orvlet at an NVIDIA ModelOpt checkpoint either serves it in its own number format or
converts it once into a declared MLX pack with a bounded error report, instead of refusing it because
`quant_method` is not an MLX quantization. This note covers the conversion; serving ModelOpt numbers
directly on Metal is not attempted.

## The two layouts, as the published checkpoints store them

Read from `nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-NVFP4` (revision `bee7596271d1`, config and
safetensors headers fetched 2026-10-30; 18,487 tensors, 52 shards):

| Element | Tensor | dtype / shape |
|---|---|---|
| NVFP4 weight | `<base>.weight` | `U8`, `[out, in/2]` — two E2M1 codes per byte |
| NVFP4 block scale | `<base>.weight_scale` | `F8_E4M3`, `[out, in/16]` |
| NVFP4 global scale | `<base>.weight_scale_2` | `F32`, scalar |
| FP8 weight | `<base>.weight` | `F8_E4M3`, `[out, in]` |
| FP8 scale | `<base>.weight_scale` | `F32`, scalar |
| FP8 block-128 scale | `<base>.weight_scale_inv` | `F32`, `[ceil(out/128), ceil(in/128)]` |

Example headers from that checkpoint: `backbone.layers.1.mixer.experts.0.up_proj.weight` `U8
[1856, 1344]` with `weight_scale` `F8_E4M3 [1856, 168]` and `weight_scale_2` `F32 []`;
`backbone.layers.7.mixer.in_proj.weight` `F8_E4M3 [10304, 2688]` with `weight_scale` `F32 []`;
`lm_head` NVFP4 `U8 [131072, 1344]`. Mixed algorithms in one folder are normal: `config_groups`
names FP8 for attention projections and W4A16_NVFP4 for experts and the head. `exclude_modules`
lists the tensors that stay BF16 (including `mtp*`).

A value is `code * blockScale * globalScale` (NVFP4), `fp8 * scale` (FP8), or `fp8 *
scale_inv[r/128][c/128]` (FP8 block).

## Design

`NativeModelOptImport` (Foundation only) has four parts:

1. **Recognition.** `layout(_:sidecar:)` claims a folder only when `config.json` has
   `quantization_config` with `quant_method` `modelopt`/`nvfp4`/`fp8`/`fp8_block` or `config_groups`,
   and no MLX-native `quantization` block. Config groups that disagree are a *mix*, not a refusal:
   `Layout.algorithms` records every declared layout and `plan` classifies each tensor by the
   companions its header actually carries. A group that is neither 4-bit/group-16 float nor 8-bit
   float makes the folder not-ModelOpt (nil), so it keeps whatever refusal it had.
2. **Admission from headers.** `plan(directory:configuration:sidecar:)` checks every quantized
   weight's companions and geometry before any payload byte is read: NVFP4 needs `U8` weights,
   `F8_E4M3` scales of `[out, packed/8]`, one `F32` global; FP8 needs `F8_E4M3` weights and either one
   `F32` or a `[ceil/128, ceil/128]` grid that matches the declared block size. A `U8` weight with a
   scale companion that is not rank 2, a scale with no weight, a FP8 weight with no scale, and a
   scale grid that does not cover the weight are each refused by name. Tensors with no scale
   companion pass through untouched.
3. **Conversion.** `convert(source:output:configuration:sidecar:)` writes `<output>.partial`, then
   renames it. Quantized weights are decoded exactly (E2M1 codebook, E4M3 decode, block and global
   scales) and written as BF16 with the source's own tensor names; the scale tensors are dropped;
   `quantization_config` is removed from `config.json` and replaced by an `orvlet_modelopt_import`
   record naming the source layout. Every other tensor is copied byte for byte. A per-layer report
   carries `maxRelativeError`, `meanAbsoluteError`, `withinBound`, and — for NVFP4 — whether a
   size-preserving MLX `nvfp4` repack would have been bit-exact (`foldedScalesExact`).
4. **Bound.** The declared pack is BF16, whose round-to-nearest relative error is at most 2^-8 =
   0.00390625. A layer above that bound stops the conversion and removes `.partial`; nothing is
   published. A size-preserving MLX `nvfp4` write is *not* wired into the loader: the planner only
   records whether `blockScale * globalScale` is representable in E4M3, which is what that path needs.

`orvlet-engine import-modelopt --source <folder> --output <folder> [--report <file>]` runs it and
prints one `orvlet.modelopt-import` receipt. `NativeModelCompatibility` names the command instead of
the generic foreign-quantization refusal, so the model list says what to do.

## Failure semantics

| Input | Result |
|---|---|
| Not ModelOpt (no `quantization_config`, or MLX `quantization`) | `layout` nil; existing path unchanged |
| 4-bit group 32, or 8-bit with a non-float type | `layout` nil |
| NVFP4 scale geometry not one per 16 values | `invalid_model` naming the shapes |
| `U8` weight with a scale but rank ≠ 2 | `unsupported_format` |
| FP8 weight without any scale | `invalid_model` |
| FP8 block scale grid not `ceil/128` | `invalid_model` |
| Scale tensor without a weight | `invalid_model` |
| Output folder exists | `invalid_input`, nothing written |
| Any layer above the declared bound | `unsupported_format`, `.partial` removed |

## Acceptance, as this lane could run it

Synthetic checkpoint (committed generator): one NVFP4 layer with a power-of-two global scale, one
NVFP4 layer with global scale 1.1, one per-tensor FP8 layer, one 256×192 FP8 block-128 layer
(two-by-two tiles), and two BF16 tensors. Executed with a standalone `swiftc` harness that links only
`CoreFailure.swift` and `NativeModelOptImport.swift`:

- NVFP4 exact layer: 2,048 values, max relative error 0 vs a float64 golden.
- NVFP4 global 1.1 layer: 512 values, max relative error 0.00206609 (bound 0.00390625).
- FP8: 960 values, error 0. FP8 block-128: 49,152 values, error 0.
- Pass-through BF16 tensor byte-identical; no `*_scale` tensor survives into the pack.
- Folding: the power-of-two layer reports `exactMLXNVFP4 = true`, the 1.1 layer `false`; the pack-level
  flag is false.
- Refusals: a 4-bit group-32 config yields no layout; a bare `F8_E4M3` weight throws
  `invalid_model`.

## Not run

- No real ModelOpt checkpoint was downloaded or converted (the named 21.6 GB pack stays an owner
  artifact; disk floor).
- No MLX load of the produced BF16 pack, no generation, no logits comparison. `swift test`,
  `pnpm typecheck`, `pnpm lint` and `pnpm architecture:check` were not run (disk 10 GiB available,
  GPU held by another lane).
- The size-preserving MLX `nvfp4` writer and its loader wiring, and the app-side Convert button, are
  not built. The app therefore names the CLI rather than offering the action in Settings.

## Verification (2026-10-30)

The merged tree builds (engine plus test target) and `ModelOptImportRow2016Tests` runs to
**5/5 passing**, including the synthetic conversion that was previously unexecuted. Two defects were
fixed on the way: `encodeFloat8` now keeps the sign of negative zero (E4M3 `0x80`, read from the
sign bit rather than `value < 0`), so the E4M3 round trip covers code 0; and the fixture now writes
one E4M3 scale per 16 values (four codes for its `[2,2]` scale tensor, not two). Gates: `pnpm
typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm check:english`, runtime identity — pass.
Still absent: a real ModelOpt checkpoint, an MLX load of the converted pack and the Convert surface.

## Streaming, sharded conversion (2026-10-31)

The first converter held every output tensor in memory and wrote one file, which cannot convert a
30-billion-parameter checkpoint (roughly 60 GB of bf16 output, copied several times). The converter now:

- announces every output tensor (name, dtype, shape, byte count) from the plan before moving a payload
  byte, so each shard header is exact;
- assigns tensors, in name order, to shards of at most `maximumShardBytes` (4 GiB). One shard keeps the
  name `model.safetensors`; more write `model-NNNNN-of-NNNNN.safetensors` and a
  `model.safetensors.index.json` (`weight_map`, `metadata.total_size`);
- decodes, writes and releases one tensor at a time, so memory is bounded by the largest tensor
  (`lm_head`, about 1.4 GB of float32 decode state), not the checkpoint;
- decodes through 256-entry E4M3 and 16-entry E2M1 tables in parallel row chunks, with the hot loop
  compiled `@_optimize(speed)` so a debug engine build is usable;
- stops at the first layer above the declared bound and removes `<output>.partial`.

The receipt is bounded too: it carries aggregate counts (`convertedLayers`, `convertedElements`,
`maxRelativeError`, `meanAbsoluteError`, `shards`) and only the 64 layers with the largest relative
error (`layersOmitted` counts the rest), instead of one record per tensor (about 12,000 for the Lightning
export). `withinBound` is the aggregate over every layer.

Scope note: the Lightning export uses per-tensor `F32` scales for FP8 (attention, Mamba projections). The
block-128 `weight_scale_inv` layout is implemented and covered by the synthetic fixture only; no published
checkpoint available to this lane exercises it.

## Discovery of the published checkpoint (2026-11-02)

`NativeModelReadiness.inspect` read `config.json` only up to 1 MiB, and the published Lightning NVFP4
export's file is 1,337,760 bytes because `quantization_config.config_groups` names every quantized
module. The preflight therefore said "A complete config.json is required…" and never reached the
ModelOpt branch. The ceiling is now 16 MiB (the same one `HubModelFiles` uses), the real config is
decoded, and `listModels` reports:

```
This is an NVIDIA ModelOpt NVFP4 checkpoint. Convert it once with
`orvlet-engine import-modelopt --source <folder> --output <folder>`; the converter writes a bf16
MLX pack with a bounded per-layer error report.
```

The converted `ModelOpt-bf16--NVIDIA-Nemotron-3.5-Lightning-30B-A3B` pack (65,861,088,161 bytes,
`orvlet_modelopt_import` in config.json, no `quantization_config`) is listed as an ordinary chat
model. Receipt: `docs/parity-workstreams/receipts/w44-20261030/2016/discovery.json`.

## Real-checkpoint run (2026-10-31)

`nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-NVFP4` (21,559,589,596 source bytes) converted by
`orvlet-engine import-modelopt` in 543 s (debug build) to a 16-shard, 65,842,365,568-byte bf16 pack:
5,935 NVFP4 + 46 FP8 layers, 31,076,376,576 values, max relative error 0.0038610 (bound 0.00390625),
mean absolute error 1.8e-5, 532 pass-through tensors, 46 activation scales and 12 KV-cache scales dropped
and counted. An independent numpy float64 dequantization of 13 sampled layers (incl. `lm_head`) matched
within the bound; pass-through tensors were byte-identical and no scale tensor survived.
Not run: loading and chatting with the converted 61 GB pack (lane memory/queue); unit-test rebuild after the
last scale-dropping test was added. Receipts: `docs/parity-workstreams/receipts/q5-weights-sub-20261031/`.

## Load+answer status (row 2540, 2026-11-02)

The converted pack's load+answer was queued again through the exclusive lane and did not start: the
probe waited 14 minutes for app fixture slots and was killed before any engine load. The MLX-nvfp4
half of row 2540 is proven separately (Qwen3-0.6B-bf16 → nvfp4 → answer "Paris").
Receipt: `docs/parity-workstreams/receipts/w80-20261030/2540/`.

## compressed-tensors checkpoints (row 2540, 2026-11-09)

The same import converts two compressed-tensors layouts: NVFP4 (`nvfp4-pack-quantized`: `<base>.weight_packed` U8 [rows, columns / 2], an F8_E4M3 block scale per 16 values, and one F32 `weight_global_scale` that DIVIDES the block scale, the inverse of ModelOpt's `weight_scale_2`; `input_global_scale` is an activation scale and is dropped and counted) and per-channel FP8 (`<base>.weight` F8_E4M3 with one F32, BF16 or F16 `weight_scale` per output row, shape [rows, 1] or [rows]). Both write the same bf16 pack with the same bounded per-layer error report. Tests: `ModelOptCompressedTensorsRow2540Tests`.
