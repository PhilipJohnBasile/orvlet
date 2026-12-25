# Loop monitor

## Goal

A model sometimes falls into a loop: it keeps emitting the same fragment. The loop monitor watches
the task's main agent while it streams and, when the text repeats itself together with either low
chosen-token confidence or low normalized distribution entropy, either flags the step with a visible
notice or stops the step and asks once more. It is off by default. Confidence uses token probabilities
the provider already returns (`specs/confidence-aware-handoff.md`, "The confidence signal"); entropy
is used only when the provider supplies it. Neither signal is estimated or invented.

## Setting

The user stream rules file (`<storage root>/stream-rules.json`, `specs/stream-rules.md`) carries an
optional field:

```ts
loopMonitor?: {
  enabled: boolean;              // default false
  action: "flag" | "stop";       // default "flag"
  threshold: number;             // 0.05–0.99, default 0.5
}
```

- It is edited in Settings → **Agent behavior** → **Stream rules** → **Loop monitor** (a switch,
  the action and the threshold). Only the user file counts; a `loopMonitor` in a project file is
  ignored. An invalid value is reported like an invalid rule and the monitor stays off.
- Like stream rules, it is read when the task's runtime starts; a running task keeps what it
  started with, and saving rebuilds prewarmed new-task drafts.

## Signal

- While the monitor is on, the task's own main session asks for token log-probabilities on its agent
  steps (`requestTokenConfidence`, the same path as confidence routing): OpenAI Chat Completions
  providers get `logprobs: true`, including the Orvlet Engine and llama.cpp servers. A provider that
  rejects the field gets the request again without it and is not asked again.
- The runtime model factory may be created before startup finishes applying the owning session's
  configuration. Token-confidence eligibility is read from that runtime's current configuration on
  each model invocation, including bound models and streams, rather than captured when the factory
  wraps the model. The task's confidence routing and enabled loop monitor are combined with OR;
  turning both off explicitly clears the owning session's request flag. Subagent, workflow and nested
  workflow children remain excluded, and an inherited parent wrapper preserves the executing
  child's invocation scope. This does not reread the saved stream-rules file during a running task
  or change its startup snapshot, monitor watch, stop/discard/retry, privacy or approval policies.
- The adapter reads `choices[0].logprobs.content[]` (`logprob`, `token`, and optional normalized
  `entropy`) from each streamed raw chunk and hands the values and the tokens' text to the step's
  watch through the request's runtime-only `onTokenLogprobs` callback. This monitor path does not
  persist, log or forward per-token values; only bounded rolling summaries go to assistant transcript
  rows. The separate user-enabled local model-I/O capture continues to follow its existing policy for
  raw provider responses.
- The watch keeps at most the last 64 valid log-probability values and their aligned optional entropy
  values. **Rolling confidence** is the geometric mean token probability, `exp(mean logprob)`, and
  counts after at least 8 scored tokens. **Rolling entropy** is the arithmetic mean of available
  normalized per-token entropy values in that same window and counts only after at least 8 entropy
  values were scored. Engines normalize entropy over the full vocabulary into `[0, 1]`; other
  providers may omit it.
- Repetition is judged with the shared `StreamQualityGuard` at the `strict` sensitivity (a repeated
  block, word, word shingles or collapsed vocabulary in the last 512 characters) on the tokens' text
  as the server produced it (the answer content, not reasoning or tool arguments), which the watch
  sees before any local hold-back. When the server sends log-probabilities without token text, the
  assistant's visible streamed text is used instead.

## Detection and actions

A loop is detected when repetition is found and either the rolling confidence is below the user's
configured `threshold` or rolling normalized entropy is below the fixed `0.20` cutoff. The entropy
branch requires at least 8 entropy-scored tokens; it does not change the meaning of the existing
confidence threshold. Both branches require repeated visible text. Entropy is unavailable on
providers that do not return it, so those providers keep the confidence-only behavior. Detection is
judged after each text delta and each batch of log-probabilities, at most once per model step, and
only for the task's main agent (`main_turn`), never for subagents, workflow actors or auxiliary
requests. For model families whose adapter already ends a repeating stream on its own (the
open-weight families' stream quality guard), the monitor has judged the tokens received until that
point, so a loop it detected is still reported (and, with `stop`, the finished looping step is
discarded the same way). Without any log-probabilities for the step (the provider returned none),
the monitor does nothing: there is no text-only fallback. An entropy-based trigger can still run
when valid entropy and repetition are present even if the selected-token confidence is above the
user's confidence threshold.

- **flag**: the stream continues unchanged. A notice row (review-loop result, kind `loop`, outcome
  `concern`) says: "Possible loop in <model>: the text repeats and token confidence is 0.31 (below
  0.50) over the last 64 tokens."
