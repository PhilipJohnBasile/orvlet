# Speculative edits (multi-token speculation for edit hunks)

> **Status: implemented; real-model acceptance recorded** (row 1066 receipt,
> `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1066/`). Output is
> target-verified as defined under "Target-verified output" below; it is not guaranteed to be
> bit-identical to token-by-token decoding.

## Goal

When the model rewrites a region of code (edit suggestions, `specs/edit-suggestions.md`), most of the
rewrite repeats the original text. Speculative edits make such rewrites faster on the user's own
Mac: tokens are proposed ahead of the target model (by a small local drafter model, or by the
original text itself) and the target model verifies several proposed tokens in one forward pass,
keeping only what it would have produced. The output is target-verified: every emitted token is the
target's greedy choice under batched verification numerics (see "Target-verified output").

## What exists

- **Token-level speculative decoding in the Orvlet Engine** (`specs/orvlet-engine-runtime-parity.md`,
  "Draft models"): an MLX model loaded with a draft model (a smaller MLX model with the same
  tokenizer, from a preset or Load options) proposes 1–8 tokens per step and the loaded model
  verifies them in one pass (`SpeculativeTokenIterator`). The engine reports the acceptance rate.
- **Edit suggestions** (`specs/edit-suggestions.md`) send one chat request per pause with the region
  to rewrite. The Host-owned Engine receives original-text prediction; other OpenAI-compatible
  endpoints and cloud providers use the existing agent runtime path.

## Target-verified output

Every emitted token is the target model's greedy choice as computed by the verifying forward pass,
which scores several positions at once. On Metal with bf16/quantized weights, batched and
single-token forward passes round differently, and the difference can compound through the KV cache.
Speculative output can therefore differ from token-by-token decoding of the same request where that
rounding compounds; no proposal is ever accepted that the verifier itself did not choose. Neither a
draft model nor the original text decides any emitted token.

Documented case (row 1066, `Row1066EditorEngineAcceptanceTests`): `mlx-community/Qwen3-8B-4bit` with
the 1,041-token edit prompt in the receipt (`long-rename-prompt.txt`). Token-by-token decoding emits
` subtotal` at output token 103 (logprob −0.023, ` return` −3.77). The same target given the prompt
plus the first 103 output tokens in one forward pass emits ` return` (−0.002, ` subtotal` −6.0), as do
1-, 2-, 3- and 4-token forward passes after such a prefill. Every draft-model iterator (paired and
parallel-candidate, depths 1–4, and the unmodified upstream iterator) emits ` return` there. The
acceptance test requires each such divergence to equal the target's one-forward greedy choice over
the same prefix; any other difference fails.

## Original-text prediction path

`POST /v1/chat/completions` and `/v1/completions` accept optional
`prediction: { type: "content", content: string }`, with exactly those fields, a nonempty string of
at most 32,000 characters and 128,000 UTF-8 bytes. Anthropic requests refuse this OpenAI-only field.
Prediction content is request-local, is never logged or persisted, and never enters the target
model's prompt or another task's cache partition.

Eligible greedy MLX text requests use the engine's prompt-lookup iterator
(`NativePromptLookupIterator`, `specs/orvlet-engine-prompt-lookup-v153.md`). Its request-local index
keeps a bounded immutable prediction corpus (up to 16,384 tokens) alongside the emitted history. It
proposes continuation tokens following the longest matching suffix of the emitted history, and the
prediction's next tokens while the output still equals the prediction's start, capped at four tokens
per round. With no match it proposes nothing. The target verifies or corrects every proposal; no
string comparison qualifies output. Prediction hints do not bypass trimmable-cache, sampling,
memory, media, tool or model compatibility. Compatible resident draft/MTP profiles retain their
existing verifier. Other profiles may produce ordinary target output and omit prediction counters;
absence never counts as acceptance or speed-up.

The returned `usage.completion_tokens_details` includes `accepted_prediction_tokens` and
`rejected_prediction_tokens` only when the original-text drafter actually ran. They come from that
request's lookup-iterator `speculativeDecodingTelemetry`, including real correction and stop behavior. They
measure target verification of proposals, not a hypothetical speed-up or fraction of final text.

A configured, compatible `NativeDraftModel` continues to take precedence and serves the editor's
no-tool request through `NativeSpeculativeRawTextTask` and the existing paired target verifier. Its
actual completed-request telemetry is returned separately as `usage.speculative_decoding` with
`method: "draft-model"`, the loaded `draft_model_id`, `accepted_tokens` and `rejected_tokens`.
The Host's validated result names the mechanism `draft-model` or `original-text`; a resident draft's
proposals never become `accepted_prediction_tokens`. No draft is downloaded or silently loaded.

The Host's existing `suggestEdit` action sends the region as prediction only for the selected
Orvlet Engine provider when this Host owns an Engine port and privacy filtering is off. It uses the
same request admission, secret-file check, consent, timeout, cancellation and validated result
contract. This Engine path uses one non-streaming greedy chat request to its validated loopback
endpoint and captures its token for that request; redirects fail. Every other provider keeps the
existing agent workspace-text path and receives no prediction field. No retry, hidden endpoint or
new backend is introduced. A response after cancellation is discarded before parsing or UI delivery.
The request uses the existing `prompt_cache_key` protocol with a Host-derived editor/file partition
key. Its identity hashes `workspaceIdentity?.trim() || workspacePath` together with the checked file
path. Agent default caches and distinct remote workspace identities never share this editor prefix.

Only a current document/cursor edit preview may show measured latency and actual proposal counts.
The renderer never labels missing counters as zero or invented acceptance. A rejected proposal
never reaches an editor or file. File application retains the ordinary explicit Tab-to-apply action.

