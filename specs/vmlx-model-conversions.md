# vMLX conversion and partial-expert behavior (row 584)

Status: JANG (`orvlet-engine quantize-mlx --jang-profile`), GGUF to MLX (`orvlet-engine convert-gguf-mlx`,
Train and export "Convert a GGUF model to MLX") and Smelt (load option `expertShare`) are implemented;
see "Implemented paths" for what each verifies.

Earlier draft mechanics that are not implemented have been removed. The comparator describes JANG
as mixed-precision quantization, GGUF-to-MLX as a real model conversion, and Smelt as a runtime mode
for a fixed subset of Mixture-of-Experts (MoE) experts. Smelt is not a conversion that deletes or
evicts experts from a model.

## Ownership and operation boundaries

- Main owns conversion jobs, their child processes, and the final model-library record. The renderer
  sends validated operations through the existing Train and export `IPlatformService` route. Model
  inputs are already present in the local Model library; these operations do not download models or
  install packages.
- The Orvlet Engine owns model inspection, model loading, and the effective Smelt profile. Smelt is
  selected only as an explicit load option. It is not an inference-request field and cannot be
  changed by a remote client.
- Conversion reads a checked local input, writes to a fresh sibling staging path, validates the
  complete output, and atomically renames it into a destination that did not exist. Failure removes
  only that operation's staging output. Input files and existing models remain untouched.
- User-facing status is emitted only from work actually performed. Completion requires a validated
  artifact or a loaded model, not a queued process or a successful parse of configuration.

## JANG mixed-precision conversion

- Accept only documented, explicitly supported JANG profiles. The converter records the selected
  profile and per-layer quantization settings in a standard MLX checkpoint shape understood by the
  pinned Orvlet Engine loader. Unknown profile names, unrecognized layer groups, unsupported layer
  dimensions, and MoE expert tensors the converter cannot safely rewrite fail closed.
- Attention, embedding, and MLP layer classes receive their profile's documented bit widths. Layer
  classification is based on the loaded model's actual module paths. Any layer without a reviewed
  class remains in its original precision and is reported as such.
- The output includes original tokenizer and generation sidecars, a model weight index that matches
  every written tensor, the mixed-precision config, a local provenance record, and a receipt with
  actual byte counts, layer counts and measured effective bits per weight. No model-quality,
  speed or memory-residency benefit is inferred from those numbers.
- JANGTQ/custom codebook formats and activation-calibrated profiles are unsupported unless a
  compatible producer, reader, tensor contract and runtime test are added explicitly.

## GGUF to MLX conversion

- Conversion is offline and accepts only a locally available GGUF chat model. It does not fetch the
  upstream Hugging Face checkpoint, guess a source repository from a filename, or require a token.
- The converter supports only architectures with a reviewed mapping for GGUF metadata, tensor names,
  tensor shapes/layouts, tokenizer vocabulary, merges, special tokens and chat template. Unsupported
  architectures, quantization blocks, multimodal artifacts, missing vocabulary metadata and tensor
  mismatches fail before publication.
- Conversion receipts include the exact source artifact identities and hashes, mapped and rejected
  tensor counts, output files and hashes, and tokenizer/template validation. A successful conversion
  does not claim parity until the output loads and generates against a real supported model fixture.

### Implemented path

- `orvlet-engine convert-gguf-mlx --input <file.gguf> --output <folder> [--bits 4|8] [--group-size 32|64|128]`
  (`EngineGGUFToMLXCommand`). Real-conversion reviewed architectures: `qwen3` and `qwen3moe`.
  Pure-CPU publication and configuration tests (`GGUFToMLXConversionRow584Tests`) also cover the
  standard-layout mappers for `llama`, `mistral`, `mistral3`, `gemma3`, `gemma4`, `phi3`, `glm4`,
  `qwen2`, `qwen2moe`, `deepseek`, `glm4moe` and `unlimited_ocr` (via its GGUF alias); unqualified
  layouts (`deepseek2`, `nemotron_h`, `lfm2`, `qwen3_5`, `gpt_oss`) refuse publication. Every tensor needs a
  reviewed name mapping (token embedding, output norm and head, attention projections and q/k norms,
  dense or expert MLP stacks, the router); any other tensor refuses the conversion. Tensors are
  dequantized one at a time with the pinned ggml's own row converters (`lab_gguf_reader_tensor_f32`,
  `CLabGGUF/lab_gguf_convert.cpp`), stored in bfloat16, and projections, expert stacks, embeddings and
  the head are re-quantized to MLX affine (default 4-bit, group 64); norms and the router stay
  16-bit. Expert tensors map to `mlp.switch_mlp.{gate,up,down}_proj` with shape `[experts, out, in]`.
