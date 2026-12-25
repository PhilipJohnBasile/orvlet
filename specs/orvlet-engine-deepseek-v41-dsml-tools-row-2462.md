# DeepSeek-V4.1 tool schema rendering and DSML parallel tool calls (row 2462)

`DeepSeekV41Encoding.swift` is a text-only Swift port of the model's published `encoding/encoding.py` (MIT, DeepSeek): the prompt
format for `deepseek_v41` (`DeepseekV41ForCausalLM`), which has no Jinja chat template.

## Behavior
- Tool schemas render in the `## Tools` system block with the spaced DSML grammar (`<FULLWIDTH-BAR DSML FULLWIDTH-BAR calls>` holding several
  `<FULLWIDTH-BAR DSML FULLWIDTH-BAR invoke name="…">` blocks, `<FULLWIDTH-BAR DSML FULLWIDTH-BAR parameter name="…" string="true|false">`). The unspaced V4 tags are never written
  and are rejected when parsed.
- Assistant tool calls (several per turn) render as one `calls` block; string arguments are written as is with `string="true"`,
  everything else as JSON with `string="false"`; `namespace::name` is kept.
- Tool results become `<tool_result>` blocks inside the user turn and follow the order of the assistant's calls.
- Thinking modes, numeric reasoning effort (low 50, high 75, max 100, or 1-100; only rendered in thinking mode at index 0),
  `latest_reminder`, task tokens, mid-conversation system messages and `drop_thinking` follow the reference.
