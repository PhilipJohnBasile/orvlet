# Orvlet Engine: one-shot side requests never evict a conversation's prompt cache (rows 2228 and 2287)

## Product rule
A chat request may carry `orvlet_one_shot: true` (boolean) to say it is a title, summary, goal, commit-message or
classifier request that nothing will continue. The engine then serves it with a request-local cache: it does not
take, replace or evict any kept conversation cache, keeps none of its own, and writes no cold snapshot
(`orvlet_prompt_cache_eligible` is forced off). The kept store still holds at most eight partitions
(`NativePromptReuse.maximumEntries`); the ninth *real* conversation still evicts the least recently used real one.
Without the field a request behaves exactly as before, a side request with a key of its own competing for a slot
like any conversation (the failure this row removes).

## State ownership
`LocalInferenceRequest.oneShot` is set by `LocalAPIRequest`. `MLXEngine` passes no `reuse`/`sharedReuse` store to
generation when it is set, so `NativePromptReuse` (the only owner of kept entries) is never touched.

## Acceptance scenarios
- 2228: eight conversations cached; three one-shot requests (title, summary, classifier) leave `entries == 8`;
  a ninth real conversation evicts the least recently used real one.
- 2287: with conversations holding slots, a one-shot request leaves them resident and each follow-up still reuses
  its cached prefix (2048 tokens).

## Executed
- `swift test --filter EngineOneShotSideRequestsRows2228And2287Tests` (see receipt).
- App side real run (closes "App side" acceptance below): the built CLI against a live engine on
  Qwen3-0.6B-4bit — the session-title side request carried `orvlet_one_shot: true` on the wire,
  never on an agent step, `/v1/cache/stats` unchanged across it, the kept conversation's follow-up
  reused 652 cached tokens, the un-flagged control took a slot
  (`node --import tsx tests/fixtures/oneshot-wire-cli-row2228-2287.mjs <out-dir>`; receipts under
  `docs/parity-workstreams/receipts/eng-api-20261029/{2228,2287}/real-run/`).

## Not run / limits
- GGUF models keep one kept context and are unchanged.
- The plain draft-model route honors the flag; the MTP and DFlash routes do not.

## App side: marking side requests (wire-oneshot)
Product rule: the agent runtime marks a request as a one-shot side request when nothing will continue it: session
titles, goal-summary titles (both through the title sidecar), commit messages and other workspace text generation
(`workspace-generate-text.ts`), and tool-side extraction calls (WebFetch processing, native WebSearch, read-session
context extraction). Agent steps, compaction and the memory agent loop (a multi-turn conversation) are never marked.

State ownership: the call site sets `ModelInvocationContext.oneShotSideRequest = true` (runtime-owned, absent means
false). The only writer of the wire field is `createOrvletPromptCacheEligibilityFetch`
(`apps/orvlet-cli/packages/adapters/src/model/orvlet-prompt-cache-eligibility-fetch-row-482.ts`): for the Orvlet
Engine endpoint it sets `orvlet_one_shot: true` when the context flag is set and otherwise removes the field (a model
body option cannot spoof it); for every other provider or endpoint it deletes the field. `orvlet_prompt_cache_eligible`
is unchanged (the engine forces it off for one-shot requests).

Acceptance: the captured wire body to the engine carries `orvlet_one_shot: true` for a side request, never for an
agent step, and never for another provider or a spoofed endpoint. Real proof: the built CLI against the engine with a
small MLX model; `/v1/cache/stats` and the follow-up's reused tokens show the title request took or evicted no slot.
