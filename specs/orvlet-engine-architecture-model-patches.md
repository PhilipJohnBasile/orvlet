# Orvlet Engine: architecture model load patches

The engine may add a narrowly reviewed compatibility setting to a local MLX model's resolved load configuration when its exact `config.json` `model_type` has a rule backed by the pinned `mlx-swift-lm` loader. The source of truth for the architecture is the inspected model configuration, never the folder name or repository label.

## Ownership and load order

`NativeModelLoadConfiguration` is the single owner of the effective `ResolvedModelConfiguration`. It starts from the local-directory configuration, applies the architecture patch table, then resolves the existing chat conventions. `EngineVisionLoader` passes that configuration to the selected pinned language or vision factory. The factory carries `extraEOSTokens` and `stopStrings` into the loaded model context, which the engine's generation path uses to stop at model turn boundaries.

Patches are immutable, synchronous and local. A patch only unions values into the resolved configuration; it never edits checkpoint files, downloads content, replaces a value provided by the checkpoint or changes the model weights. Reapplying a patch is idempotent. Unknown model types leave the resolved configuration unchanged. GGUF inference uses the separate llama.cpp loader and receives no MLX patch behavior.

## Supported compatibility patches

Rules mirror the conversation-end token defaults declared by the pinned MLX LLM registry and apply them to these exact MLX `model_type` values with a corresponding type-factory entry and a registry model example:

| `model_type` | Added end token |
| --- | --- |
| `qwen2`, `qwen3`, `qwen3_moe`, `qwen3_5` | `<|im_end|>` |
| `gemma3`, `gemma3n` | `<end_of_turn>` |
| `gemma4` | `<turn|>` |
| `phi3` | `<|end|>` |

Each rule adds the same marker to both `extraEOSTokens` and `stopStrings`, preserving values already present. This is a local-directory loader compatibility layer: the engine does not select a named entry from MLX's model registry when loading a user-selected local folder.

A second, evidence-gated table of per-family end-of-turn candidates (for example `llama`'s `<|eot_id|>` and `gpt_oss`'s `<|return|>`/`<|call|>`) is specified in `specs/orvlet-engine-harmony-and-tokenizer-repairs.md`, section 2. Its candidates are added only when the checkpoint's tokenizer declares them as added tokens.

The pinned table is deliberately limited to stop markers with support in this checkout's pinned `mlx-swift-lm` registry. It does not infer RoPE settings, KV quantization safety, reasoning delimiters, tensor layouts or other model changes from a broad family name. Add another patch only with a concrete pinned-loader contract and a regression test for that behavior.

## Record

A load keeps a record of what its architecture rule merged: `{modelType, endTokens}`. `modelType` is the matched `config.json` `model_type`, trimmed and lowercased; `endTokens` is the sorted union of the pinned marker and the evidence-gated candidates the tokenizer declares. A load whose type has no rule, or whose candidates have no tokenizer evidence, has no record.

The parser diagnostics report the record as `loaded.architecturePatch` (`GET /orvlet/parsers` and the control channel's `monitor` `parsers`; `specs/orvlet-engine-cache-and-reasoning.md`, section 5). They list only the markers present in the loaded model context's `extraEOSTokens`, so the report states what the running model stops at, read from the loaded configuration rather than from the table. The field is absent for a GGUF load and for an MLX load without a record. The Engine page's **Parsers** card shows it as an **Architecture patch** row. The record holds a model type and marker strings only, never request content or file paths, and it is computed once per load.

## Failure and migration behavior

Pinned-table resolution has no I/O and cannot fail. The evidence-gated table reads only the checkpoint's own `tokenizer_config.json` or `tokenizer.json`, and only for a family with candidates; an unreadable file adds no candidate and never fails the load. Unsupported or newly introduced model types follow their existing loader path unchanged. The behavior does not alter persisted settings, model files, cache identity, load profiles or GGUF handling, so it needs no data migration.

## Verification boundary

Focused tests cover exact architecture selection, merge/idempotency, unknown-type pass-through, the production configuration constructor and the record (`ArchitectureModelPatchesTests`). Those tests establish the resolved values wired into the loader; they do not by themselves establish successful generation on a model.

The model-backed gate is `ArchitectureModelPatchesRealModel685Tests`. It uses only models already on disk and never downloads: `ORVLET_ENGINE_TEST_MODEL_HOME` names a home whose Hugging Face cache holds the MLX checkpoints, and `ORVLET_ENGINE_TEST_PATCH_LIBRARY_FOLDERS` (colon-separated absolute paths) adds library folders read-only. Each model with a rule is loaded by `EngineModelHost` through a loopback `/v1/chat/completions` request. The test then checks four things:

- `GET /orvlet/parsers` reports the record.
- The loaded context's configuration carries each marker, and each marker encodes to exactly one token id of the loaded tokenizer.
- The greedy answer, streamed and not, ends with `finish_reason: stop` before `max_tokens`, without marker or next-turn text, and equals the production generator's answer on the same context.
- For a checkpoint whose own configuration does not list the marker among its end tokens, removing the patch's markers from the same loaded context makes the production generator write past the end of the turn. This shows the patch, not the checkpoint, ends the turn.

The gate fails when it finds no model with a rule. By default it does not require a checkpoint of the last kind: when every model found already lists its marker among its own end tokens, a passing run shows that the patch is applied, recorded and harmless, not that it is needed, and its log line states how many models needed the patch. Setting `ORVLET_ENGINE_TEST_REQUIRE_PATCH_EFFECT=1` makes the last kind mandatory: the gate then fails unless at least one loaded checkpoint needed the patch to end its turn, so a re-run cannot pass vacuously. A checkpoint that needs the patch can be a byte-identical copy of an instruction-tuned snapshot whose end-token metadata (`config.json` `eos_token_id`, `eos_token` in `tokenizer_config.json` and `special_tokens_map.json`) is edited to base packaging.

Both variables must name only instruction-tuned chat checkpoints. A base checkpoint whose marker embedding was never trained (for example, a base Qwen2.5 whose `<|im_end|>` row equals its padding rows) never writes the marker, so no stop marker can end its turn; that is a property of the checkpoint, not of the patch.

`tests/orvlet-engine-architecture-patch-process-row685.test.ts` sends the same conversation to the release engine binary started by Main's process supervisor, for the same environment variables and models with a pinned rule. It reads the record from `GET /orvlet/parsers` and from the control channel's `monitor`, validates both with the shared schemas, and checks the Engine page's **Architecture patch** row text.
