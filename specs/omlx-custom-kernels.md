# MLX oQ Quantization

## Status and scope

The Train → Adapters and export surface can create a local oQ-quantized MLX text model through the bundled Orvlet Engine. It uses ordinary MLX affine quantized layers and the standard per-layer quantization configuration supported by the pinned `mlx-swift-lm` loader. The output does not need an Orvlet-specific inference loader.

This feature is an independent, bounded implementation of oQ's calibration-based sensitivity and byte-budget allocation method. It is not a port of the oMLX implementation. It does not implement oQ+'s GPTQ optimization, oMLX's streaming/MoE batching paths, the full oMLX calibration corpus, or its benchmark results. No accuracy or speed improvement is promised by configuration or by a quantization receipt.

The Engine's pinned `mlx-swift-lm` dependency contains Metal kernel call sites used by supported model implementations. Orvlet does not own or enumerate those kernels, expose a kernel catalog, or claim custom-kernel performance. Developer-authored kernels are a separate, explicit feature: the Engine's one-shot `metal-kernel` runner, reachable from the app at Train → Custom Metal kernel, is specified in [MLX custom Metal kernels](mlx-custom-metal-kernels-v153-row-1268.md). It runs only the kernel source the user typed and approved, never as part of oQ quantization or inference, and claims no speed or quality gain.

## User flow

1. In Train → Adapters and export, select an installed MLX text model, an output name, and an oQ level.
2. Main starts the existing local Engine job. It passes only the selected model directory, output directory, and validated level; no Python, remote provider, model download, or calibration download is involved.
3. The Engine prefers a full-precision source model; an MLX affine-quantized source is accepted as described in "Already-quantized affine sources". It uses the model's local tokenizer and a small source-controlled English/code calibration prompt set. The job can take substantially longer than uniform quantization because the Engine performs calibration inference.
4. The Engine writes standard MLX safetensors and mixed-precision `quantization` / `quantization_config` entries into a staging directory, then renames the directory into place. Main adds Orvlet's derived-model record and carries forward the source license metadata.
5. A nonzero Engine result fails the job. Main reports the Engine's error; it does not retry or install another runtime.

The feature accepts text-only MLX models that the bundled Engine can load. Vision/audio models, malformed model folders, unsupported quantizable layers, and sources whose configuration declares a non-affine quantization (MXFP4, NVFP4, FP8 or another method) are refused before a completed artifact is published.

## Already-quantized affine sources (row 1715)

A source whose `quantization` (or `quantization_config`) declares MLX affine quantization (`bits` and `group_size`, `mode` absent or `affine`, every per-layer entry affine) is accepted. The idea follows the owner's oMLX fix branch `agent/fix-omlx-2452-20260813` (oMLX, Apache-2.0); the Swift code is Orvlet's own.

1. The Engine loads the source with its declared per-layer quantization, so each quantized linear or embedding holds its packed `uint32` codes with their scales and biases.
2. Before dequantizing a layer it checks the triple against its declared width: the codes are `uint32`, scales and biases have one shape, the codes and scales agree on every leading dimension, and `scales[-1] × group_size × bits == codes[-1] × 32`. A stale or mismatched config fails the job (`invalid_input`) instead of producing wrong weights.
3. Each checked triple is dequantized (`MLX.dequantized`) into an ordinary linear or embedding at the scales' floating-point type. A quantized layer of another kind (for example mixture-of-experts switch layers) fails the job; the conversion never continues with packed codes.
4. The oQ quantizer itself refuses any quantized module or non-floating-point linear/embedding weight, so packed codes can never reach `MLX.quantized`.
5. Calibration then runs on the dequantized model, whose reference logits are those of the lossy source, not of the original 16-bit model. Errors compound, so a 16-bit source remains better.
6. The receipt carries `sourceQuantization {alreadyQuantized: true, mode, bits, groupSize, perLayerEntries, dequantizedLayers, note}`. An unquantized source has no such field.

The uniform-bits path uses the same checked dequantization for its affine layers (its `requantized` receipt field is unchanged). Verified by `OQAffineSourceRow1715Tests.swift`; the real conversion of `mlx-community/Qwen3-0.6B-4bit` at oQ4, reload and answer is recorded in `docs/parity-workstreams/receipts/1715-oq-affine-source-20261024/`. Calibration reads only files in the selected model folder and bundled prompts.

## Sensitivity and allocation

The supported oQ levels are `oQ2`, `oQ2.5`, `oQ2.7`, `oQ3`, `oQ3.5`, `oQ4`, `oQ5`, and `oQ6`. Their base bit widths are respectively 2, 2, 2, 3, 3, 4, 5, and 6. The target and hard-cap average bit budgets follow the level ranges documented by [oMLX oQ](https://github.com/jundot/omlx/blob/main/docs/oQ_Quantization.md). Orvlet uses affine quantization with group size 64 for all supported levels. The oQ8 MXFP8 path is not included.

The Engine tokenizes the bundled prompts using the selected model's local tokenizer. It evaluates the unmodified model on each prompt and records the final-position logits. For each transformer block (and each eligible top-level tensor group), it temporarily quantizes non-protected linear and embedding modules at the level's base bit width, applies the 8-bit protection rules, re-runs the same prompts, and computes normalized relative mean squared logit error:

`mean((referenceLogits - quantizedLogits)²) / max(mean(referenceLogits²), epsilon)`

Each block is measured using the same unmodified reference. The Engine restores its full-precision modules after every measurement. A failed or non-finite calibration measurement fails the job rather than substituting synthetic scores.

The Engine assigns each measured group a candidate boost using oQ's documented sensitivity tiers: base+4 when its score is at least 50% of the maximum, base+2 when at least 20%, and base+1 otherwise, rounded up to a supported MLX bit width and capped at 8 bits. `lm_head`, router, and shared-expert gate modules receive the documented 8-bit protection. It measures the actual MLX parameter storage size for each candidate plan, then admits boosts in descending sensitivity order while staying under the level's target byte budget and hard cap. Groups that do not fit remain at base precision. If the protected base plan itself exceeds the hard cap, the Engine refuses the conversion. The receipt reports the actual resulting storage and effective average bits per weight.

This is a block-grouped calibration method: layers inside a transformer block share the block's measured sensitivity score. It does not reproduce oMLX's tensor-by-tensor planning or its full protection rules. The final per-module bit choices are stored using the standard MLX per-layer configuration shape; the loader's own quantized-weight metadata remains the authority when loading the artifact.

## Output and failure behavior

The output is a standard MLX model folder with safetensors weights, index, copied tokenizer/config sidecars, and mixed-precision quantization metadata. Orvlet adds `.orvlet-model.json` with source identity, level, and preserved license metadata. The source is never modified.

The Engine writes to `<output>.partial`, removes that staging directory on failure, and publishes only by renaming it to a previously unused output path. Main does not publish a partial model record after an Engine failure. Existing uniform affine quantization remains a separate operation and keeps its existing bits/group-size behavior.

## Qualification boundary

Source tests and type checks establish only the code paths they run. A working native runtime requires a local model conversion followed by loading the generated mixed-precision folder through the packaged Engine and completing generation. Model-specific calibration and generation quality require separate evaluation; the receipt alone does not establish them. No full native build, real model conversion, or generation is implied by this specification.
