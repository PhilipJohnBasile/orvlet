# Low-bit quantization qualification (row 1327)

## Scope and ownership

Train → Adapters and export owns the user's quantization request and job admission. The existing
training supervisor dispatches that request to `orvlet-engine quantize-mlx`; the Engine owns model
conversion and then serves the new artifact through the ordinary model library and load path. The
source model remains read-only, outputs use a new name, and no quality or memory claim follows from
the job's selected bit count alone.

This qualification covers large MLX text chat models at uniform affine 2-bit and 3-bit settings.
It does not establish adapter training, GGUF k-quants, arbitrary model-family compatibility, or a
general answer-quality guarantee. Requantizing a quantized source compounds error; any receipt must
state the actual source precision and size. The opt-in native test exercises the production Engine
quantizer and model-library load path directly. `trainAndExportQuantization.test.tsx` covers the UI
request and `tests/train-and-export.test.ts` covers Main job admission and output metadata with a
fake Engine executable; these separate checks do not claim packaged Electron UI acceptance.

## Acceptance

`LowBitQualificationV153Row1327Tests.swift` is an explicit, opt-in local model gate. With
`ORVLET_ENGINE_TEST_LOWBIT_QUALIFICATION=1` and
`ORVLET_ENGINE_TEST_LOWBIT_BASE_FOLDER` pointing to an already cached MLX chat model, it:

1. Checks the source weights without changing them.
2. Loads the source through the normal Engine library (an unquantized MLX folder is listed with format
   `safetensors`, a quantized one with `mlx`; either is accepted as the source), confirms its
   fixed-prompt answer, and unloads it before creating derived artifacts.
3. Runs the production Engine quantizer at 3 bits and 2 bits, group size 32, into a disposable
   models directory and parses each command receipt. `ORVLET_ENGINE_TEST_LOWBIT_ARMS` (default
   `uniform3,uniform2`) selects the arms; `oq<level>` adds a calibrated oQ arm
   (`--oq-level <level>`, group size 64, `specs/omlx-custom-kernels.md`) for comparison. An oQ arm
   must keep more than half of its quantized weights at the base width (the receipt's
   `weightsByBits`) and, after a uniform 3-bit arm, be smaller than it. Each arm's output is removed
   after it is checked.
4. Requires a smaller serialized artifact, discovers it through the Engine model library, and loads
   it with the normal chat runtime.
5. Runs the same fixed set of three temperature-0 checks through the source and each low-bit model:
   a factual answer, a small calculation, and an exact phrase copy. All three answers must match.
6. Records source precision and bytes, output bytes, serialized bits per source weight (output bits
   over source weights, scales and unquantized norms included), resident model weight bytes,
   quantized-layer count, output-token counts, and per-check pass flags (for oQ arms also the weight
   count per width). It does not record the model folder path or the
   generated answer text.

This row remains Partial unless a large-model 2-bit and 3-bit artifact both pass that runtime gate.

Recorded results (receipt `docs/parity-workstreams/receipts/ledger-close-20261017/row1327.md`):
on Qwen3-14B bf16 (29.5 GB) uniform 3-bit and uniform 2-bit at group size 32 both pass all three
checks; on Qwen3-8B bf16 3-bit passes and 2-bit fails all three. The calibrated oQ levels with a
2-bit base (oQ2, oQ2.7, group size 64) failed on both sources, so oQ is not the qualifying 2-bit path.
The smaller Qwen3-0.6B requantization fixture is useful for command and artifact regressions, but its
observed quality loss at 2 and 3 bits is not evidence that those widths qualify on a larger source.
Passing the native test alone also does not qualify the packaged Electron Train → Quantize flow.

## Failure and recovery

The test is skipped unless explicitly enabled and the source folder is supplied. Quantization output
is confined to a unique temporary directory and removed after the test; the source is only read.
Malformed models, conversion errors, failed loads, incomplete output, failure to reduce serialized
weights, or an incorrect answer fail qualification. A failed result does not change the source model
or weaken the existing model/job permissions.