## Draft-model iterator for edit hunks

An edit request (one carrying an original-text `prediction`) served by a resident draft model uses
the paired single-row draft iterator (`SpeculativeTokenIterator` through the engine's prompt
boundaries) at the draft's depth. It never reserves or uses the two-branch parallel-candidate
iterator (`NativeSpeculativeGeneration.prefersParallelCandidates` is false for it): that path copies
both models' caches to two rows and back every round, and on edit hunks it was slower than the
plain target (row 1066, release engine, `Qwen3-8B-4bit` with `Qwen3-0.6B-4bit` at depth 3: 1.2–1.7×
the plain target's decode time on the three short edit cases), while the paired iterator was faster
(depth 2: 0.64–0.85×; depth 3: 0.58–1.00×) with exactly the plain target's tokens. Requests without
a prediction keep their existing iterator choice. The output stays
target-verified as defined above; no draft decides a token. Measured times are observations of one
machine, not a guaranteed speed-up; `Row1066DrafterSpeedTests` records them.

## Cancellation

The Host cancels an edit request when the user types over it; the engine sees the closed connection
and cancels the request's task. On the draft-model path the token loop stops between verification
steps. If both models had already evaluated the prompt, the request stages that prompt prefix (both
caches rewound to the prompt, exactly as a completed request does), and the engine commits it under
the same clear-epoch checks and governor reservation as a completed request. A clear that raced the
request still wins, a half-kept main/draft pair is dropped whole, and no cold (disk) snapshot is
written. The engine logs `request cancelled: N prompt tokens (M reused), draft path stopped, prompt
prefix kept|not kept` (counts only). Without this, the next request of that editor partition
repeated the whole two-model prefill: in the row 1066 run of 2026-10-11 (shared GPU lane) the probe
after a cancelled long rewrite reused 0 of 1,041 tokens and took 5,075 ms. The original-text path
never takes the kept prefix, so it was not affected. Other paths keep their existing behavior: a
cancelled request keeps nothing.

## Verification (when built)

- Engine `swift test`: strict prediction parsing, bounded corpus and rollback tests, actual target
  iterator output parity on accepted and rejected proposals, and usage serialization. These
  scripted controls do not establish real-model exactness, throughput or native cancellation.
- `packages/services/test/editorSpeculativeEdits1066.test.ts`: engine-only prediction admission,
  actual counts through the Host contract, invalid usage, cancellation and redirect refusal with a
  scripted engine on `127.0.0.1`.
- `packages/ui/test/editSuggestions.test.ts`: a current preview receives its measured counts;
  stale document or cursor replies and unchanged suggestions never update that status.
- Combined native/model acceptance compares output with and without prediction on a compatible
  local model, cancellation and maximum/stop boundaries, then records measured end-to-end edit
  latency.
- `Row1066EditorEngineAcceptanceTests` (engine, env-gated: `ORVLET_ENGINE_TEST_LIBRARY_FOLDER`,
  `ORVLET_ENGINE_TEST_DRAFT_FOLDER`, `ORVLET_ENGINE_TEST_NODE`,
  `ORVLET_ENGINE_SPECULATIVE_EDIT_RECEIPT_DIR`) serves a real local target through
  `LocalModelServer`, first alone and then loaded with a real local draft model, and runs
  `packages/services/test/editorSpeculativeEdits1066RealEngine.test.ts` against it. That driver uses
  the production Host editor service with real workspace files. For every edit case it compares the
  speculative text, finish reason and token count with the same request without a prediction (and,
  in the draft phase, the target loaded without a draft). Any difference is recorded and must be a
  target-verified divergence: the Swift test re-runs the draft iterators on that prompt and requires
  the first differing token to equal the target's one-forward greedy choice. It records actual accepted/rejected
  counts, interleaved latency medians and whether the edit matches the intended change. It also
  checks a maximum-token and a stop boundary with and without the proposal, and cancels a long
  editor request mid-generation: the Host must return `cancelled` and the engine must answer the
  next short request promptly, reusing the cancelled request's prompt prefix (`cached_tokens` equal
  to `prompt_tokens`). Edit quality is an exact line-by-line match with the intended edit (trailing
  whitespace ignored), so an answer that drops lines does not count; the older "rename applied" check
  is reported separately. The only non-`ok` editor result it accepts is the collapse guard's refusal
  (`specs/edit-suggestions.md`), reported as `collapseRefused`. `ORVLET_1066_REPETITIONS` sets the
  measured repetitions per case (default 3; when set, the long case repeats too). In the draft phase the report also gives the plain target (loaded without a
  draft) and the original-text medians from the same run. Latency medians are observations, not a
  guaranteed speed-up.
- `Row1066DrafterSpeedTests` (engine, env-gated: `ORVLET_1066_SPEED_TARGET`, `ORVLET_1066_SPEED_DRAFT`,
  `ORVLET_1066_SPEED_CASES`, `ORVLET_1066_SPEED_REPORT`; release build) times, interleaved and repeated
  (default 5), the plain target against the paired draft iterator at several depths (and optionally
  the parallel-candidate iterator) on the recorded editor prompts, with fresh caches. It records
  prefill and decode time, accepted/drafted counts and whether every draft run emitted exactly the
  plain target's tokens.
- `Row1066DraftCancellationCacheTests` (engine, env-gated: `ORVLET_1066_CANCEL_TARGET`,
  `ORVLET_1066_CANCEL_DRAFT`): a real target with a real draft model; a long request cancelled after
  its first text leaves its prompt prefix for the next request. It fails without the cancellation
  staging above.
