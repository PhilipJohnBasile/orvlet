# NVFP4 model inference on Apple silicon (parity row 1584)

## Goal and scope

Load and run NVFP4-quantized MLX text checkpoints natively on Apple silicon through the Orvlet
Engine's ordinary MLX runtime (Metal), and prove the result against a reference with a declared bound.

NVFP4 here is MLX's `mode: "nvfp4"` weight format: 4-bit E2M1 values packed eight per little-endian
32-bit word, one E4M3 scale byte per group of 16 weights along the input dimension, no biases. It
differs from MXFP4 (group 32, power-of-two scales) and from affine quantization.

Origin: the owner shared a vendor announcement (LithosAI `lithos-metal`, 2026-10-09) claiming
NVFP4 Qwen3.8-27B at up to 200 tok/s on an M5 Max. Those figures are vendor claims. Orvlet does not
vendor, link or depend on that project (its license and source were not audited for this row) and
does not claim its throughput; this row covers the format and its correctness in Orvlet's own engine.

## Design

- No new runtime. NVFP4 layers are `QuantizedLinear`/`QuantizedEmbedding` with `mode: .nvfp4`; MLX's
  loader reconstructs them from `quantization.mode` in `config.json`.
- `EngineNVFP4Palettizer` converts a 16-bit (or dequantized) model: group size 16, 4 bits.
- `orvlet-engine quantize-mlx --mode nvfp4` writes a new folder with `quantization.mode: "nvfp4"`,
  `bits: 4`, `group_size: 16`, using the same partial-folder, shard, no-overwrite and 16-bit
  restoration contract as the MXFP4 export (specs/mlx-mxfp4-palettization-v153-row-1185.md).
  It prints an `orvlet.quantize-mlx-nvfp4` receipt.
- `NativeNVFP4Checkpoint.validate(directory:)` runs before an MLX model is loaded. For a folder whose
  configuration declares nvfp4 (either as the global default mode or on specific per-layer overrides
  in a mixed-precision `oQ` checkpoint) it reads only `config.json` and safetensors headers and
  checks every layer whose effective quantization mode is `nvfp4`, refusing with a named reason and
  before any weight is mapped: a declared geometry other than 4 bits / group 16; a scales tensor
  that is not `U8` or a weight that is not `U32`; scale/weight shapes that do not give one scale
  per 16 values; a bias tensor beside a fixed-codebook `nvfp4` layer (while permitting biases on
  non-`nvfp4` affine layers in mixed checkpoints); a scales tensor with no weight; a header longer
  than 64 MiB, a header length beyond the file, or tensor offsets outside the file; a checkpoint
  declaring nvfp4 with no nvfp4-quantized layer. Folders of other formats are untouched. External
  `compressed-tensors` NVFP4 checkpoints (global-scale tensors, different packing) are not MLX
  NVFP4 and remain refused by the catalog filters.

- Train → Quantize an MLX model offers "NVFP4 (4-bit, group 16)". The request schema adds method
  `nvfp4` (bits 4, group size 16 only; group size 16 is rejected for every other method), the main
  process passes `--mode nvfp4` to the engine, and the output's `.orvlet-model.json` records
  `{method: "NVFP4", bits: 4, groupSize: 16}`.

## Failure semantics

Invalid mode combinations fail argument parsing. A destination collision, an unsupported quantized
layer kind, or an empty conversion fails before anything is installed and removes `<output>.partial`.
Load-time refusals surface as ordinary load errors with code `invalid_model` or `unsupported_format`.

## Acceptance

- Bit-exact: MLX NVFP4 dequantization equals an independent scalar E2M1/E4M3 decoder in the test
  target; the fused `quantizedMM` equals a plain matmul against the reference-decoded matrix within
  1e-3 relative.
- Bounded model error: logits of the NVFP4 model against the 16-bit source have cosine above 0.9
  (tiny random Qwen3 and, when supplied, a real 16-bit model), and weights are smaller.
- Written folder reloads through the unmodified MLX loader.
- Malformed and unsupported layouts above are refused from headers.
- Real engine path: a real 16-bit model is converted with the built engine, loaded by the engine host
  and answers a prompt; the receipt records what ran.

## Not claimed

Vendor throughput (200 tok/s), Qwen3.8-27B, DSpark speculative decoding, and any lithos-metal
kernel. The repository was not inspected; nothing from it is ported.

## Executed (2026-10-13)

`swift test --filter NVFP4Row1584Tests` (7 pass, real-model tests with Qwen3-0.6B-bf16), with
`MXFP4PalettizationRow1185Tests` and `ModelScopeCatalogTests` (20 pass); the two TypeScript tests
for the export and the Train card; `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check` (all exit 0).
Numbers and limits: `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1584/README.md`.
Not run: Qwen3.8-27B, any throughput benchmark, a real Electron run of the Train card.

For the mixed ModelOpt Super-VL and text-only Nemotron-H Lightning layouts and their tensor-level reconstruction
multipliers, see [direct ModelOpt load](orvlet-engine-nemotron-super-vl-row2148.md).

## Global-scale NVFP4 admission and MoE loader (row #2549)

MLX packed NVFP4 checkpoints that include a native `<base>.global_scale` tensor use MLX's amax convention
(the reconstruction multiplier is `global_scale / 2688`, i.e. `global_scale / (448 * 6)`).

- `NativeNVFP4Checkpoint.validate(directory:)` admits optional `<base>.global_scale` companions on layers whose
  effective quantization mode is `nvfp4`:
  - Allowed dtypes: `F32`, `F16`, or `BF16`.
  - Allowed shapes: scalar (`[]` or `[1]`) for 2D dense layers, or matching leading batch/expert dimensions
    (`[E]`, `[E, 1]`, or `[E, 1, 1]` where `E == weight.shape[0]`) for 3D stacked MoE `switch_mlp` banks.
  - Orphaned `.global_scale` tensors without matching `.weight` and `.scales` or on non-`nvfp4` layers,
    non-floating dtypes, or mismatched shapes are refused from headers before any weight bytes are mapped.
  - `NativeNVFP4Checkpoint.Summary.globalScaleLayers` counts validated NVFP4 layers carrying `.global_scale`.
- Pinned `mlx-swift-lm`'s `QuantizedSwitchLinear` omits `global_scale` when calling `MLX.gatherQuantizedMM`,
  whereas pinned `mlx-swift` (`MLX 0.32.4`) supports `gatherQuantizedMM(..., mode: .nvfp4, globalScale:)`.
  `NativeNVFP4GlobalScaleMoELoader` (`NativeNVFP4GlobalScaleMoELoader.swift`) provides
  `NativeGlobalScaleNVFP4SwitchLinear` (a `QuantizedSwitchLinear` subclass storing `@ParameterInfo(key: "global_scale")`)
  and hooks `EngineVisionLoader` via `LLMModelFactory.orvletWeightLoading` only when safetensors headers declare at
  least one `.global_scale` tensor on a 3D+ MoE bank. Checkpoints without MoE `.global_scale` keep the stock path.
- `NativeQwen35MoEPerExpertStacker` also stacks per-expert `.global_scale` tensors alongside `.weight`/`.scales`
  when stacking unfused expert tensors into `switch_mlp.*`.
