# Orvlet Engine: Harmony prompts, end-of-turn tokens and tokenizer repairs

Part of the Orvlet Engine (`specs/orvlet-engine.md`). Decided 2026-10-06 from items 2, 6 and 7 of
`docs/research/bionic-deep-mlx.md`. Everything here is a clean-room implementation: the Harmony
rendering follows OpenAI's public Harmony response-format description and the Apache-2.0
`openai_harmony` format documentation; no code from Bionic or LM Studio was used or consulted.
Nothing here changes authentication, networking, downloads, the memory governor or GGUF loading.

## 1. Native Harmony rendering for gpt-oss (MLX)

### Selection

- An MLX model is a Harmony model when its loaded configuration declares the Harmony response
  protocol (`toolCallFormat == gpt_oss`, which the pinned `mlx-swift-lm` GPT-OSS model declares) or
  its `config.json` `model_type` is exactly `gpt_oss`.
- A Harmony model's chat prompt is rendered by Orvlet's Harmony renderer instead of the checkpoint's
  Jinja template. A **custom** chat template the user installed for that model
  (`specs/orvlet-engine.md`, chat templates) still wins and is rendered as before.
- GGUF gpt-oss models are unchanged: llama.cpp renders and parses them.

### Rendered conversation

The renderer writes these messages, in order, with the special tokens `<|start|>`, `<|channel|>`,
`<|constrain|>`, `<|message|>`, `<|end|>`, `<|call|>` and `<|return|>`:

1. **System.** `<|start|>system<|message|>` then the model identity line, `Knowledge cutoff: 2024-06`,
   `Current date: YYYY-MM-DD`, a blank line, `Reasoning: low|medium|high`, a blank line,
   `# Valid channels: analysis, commentary, final. Channel must be included for every message.`
   and, only when function tools are present, the line
   `Calls to these tools must go to the commentary channel: 'functions'.`, then `<|end|>`. The identity
   line is the encoding's documented default model identity; the date is the local calendar date of
   the request (one date per rendered prompt).
2. **Developer**, only when there are instructions or tools. `<|start|>developer<|message|>` then
   `# Instructions` and the API's system messages (joined by a blank line) and, when tools are
   present, `# Tools`, `## functions` and a `namespace functions { … } // namespace functions` block
   with one TypeScript-style `type name = (_: { … }) => any;` declaration per tool (a tool without
   parameters is `() => any`). Descriptions become `//` comments; optional properties get `?`;
   `enum` values become string-literal unions; `default` becomes a trailing `// default: …` comment;
   arrays are `T[]`; nested objects with properties are inline `{ … }` (without properties,
   `object`); anything else is `any`. Properties are written in name order, because the API decodes
   a schema into an unordered map, so the same tools always render the same tokens.
3. **History.**
   - user: `<|start|>user<|message|>…<|end|>`.
   - assistant answer: `<|start|>assistant<|channel|>final<|message|>…<|end|>`.
   - assistant with tool calls: its text, if any, as a `commentary` preamble, then one message per
     call, `<|start|>assistant<|channel|>commentary to=functions.NAME <|constrain|>json<|message|>ARGS<|call|>`.
   - tool result: `<|start|>functions.NAME to=assistant<|channel|>commentary<|message|>RESULT<|end|>`.
     Harmony addresses results by tool name, so the result text is the tool's content only (the
     call-id wrapper the Jinja path uses is not written).
   - Earlier reasoning is never written: Orvlet does not store prior `analysis` content, and the
     format drops it from completed turns.
4. **Generation prompt.** `<|start|>assistant`.

Special tokens are mapped to ids with the tokenizer's own vocabulary; text between them is encoded
without added special tokens. A tokenizer that lacks one of the Harmony special tokens refuses the
request (`unavailable_capability`) instead of rendering a broken prompt.

### Reasoning effort

`reasoning_effort` (`/v1/chat/completions`) maps to the Harmony effort line: `low`, `medium`,
`high` as sent; `minimal` → `low`. With no effort sent, an explicitly-off thinking flag
(`enable_thinking: false` or `reasoning_effort: none`) renders `low`; otherwise the request renders
the family default `medium` — the value the published template and every reference runtime
(mlx-lm, llama.cpp, LM Studio, Ollama) render for a plain request, which keeps the engine's greedy
output token-identical to them. `chat_template_kwargs.enable_thinking: true` without an effort is
`medium`. A Harmony model always writes an `analysis` message; with thinking explicitly off that
reasoning is kept minimal, never shown as the answer. Thinking on a Harmony model is accepted even
though it has no `<think>` reasoning protocol. The engine's capability report lists a `harmony`
reasoning parser for `gpt_oss`.

### Output channels

Generated tokens of a Harmony model are parsed by Orvlet's token-level Harmony output parser:

- `analysis` → `reasoning_content` (only when thinking was asked for).
- `final`, and `commentary` without a recipient (a preamble) → the answer.
- `commentary` addressed `to=functions.NAME` → a tool call whose arguments are the JSON object
  payload. A recipient outside `functions.`, an undeclared tool name or arguments that are not a
  JSON object are a rejected tool call; the existing "malformed tool call" error applies and nothing
  is dispatched.
- Header text and special tokens never reach the answer.

The stop tokens come from the encoding: `<|return|>` and `<|call|>` end generation. `<|end|>` only
ends one message, so it is **never** an end-of-sequence token for a Harmony model.

Limits on the Harmony path:

- Structured output (`response_format`) on an MLX Harmony model is refused
  (`unavailable_capability`), because a JSON token mask from the first token would forbid the
  message header. `logit_bias`, `banned_strings` and `token_healing` chats are refused the same way,
  because their loop returns raw text that would carry the message frames.
