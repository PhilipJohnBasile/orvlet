# Orvlet Engine partial quantization

## Problem

MLXNN's `quantize(model:…)` (pinned mlx-swift carrying MLX v0.32.4) collects every replacement layer into one
unflattened module tree and applies it with the non-throwing `Module.update(modules:)`, which wraps a
`try!`. That update cannot express a partial selection over a module array: if the first entry of an
array such as `model.layers` gets no replacement the tree starts with a gap
(`UpdateError.unexpectedStructure`), and if a later entry gets none the containers mismatch
(`UpdateError.mismatchedContainers`). Either error became a process crash in the engine.

A partial selection is ordinary in the product: a checkpoint whose `quantization` leaves some layers in
float (the distributed stage and tensor-parallel loaders select layers by the presence of `.scales`), a
group size that does not divide some layer's input width (in-situ load quantization, `orvlet-engine
quantize` affine/MXFP4/NVFP4 conversion), and JANG profiles that keep some blocks at other widths.

## Behaviour

Every engine call site that quantizes a selected subset of a loaded model's leaves goes through
`EnginePartialQuantization` (`Sources/OrvletEngine/EnginePartialQuantization.swift`):

- Selection is unchanged: leaf modules in `leafModules()` order, the caller's filter, then
  `quantizeSingle` (or the caller's `apply`).
- Each replacement is applied on its own parent module with the throwing `update(modules:verify:)`, so
  exactly the selected leaves change and every other module keeps its identity.
- A leaf held directly in a module array (`to_out.0`) is replaced by rewriting that array with its
  other entries unchanged.
- Any structural failure (an unknown parent, a path that is not a module-array entry, an update MLXNN
  rejects) throws `CoreFailure(code: "invalid_input")`, which the request or conversion reports as an
  error; nothing calls a `try!` path.

Call sites: in-situ load quantization (`NativeInSituQuantization.realize`), `orvlet-engine quantize`
affine, MXFP4 (`EngineMXFP4Palettizer`), NVFP4 (`EngineNVFP4Palettizer`) and JANG
(`EngineJANGQuantizer`), and the distributed Qwen3 stage (row 1113) and tensor-parallel (row 1633)
loaders. oQ keeps its own equivalent per-parent replacement (`EngineOQQuantizer.replaceModules`).
mlx-swift-lm's own checkpoint loader is upstream code and is not changed here.

## Acceptance

`Tests/OrvletEngineTests/EnginePartialQuantizationTests.swift`: the root update MLXNN uses throws for a
selection that skips the first layer; selecting only a later layer, or only the first layer, quantizes
exactly those leaves and leaves every other module identical, and the model still produces finite
logits; an array whose first entry the group size does not divide keeps that entry and quantizes the
rest, both through the helper and through the in-situ loader; an unknown parent or a non-entry path is
refused with `CoreFailure`. The MXFP4, NVFP4, JANG and oQ suites keep passing.
