# Phi family support (ledger row 2913)

Acceptance: every current open Phi checkpoint that fits a 128 GB M5 Max loads in the Orvlet Engine with the right chat
template, tool calling, reasoning controls, vision where the family has it and its full context; greedy output matches the
family reference; and the engine is at or ahead of the installed runtimes on time to first token, prefill, decode and peak
memory. Evidence lives in `docs/parity-workstreams/receipts/n5-20261031/2913/`; the runner is
`scripts/family-eval/phi.mts` (+ `phi_reference.py`), with a family block (models, prompt set, checks) a sibling family can
reuse.

## Inventory (what the engine already does for the family)

| Area | State before this row | Where |
| --- | --- | --- |
| Architectures | `phi3` (Phi-3, 3.5, 4, 4-mini, 4-reasoning, 4-mini-reasoning) and `phimoe` (Phi-3.5-MoE) load through the pinned mlx-swift-lm LLM registry (`phi`, `phi3`, `phimoe`). | `LLMModelFactory.swift` in the pin; `ModelFit.swift` lists them |
| End of turn | `phi3` and `phimoe` add `<|end|>` as an extra EOS / stop string. | `ArchitectureModelPatches.swift` |
| GGUF | `phi2`, `phi3`, `phi4` architecture names are known to the GGUF metadata reader; llama.cpp executes them. | `GGUFModelMetadata.swift` |
| Reasoning | `<think>` splitting is generic (`EngineReasoningControl`); switch detection reads the template. | `EngineReasoningControls.swift` |
| Tool calls | mlx-swift-lm `ToolCallFormat.json` (`<tool_call>` JSON) is the default; no Phi framing. | `EngineParsers.swift` |
| Vision / audio | The pinned VLM registry has no `phi3_v`, `phi4mm` or `phi4_siglip`. | `VLMModelFactory.swift` in the pin |

## Gap list and what changed

1. **LongRoPE short factors (fixed).** The pinned `SuScaledRoPE` (and mlx-lm's) builds only the `long_factor` table;
   `short_factor` is unused. Hugging Face transformers rotates a sequence within `original_max_position_embeddings`
   (4096) with the short table and a longer one with the long table. Every short Phi-3.5 / Phi-4-mini / Phi-3.5-MoE prompt
   was rotated with the long table. Patch `mlx-swift-lm-su-scaled-rope-short-factor-row-2913` (exact-hash, listed in
   `third-party/orvlet-engine/sources.json`, reviewed in `embedding-runtime-identity.json`: no embedding model builds a
   `SuScaledRoPE`) adds the short table.
2. **LongRoPE mode per request (fixed, found by the 128K check).** Choosing the table per forward from `offset + length`
   breaks chunked prefill: a 119K-token prompt's first chunks took the short table and the rest the long one, and the
   needle answer was garbage. The engine now announces the request's prompt length for the whole generation
   (`NativeLongRoPEMode`, `SuScaledRoPE.orvletRequestSequence`) so every chunk of one request uses the same table, and
   appends `|rope-short` or `|rope-long` to the kept-prompt-cache key so a prefix rotated one way is never reused by a
   request that needs the other. A generation that starts under 4096 tokens and grows past it switches table for the new
   tokens, as the Hugging Face forward does (its cached keys keep the short rotation). Disk-restored automatic caches
   share the model's key; they are not separated by mode (known limit).
3. **Phi-4-mini tool calls (fixed).** The published template reads tool definitions only from a `tools` key on the
   system message, so a request's `tools` never reached the prompt (the model answered in prose). `ChatTemplateRepairs`
   gains `phi4-mini-tools`, applied only to that exact published shape and only in memory: request tools render as the
   model card shows them (`<|tool|>[...]<|/tool|>` in the system turn), assistant tool calls as
   `<|tool_call|>[...]<|/tool_call|>` and tool results as `<|tool_response|>`. A conversation without tools renders exactly
   as published. The model answers `<|tool_call|>[{"name": ..., "parameters": {...}}]<|/tool_call|>` as plain text, so
   `NativeBracketToolCallText` (the Nemotron `<TOOLCALL>` recovery) also frames `<|tool_call|>` and accepts `parameters`
   as the argument key; the call is returned only when every name is declared and the JSON is valid.
4. **Phi-4-reasoning / reasoning-plus reasoning (fixed).** The template asks for `<think> ... </think>` and the tokenizer
   declares both as dedicated tokens, but the pinned loader gave `phi3` no reasoning protocol, so the `<think>` span
   stayed inside the answer (and `enable_thinking` was refused). A `phi3` checkpoint with that template and those tokens now
   resolves to the always-on think-tag protocol (`NativeModelLoadConfiguration.isPhiReasoning`), defaults thinking on, takes
   the card's sampling (temperature 0.8, top_k 50, top_p 0.95; converted checkpoints drop `generation_config.json`) and,
   like Flint, keeps reasoning that a length stop cut off in the reasoning field instead of repeating it as the answer.
5. **Vision / audio (not built).** The pinned VLM registry has no `phi3_v`, `phi4mm` or `phi4-siglip`
   (Phi-3.5-vision, Phi-4-multimodal, Phi-4-reasoning-vision-15B). Each needs a native vision tower; Phi-4-multimodal also an
   audio conformer and its LoRA mixture.
6. **Phi-4-mini-flash-reasoning** (`phi4flash`, SambaY decoder-hybrid-decoder): neither mlx-lm 0.32 nor the pinned
   mlx-swift-lm implements it; not loadable.

## Reference and tolerance

The reference is mlx-lm 0.32.2 on the same MLX weights with Hugging Face's LongRoPE choice (`phi_reference.py --rope hf`), and
llama.cpp's server on the same file for GGUF. Hugging Face transformers on the original bf16 checkpoint is the ground truth
for the rope choice itself (`raw/longrope-truth`): on identical weights, mlx-lm with the Hugging Face choice reproduces the
transformers text on more prompts and for longer than unpatched mlx-lm. Greedy runs are compared on 8 prompts of 48 tokens; a
prompt that diverges is analysed by teacher forcing (`phi_margin.py`): every divergence seen is a logit tie or near tie
(gap 0 to 0.25), which a different kernel's rounding or tie-break flips.

## Verification boundary

Unit-level facts are not claimed as proof. Each clause in the receipt names the real run that supports it; clauses with no
run are listed as unproven.
