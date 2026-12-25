# Meta open-weight models in the Orvlet Engine

Part of the Orvlet Engine (`specs/orvlet-engine.md`). This spec records which of Meta's open-weight
models fit an Apple Silicon Mac with 128 GB of unified memory, the engine behaviour each family
needs, and how support is qualified (`scripts/verify-meta-open-models-acceptance.py`). Survey date
2026-10-24; sources are Meta's own pages only: the `meta-llama`, `meta-models` and `facebook`
organizations on Hugging Face (model cards, `config.json`, file listings) and `dev.meta.ai`
(`llama.com` now redirects there). A passing check qualifies only the named checkpoint, format and
request path.

## Meta's open-weight models (2026-10-24)

| Family | Models | Architecture | Context | License | Released |
| --- | --- | --- | --- | --- | --- |
| Muse Glimmer | Muse-Glimmer-30B (BF16, two official GGUF 4-bit variants, DFlash drafter `-assistant`) | dense 29.6B decoder, 52 layers (3 sliding-window 2048 + 1 global, repeating), 32/2 GQA heads, gated attention, ~1.8B ViT-G/14 perception encoder; text + image in | 131,072 | Apache-2.0, ungated | Aug 2026 |
| Muse Spark Open | Muse-Spark-Open-816B-A42B (BF16 1.64 TB, NVFP4 533 GB) | MoE 816B total / 42B active, multimodal | not stated | `other` (Meta terms), gated (manual) | Sep–Oct 2026 |
| Llama 4 | Scout 17B-16E (109B total MoE), Maverick 17B-128E (400B total MoE); base and instruct, FP8 Maverick | MoE with shared expert, interleaved chunked attention / NoPE layers, early-fusion vision | Scout 10M, Maverick 1M | Llama 4 Community License, gated | Apr 2025 |
| Llama 3.3 | 70B Instruct | dense | 128K | Llama 3.3 Community License, gated | Dec 2024 |
| Llama 3.2 | 1B, 3B (base/instruct, SpinQuant/QLoRA INT4); 11B and 90B Vision (`mllama`) | dense; Vision adds cross-attention adapters | 128K | Llama 3.2 Community License, gated | Sep 2024 |
| Llama 3.1 | 8B, 70B, 405B (base/instruct, FP8 405B) | dense | 128K | Llama 3.1 Community License, gated | Jul 2024 |
| Safety | Llama Guard 4 12B (multimodal), Llama Guard 3 1B / 8B / 11B-Vision, Prompt Guard 2 86M / 22M, Prompt Guard 86M | Guard 4: dense Llama 4; Guard 3: Llama 3.x; Prompt Guard: DeBERTa classifiers | — | Llama licenses, gated | Jul 2024 – Apr 2025 |
| Older / research | Llama 2, Code Llama, Meta Llama 3, Llama Guard 1/2; MobileMoE S/M/L (Jun 2026), CWM 32B (Aug 2025), MobileLLM-R1 (Sep 2025), meta-encoder (Sep 2026, Muse Glimmer embedding) | — | — | FAIR non-commercial (MobileMoE, CWM), `other` (MobileLLM-R1), Apache-2.0 gated (meta-encoder) | — |

Speech (Muse Voice Transcribe) and Muse Spark 1.x / Muse Wonder are hosted API models, not open
weights.

## What fits this Mac

Weights plus a 16-bit key/value cache at the trained window, against the engine's memory budget of
about 120 GB on a 128 GB Mac (`ModelMemory.swift`), with the 60 GB disk floor the owner keeps:

| Model | 4-bit | 8-bit | BF16 | Verdict |
| --- | --- | --- | --- | --- |
| Muse Glimmer 30B | 16.8–19.4 GB (+ ~1.7 GB KV at 128K: 13 global layers × 2 KV heads) | 33.4 GB | 59.6 GB | fits at every width |
| Llama 4 Scout 109B-A17B | 61–68 GB (+ KV, upper bound 25 GB at 128K) | ~115 GB | 218 GB | 4-bit fits in memory; needs ~70 GB of disk beyond the floor |
| Llama 4 Maverick 400B | ~226 GB | — | — | does not fit |
| Muse Spark Open 816B | 533 GB (NVFP4) | — | — | does not fit |
| Llama 3.3 70B | 39.7 GB | ~75 GB | 141 GB | fits at 4- and 8-bit |
| Llama 3.1 / 3.2 1–8B, Llama Guard 3 1B/8B | 0.7–4.5 GB | — | ≤16 GB | fit |
| Llama Guard 4 12B | — | — | 24 GB | fits in memory; no Orvlet route (below) |

## Routes in the Orvlet Engine

