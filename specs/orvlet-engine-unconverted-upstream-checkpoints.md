# Unconverted upstream checkpoints (row 2550)

## Scope

The Engine loads a model directory exactly as an upstream release publishes it — Hugging Face
Transformers `config.json` plus bf16/f16 safetensors, tokenizer files and processor files — without a
separate `mlx_lm.convert` step. The layout conversion (tensor names, conv1d orientation, RMSNorm
convention) happens in memory while the checkpoint is loaded. The release folder is never written.

This is the behaviour parity row 2550 asks for ("load unconverted upstream checkpoints", mlx-lm
v0.32.0, PR #1962). It is not a conversion command and it does not accept foreign packed formats:
a ModelOpt/NVFP4 folder, a GGUF or a non-MLX quantized layout is still refused by name
(specs/modelopt-checkpoint-import-row-2016.md).

## Contract

A folder is *unconverted* when its `config.json` has no MLX `quantization` block and its tensors are
full-precision Transformers tensors:

- language weights under `model.language_model.*` (or bare `model.*` for text-only exports),
- vision weights under `model.visual.*`,
- no `.scales` / `.biases` tensors beside a `.weight`,
- an optional `mtp.*` head inside the same shards (dropped from the text model; a sidecar is used
  only when the checkpoint ships one — specs/orvlet-engine-mtp-speculation.md).

The pinned `mlx-swift-lm` revision (`Package.resolved`, `3b339ad6e3b3f44c8121ecff5131c7fd55e075e6`)
sanitizes those names in memory: `model.language_model` → `language_model.model`,
`model.visual` → `vision_tower`, bare `model.*` → `language_model.model`, `lm_head` →
`language_model.lm_head`, PyTorch channel-first `conv1d` reoriented, and RMSNorm weights shifted by
+1 only when the checkpoint's conv1d layout proves it is a raw export
(`Libraries/MLXVLM/Models/Qwen35.swift`, `sanitize`). The Engine maps the release shards directly
(`LocalMLXModel` streaming load) and writes nothing back.

Admission goes through the ordinary catalog path: `NativeModelCompatibility.assess` resolves the
declared family against the registered text and vision families (`ModelFit.swift`,
`NativeModelFamilies.vision` includes `qwen3_5`), and `EngineVisionLoader` selects the vision loader
when the folder carries a processor file. An unconverted folder is therefore a normal chat choice,
with the usual memory estimate and readiness text.

## Executed (2026-11-02)

Fixture: `Qwen/Qwen3.5-0.8B` release folder on the external drive, read-only:
`config.json` (`Qwen3_5ForConditionalGeneration`, `qwen3_5`, bf16), one
`model.safetensors-00001-of-00001.safetensors` shard, 488 tensors (320
`model.language_model.*`, 153 `model.visual.*`, 15 `mtp.*`), no MLX scales, no `quantization`
block.

```
lane.sh build w86 -- timeout 3000 node packages/desktop/scripts/run-orvlet-engine-swift.mjs build --build-tests
lane.sh gpu w86 -- timeout 2400 node packages/desktop/scripts/run-orvlet-engine-swift.mjs test --skip-build \
  --filter Qwen35UnconvertedUpstreamRow2550
```

- Catalog: `kind: chat`, readiness "MLX vision model: accepts images and text", 262144-token context,
  1769978895 bytes.
- Load: `format safetensors`, 1746882752 resident weight bytes, 5.09 s, from the release shard
  ("mapped 1746882752 bytes in 488 tensors").
- Generation: greedy, thinking off — "The three primary colors are Red, Green, and Blue."
  (12 tokens, finish reason `stop`).
- The release folder is byte-for-byte unchanged after the run (size and mtime of every file), and
  the Engine home holds no `.safetensors` copies.

Receipt: `docs/parity-workstreams/receipts/w86-20261030/2550/`.

## Not run

- Other upstream families (Llama, Mistral, Gemma) in the raw Transformers layout. The sanitize and
  streaming paths are per-family in the pinned runtime; only Qwen3.5-0.8B was executed here.
- Multi-shard upstream folders. The fixture is one shard; the loader iterates the index either way.
- A folder that carries only `mtp.*` weights in the main index (no sidecar). The Qwen3.5-0.8B
  fixture has an embedded head; it was dropped from the text model and no MTP load was requested.
