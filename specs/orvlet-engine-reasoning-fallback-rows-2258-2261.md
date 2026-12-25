# Orvlet Engine: reasoning fallbacks (rows 2261, 2258)

## Row 2261: reasoning returned as content when the answer is empty

### Product rule

On `/v1/chat/completions`, a reply with thinking on that ends inside or right after its reasoning with an empty
answer (nothing but whitespace) and no tool call carries the reasoning text as `content`, so a client that reads only
`content` shows something. `reasoning_content` still carries the same text. The fallback is on by default and off with
`chat_template_kwargs.force_nonempty_content: false`, which restores the reasoning-only reply of row 2214.

- It applies to the streamed and the non-streamed reply: the stream sends the reasoning as one `content` delta before
  the finish frame.
- It does not apply to a turn typed `tool_call_in_reasoning` (the reasoning holds raw call text a client must not read
  as an answer), to a reply with tool calls, or to a reply with a real answer.
- `/v1/messages` keeps its thinking-block-only reply (row 2214): `chat_template_kwargs` is an OpenAI chat field.
- The completion receipt and the usage counts are unchanged: only the wire `content` differs.

### Length stop inside the thinking block (row 2459, coordinator decision 2026-11-09)

The fallback never applies when `finish_reason` is `length`: a reply cut while still thinking is unfinished reasoning,
so `content` is empty (only text after the thinking block would be kept) and `reasoning_content` carries the thinking,
on every route and for every reasoning model. It still applies to a finished reply whose answer is empty
(`stop`). This supersedes the acceptance scenario below for the `length` case.

### State ownership

`LocalInferenceRequest.forceNonemptyContent` (parsed from the request) and `LocalInferenceRequest.answerText(_:)`
(EngineReasoningControl.swift) decide; the chat route writes `content` from it in both modes.

### Acceptance scenario

Thinking on, `max_tokens` small, so the reply stops inside the reasoning: `content` equals `reasoning_content`, streamed
`content` deltas concatenate to it, and with `force_nonempty_content: false` content is empty.

### Executed (row 2261)

- `swift test --skip-build --filter ReasoningFallbackRow2261Tests`: 6 pass (non-stream and stream fallback, whitespace-only
  answer, opt-out and explicit true, a real answer / a tool call / `tool_call_in_reasoning` untouched, `/v1/messages`
  unchanged, flag validation).
- Real weights, Qwen3-0.6B-4bit (`ORVLET_ENGINE_TEST_QWEN3_0_6B_FOLDER`), thinking on, `max_tokens` 24: finish `length`, 82
  reasoning characters, `content` equals `reasoning_content` non-streamed, the streamed `content` deltas rebuild the same
  text, and with `force_nonempty_content: false` content is empty.
- CacheAndReasoningTests (17), EnginePowerTests (15), NativeFlintChatRow2038Tests (7), TensorFoldRows1702To1705Tests (8) pass.

### Changed assertion (intentional)

`FlintServerProtocolRealModelTests/truncatedReasoningIsReasoningOnly…` (row 2214) asserted an empty chat `content` for a truncated
turn; that is now the opt-out behavior, so its two chat requests send `chat_template_kwargs.force_nonempty_content: false`.
Its `/v1/messages` assertions are unchanged. Run on real Flint, its first chat assertion passes; the cross-mode equality
assertions fail because repeated identical requests on Flint resume the cached state (`11 reused`) and continue the reasoning
(1., 2., 3. in successive requests). The same drift appears with the pre-change request bodies, so it is not caused by this row;
it is not triaged here.

### Not run (row 2261)

The "right after reasoning" ending on a real model (a closed `</think>` then an empty answer) is covered by the scripted
responder only; the real run ends inside the reasoning.

## Row 2258: a tool call written inside an unterminated think block is recovered

### Product rule

On the MLX chat path, when thinking is on, a turn ends normally (`stop`, not a length cut) while its reasoning block is
still open, the answer is empty, no call was parsed, and the reasoning holds complete `<tool_call>…</tool_call>` blocks,
each block is parsed with the model's own tool-call format (`json`, `qwen35` or `xmlFunction`) against the request's
declared tools and returned as a tool call, and the turn's finish reason is `tool_calls`.

- Every block must parse as exactly one call to a declared tool; one bad block, an undeclared name, an unfinished block,
  more than 64 calls or a format that does not frame calls with `<tool_call>` tags recovers nothing, and the row 2217 typed
  finish `tool_call_in_reasoning` stands.