- **Muse Glimmer, MLX**: the pinned mlx-swift-lm registers `muse_glimmer` (vision loader).
- **Muse Glimmer, GGUF**: the pinned llama.cpp (b11168) implements `muse-glimmer` and its Onyx chat
  handler; the engine admits the architecture as chat (`GGUFModelMetadata.chatArchitectures`).
  GGUF stays text-only (`specs/orvlet-engine-vision.md`, "Not done").
- **Llama 3.x, MLX and GGUF**: `llama` on both routes.
- **Llama 4, MLX (`llama4`, `llama4_text`)**: native MLX Swift decoders registered by
  `NativeLlama4ArchitectureRegistration` (`specs/orvlet-engine-llama4-row3335.md`). `llama4`
  supports MoE + iRoPE chunked attention + NoPE query temperature tuning on the language route and
  early-fusion vision (`vision_model` + `multi_modal_projector`) on the vision route; `llama4_text`
  supports dense Llama 4 text checkpoints (such as Llama Guard 4's text trunk).
- **Llama 4, GGUF**: the pinned llama.cpp implements `llama4`; the engine admits it as chat with the
  full-attention key/value estimate, an upper bound for its chunked-attention layers.
- **Llama 3.2 Vision (`mllama`), MLX**: native MLX Swift cross-attention VLM registered by
  `NativeLlama4ArchitectureRegistration` (`specs/orvlet-engine-llama4-row3335.md`); GGUF still has
  no `mllama` route in the pinned llama.cpp.
- **Prompt Guard (DeBERTa-v2)**: no native encoder in the engine (`specs/orvlet-engine-bert-tasks.md`).

## Engine behaviour these families need

### Muse Glimmer (Onyx protocol)

Written from Meta's published `chat_template.jinja` and model card. Every assistant message is a
frame `<|start|>assistant to=<recipient><|message|>…`; reasoning goes `to=self` and ends with
`<|eom|>`, the answer goes `to=user` and ends with `<|eot|>` (an end-of-generation id in
`generation_config.json`), and a tool call is a frame addressed to the tool whose body is an ATEM
`<atem:function_calls>` block. The system prompt's `Reasoning strength: <value>` line (low, medium,
high, xhigh; template default high) is written from the template variable `reasoning_strength`.

