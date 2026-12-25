# Orvlet Engine: idle prefill of the conversation after a reply (row 2018)

Ledger row 2018 (TensorFold): *after the engine finishes a reply, while idle it prefills the conversation through
that reply into the retained prompt cache, so the user's next turn starts decoding without re-reading the previous
answer, and the next turn's usage reports the reused tokens with output identical to a cold prefill.* Row 2169
extends the same mechanism (its section is appended with row 2169's commit). No code was copied; this is an
Orvlet design from the ledger sentence alone.

## Product rule

- Quiet time: 3 seconds after the last reply (`EngineIdlePrefill.delay`, a few seconds as row 2169 asks;
  tests shorten it), then the prefill runs if the engine is still quiet.
- The prefill is an ordinary cache-warming turn (`warmCache`, `specs/orvlet-engine-cache-and-reasoning.md`,
  "Cache warming"): same partition, same reuse key, same chat rendering a real request takes, and it generates
  no token (`output_tokens: 0`).
- The user's next turn therefore finds the whole conversation — including the previous answer — in the kept
  prompt cache: its `usage.prompt_tokens_details.cached_tokens` reports the reused tokens and its output is
  identical to the same conversation without the idle prefill (a cold control run in the test).
- The idle prefill is best effort. A busy engine, a turn that arrived first, a model that keeps no cache or any
  refusal simply leaves the next turn cold: nothing is queued on behalf of a client, nothing is logged but
  counts, no prompt text or reply is written anywhere.

## State ownership

- `EngineIdlePrefill` (one plan at a time) owns the waiting plan and its timer. A newer reply replaces an
  older plan; a new request calls `EngineIdlePrefill.cancel()` in `EngineModelHost.prepareTurn`, so a prefill
  can never run over a conversation that has already moved on. `stillCurrent` (its `issued` id) is checked
  again immediately before the prefill starts.
- `EngineModelHost.scheduleIdlePrefill` is called after `finishRequest`, so the gate is already free, both on
  the one-shot completion path and after a streaming reply's `continuation.finish()`.
- `EngineModelHost.runIdlePrefill` takes the model only when `activeWork == 0`, the plan is still current and
  its model is still the resident slot identity, and only through `gate.tryEnter(shared: false)` — a
  right-now admission, never a queued one: an idle prefill can therefore never delay a client request. It
  cancels the embedding idle unload (the model must stay resident for the prefill to be worth anything) and
  gives back the slot bookkeeping in a `defer`. It takes no client counters: `served` and request metrics are
  untouched because no client request exists.
- Requests keep priority: a waiting plan is dropped at the next `prepareTurn` (see above).

## What is prefilled (row 2169's rendering rule is in its own section below)

- The plan is built from the request that was served with the reply appended, so the prefill renders exactly
  what the next request will render. The reply is appended as an assistant message carrying its answer text
  and any tool calls it proposed — never the reasoning of the turn that produced it, which is not replayed
  into the history.
- No plan is built for a request the engine keeps no cache for: a one-shot side request (row 2228), a raw
  prompt, an image or audio turn, a prediction/qualification input, or when `EngineIdlePrefill.enabled` is off
  (the tests' cold control).
- `allowsModelLoad` and progress reporting are forced off: an idle prefill never loads or replaces a model.

## Stable prefix (found by the first real-weight run)

A chat template may render a trailing assistant message differently from the same message once a user message follows it (Qwen3 adds an empty think block to the last assistant turn). The idle prefill therefore renders the conversation with a placeholder next user message twice, with two different placeholders, and prefills only the tokens both renders share (`NativeIdlePromptWarm.stablePrompt`): exactly what every real follow-up renders. A hybrid model with recurrent checkpoints is refused.

## Refusals (`warmIdlePrefillCache`)

The idle prefill goes through `NativeMLXEngine.warmIdlePrefillCache`, which adds these guards to ordinary
cache warming so that it can only leave behind the cache the *next* request will look for:

- prompt reuse off, a model loaded with parallel requests, or an image turn: refused (as cache warming is).
- a resident MTP, DFlash, DSpark or MTP-head drafter: refused — that route serves requests without this
  engine's prompt cache, so there is nothing to prefill.
- a resident plain draft model whose request would not take the paired drafting route (paged speculation,
  recurrent prompt reuse, Harmony, or a request the draft path does not accept): refused rather than leaving
  a half-usable cache behind.

## Verification

- `Tests/OrvletEngineTests/EngineIdlePrefillRow2018Tests.swift`:
  - without weights: the plan carries the finished reply as the next request will send it (content and tool
    calls, no reasoning; `allowsModelLoad == false`), refuses one-shot, raw-prompt and switched-off requests;
    a new request drops the waiting plan before it runs and a later reply supersedes an older one;
  - with real weights (`ORVLET_ENGINE_TEST_MODEL_HOME` holding Qwen3-0.6B-4bit): a cold control conversation
    (prefill switched off) and the same conversation with the idle prefill, compared turn by turn — the kept
    partition grows through the reply while the engine is quiet, the follow-up's prompt renders identically,
    almost all of it is reported cached, more than the cold run's, and the answer text is identical.

## Executed

- `swift test --filter EngineIdlePrefillRow2018Tests` with `ORVLET_ENGINE_TEST_MODEL_HOME=~`: first prompt 2014, kept 2121 after the idle prefill, follow-up reused 2048/2148 (cold control 0/2148), identical output. Receipt `docs/parity-workstreams/receipts/eng-cache-20261029/2018/`.

## Not run / limits

- No new Electron fixture: this rule is engine-internal (nothing in the app's UI changes); the loopback HTTP
  surface it is proven on is the same one the app's local provider uses.
- The idle prefill keeps the RAM prompt cache only; it is a warming turn and writes no cold-tier snapshot
  (`orvlet_prompt_cache_eligible` requests still persist theirs after their own turn).
- GGUF models warm llama.cpp's kept context the way cache warming always has; the paired-draft and MTP routes
  are covered by the refusals above.

## Row 2169: history rendered as the next request renders it, also with a draft model

Ledger row 2169 (Kapitsa): *after a reply finishes and the engine has been quiet for a few seconds, it
prefills the conversation exactly as the next request will render it (old thinking dropped) even with a
draft model enabled, so a follow-up that adds one short message reports at least 95% cached prompt tokens.*
It is the same mechanism as row 2018 with three explicit requirements:

- Quiet time: the 3-second default (`EngineIdlePrefill.delay`).
- Rendering: the plan appends the reply as answer text plus tool calls, never its reasoning. The Qwen
  renderer never renders an assistant message's reasoning, so the prefill and the next request render the same
  tokens. If the prefill replayed the thinking, the kept prefix would diverge from the next prompt at the first
  prompt's end and the follow-up would reuse only its last shared chunk edge.
- Plain draft model (`NativePairedPromptWarm`): the target and the draft keep one paired prompt cache under the
  draft path's key (`<key>/draft:<draft identity>`). The idle prefill prefills both halves together and commits
  them together; a half-kept pair is dropped whole. It runs only when the next request would take that route
  (a request the draft path accepts, no paged speculation, no recurrent reuse, not Harmony). A resident MTP,
  DFlash, DSpark or MTP-head drafter, or a request that would bypass the draft path, is refused instead.
- Reuse is reported in whole prefill chunks: a kept prefix is reusable only across chunk edges both prompt
  schedules share (`NativePromptReuse.rewind`). The tests therefore size the prompts so that the prefilled
  conversation crosses a chunk edge the plain turn's own kept prompt does not.

Verification: `Tests/OrvletEngineTests/EngineIdlePrefillRow2169Tests.swift` (real weights): a thinking turn on
Qwen3-0.6B-4bit, then Qwen3-1.7B-4bit with Qwen3-0.6B-4bit as drafter from `~/.orvlet/models`; each follow-up
adds one short message and must report at least 95% of its prompt tokens cached.

## Executed / Not run (row 2169)

- `swift test --filter EngineIdlePrefillRow2169Tests`: thinking turn on Qwen3-0.6B-4bit reused 2048/2126; Qwen3-1.7B-4bit with the 0.6B drafter reused 2048/2093. Receipt `docs/parity-workstreams/receipts/eng-cache-20261029/2169/`.
- Not run: MTP, DFlash and DSpark drafters (refused by design); the idle prefill with a sealed cold tier.
