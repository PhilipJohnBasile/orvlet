# Confidence-aware handoff and the confidence signal

Two opt-in parts of a task's routing (`specs/model-routing-and-review-loops.md`) act on how sure the
working model was of what it just wrote:

- **Retry unsure steps** (`confidencePruning`, `specs/confidence-step-pruning.md`): a low-confidence
  step is discarded and sampled again on the same model.
- **Hand off when unsure** (`confidenceHandoff`, this document): a low-confidence step is discarded
  and the rest of the turn runs on another model the user chose, typically a stronger or cloud model
  behind a small local one (Cactus-style hybrid routing).

Both are **off by default and per task**. Nothing is sent to a model the user did not pick for the
task, and without the part turned on no request asks for token probabilities.

## The confidence signal

- **Source.** The token log-probabilities the serving runtime returns for the step's text. Orvlet
  asks for them with `logprobs: true` only on OpenAI Chat Completions providers (the
  `openai-chat-completions` API type: llama.cpp's server, the Orvlet Engine, vLLM, LM Studio and other
  OpenAI-compatible servers) and only for agent steps of a task with one of the two parts on. The one
  scored exception is a typed decision: a decision request carries `decisionTokenConfidence` on its
  own invocation context, so its reply is scored whatever the task's routing says
  (specs/typed-decisions.md, "Experimental inputs"). The
  adapter reads `choices[0].logprobs.content[].logprob` from the answer or its stream chunks
  (`packages/adapters/src/model/token-confidence.ts`) into provider metadata
  `orvletTokenConfidence: { tokens, meanLogprob, confidence, lowTokens }`, where `confidence` is the
  geometric mean token probability `exp(meanLogprob)` (0–1) and `lowTokens` counts tokens with a
  probability under 0.2. Nothing is invented: a provider that returns no log-probabilities gives no
  signal, and the parts then do nothing for that step (the receipt list says so once per turn:
  "No confidence signal from <model>").
- **Providers that reject the field.** When a request with `logprobs` gets HTTP 400 and the error
  body mentions `logprob`, the adapter cancels that response's body and sends the same request once
  more without the field; that step
  has no signal, and the model (provider, model, endpoint) is remembered for the life of the agent
  process so later steps do not send the field again. A step never fails because of the field.
- **Bounds.** At most 100,000 token values are read per step, streamed or not; later ones are
  ignored.
- **Scope.** Only the step's visible text is scored (tool-call arguments carry no log-probabilities
  in this API). A step with fewer than 8 scored tokens is not judged.

## Calibration

A raw token probability is not a probability of being right. Orvlet calibrates it per model with
real outcomes the user already asked for:

- **Evidence.** When the task's advisor review (`advisorReview`) gives its verdict on a finished
  turn whose final step had a confidence signal, the pair `(confidence, verdict)` is appended to the
  model's calibration file: `{data root}/calibration/<first 32 hex of sha256("provider/model")>.jsonl`
  (`{ORVLET_DATA_BASE_DIR or home}/.orvlet`, the team board's data root), one JSON line
  `{ at, confidence, ok }` (`ok` is true for the verdict `ok`). The file keeps the last 2,000 entries.
  It holds numbers only: no text, prompt, answer or path. Appends and the compaction (rewriting the
  file to its newest entries when it holds twice as many) run under an exclusive lock
  (`<file>.lock`, created exclusively and holding its owner's random token; one older than 10 seconds
  is taken over by renaming it to a unique name, which only one taker can do, and keeping it only if
  the moved file still has the token that was judged stale; only the owner removes its own lock),
  so a compaction never drops an entry another writer appended.
- **Estimate.** With at least 20 entries for the model, the step's estimate is the share of `ok`
  verdicts among entries in the same confidence bin (ten bins of 0.1, Laplace-smoothed:
  `(ok + 1) / (n + 2)`), when that bin has at least 5 entries. Otherwise the estimate is the raw
  confidence and the receipt says "uncalibrated". (`@orvlet/shared/confidence-calibration`, pure;
  `@orvlet/shared/confidence-calibration-node`, the file.)

## Hand off when unsure

`confidenceHandoff: { model: ModelRef; threshold: number }` (threshold 0.05–0.99, default 0.5).

- After an agent step of the task's own main session finishes, when the step ran on a model other
  than the handoff model, the turn has not handed off yet, the step has a confidence signal and its
  estimate is below the threshold (and, with `confidencePruning`, its retries are used up): the step
  is discarded exactly like a refused step (`specs/model-routing-and-review-loops.md`, "Refusal
  retry": its assistant message is closed as discarded, its usage is recorded, its tool calls are
  not run) and the loop switches to the handoff model for the rest of the turn (`model_routed`, rule
  `confidence`, "Unsure (<estimate>); continuing on <model>"). At most one handoff per turn; the next
  turn starts on the task's own model again. The task's selected model never changes.
- The handoff model is validated like the other routing models (configured, enabled, can be built).
  A handoff model that is later unavailable is skipped with the usual "skipped" notice.

## Receipts

Every decision that changed something (a handoff, a pruned step) and, once per turn, a text step
without a signal before any handoff is recorded as a receipt:

`{ at, action: "handoff" | "prune" | "noSignal", model, toModel?, confidence?, estimate?, threshold,
calibrated, evidence, tokens? }`.

- Receipts are part of the task's routing state (`runtime/task_routing` session entry,
  `confidenceReceipts`, the last 20), so they survive restarts and reach the desktop through the
  existing `task_routing_changed` projection (`snapshot.config.taskRouting`).
- Each receipt is also shown live as a timeline notice (a `review_loop_result` of kind `confidence`),
  for example "Handed off: confidence 0.31 < 0.50 (calibrated from 24 reviewed answers) → <model>".
- The composer's **Routing and review** dialog lists the recent receipts under the two parts.

## Verification

- `tests/confidence-routing.test.ts`: a fake server that rejects `logprobs` with 400 (the step is
  sent again without it, has no signal, and the next request omits the field), concurrent appends
  during compaction losing nothing, the confidence reader (answers and stream chunks, no
  log-probabilities, too few tokens), the request patch (only when asked, only for Chat Completions),
  the calibration estimate (too little evidence, bins, smoothing), the calibration file (bounded,
  numbers only), and the pure decision (prune, then handoff, once per turn, never on the handoff
  model).
- `apps/orvlet-cli/packages/bootstrap/test/v4-task-routing.test.ts` (the confidence tests): the real protocol agent
  and a scripted OpenAI-compatible model on 127.0.0.1 that returns log-probabilities: a task with
  `confidenceHandoff` whose model answers with low-probability tokens hands the step to the handoff
  model (the handoff model's answer is the turn's answer, the discarded text is not), a confident
  answer is kept, the receipts are in the persisted routing state after the turn, requests without
  the part carry no `logprobs`, and an advisor verdict adds calibration evidence.