- `parseCompletion` turns a completion into reasoning, text and ordered tool calls (arguments as a JSON object text in the
  model's parameter order); malformed tags, duplicate parameters, trailing text and stray special tokens are refused.
- Image blocks are refused (vision is not part of this port).

## Verification
`DeepSeekV41EncodingRow2462Tests`: golden cases 1-4 byte for byte (cases 1-2 from the upstream repository, 3-4 English re-authorings encoded by the upstream script; the upstream Chinese and vision cases are not kept) and an inline image refusal, parse and
re-encode round trip, parallel calls with a namespace, malformed completions, reasoning-effort rules, tool-result ordering.
Not verified: wiring into the engine's chat path and a real generation on the 95 GB checkpoint.

## Engine chat path and streaming DSML tool parser

### Activation and ownership
- **One owner (`DeepSeekV41Chat`)** decides when a checkpoint uses the DeepSeek-V4/V4.1/V4-Flash DSML protocol:
  - Prompt rendering (`applies`): active for `model_type: deepseek_v41` whenever no isolated custom template is installed, and for `model_type: deepseek_v4` when the checkpoint ships no installed chat template (`chat_template.jinja`, `chat_template.json`, or `tokenizer_config.json` `chat_template`) and no isolated custom template is installed. A `deepseek_v4` checkpoint that ships its own Jinja template keeps using that template for prompt rendering.
  - Streaming tool-call parsing (`usesDSMLToolParser`): active whenever `applies` holds, or when the effective template teaches spaced DSML calls (`FULLWIDTH-BAR DSML FULLWIDTH-BAR` with `calls` and `invoke`).
- **`NativeModelLoadConfiguration`**:
  - Sets `deepseekV41` (parallel to `harmony`) and marks `supportsTools = true` for non-reasoning-only, non-document-recognizer DSML checkpoints even when no Jinja template file exists. Installing a custom template delegates `supportsTools` to that template.
  - Defaults `reasoningConfig` to `.thinkTagsWithEnableThinking` (`<think>` / `</think>`, switchable via `enable_thinking`) when the checkpoint declares no other reasoning protocol.
- **`ArchitectureModelPatches`**: registers end-of-turn candidates (`<FULLWIDTH-BAR end_of_sentence FULLWIDTH-BAR>`, `<|EOT|>`) for `deepseek_v4` and `deepseek_v41`, merged only when the checkpoint's tokenizer declares them as single added tokens.
- **`EngineParsers` and `ToolCallConstraint`**: advertises and reports tool-call parser id `deepseek_dsml` for loaded DSML checkpoints so `/orvlet/parsers` reports the real parser and `ToolCallConstraint` never installs an incompatible `<tool_call>` JSON grammar mask.

### Production prompt rendering and tool-history round-trip
- `NativeChatInput.thinkingContext`: forwards `enable_thinking` (`true` / `false`) and any requested `reasoning_effort` in `additionalContext` for DSML checkpoints. Standard API efforts map cleanly (`none` -> disabled/omitted, `minimal` -> `low`, `low` -> `low`, `medium` -> `high`, `high` -> `high`, `xhigh`/`max` -> `max`, integers `1...100` preserved; unknown values fail with `invalid_input` / HTTP 400).
- `NativeChatInput.userInput`: for DSML checkpoints, builds raw message dictionaries (`UserInput(messages: ...)`) so multi-turn history preserves:
  - Assistant `reasoning_content` (rendered inside `<think>...</think>` before any summary text and `<FULLWIDTH-BAR DSML FULLWIDTH-BAR calls>` block).
  - Assistant `tool_calls` with `id`, `type: "function"`, `function.name`, and raw JSON string `function.arguments` (rendered as `<FULLWIDTH-BAR DSML FULLWIDTH-BAR invoke>` / `<FULLWIDTH-BAR DSML FULLWIDTH-BAR parameter>` blocks in parameter order).
  - Raw validated tool results with `tool_call_id` (folded into the user turn as `<tool_result>...</tool_result>` blocks ordered by assistant call order, never wrapped in the generic JSON envelope).
- `NativeMLXTokenizer.applyChatTemplate` invokes `DeepSeekV41Chat.render`, which injects OpenAI-format `tools` onto the first `system` message (inserting an empty leading `system` message if absent), handles `NSNull` and `NSNumber` JSON types accurately, refuses any message or tool string containing tokenizer control-token spellings (`addedSpellings`) with `invalid_input` (HTTP 400), and tokenizes with `addSpecialTokens: false`.

### Streaming incremental parallel DSML tool-call state machine
- **One parser (`DeepSeekV41DSMLStreamParser`)** and **one stream adapter (`DeepSeekV41DSMLStreamTask`)**, hooked into `NativeGuardedToolStreamTask.make` so `NativeAPIGeneration`, `NativeSpeculativeGeneration`, `NativeMTPGeneration`, and `NativeDFlashGeneration` share one path without patching `mlx-swift-lm`.
- **Thinking boundary**: when `startsInsideThinking` is true (prompt ended with `<think>`) or `trackThinkingTags` opens `<think>` at turn start, all text up to and including `</think>` streams through unchanged as `.text` for `ReasoningTextSplitter` so mentions of DSML markers inside reasoning never trigger tool parsing.
- **Zero DSML leakage and arbitrary chunk splits**: after reasoning ends (or immediately in non-thinking mode), the parser scans incrementally across arbitrary chunk, character, and multi-byte UTF-8 boundaries (including 1-byte/1-scalar splits across U+FF5C `FULLWIDTH-BAR` in `FULLWIDTH-BAR DSML FULLWIDTH-BAR`). Up to two preceding newlines (`\n\n`) and any partial prefix of `<FULLWIDTH-BAR DSML FULLWIDTH-BAR calls>` are withheld until resolved:
  - If `<FULLWIDTH-BAR DSML FULLWIDTH-BAR calls>` completes, the separating newlines are discarded and the parser enters the calls block without leaking a single DSML byte into assistant text.
  - If ordinary text follows instead, the held prefix flushes immediately as assistant text.
  - Inside the calls block, each completed `<FULLWIDTH-BAR DSML FULLWIDTH-BAR invoke name="...">...</FULLWIDTH-BAR DSML FULLWIDTH-BAR invoke>` parses incrementally and emits a separate `.toolCall` event in emission order with a guaranteed-unique call ID (`call_<uuid>`), preserved namespace/name, and validated JSON object arguments (`string="true"` JSON-quoted verbatim; `string="false"` strictly validated as RFC 8259 JSON). Zero-argument invokes emit `{}`.
- **Failure and EOF semantics**:
  - Unspaced V4 tags (`<FULLWIDTH-BAR DSML FULLWIDTH-BAR tool_calls>`, `<FULLWIDTH-BAR DSML FULLWIDTH-BAR invoke>`, `<FULLWIDTH-BAR DSML FULLWIDTH-BAR parameter>`), duplicate parameter names, invalid `string="false"` JSON, undeclared tools (when a tool list was supplied), empty calls blocks, unexpected non-whitespace trailing content after `</FULLWIDTH-BAR DSML FULLWIDTH-BAR calls>`, or calls blocks exceeding 1 MiB emit `.rejectedToolCall` and fail the turn atomically (`provider_failure`, no partial calls dispatched).
  - At EOF (`finish()`): ordinary trailing text such as a bare `<` or `\n\n` flushes cleanly as assistant text; a truncated DSML marker prefix (`<FULLWIDTH-BAR...`) or an unclosed `<FULLWIDTH-BAR DSML FULLWIDTH-BAR calls>` block emits `.rejectedToolCall(reason: .incompleteOutput)` and never leaks raw DSML markup into assistant text.
- **Downstream streaming**: `NativeAPIGeneration` disables the unrelated legacy `<tool_call>` dedicated opener counter on DSML routes so parallel DSML tool calls are never dropped; `EngineModelHost.stream`, `LocalModelServer` (OpenAI `/v1/chat/completions`, Anthropic `/v1/messages`), and `ResponsesAPI` (`/v1/responses`) deliver each parsed call as a separate validated tool-call event.

### Vision refusal boundary
- Neither `deepseek_v4` nor `deepseek_v41` is registered as a vision family (`NativeModelFamilies.vision` excludes both), so non-vision DeepSeek-V4/V4.1/V4-Flash checkpoints always load through `.language` with `supportsVision == false` and `acceptsImages == false`, even if a checkpoint folder carries `vision_config` or `processor_config.json`.
- Image inputs sent to a non-vision DeepSeek-V4/V4.1/V4-Flash checkpoint are refused honestly at every boundary with a 400 error (never silently dropped):
  - `EngineVisionLoader.checkImages` (`unavailable_capability` -> HTTP 400 on `/v1/chat/completions`, `/v1/messages`, `/v1/responses`, and `/apply-template`).
  - `NativeChatInput.userInput` (`unavailable_capability` -> HTTP 400 when a DSML request carries user or tool-result images).
  - `DeepSeekV41Chat.render` / `DeepSeekV41Encoding.normalized` (`invalid_input` -> HTTP 400 when raw message dictionaries contain `image`/`image_url` blocks or the image placeholder token).

### Verification
- CPU Swift tests (`DeepSeekV41EncodingRow2462Tests`, `DeepSeekV41ChatRow2462Tests`, `DeepSeekV41DSMLStreamingRow2462Tests`): golden cases 1-4 byte-exact, prompt rendering and tool-history round-trip through `NativeChatInput` + `NativeMLXTokenizer`, 1-char and multi-byte UTF-8 token-split streaming across `FULLWIDTH-BAR DSML FULLWIDTH-BAR`, parallel 2+ and 3+ calls in one turn, mixed reasoning + text + parallel DSML calls (including DSML mentions inside `<think>`), partial/truncated/malformed/unspaced/undeclared/duplicate-parameter refusals at stream flush/EOF, `NativeGuardedToolStreamTask` token-stream integration, HTTP SSE/Responses tool-call delivery, and HTTP 400 vision refusal on non-vision DeepSeek-V4-Flash checkpoints.
- Not run: real weight generation on the 95 GB / 510 GB checkpoints (GPU reserved by another lane; checkpoint tokenizer absent locally).