- `config.json` comes from the `<arch>.*` metadata (missing values fail closed; RoPE scaling other
  than none refuses). `norm_topk_prob` is true for `qwen3moe`, as llama.cpp's graph normalizes the
  selected expert weights.
- The tokenizer is rebuilt only from a `gpt2` vocabulary with the `qwen2` pre-tokenizer: the
  Hugging Face byte-level BPE `tokenizer.json` (vocabulary, merges, control and user-defined tokens
  as added tokens) and `tokenizer_config.json` with the GGUF's chat template and special tokens.
  Before publication the rebuilt tokenizer must split six probe texts (prose, code, Unicode, chat
  markup and numbers) exactly as the GGUF vocabulary does through llama.cpp (`lab_gguf_vocab_tokenize`);
  any mismatch removes the staging folder.
- Output is written to `<output>.partial` and renamed; an existing output refuses. The receipt on
  stdout names the source SHA-256 and size, mapped and rejected tensors, source tensor types, every
  output file's SHA-256 and the tokenizer probe result.
- Main: the `convertGgufToMlx` Train and export operation (model = a Library GGUF chat model, name,
  optional bits) runs the engine command as a job, refuses an existing output folder and a non-GGUF
  source, and adds `.orvlet-model.json` with `derivedFrom.conversion`. The renderer offers it in
  Settings, Model library, Train ("Convert a GGUF model to MLX").

## Smelt partial-expert loading

- Smelt is a JANG MoE **load profile**, not a destructive export. A source artifact remains complete
  and unchanged. A load either uses the full model or loads the explicitly selected fixed share of
  experts per sparse layer; the common levels are 25% and 50%.
- The engine keeps the shared backbone and router resident and uses a deterministic, validated
  expert subset with a corresponding router mask/bias so routing only selects resident experts.
  Experts outside the subset are not silently treated as zero-valued weights. The engine reports
  the selected and resident expert counts; it does not promise the comparator's quality, throughput
  or memory figures.
- Smelt is available only for a verified text-only JANG MoE architecture whose packed expert and
  router layouts are supported by the pinned MLX model implementation. Dense, non-JANG, multimodal,
  unknown, or incomplete checkpoints refuse before the currently loaded model is replaced. A
  refusal or failure preserves the prior resident model/profile.
- The load profile participates in model identity and reload decisions. Every turn uses one immutable
  admitted profile. API input cannot select or switch the subset mid-turn. Full-expert mode remains
  the default and persisted settings that predate this option keep that default.

### Implemented path

- Smelt applies to verified MLX text mixture-of-experts models whose sparse blocks are an
  `mlp.gate` router over an `mlp.switch_mlp` expert stack and whose routing takes the top-k of the
  router's own outputs: `olmoe` and `qwen3_moe`, affine-quantized or JANG. Other model types, models
  with dense-only layers (`mlp_only_layers`), vision loads, GGUF loads, adapters, speculation,
  batching, paging and load-time quantization refuse before any weight loads.
- The control `load` option `expertShare` is 25 or 50 (100 or absent is the full model); it is a
  `NativeLoadProfile` field, so it is part of the reload decision, and a preset load cannot set it.
- After the checkpoint loads, each sparse layer keeps the `share` percent of experts with the
  largest router-row L2 norms (ties by index), slices the router rows and every expert tensor
  (weights, scales, biases) to that subset, and frees the rest. Routing is a softmax and top-k over
  resident experts only. The loaded model's `smelt` status reports the share, sparse layers, total
  and resident experts, experts per token, the first layer's resident indices and the bytes dropped.

## Required verification

