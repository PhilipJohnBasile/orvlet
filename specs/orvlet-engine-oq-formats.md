# oMLX oQ checkpoint formats (row 2295)

Status: a real oMLX oQ6e pack (`pyros-vault/Ornith-1.5-35B-A3B-oQ6e-fixed-mtp`, Apache-2.0,
30,156,762,237 bytes) loads in Orvlet at its declared 6-bit mixed layout, generates a fixed greedy
reply, and loads its embedded MTP head for native MTP. Synthetic checkpoints cover the 2/4/6-bit and
mxfp8 layouts. The oMLX side-by-side greedy comparison is **not run**: oMLX 0.7.3rc1 has API key
authentication enabled and every unauthenticated `/v1/models` request returns HTTP 401.

## What oQ is

oMLX's oQ builds are MLX checkpoints, not a separate bit-packing. Their `config.json` carries:

- `quantization` (mirrored in `quantization_config`): a base `bits`, `group_size` and `mode`, plus
  per-module overrides. `oQ2e`, `oQ3e`, `oQ3.5e` and `oQ4e` use a low-bit affine base and boost
  sensitive modules; a `mix6` build uses a 6-bit base. The observed local packs use affine widths
  2, 3, 4, 5, 6 and 8 with group sizes 32, 64 and 128.
- Some packs pass native `mxfp8` tensors through: 8-bit, group 32, `weight` + `scales`, no affine
  `biases`.
- Packs that preserve the target's MTP head store it in the main shards as `mtp.*` or
  `language_model.mtp.*` tensors. Before the approved download, the five oQ caches checked here held
  config and index only. The owner-approved Ornith pack is now complete (30,156,762,237 bytes).

The quantizer side already exists in `EngineOQQuantizer` (oQ levels and budgets). This row is the
load side.

## What Orvlet does

- **Metadata admission (`NativeOQFormatPreflight`).** `LocalMLXModel.inspect` reads `config.json`
  and the safetensors index before a weight byte is mapped. It accepts the oQ affine widths and
  group sizes, `mxfp8` at 8/32, and per-module overrides. It refuses, by module name:
  - a `quantization` and `quantization_config` that disagree;
  - a checkpoint that carries only `quantization_config` in MLX oQ shape (the pinned MLX loader reads
    `quantization`; oMLX writes both). Foreign Hugging Face `quantization_config`-only checkpoints
    that declare `quant_method` in `modelopt` / `modelopt_mixed` / `compressed-tensors` (or carry
    ModelOpt `quant_algo` / `config_groups`) without `quantization` — such as official
    `thinkingmachines/Inkling-2-Mini` NVFP4/MXFP8 and `nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4`
    — are not oQ packs; `NativeOQFormatPreflight` returns `nil` and defers admission to their
    dedicated native packed loaders (`NativeInklingPackedLoader`, `NativeNemotronSuperVLModel`).
  - an unsupported width, group size or mode;
  - an affine module with `scales` but no `biases`, or biases without scales;
  - an `mxfp8` module that also stores affine biases;
  - a module declared unquantized (`false`) that still stores packed tensors.
- **Loading.** The pinned MLX loader receives `BaseConfiguration.perLayerQuantization`, so each
  packed projection is built with its own bits, group size and mode. Mixed 2/3/4/5/6/8-bit and
  `mxfp8` modules coexist in one model. The preflight adds no conversion and does not rewrite the
  checkpoint.
- **Embedded MTP (`NativeMTPModel`).** When a target has no `mtp.safetensors` sidecar but its index
  holds `mtp.*` or `language_model.mtp.*` tensors, `NativeMTPModel.embeddedMTP` reads exactly those
  tensors, normalizes the names to `mtp.*`, and stages them as the private sidecar the existing
  native MTP loader reads. The target loader's Qwen3.5 sanitizer drops the same tensors from the
  trunk, so they are not loaded twice. The staged config keeps the head's own per-module widths
  (for example a 6-bit trunk with 8-bit `mtp.layers.0.self_attn.{q,k,v,o}_proj`) instead of applying
  the trunk base to the head. The staged config removes `vision_config` so the text MTP drafter is
  selected, and accepts the real pack's `qwen3_5_moe_text` text type. Only the Qwen3.5-family heads
  the pinned MTP runtime implements are staged; a DeepSeek `mtp.0.*` head is left to that family's
  own admission.
- **Embedded-MTP loader (`EngineVisionLoader`).** A checkpoint whose index embeds `mtp.*` loads
  through the text implementation. The pinned vision loader skips its tensor sanitizer for
  MLX-format shards, so the embedded head would otherwise reach `Module.update` unhandled; the text
  Qwen3.5 sanitizer drops it, and native MTP stages it separately. Image input is not available on
  that load.

## Acceptance and limits

- The synthetic oQ checkpoint in `NativeOQFormatRow2295Tests` quantizes four modules to 8-bit
  `mxfp8`, 2-bit affine, 4-bit affine and a 6-bit base, saves the packed checkpoint, and reloads it
  through `loadWeights` with the pinned per-layer configuration. The reloaded logits equal the
  saved model's logits (max absolute difference below 1e-6) and the modules carry the declared
  `bits`, `groupSize` and `mode` (`mxfp8` has no biases).