- Each recovered call needs its own sampled dedicated opener token (row 1694): a block spelled with ordinary tokens stays
  reasoning.
- `reasoning_content` keeps the text as the model wrote it, call included: it was already streamed, and the streamed
  reasoning must equal the receipt. The call is additionally returned as a call.
- A closed reasoning block with a call inside keeps the row 2217 typed finish; a turn cut by `max_tokens` is not recovered.
- Qwen 3.5 style models (`qwen35`) already had their inside-reasoning calls parsed by the stream parser; this row adds the
  `json` and `xmlFunction` families, and the constrained-call grammar, which masks the opener while reasoning is open, still
  prevents the shape on armed families. GGUF replies are not covered (their reasoning is split by llama.cpp's parser).

### State ownership

`NativeReasoningToolCallRecovery` (parsing) is called from the MLX turn in NativeAPIGeneration.swift once, after the reasoning splitter has
finished. Test instrumentation: `LocalInferenceRequest.forcedReply` and `NativeForcedReplyProcessor` force a real checkpoint
to write a given reply then its turn end; no wire parser assigns it.

### Acceptance scenario

A real Qwen3-0.6B-4bit forced to write `<think>`, text and a complete `get_weather` call, then end its turn, answers
`finish_reason: tool_calls` with one `get_weather {"city":"Paris"}` call; before the change the same turn ended
`tool_call_in_reasoning` with the call in the reasoning. An undeclared tool or an unfinished call keeps the old outcome.

### Executed (row 2258)

- `ReasoningToolCallRecoveryRow2258Tests` (2): json, qwen35 and xmlFunction blocks parse; unfinished, undeclared, malformed,
  mixed good/bad, non-tag formats, no tools and over 64 calls recover nothing.
- Real weights, `StreamingRealModelRows2213_2258_2261Tests`: Qwen3-0.6B-4bit (json format, grammar off via
  `ToolCallConstraint.disabledForComparison`): complete call in an unclosed think -> `tool_calls`, `get_weather`,
  `{"city":"Paris"}`; streamed events and receipt agree; undeclared tool -> `tool_call_in_reasoning`; unfinished call -> `stop`
  with no call. Baseline measured before the change with the same forced reply: `tool_call_in_reasoning`, call left in the
  reasoning. Qwen3.5-0.8B (`qwen35`, XML) returns the call as well, and did so before this change too.
- Regression: ToolCallConstraintTests (11), ToolCallConstraintStringMaskTests, ToolCallConstraintCostTests, TemplateToolSupportTests,
  ControlTokenGuardRow1694Tests (16), ControlTokenOutputMarkersRow1694Tests (5), ApiMcpToolsTests (6) pass.

### Not run (row 2258)

- Qwen3.6 weights (none on disk); Qwen3.5-0.8B is the same `qwen3_5` family and parser.
- A GGUF checkpoint: not wired (no llama.cpp server binary in the installed engine).
- A model that writes the shape unprompted: the real runs force it. A 2026-10-30 attempt with the real Qwen3-0.6B-4bit,
  thinking on and an armed `get_weather` grammar returned three normal `tool_calls` turns with the call outside the
  reasoning; the armed grammar keeps the opener masked while reasoning is open, so this model cannot reach the recovery
  path unprompted (`docs/parity-workstreams/receipts/w21-20261030/2258/`).

## Row 2461: prompt-owned reasoning stays reasoning at a length stop

For a family whose chat template opens the reasoning span in the generation prompt (`model_type` `flint`, `lfm2`,
`lfm2_moe`; `EngineCheckpointDefaults.promptOwnedReasoningFamilies`, read from the checkpoint's `config.json`), a turn
cut at its length limit while the span is still open keeps that text in `reasoning_content` only: the row 2261 fallback
does not copy it into `content`, and a half-written `<tool_call>` envelope inside it (even one split across stream events)
is not a tool call. A normal `stop` and every other family keep the row 2261 behavior. `LocalModelResponding.keepsUnfinishedReasoning(model:)`
carries the family to the wire code; `LocalInferenceRequest.answerText(_:promptOwnsReasoning:)` decides. Tests:
`PromptOwnedReasoningRow2461Tests` (streamed with a split envelope, non-streamed, other families, `stop`).
