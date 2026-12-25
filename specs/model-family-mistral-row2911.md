# Mistral family support (row 2911)

Part of the Orvlet Engine (`specs/orvlet-engine.md`). Row 2911, "Best-in-class Mistral family support": every current open
Mistral checkpoint that fits a 128 GB M5 Max loads with the right chat template, tool calling, reasoning controls and vision,
at its full context, matches the family reference implementation greedily, and is at or ahead of mlx-lm, llama.cpp and
Ollama on time to first token, prefill, decode and peak memory.

## Representative set

| Checkpoint (folder under `$ORVLET_LOCAL_MODELS_DIR`) | `model_type` | Tokenizer / tool format | Vision | Reasoning | Advertised context |
|---|---|---|---|---|---|
| `mlx-community--Mistral-7B-Instruct-v0.3-4bit` | `mistral` | v3 SentencePiece, `[TOOL_CALLS][{json}]` | no | no | 32,768 |
| `mlx-community--Ministral-8B-Instruct-2410-4bit` | `mistral` | v3 Tekken, `[TOOL_CALLS][{json}]` | no | no | 131,072 |
| `mlx-community--Ministral-3-3B-Instruct-2512-4bit` | `mistral3` (`ministral3`) | v13 Tekken, `[TOOL_CALLS]name[ARGS]{json}` | yes | no | 262,144 |
| `mlx-community--Ministral-3-8B-Reasoning-2512-4bit` | `mistral3` (`ministral3`) | v13 Tekken | yes | `[THINK]` | 262,144 |
| `mlx-community--Mistral-Small-3.2-24B-Instruct-2506-4bit` | `mistral3` | v7 Tekken, `[TOOL_CALLS]name[ARGS]{json}` | yes | no | 131,072 |
| `mlx-community--Devstral-Small-2-24B-Instruct-2512-4bit` | `mistral3` | v13 Tekken | yes | no | 262,144 |
| `mlx-community--Magistral-Small-2506-4bit-DWQ` | `mistral` | v7 Tekken, `[TOOL_CALLS]`, `<think>` text | no | `<think>` in the system prompt | 131,072 (40,960 trained) |
| `lmstudio-community--Magistral-Small-2509-MLX-4bit` | `mistral3` | v13 Tekken | yes | `[THINK]` | 131,072 |
| `mlx-community--Devstral-2-123B-Instruct-2512-4bit` (Large-class, 70 GB) | `mistral3` (`ministral3`) | v13 Tekken | no | no | 262,144 |

