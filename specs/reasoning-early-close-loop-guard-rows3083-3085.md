# Reasoning early-close guidance, fuzzy loop guard and default thinking budget (rows 3083–3085)

Status: rows 3083 and 3084 built (2026-11-05); row 3085 built earlier. Adapted from NInfer-3090 (`Don-Chad/ninfer-3090`, Apache-2.0, C++/CUDA for one
RTX 3090; README and `docs/serving.md`/`docs/cli.md` checked 2026-11-03). Only the decode-loop
controls transfer to Orvlet's MLX engine; its CUDA kernels, `.ninfer` container and GPU state
snapshots do not. Orvlet already has row 1703 (thinking budget forcing the bare closing sequence,
answer reserve, verbatim loop guard); these rows are the measured deltas.

## Row 3083: canonical early-close guidance at the budget

When `thinking_budget` fires inside an open think block, commit the template family's canonical
early-close guidance (for Qwen, the guidance text Qwen's own thinking-budget documentation uses)
followed by the closing marker into the same resident sequence, stream the guidance as reasoning,
and continue generating — instead of forcing only the bare closing sequence. A natural close, stop,
cancellation or output/context limit at the boundary takes priority. Let R be the tokenized guidance
plus close marker plus one post-close token: when the remaining output capacity C satisfies
C > R but C − budget < R, the effective budget becomes C − R (reported in usage/log); when C ≤ R the
budget is unenforced and no guidance is inserted. A request is never rejected for lacking room.
Templates without known guidance keep today's bare close.

## Row 3084: fuzzy word-level reasoning-loop guard

A second, opt-in loop detector beside row 1703's verbatim guard, for models that rewrite the same
passages with small variations (token penalties do not catch this): every 512 model-origin thinking
tokens, split thinking into words (letters, digits, non-ASCII bytes; ASCII case folded) and
punctuation; fire when at least 25% of the last 2,000 words lie inside a 12-word passage occurring
at least three times in the last 30,000 words (Strata `reasoning_loop_recovery` thresholds via
NInfer; not re-tuned). Modes: `off` (default), `stop` (end with the length finish reason) and
`conclude` (commit the row 3083 control span so the model answers; falls back to stop when the span
cannot fit). Applies to constrained requests through the grammar-checked path. Each firing is
recorded (`reasoning_loop` closed-by value, thinking tokens, coverage). Legitimately repetitive
checklists can false-positive; the mode stays off unless requested.

### Implementation (rows 3083 and 3084)

- `ReasoningEarlyCloseRows3083To3084.swift` holds the guidance text per family (Qwen only; other templates keep the
  bare close), the budget planner (`enforced`, `lowered`, `unenforced`) and the fuzzy detector. The row 1703
  processor forces `guidance + close` as one span; forced tokens are not counted as model thinking tokens.
- The request log line reports `thinking budget lowered to N` or `thinking budget unenforced (no room)`.
- Request field `reasoning_loop` (`off` default, `stop`, `conclude`) selects the fuzzy guard. A firing is recorded in
  the request log (thinking tokens, coverage) and `usage.thinking_closed_by` is `reasoning_loop`. `stop` ends the
  request with finish reason `length`; `conclude` commits the span while more than guidance + close + one token of
  output capacity remain, otherwise it stops. Clover block decoding refuses the field like the other loop guards.
- The detector needs a full 2,000-unit window before it can fire, so short thinking never trips it.
- Constrained (`response_format`) requests run through `NativeTokenProcessor.ReasoningGate` before
  `NativeReasoningBudgetLoopProcessorRow1703`: whether the template pre-opens `<think>` in the
  rendered prompt or the model opens `<think>` at generation start (Qwen3), the reasoning span runs
  unconstrained so `reasoning_loop` observes every model-origin thinking token, commits the row 3083
  guidance + closing delimiter on a loop (`usage.thinking_closed_by == "reasoning_loop"`), and hands
  the post-close answer tokens to the schema/regex matcher from its initial state.

## Row 3085: engine-wide default thinking budget

An engine/hello option `defaultThinkingBudget` (positive integer) that caps model-origin thinking
tokens for every request that starts in thinking mode and states no budget of its own, across Chat
Completions, Responses and Anthropic Messages (`thinking.budget_tokens`). Non-thinking requests
receive no cap. Every thinking request reports its model-origin thinking-token count in usage/logs,
with or without a budget.

Implementation (row 3085): the option is validated as a positive integer up to the engine's
maximum output tokens at `hello` and `configure`, carried in the shared engine-options protocol
(`defaultThinkingBudget`, built from the stored setting `orvletEngineDefaultThinkingBudget`), and
applied by the existing row 1703 processor — there is no second budget path. A per-request budget
(including a Responses `reasoning.effort` budget the engine maps from the request) always wins;
the default fills in only when the request states none and starts in thinking mode. The processor
counts model-origin thinking tokens (forced closing tokens and the closing delimiter are not
counted) on every thinking request, whether or not any budget is in force, and the completion
reports that count as `model_thinking_tokens` in OpenAI usage (also
`completion_tokens_details.reasoning_tokens`), as `thinking_tokens`/`thinking_n` and Responses
`reasoning_tokens` through the existing fields, and in the engine's per-request log line. This is
local accounting only: no network call and no telemetry upload. Scope is the MLX generation path
that already owns the per-request budget; alternate speculative routes already refuse thinking
requests and fall back to that path. Absent the option, behavior is unchanged and no stored value
is migrated or reset.

## Ownership and acceptance

- Engine: `NativeTensorFoldRows1702To1705.swift` (row 1703 processor) and
  `packages/shared/src/engine-reasoning-budget-loop-guard.ts` stay the single owners; the fuzzy
  detector and guidance span live beside the existing verbatim detector in both.
- Settings UI: Settings → Local models → Orvlet Engine → Runtime defaults includes
  **Default thinking budget** (`EngineDefaultThinkingBudgetRow`), backed by
  `useSettings().update({ orvletEngineDefaultThinkingBudget })` (`1..1,048,576` tokens, or empty for
  no cap). Main forwards changes live to the running engine through the existing settings bridge.
- Deterministic tests: guidance committed exactly once at the boundary with the answer following;
  effective-budget lowering and the unenforced case; fuzzy detector fires on a three-times-repeated
  12-word passage at the stated coverage and never on a twice-repeated recap or outside thinking;
  default budget applies only when the request states none.
- Real-model acceptance (separate, not run at intake): one local Qwen run per row on this Mac with
  the fired control span visible in the request log.