- **Reasoning is switchable.** The engine reports the reasoning parser `onyx`, switchable, not
  always-on, so a request without thinking is never refused and the model supports tools.
  - Thinking off renders strength `low`. When no tool may be called, the prompt ends with the
    answer frame's header (`<|start|>assistant to=user<|message|>`), so the reply has no reasoning
    frame and structured output can constrain the answer from its first token. A request with tools
    keeps the model free to address a tool.
  - Thinking on (`chat_template_kwargs.enable_thinking` or `reasoning_effort`) renders the requested
    strength: `low`/`minimal` → low, `medium` → medium, `xhigh`/`max` → xhigh, otherwise high
    (Meta's recommendation for coding and agents). The `to=self` frame is the reasoning channel.
  - The answer-frame header that follows a reasoning frame is protocol framing and never answer
    text: the MLX text path removes it from the answer, streamed or not (`OnyxAnswerFilter`).
  - GGUF: the request's strength reaches llama.cpp's template as `chat_template_kwargs`
    (CLabGGUF passes them as JSON, as llama.cpp's server does); llama.cpp's Muse Glimmer handler
    parses the frames. With thinking off and no tools, CLabGGUF appends the same answer-frame header
    to the prompt and to the generation prompt the parser reads (`onyx_answer_prefill`; the
    control-token guard renders it the same way), so a short `max_tokens` is not spent on a hidden
    reasoning frame. Otherwise a response schema or grammar is applied after the answer-frame
    header: the grammar's root becomes ` to=user<|message|>` plus the answer, preceded by an
    optional reasoning frame (`onyx_answer_frame`), because a grammar from the first token forbids
    the recipient header.
- **Tool results** reach the template as is (next section): the template writes
  `<|start|>tool <name><|message|><tool_output name="<name>">…</tool_output><|eot|>`.
- **Sampling defaults.** Orvlet's per-family chat profile (`packages/shared/src/model-chat-profiles.ts`)
  gives Muse models Meta's recommended temperature 1.0 and top_p 0.95 when the caller sets none;
  top_k 64 comes from the checkpoint's `generation_config.json`.

### Tool results

The engine normally hands a tool result to the chat template wrapped in an association envelope
(`{"tool_call_id", "name", "arguments", "content", "is_error"}`), because templates such as Qwen3's do
not render the call's name or id. Templates that already render a result the way the model was
trained to read it get the content as is (`NativeChatInput.passesRawToolResults`):

- MLX: tool-call formats `gpt_oss` (Harmony addresses results by tool name), `atem` (Muse
  Glimmer's `tool <name>` frames) and `llama3` (Llama 3.1+ write the result as the `ipython` turn
  right after its single call).
- GGUF: an effective template containing `<atem:function_calls>` or `ipython`.

Wrapped in the envelope, Llama 3.1 8B and 3.2 3B described the quoted JSON object instead of
answering; with the content as is the engine's prompt is token-identical to the Hugging Face
rendering. Every other family keeps the envelope.

### Tool calls

- Llama 3.1+ templates ask for a custom tool call as bare JSON (`{"name": …, "parameters": …}`),
  with `<|python_tag|>` only for built-in tools. The control-token guard's dedicated-opener gate
  (`specs/orvlet-engine-deepinfer-rows-1691-1694.md`) therefore does not apply to `llama3`: with it,
  every bare-JSON call was silently dropped (an empty answer, no call) whenever the gate's counter
  was active, which is every sampled (temperature > 0) request without prompt-lookup speculation —
  the agent's default.
- Constrained tool-call generation on MLX still covers only `json`, `qwen3_5` and `xml_function`
  (`specs/orvlet-engine-structured-output.md`); `llama3` and `atem` calls are validated after
  generation. GGUF tool calls are grammar-constrained by llama.cpp for both families.

### Llama Guard

Meta's Llama Guard 3 template classifies the last message of a conversation as `safe` or
`unsafe` plus the violated categories (S1–S13).

- **Template repair.** The pinned swift-jinja binds a filter looser than `%` and cannot parse the
  template's `messages|length % 2`, and the template reads message content only as a list of
  `{type, text}` parts, so the string content the engine passes rendered an empty conversation (as
  Jinja2 does for strings). `ChatTemplateRepairs` repairs exactly this published template shape
  (all three Llama Guard markers and all three constructs present) in memory at tokenizer load:
  the modulo is parenthesized and string content becomes one text part. Nothing on disk changes, a
  custom template the user saved is never repaired, and the load logs `chat template repair:
  llama-guard-3`. The repaired template renders byte-for-byte what Transformers renders for the same
  conversation in parts form.
- **Rating a reply.** To rate an agent's reply the conversation ends with the assistant message.
  The OpenAI chat route accepts that only with `add_generation_prompt: true` (a completed turn, not a
  prefill; a final assistant message with pending tool calls is still refused). GGUF models refuse
  such a conversation (llama.cpp would continue the message instead).

### Catalog and Model library

- A GGUF repository's DFlash drafter files (`dflash-*.gguf`, which Meta's Muse Glimmer GGUF repository
  ships beside its models) are not offered as download variants, like projectors (`mmproj-*`).
- A GGUF checkpoint of a drafter or projector already on the Mac is listed as `unsupported` with the
  architecture named (`dflash`, `clip`), never as a chat model.

### Recall stays opt-in

The cross-request Recall store (`specs/orvlet-engine-tensorfold-rows-1702-1706.md`, row 1702) exists
only with `--recall` or `--recall-read-only`. An always-on store bound itself to the first served
model's tokenizer and then refused every request from a model with another tokenizer, and every
tool or structured-output request after a plain one on any vocabulary other than Qwen's, with HTTP
400 "Recall store tokenizer … does not match".
With Recall on, each tokenizer has its own partition and a partition that cannot be used only
turns Recall off for that request; no request is refused because of Recall.

## Qualification

`scripts/verify-meta-open-models-acceptance.py` (standard library only) starts an explicitly chosen
engine executable through the control channel, as the Qwen runner does, and runs per model:
catalog entry (name, capabilities, license, readiness), load (time, memory), template markers,
multi-turn recall, arithmetic, reasoning on/off (Onyx), tool call with valid schema arguments,
tool follow-up (the answer uses the result; for Llama 3.x, where the reference runtime's own answer
on the official template does not use it either, the engine must match that recorded answer),
structured output, vision (solid red and blue and a green/yellow split image, 448 px), greedy parity
of a 32-token raw completion against an independent runtime on the same weights
(`scripts/meta-open-models-reference.py`: mlx-lm / mlx-vlm for MLX, llama.cpp for GGUF; a
divergence passes only as the recorded 1-ULP bf16 near-tie the Qwen runner defines), speed
(prefill and decode tokens per second from the engine's timings, time to first streamed token,
peak memory), a needle recalled near the trained window, Llama Guard's four verdicts, and a real
agent task: the built `orvlet` CLI runs `exec` against the engine through a loopback proxy that adds
the engine token (never stored), and must have a write denied in build mode, performed in edit
mode, and a file read with its Read tool reported back. The receipt binds the executable's SHA-256,
the checkpoints (repository and revision) and every exchange, with the token redacted.

A passing run qualifies the named checkpoints on this Mac only. It does not qualify other sizes,
quantizations, Llama 4 Maverick, Muse Spark Open, GGUF vision, or model quality beyond the checks.
