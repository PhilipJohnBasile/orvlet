# MLX MXFP4 codebook export (parity row 1185)

## Goal and scope

Let a user export a new, locally stored MLX chat model using MLX's supported MXFP4 weight format
from Train → Quantize an MLX model. This is a four-bit fixed FP4 codebook representation, with one
shared scale for each 32-weight group. The action is an explicit model conversion; it does not change
the selected model or its load settings.

This workflow targets MLX models the Orvlet Engine already loads. It does not write a Core ML
`.mlpackage`, invoke `coremltools`, or claim learned k-means, sensitive k-means, or quantization-aware
training. Those Core ML workflows use a lookup table of weight centroids and have separate input,
runtime, and accuracy contracts. The MXFP4 option must be named and described as an MLX FP4 codebook
format in the UI and its receipt.

## Ownership and flow

- The Train card owns only draft values for the model, output name, and selected conversion method.
- The existing `TrainingSupervisor` validates the request and owns the export job. No second job
  queue or model catalog is added.
- `runMlxQuantizeJob` invokes the existing Orvlet Engine command. It does not install Python, fetch
  calibration data, or use a network service.
- The engine owns conversion. The source model is read-only; the destination must be a new folder
  outside the source. Output weights and metadata are written under `<output>.partial` and the
  folder is renamed into place only after the conversion succeeds.

## Conversion contract

- Input is an MLX text chat model in the Library. Vision and audio models remain rejected because
  their encoders need format-specific quantization rules.
- The conversion dequantizes supported pre-quantized linear and embedding layers before requantizing
  them, and records that lossy step. Unsupported quantized layer types fail closed. Non-quantized
  model tensors, tokenizer files, templates, and license metadata are preserved by the existing
  export path.
- Only linear or embedding weights whose final dimension supports MLX's group size are converted.
  At least one layer must be converted or the job fails and removes the partial output.
- Output `config.json` declares `bits: 4`, `group_size: 32`, and `mode: "mxfp4"` so MLX's model loader
  reconstructs the same runtime layer format. The output remains a normal MLX model; the engine does
  not add a parallel runtime or custom model file format.
- The one-line engine receipt identifies the MXFP4 mode, input and output sizes, converted and
  requantized layer counts, and elapsed time. The Orvlet model record names the source and recipe and
  carries the source license when known.
- MXFP4 is lossy. The interface warns users to retain the source and compare quality for their model.
  The application never overwrites an existing output.

## Failure semantics

Invalid mode arguments, unsupported model configurations, a destination collision, unsupported
quantized layers, conversion errors, and empty conversions fail before the destination is installed.
On conversion failure, the partial directory is removed. The original Library model is never edited.

## Acceptance evidence

- The request schema rejects incompatible MXFP4, oQ, and affine options.
- UI coverage selects the MXFP4 method and sends it through the existing conversion request.
- Main-side behavior coverage checks the command arguments, output record, failure handling, and
  no-overwrite boundary with a fake engine.
- Native acceptance checks parser refusals and the resulting model's runtime format with a tiny
  local model. A real model load/generation check is reported separately from source-level tests.
- Core ML `.mlpackage` creation and coremltools k-means accuracy are not accepted by this spec and
  must not be claimed based on an MXFP4 export.