- The embedded-head test reads only `language_model.mtp.*` from a synthetic shard, stages a private
  `mtp.safetensors`, and proves the staged config rewrites the head override from
  `language_model.mtp.layers.0.self_attn.q_proj` to `mtp.layers.0.self_attn.q_proj` at 8 bits.
- **Real pack:** `pyros-vault/Ornith-1.5-35B-A3B-oQ6e-fixed-mtp` (Apache-2.0, 30,156,762,237
  bytes, six shards) loaded through `EngineModelHost` on 2026-10-30. Without MTP: 30,680,554,336
  bytes wired, 16.57 s load, 14-token greedy reply. With the embedded head: 704,371,840-byte
  `mtp.safetensors` staged from 42 tensors, 18.29 s load, native MTP accepted 5 of 10 proposals, and
  the same 14-token reply.
- The DeepSeek oQ packs' `mtp.0.*` heads are outside the pinned Qwen3.5 MTP runtime and remain
  unloaded; the row's "with their MTP heads" is met for the Qwen3.5-family packs only.
- oMLX's own runtime remains the reference for greedy output, but it cannot be used without the
  owner's API key: `/v1/models` returns HTTP 401 `API key required`. The Orvlet reply is recorded,
  not claimed identical to oMLX.

## Executed

Build with `build --build-tests` exit 0. `NativeOQFormatRow2295Tests` (7 tests):

- `mixedOQMetadataIsAdmittedAndDescribed`: base 6-bit group 64 affine with an 8/32 mxfp8 override, a
  2/32 affine override and a 4/32 affine override is admitted; 3 quantized modules, 1 mxfp8, mixed.
- `contradictoryOrPartialOQLayoutsAreRefused`: mxfp8 with biases, affine without biases, disagreeing
  `quantization`/`quantization_config`, 7-bit, unknown mode, `quantization_config` without
  `quantization`, and a `false` skip with packed tensors all throw before a weight is mapped.
- `aMixedOQCheckpointLoadsAndReproducesItsLogits`: a synthetic checkpoint with 8-bit mxfp8, 2-bit,
  4-bit and 6-bit base modules reloads through `loadWeights`; the reloaded logits equal the saved
  model's (max |Δ| < 1e-6), and every module carries its declared `bits`, `groupSize` and `mode`
  (mxfp8 has no biases).
- `anEmbeddedOQHeadStagesAsASidecarAndKeepsItsOwnWidths`: embedded `language_model.mtp.*` tensors are
  read without the trunk, staged as `mtp.safetensors`, a 6-bit trunk's 8-bit head override is
  rewritten from `language_model.mtp.layers.0.self_attn.q_proj` to
  `mtp.layers.0.self_attn.q_proj`, and the staged config no longer carries `vision_config`.
- `aStandardAffineCheckpointStillInspectsAndLoads` (opt-in, `ORVLET_ENGINE_TEST_QWEN3_0_6B_4BIT_FOLDER`):
  the local `mlx-community--Qwen3-0.6B-4bit` folder still inspects as a language model after the new
  preflight.
- `realOQMetadataOnThisMacIsAdmitted` (opt-in, `ORVLET_ENGINE_TEST_OQ_CACHE`): the local oQ caches'
  config+index are admitted:
  - `Jundot/DeepSeek-V4-Flash-0731-oQ2e-mtp`: base 2-bit group 64 affine, 545 overrides, 674
    quantized modules, 389 mxfp8, 114 MTP tensors.
  - `pyros-vault/Ornith-1.5-35B-A3B-oQ6e-fixed-mtp`: base 6-bit group 64 affine, 252 overrides, 483
    quantized modules, 42 MTP tensors (the 6-bit `mix6`-class layout).
  - `mlx-community/Laguna-S-2.1-oQ4e`, `a-gordo/DeepSeek-V4-Flash-0731-oQ8e-mtp` and
    `dakecrazy/DeepSeek-V4-Flash-0731-oQ4-mtp` have no snapshot `config.json` on this Mac, so they
    were skipped by name.
- `aRealOQCheckpointLoadsAndGenerates` (opt-in, `ORVLET_ENGINE_TEST_OQ_FOLDER`, optional
  `ORVLET_ENGINE_TEST_OQ_MTP` and `ORVLET_ENGINE_TEST_OQ_EXPECTED_TEXT`) loaded the real Ornith
  pack twice, without and with native MTP. The greedy reply was 14 tokens:
  `"A stable sort preserves the relative order of records that have equal keys."`; with MTP the
  engine accepted 5 of 10 proposals and returned the same text. The oMLX expected-text comparison
  did not run because the server returned HTTP 401.

## Not run

- The oMLX greedy comparison: oMLX 0.7.3rc1 discovered the pack (`type: vlm`, 29.48 GB) but has API
  key authentication enabled; every unauthenticated `/v1/models` request returned HTTP 401
  `API key required`, so no model was exposed and no chat completion ran.
- The row's oQ2e/oQ3e/oQ3.5e/oQ4e sizes on real weights; the installed real pack is oQ6e. The
  synthetic fixture covers 2/4/6-bit and mxfp8 with the same declared geometry.
- Vision/audio input on an embedded-MTP pack; it loads text-only.
- DeepSeek `mtp.0.*` heads; only the Qwen3.5-family embedded head is staged.