- Prompt-lookup speculation, a paired draft model and MTP are not used for a Harmony model: its
  requests take the main token loop, which is the only one with the channel parser.
- The reasoning control route (`reasoning_end`) is not armed for a Harmony request; the effort is
  the control.
- Raw completions (`/v1/completions`) are unchanged: the prompt is sent as written and the output is
  not parsed by channel.

## 2. End-of-turn tokens per family

`ArchitectureModelPatches` keeps the pinned table (`specs/orvlet-engine-architecture-model-patches.md`)
and adds a per-`model_type` table of end-of-turn candidates:

| `model_type` | Candidates |
| --- | --- |
| `llama` | `<|eot_id|>`, `<|eom_id|>` |
| `gpt_oss` | `<|return|>`, `<|call|>` |
| `gemma2`, `gemma3_text` | `<end_of_turn>` |
| `qwen2_moe`, `qwen3_next`, `lfm2`, `lfm2_moe`, `smollm3` | `<|im_end|>` |
| `phimoe` | `<|end|>` |
| `glm4`, `glm4_moe` | `<|user|>`, `<|observation|>` |
| `cohere`, `cohere2` | `<|END_OF_TURN_TOKEN|>` |
| `exaone4` | `[|endofturn|]` |

A candidate is kept only when the checkpoint's tokenizer declares it as an added token (an added
token always encodes to exactly one id). Evidence is read from `tokenizer_config.json`
`added_tokens_decoder`, or `tokenizer.json` `added_tokens` when that is absent. Without readable
evidence no candidate is added. Candidates are unioned into `extraEOSTokens` and `stopStrings`;
checkpoint values are never removed or replaced.

## 3. Tokenizer repairs for known broken conversions

Repairs run at tokenizer load, apply only to an exact `model_type` plus an exact tokenizer shape,
never edit files on disk, and log one line naming the repair (no prompt content).

- **Mistral Tekken pre-tokenizer.** `model_type` `mistral`, `mistral3` or `pixtral`, a byte-level BPE
  `tokenizer.json` (ByteLevel decoder, BPE model) with 131,072 tokens including added tokens, and a
  `Split` pre-tokenizer whose regex is not the Tekken pattern (or, without any `Split`, a `ByteLevel`
  pre-tokenizer that applies GPT-2's split regex). The pre-tokenizer is replaced in
  memory by `Split(Tekken pattern, isolated)` followed by `ByteLevel(add_prefix_space: false,
  trim_offsets: true, use_regex: false)`. SentencePiece Mistral tokenizers (v1 to v3) never match.
- **Mixed byte-level and SentencePiece markers (Ernie 4.5).** When a `tokenizer.json`'s decoder or
  pre-tokenizer carries both a `ByteLevel` marker and SentencePiece markers (`▁`, `Metaspace`,
  `ByteFallback`), the structured-output vocabulary decides its byte form by vocabulary evidence:
  SentencePiece when `▁`-prefixed pieces outnumber `Ġ`-prefixed pieces, byte-level otherwise. Without
  a conflict the existing classification is unchanged.
- **GPT-NeoX byte-level BPE (OLMoE, OLMo).** The pinned tokenizer library knows no
  `GPTNeoXTokenizer` class and refuses it, so such a checkpoint could not be served
  (`unsupportedTokenizer("GPTNeoXTokenizer")`). When `tokenizer_class` is `GPTNeoXTokenizer` (or its
  `Fast` form) with no `auto_map`, and `tokenizer.json` is a plain byte-level BPE (`BPE` model without
  byte fallback, continuing-subword prefix or end-of-word suffix, `ByteLevel` pre-tokenizer and
  decoder), the loader selects the library's registered byte-level BPE implementation (the class
  GPT-2 uses) in memory. Normalizer, post-processor, added tokens and the chat template stay the
  checkpoint's own; any other shape is still refused (row 1591 found this serving OLMoE).
- **Gemma 3n layouts.** The pinned loader already accepts both the nested (`text_config`) and the
  flat configuration and both weight prefixes. Orvlet keeps a regression test for the two
  configuration layouts and adds `gemma3n`'s `<end_of_turn>` (pinned table).

## Verification

Golden tests (no model needed) cover: the exact rendered Harmony text and special-token id sequence
(o200k_harmony ids from the public format: `<|start|>` 200006, `<|end|>` 200007, `<|message|>`
200008, `<|channel|>` 200005, `<|constrain|>` 200003, `<|return|>` 200002, `<|call|>` 200012) for
plain chat, tools, tool history and each effort; the output parser on golden token streams;
end-of-turn selection and single-token filtering; the Tekken repair (including a tokenizer built by
the pinned tokenizer library, where the repair changes `123` from a merged `12`,`3` to `1`,`2`,`3`)
and the mixed-marker decision; and both Gemma 3n configuration layouts.

Real-tokenizer tests use tokenizers already in the local Hugging Face cache and are enabled by
environment variables: `ORVLET_ENGINE_TEST_LLAMA3_TOKENIZER_FOLDER` (a Llama 3 instruct folder:
`<|eot_id|>` and `<|eom_id|>` are single tokens and reach the production load configuration) and
`ORVLET_ENGINE_TEST_MISTRAL_SP_TOKENIZER_FOLDER` (a SentencePiece Mistral folder: no repair applies
and the repair-aware load encodes exactly like the plain load).

**Owner step (not run):** no gpt-oss MLX checkpoint is on this machine. A real-model check needs
an already-downloaded `gpt-oss-20b` MLX folder: load it, send one plain chat and one tool request
at each effort, and confirm reasoning, answer and tool calls are separated and generation stops at
`<|return|>`/`<|call|>`. Likewise a real affected Mistral Tekken conversion and an Ernie 4.5
checkpoint are needed to observe the repairs on real files.