- An entropy-triggered notice identifies normalized entropy and its fixed cutoff, for example:
  "Possible loop in <model>: the text repeats and normalized token entropy is 0.12 (below 0.20)
  over the last 16 entropy-scored tokens."
- **stop**: the model request is aborted, the step's partial output is discarded like a stream rule
  match (the assistant message is closed as discarded, its tool calls do not run, its usage is
  recorded), the notice says "Stopped a loop in <model>: … Asking again once.", and the step is
  repeated with this reminder for the rest of the turn: "Loop monitor: your previous output was
  stopped because it kept repeating itself. Continue without repeating earlier text." At most one
  stop per turn; a later loop in the same turn is only flagged.
- A tool call the discarded step had only *proposed* while streaming (its arguments were still
  streaming and it was never admitted: not scheduled, not awaiting approval, not running) is
  discarded with the step, including the provisional tool row the live transcript already opened
  for it. The stop notice carries the discarded assistant message's id
  (`discardedAssistantMessageId` on the loop `ReviewLoopResult`); the conversation projection,
  which owns the rows, removes that step's provisional rows when it applies the notice instead of
  leaving them to be closed as tool errors at turn end. Removal uses the existing tail-truncation
  delta only when every row from the discarded step's first provisional row onward belongs to that
  step; if a kept row is interleaved after them, the provisional tool rows are instead closed as
  cancelled, like a stream-rule discard. A tool call that was already admitted before the stop
  (running or awaiting approval, only possible for read-only calls executed during streaming) is
  not retracted: it keeps its executor lifecycle, is cancelled by the same abandon path as a
  stream-rule discard, and its result is never sent to the model or kept in the retry's history.

The monitor never changes permissions, tools, the model or sampling settings.

## Streaming `reasoning_delta` loop guard (Wave 4A-2)

The main loop monitor above watches visible answer text and requires token log-probabilities. Remote
reasoning providers (such as Anthropic, OpenAI-compatible gateways, and GLM-5.4) and local servers
often stream reasoning without per-token log-probabilities and can enter long repetitive thinking
spirals that burn latency, cost, and the output token budget before producing an answer.

- **Single owner and delivery boundary:** `apps/orvlet-cli/packages/adapters/src/model/reasoning-stream-loop-guard.ts`
  owns the pure, zero-dependency streaming reasoning-loop detector (`ReasoningStreamLoopGuard`), and
  `apps/orvlet-cli/packages/adapters/src/model/stream-consume.ts` runs it on every streamed
  `reasoning_delta` chunk for all providers (remote and local) alongside the existing answer-text
  `StreamQualityGuard` and `loopMonitor`, skipping only compaction streams with
  `preserveProviderStreamBoundaries === true`. Answer-text loop monitoring is unchanged.
- **Aligned dual-detector thresholds:** thresholds align with
  `packages/shared/src/engine-reasoning-budget-loop-guard.ts` (row 1703) and
  `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/ReasoningEarlyCloseRows3083To3084.swift`
  (row 3084), operating on an incremental unit stream (case-folded words, single-character CJK
  ideographs, and non-whitespace punctuation carried cleanly across arbitrary chunk splits) with no
  log-probability requirement:
  1. **Verbatim short cycles and long-span n-gram repeats:** detects short word-bearing cycles
     (period `1..8`, repeating at least `4` times and covering at least `32` units, skipping pure
     punctuation dividers) and chained 32-unit verbatim repeats (period `>= 9`, repeat length
     `>= max(period, 1024)` units) inside a bounded 30,000-unit rolling history.
  2. **Fuzzy word-window repetition:** evaluated every `512` committed units for O(1) amortized CPU
     cost. Tracks 12-unit passage counts across the last `30,000` units and fires once at least
     `25%` of the trailing `2,000`-unit window is covered by 12-unit passages occurring at least `3`
     times in that history.
- **Clean abort-with-landing signal:** when a severe reasoning loop is detected, `consumeStreamAttempt`
  logs a structured `model.stream.reasoning_loop_detected` warning (signal kind, unit count, and
  period or coverage), closes any open reasoning block with `reasoning_end`, aborts the underlying
  provider stream (`streamReachedNaturalEnd = true`, `stoppedBeforeProviderEnd = true`), and emits a
  synthetic terminal `finish` event (`finishReason: "length"`,
  `providerMetadata.rawFinishReason: "reasoning_loop_guard"`, and structured `reasoningLoopGuard`
  diagnostics) so Core transitions into the marathon-thinking graceful-landing continuation path
  (`specs/session-continuation-commands.md`) instead of hanging or exhausting 100K+ reasoning tokens.

