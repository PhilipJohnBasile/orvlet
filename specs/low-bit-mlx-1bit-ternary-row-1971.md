# 1-bit and ternary (2-bit affine) MLX checkpoints (parity row 1971)

## Goal and scope

The Orvlet Engine loads and runs MLX text checkpoints quantized with **affine 1-bit** weights, and
with **affine 2-bit** weights as the ternary route (three of the four codes carry `-scale`, `0` and
`+scale`; the fourth is unused or duplicated by the pack). It reports resident weight bytes and a
teacher-forced quality probe next to a 4-bit sibling of the same weights.

Origin: an unreproduced community claim that a local engine runs 1-bit and ternary models. No
upstream source was read. The pinned MLX C++ kernels already implement `bits == 1` for affine
quantization (`mlx/backend/metal/kernels/quantized.h`), so this is a loader, admission and
measurement row, not a new kernel.

## Format

An MLX affine checkpoint declares its geometry in `config.json`:

```json
"quantization": { "group_size": 32, "bits": 1 }
```

Per-layer entries may override `bits`, `group_size` and `mode`. A quantized module stores:

| Tensor | dtype | shape |
| --- | --- | --- |
| `<module>.weight` | `U32` | `[..., rows, ceil(inputs / 32) * (32 / bits)]` |
| `<module>.scales` | `F16` or `BF16` | `[..., rows, inputs / group_size]` |
| `<module>.biases` | `F16` or `BF16` (matching `scales`) | `[..., rows, inputs / group_size]` |

`inputs` is divisible by 32 and by `group_size`. Non-quantized tensors (norms, rotary state) stay
at the checkpoint's own precision. A 1-bit layer stores 32 values per word; a 2-bit layer stores 16;
mixed-precision low-bit checkpoints (such as OptiQ-2bit packs) may keep sensitive layers (`lm_head`,
`embed_tokens`, attention, hyper-connections, shared experts, PLE shards) at 4-bit (8 values per
word) or 8-bit (4 values per word) affine quantization alongside 1- or 2-bit layers.

## Admission (`NativeLowBitCheckpoint`)

`NativeLowBitCheckpoint.validate(directory:)` reads only `config.json` and the safetensors headers,
before any weight is mapped, and refuses with a named reason:

- a `quantization_config` that names a foreign method (`bitsandbytes`, `compressed-tensors`, a
  vendor ternary packing) instead of MLX affine weights;
- a declared `bits` outside `{1, 2, 4, 8}` (so invalid/unsupported widths such as 0, 3, 5, 6, 7 or
  16 are refused), or a `group_size` other than 32, 64 or 128;
- a `mode` other than `affine`;
- a weight that is not `U32`, or scales/biases that are not matching 16-bit floats (`F16` or `BF16`;
  `F32` and mismatched scale/bias dtypes are refused);
- a packed width that does not give an integral value count, a group count that does not give one
  scale/bias per `group_size` inputs, or mismatched leading dimensions / shapes;
- a low-bit checkpoint with no 1- or 2-bit quantized layer.

`LocalMLXModel.inspect` admits the folder at selection time; `MLXEngine.load` validates again
immediately before the MLX loader runs, exactly as the NVFP4 preflight does. Folders that do not
declare 1- or 2-bit weights anywhere in `quantization`/`quantization_config` are untouched (the
function returns `nil` without reading headers).

The validation summary reports the label (`1-bit`, `2-bit ternary`, or `mixed <sorted-bits>-bit`
such as `mixed 2/4/8-bit`), the bits and group sizes used, the number of quantized layers, and
stored bits per weight across all leading rows (including 3-D MoE expert stacks) plus the 16-bit
scales and biases.

## Reporting (`orvlet-engine lowbit-report`)

`lowbit-report --model <folder> [--model <folder> ...] [--tokens <id,...>]` loads each folder
through the ordinary inspect-and-load path, one resident model at a time, and prints one JSON
receipt. Per variant it records the admitted geometry, `weightsBytes` (the safetensors payload
counted by `LocalMLXModel`), `activeBytesAfterLoad`, `peakBytes`, the mean negative log-likelihood
and perplexity of the same fixed token probe, and top-1 agreement against the first (reference)
variant. A 1-bit, 2-bit and 4-bit export of the same weights can therefore be compared in one run.

## Acceptance

- A synthetic 19,596,096-parameter Qwen3 fixture (hidden 64, 4 layers, vocabulary 8192, group 32),
  exported at 1, 2 and 4 bits from one seed, is admitted and loaded by the engine; greedy decoding
  and the quality probe run on Metal.
- Memory: the 1-bit payload is smaller than 2-bit, which is smaller than 4-bit, and the measured
  bytes match the stored format (weight words plus F16 scales and biases).
- Quality: the 1-bit and 2-bit NLL/perplexity and top-1 agreement against the 4-bit sibling are
  recorded. This is a mechanism proof, not a claim about released models.
- Refusals are proven from headers: a 3-bit declaration, group size 16, non-affine mode, F32
  scales, a packed width that disagrees with the declared bits, and a missing biases tensor.

## Limits

- No released 1-bit or ternary MLX checkpoint is present on this Mac and downloads are forbidden.
  The comparison is a tiny random fixture, so the quality numbers say nothing about a real model's
  degradation; only the mechanism, admission, memory accounting and load/run path are proven.
- 2-bit affine is the ternary route. This row does not detect or require exactly three codes per
  group; a pack that uses all four affine codes is admitted as 2-bit and runs, but it is not
  ternary in the strict sense.
- No training or quantization-side recipe for ternary weights is added. `quantize-mlx` keeps its
  existing 2-, 3-, 4-, 5-, 6- and 8-bit choices; producing a 1-bit pack is out of scope.
- Only the language loader is qualified. Vision, draft packages and GGUF are untouched.

## Executed (2026-10-30)

`make_fixture.py` trained the common state (held loss 9.1985 → 6.3206) and exported 1-, 2- and
4-bit folders; `LowBitRow1971Tests` passed (4 tests, 8.272 s) with `ORVLET_ROW1971_FIXTURES`;
`orvlet-engine lowbit-report` exited 0. Payload 311,473 / 460,985 / 759,997 bytes; probe NLL
14.7135 / 11.0302 / 11.0483; top-1 agreement with 4-bit 17.4% / 60.9%. Refusals passed for group
16, non-affine mode, `F32` scales, a wrong packed width, missing biases and a foreign
`quant_method`. Numbers and raw logs:
`docs/parity-workstreams/receipts/q1-20261030/1971/`.

## Not run

- A real released 1-bit or ternary checkpoint (absent locally; downloads forbidden).
- A packaged Electron flow for `lowbit-report` (the command is an engine CLI; the desktop UI does
  not call it).