GGUF counterparts (llama.cpp, Ollama comparison and the engine's GGUF path) are under `gguf--*` folders.

Mistral Large 4 (`mistral-large-4-1t-a52b-ud-iq1_s`, 227 GB) does not fit in 128 GB; the engine refuses it at admission
(`specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md`) and a pruned 56/64-expert pack is the separate row
`specs/orvlet-engine-hybrid-moe-lookaside.md`. The Large-class member that fits is the 123B dense Devstral 2 (4-bit, 70 GB).

## Inventory: what the engine already does

- Loading: `mistral` and `llama`-shaped checkpoints load with the pinned `MLXLLM` text models; `mistral3` (Mistral Small 3.x,
  Ministral 3, Devstral 2, Magistral 2509) loads with the vision loader (`MLXVLM/Models/Mistral3.swift`, Pixtral tower) when the
  folder has a processor config, else with `Mistral3Text` (`NativeModelFamilies.vision`, `specs/orvlet-engine-vision.md`).
- Tokenizer: `TokenizerRepairs` rebuilds the Tekken pre-tokenizer for converted checkpoints that lost it
  (`specs/orvlet-engine-harmony-and-tokenizer-repairs.md`).
- Chat template: the installed Jinja template renders; `supports_tools` follows whether it renders tools.
- Tool calls: `ToolCallFormat.mistral` (pinned `MistralToolCallParser`) reads the v7/v13 `[TOOL_CALLS]name[ARGS]{json}` form.
- Context: `config.json` `max_position_embeddings` (text config for `mistral3`) bounds the engine's context.

## Gaps found and fixed

1. **Legacy tool-call array.** Mistral 7B v0.3, Ministral 8B 2410, Devstral 2505/2507 and Magistral 2506 answer a tool request
   with `[TOOL_CALLS][{"name": "f", "arguments": {...}}, ...]`. The pinned processor only read `name[ARGS]{...}` and rejected
   the turn as malformed (HTTP 502: "The model produced an incomplete or malformed tool call"). A checkpoint whose template
   prints the tool list with `str()` (the mlx-community v0.3 conversion) teaches the model a Python-literal dialect
   (single quotes, `True`/`None`). Fix: `patches/mlx-swift-lm-mistral-legacy-tool-list-row-2911.patch` (hash-pinned, reviewed
   in `embedding-runtime-identity.json`) makes `ToolCallProcessor`'s Mistral end-of-sequence path read the list, JSON or Python
   literal, one `ToolCall` per element.
2. **`[THINK]` reasoning.** Magistral 2507+ and Ministral 3 Reasoning wrap thinking in the `[THINK]`/`[/THINK]` special tokens;
   the engine had no parser for them, so the thinking leaked into `content` (and `ReasoningConfig` was nil). Fix:
   `NativeModelCompatibility.mistralThinkProtocol` returns a `[THINK]`/`[/THINK]` always-on `ReasoningConfig` (ending
   implicitly at `[TOOL_CALLS]`) when a Mistral-family checkpoint's installed template names `[THINK]`; such a model keeps tool
   support (it is not treated like R1, which cannot call tools).

3. **Stale shard index.** The mlx-community and lmstudio-community Ministral 3 (Instruct and Reasoning) and Mistral Small 3.2
   4-bit uploads keep the bf16 repository's `model.safetensors.index.json` (4 to 10 shards) beside the 2 or 3 requantized shards.
   mlx-lm and the pinned `mlx-swift-lm` loader read the `model-NNNNN-of-MMMMM.safetensors` files they find, but the engine's
   completeness gate (`HubModelFiles.safetensorsComplete`) and its residency estimate (`NativeSafetensorsIndex`) trusted the
   index, so the folder was not listed at all. Now an index that names missing shards is ignored when the files beside it
   form one whole `model-NNNNN-of-MMMMM` set whose headers are intact (`HubModelFiles.indexIsStale`); a partial download
   (a missing or short shard) is still refused.
4. **Always-reasoning models and the API.** `[THINK]` models now report `reasoning` in `/v1/models`, default thinking on like
   Flint (`EngineCheckpointDefaults.alwaysReasons`), pass the load-time generation probe, and `/v1/apply-template` and token
   counts render them with thinking on instead of refusing the request.

## Known deviations (not fixed here)

- **Tool-definition key order.** The engine hands tool definitions to the Jinja template as Swift dictionaries, so `tools|tojson`
  prints keys alphabetically (`description`, `name`, `parameters`) where the Hugging Face reference prints them in request order
  (`name`, `description`, `parameters`). Prompt text with tools therefore differs from the reference by a few tokens on
  `tojson` templates (Ministral 8B 2410: 71 vs 72 tokens) while plain prompts are byte-identical. A request-order-preserving path
  exists only in the render corpus (`ChatTemplateJSON`, `specs/chat-template-render-corpus-row-2255.md`); wiring it into
  `LocalAPIRequest` is a separate change.
- **Python-repr templates.** The mlx-community Mistral 7B v0.3 `tool_use` template prints `tools|string`, which is Python `repr`
  text in transformers and a different text in the engine's Jinja (65 vs 73 prompt tokens). The model still calls the tool.
  That checkpoint's template also has no `tool` role, so a tool result is dropped from the next turn (its round trip does not
  use the result); its official template is newer.
- **Conversions without tool support.** mlx-community Magistral-Small-2506-4bit-DWQ and both Mistral-Small-3.2 4-bit
  conversions (mlx-community, lmstudio-community) ship templates that never render `tools`; the engine reports `supports_tools:
  false` (HTTP 400 `tools_unsupported`) instead of guessing a format. A user can paste a tool-capable template with the template
  editor (`specs/orvlet-engine.md`).
- **Mistral 4 / Mistral Large 4 / Mistral Large 3** (`mistral4`, `mistral_large4`,
  `mistral_large4_text`, `mistral_large3`) native MLX Swift decoders, cache geometry pricing, and
  Mistral-native `params.json` support are specified in `specs/orvlet-engine-mistral4-row3337.md`.
  Checkpoints exceeding host memory (e.g., 227 GB Mistral Large 4 on a 128 GB Mac) remain refused
  at admission by `ModelFit`.

## Harness

`scripts/family-eval/run.mjs --family scripts/family-eval/families/mistral.json --engine <orvlet-engine> --out <dir>` runs, per
model, on the real engine: template token counts against the Hugging Face template (`reference.py`), 8 greedy prompts against
mlx-lm (first-divergence report), a tool-call round trip, the `[THINK]` split, a two-colour vision check, a needle in
a long context, and TTFT/prefill/decode/peak memory. `scripts/family-eval/compare.mjs` measures the same checkpoint on
the engine, mlx-lm, llama.cpp and Ollama with one client. Both are generic: another family is a new JSON config.

Tolerated divergence: greedy text from two runtimes may part ways after a near-tie because bf16/fp16 accumulation order
differs (MLX Swift vs Python MLX use the same kernels, so for MLX weights the expected result is exact equality for the first
48 tokens; a divergence is reported with its character offset and is not hidden).

## Results

See `docs/parity-workstreams/receipts/n5-20261031/2911/receipt.md`.