- Native unit tests validate the exact supported profile table, model-path classification, router
  subset bounds, stable selection and refusal behavior.
- Main tests exercise the real validated IPC operation, source-format refusals, output collision,
  partial-output cleanup, cancellation/failure and exact model-library registration using a
  disposable local fixture.
- The native behavior gate loads a small supported MLX fixture through the real engine. GGUF import
  requires at least one real GGUF fixture whose converted MLX output is then loaded and used for a
  generation request. Smelt requires a real supported MoE fixture and compares full and partial loads
  for actual resident expert count and generation. No fake process, hand-written receipt or config
  fixture qualifies those native behavior gates.
- Packaged Electron acceptance and model-quality/benchmark claims remain separate gates.

### Native architecture mapping expansion (row 3353)

The native command owns GGUF metadata and tensor-name conversion. Added contracts cover
`llama`, `mistral`, `mistral3`, `gemma3`, `gemma4`, `qwen2`, `qwen2moe`, `qwen3_5`,
`qwen3_5_moe`, `deepseek`, `deepseek2`, `glm4`, `glm4moe`, `glm_moe_dsa`, `lfm2`,
`lfm3`, `nemotron_h`, `phi3` and `gpt_oss`. Shared names are admitted only for compatible
profiles. Unknown tensor names, conflicting aliases, non-canonical layer indexes, incomplete
tensor sets and tensor shapes that require an unreviewed rewrite refuse before publication.
A mapping and config fixture can qualify a metadata contract. Rotary layout transforms,
tokenizers, multimodal weights, recurrent blocks, expert packing and other specialized paths
require catalogued runtime verification before their output can be published. The existing
Qwen3 and Qwen3-MoE routes retain their original conversion behavior.

Canonical model types normalize the exact spellings `deepseek_v41_text` to `deepseek_v41`,
`unlimited_ocr` to `unlimited-ocr`, and `NemotronH_Nano_Omni_Reasoning_V3` to
`nemotron_h_nano_omni`. Alias resolution carries no loader admission on its own.

Publication validation (`ArchitectureProfile.validatePublication`) checks the mapped tensor
set against the generated `config.json` before any shard is written. It accepts the standard
dense, Gemma, Phi, GLM and routed-expert layouts (plus the original Qwen2 layout): every
required tensor must be present exactly once with the shape implied by the config geometry,
unknown tensor names refuse, and optional tensors (attention Q/K norms, Qwen2-MoE/GLM-4/GLM-4-MoE
attention biases, shared-expert gate) are shape-checked when present. Hybrid recurrent, Mamba,
short-convolution, latent-expert (MLA) and GPT-OSS layouts still refuse with a
layout-specific qualification message, because their packing, recurrent state and sink
handling are not yet qualified against a live loader.

The non-quantized key filter (`EngineGGUFToMLXCommand.quantizes`) keeps norms (`*norm.weight`,
`*norm_f.weight`, `*layernorm.weight`), biases (`*.bias`), MoE routers and gates (`*mlp.gate.weight`,
`*mlp.router.weight`, `*mixer.gate.weight`, `*mlp.shared_expert_gate.weight`), and 1D convolutions
(`*conv1d.weight`, `*conv.conv.weight`) in 16-bit across all mapped families. Nemotron-H (`nemotron_h`,
`nemotron_h_nano_omni`, alias `NemotronH_Nano_Omni_Reasoning_V3`) also maps Mamba `conv1d.bias` and
sparse MoE `mixer.gate` / `mixer.switch_mlp.{fc1,fc2}` / `mixer.shared_experts.{up_proj,down_proj}`
metadata contracts (still refusing publication pending live Mamba runtime verification). Pure-CPU
tests (`GGUFToMLXConversionRow584Tests`) verify exact tensor/config mappings across Llama, Mistral,
Gemma 3/4, Qwen 2/3.5, DeepSeek, GLM, LFM, Phi, Nemotron-H and Unlimited-OCR plus CPU round-trip
safetensors/index/config serialization via `EngineGGUFToMLXCommand.writeMappedCheckpoint`. Real
M5 Max checkpoint conversion and logit parity remain separate live acceptance gates.