## Close-only `<think>` template mode (`think-tag-reasoning.ts`)

Local endpoints without a server-side reasoning parser can use chat templates that already opened
`<think>` in the prompt (close-only output). For unknown templates, `thinkTagReasoningMiddleware`
keeps its conservative bounded holdback (`256` chars, `1.5 s` idle, `1.5 s` total hold) so ordinary
non-thinking models add zero latency. When `assumeInitialReasoning: true` is configured for a known
close-only template (and the provider has not emitted native `reasoning-*` parts):

- The first text part starts directly in reasoning mode and routes chunks immediately to
  `reasoning_delta` until `</think>` arrives, eliminating the 256-char / 1.5 s drop-out that
  previously misclassified long looped-model thoughts as visible answer text.
- A redundant leading `<think>` at offset 0 is stripped rather than leaked into reasoning text.
- Only a bounded partial-tag tail (at most `"</think>".length - 1` chars) is held; if EOF arrives
  before `</think>`, `flush()` emits that tail as reasoning and closes the block with `reasoning-end`.
- In non-streaming `wrapGenerate`, the full response text is already present, so close-only detection
  scans the entire response without truncating at the streaming 256-char lookahead unless the caller
  explicitly passes `closeOnlyLookaheadChars`.

## Verification

- `tests/loop-monitor.test.ts`: the existing confidence path and settings parser (defaults, bounds,
  project file ignored).
- `tests/token-confidence-strip-v153-row-1196.test.ts`: entropy alignment and the low-entropy
  repetition / non-repetition branches, strict `< 0.20` cutoff, 8-value minimum, 64-token window,
  missing/non-finite entropy and confident repeated streams at or above the cutoff.
- `apps/orvlet-cli/packages/bootstrap/test/v4-loop-monitor.test.ts`: a scripted fake Chat
  Completions model on 127.0.0.1 that streams a repeating answer with low log-probabilities: with
  `flag`, no step is discarded or repeated and one `loop` notice is recorded; with `stop`, the looping step is
  discarded, the reminder is sent, and the second answer is the turn's answer; with high
  log-probabilities nothing is reported; the request body carries `logprobs: true`.
- `packages/ui/test/loopMonitorSettings.test.tsx`: the Settings editor (off by default, action,
  threshold bounds).

- `apps/orvlet-cli/packages/core/test/runtime-token-confidence-invocation-row1196.test.ts`: actual
  runtime factory and capturing model calls cover both late on/off transitions, streaming and bound
  invocations, routing OR monitor, explicit clearing and inherited child ownership while preserving
  retry budget, cache, privacy, admission and task service-tier fields. No provider connection or model inference.

- `apps/orvlet-cli/packages/bootstrap/test/v4-loop-monitor-entropy-proposal.row1196.test.ts`: the
  real protocol agent in `yolo` mode against a scripted stream whose normalized entropy is `0.02`
  with sure chosen-token probabilities (threshold `0.05`, so only the entropy branch can fire). With
  `stop`, a tool call the step had already proposed before the loop is discarded with the step:
  no tool row, no permission request, neither the proposal nor the looping text reaches the retry,
  the retry carries the reminder, and the notice names normalized entropy and the `0.20` cutoff.
  With `flag` the step is only reported. Low entropy without repetition, and repetition without
  entropy at high confidence, report nothing.
- `apps/orvlet-cli/packages/bootstrap/test/loop-monitor-entropy-real-engine.row1196.test.ts`
  (opt-in, real native engine and a real GGUF model, no download): the saved `stream-rules.json`
  `loopMonitor` stop setting against the real Orvlet Engine through a recording loopback relay. It
  records the engine's per-token entropy, that the agent closed the stream at the stop, the retry
  request carrying the reminder, and the single stop per turn. Its receipt states the real limits
  (a small model decides what it streams; the proposal-discard guarantee is proven by the scripted
  test above, not by steering a model into proposing a tool before a loop).
- `apps/orvlet-cli/packages/adapters/test/marathonThinkingAndLoopGuard.wave4.test.ts`: pure-CPU unit
  and stream tests for `ReasoningStreamLoopGuard` (fuzzy word-window coverage across arbitrary chunk
  splits, verbatim long-span repeats, word-bearing short cycles, space-free CJK, 30,000-unit history
  compaction, and non-repetitive/divider non-triggers), `stream-consume.ts` abort-with-landing on
  remote `reasoning_delta` loops without logprobs, and `think-tag-reasoning.ts` close-only
  `assumeInitialReasoning` mode + non-streaming long close-only handling.
