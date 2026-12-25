# Authenticated prefill-only model cache warming

Row 1064: explicit requests populate compatible key/value prefix caches with zero generated output
through the native `POST /orvlet/cache/warm` route (see `orvlet-engine-cache-and-reasoning.md`).

## Product action and ownership

Settings → Model library → Engine → Warm prompt cache lets the user enter a text prompt and cache
key for the currently loaded model. Clicking Warm sends one user message with that key. Nothing
runs on typing, tab opening, model loading or settings changes. The form does not persist prompt
text or keys. A subsequent API request must use the same key and compatible chat message prefix;
this action never adopts a task's private cache partition or changes task state.

UI calls the existing provider settings service, then the Host's engine port and validated Main
bridge. Main captures the running engine process, token and generation; it sends the authenticated
request only to that process's loopback port, with no redirects, retries, download or model load.
The native engine remains the sole cache owner and validates model identity, template, tokenization,
precision and cache compatibility. Stopped engines, changed models and unsupported loaded profiles
are errors. Main rejects a receipt after the captured process generation has been replaced.

The request carries model id, a nonempty text prompt (at most 256 KiB UTF-8) and a nonempty cache key
(at most 256 UTF-8 bytes). Main sends no `max_tokens` (the engine parses the warm body like a chat body and refuses
`max_tokens: 0` with HTTP 400); the warm route itself never generates. The private token
never crosses into UI, appears in logs or becomes a persisted setting. The request has a 60-second
deadline; failures show an error, never a synthetic successful receipt. Native result validation
requires `output_tokens: 0`. The UI shows actual prompt, already cached and kept token counts plus
partition id. A later incompatible request may miss or evict the cache; warming is not persistence.

The existing Clear cache action remains the explicit eviction path. Unmounting the form discards
late UI results; model changes reset its displayed receipt. No new cache, request queue or background
warm-up owner is introduced.

## Verification

Focused bridge/service tests verify validation, authentication, zero generation, no implicit engine
start, failure reporting and stale generation rejection. Native `CacheWarmModelTests` verifies MLX
and GGUF warm receipts and subsequent prefix reuse. `ServingModelTests`, `ServingIsolationModelTests`
and `PrefillChunkModelTests` qualify concurrent GGUF scheduling and the exposed chunk option.

Executed 2026-09-30: the release native run selected `CacheWarmModelTests`, `ServingModelTests`,
`ServingIsolationModelTests`, `PrefillChunkModelTests`, and `AdapterStackModelTests`: 14 tests in
5 suites passed with the cached MLX Qwen3-0.6B and GGUF Llama-3.2-1B models. Warm receipts had zero
output tokens and subsequent requests reused their prefixes. Focused desktop client tests passed
3/3, including the actual settings service/Host bridge and an isolated HTTP peer checking Main's
owned token, zero-output request and stale-process rejection. Logs:
`/private/tmp/orvlet-current-native-qualification.log` and `/private/tmp/orvlet-warm-client-tests.log`.
These checks do not constitute live packaged Electron acceptance of the form.

## Renderer action lifetime

Explicit save, clear and warm actions belong to the committed settings/provider service and running
Engine projection that admitted them. Replacing that owner, stopping the Engine or unmounting the
projection retires its pending UI completion. A retired success or failure cannot publish a notice,
clear a replacement operation's busy state or request a replacement owner's monitor refresh. Model
replacement also retires a warm receipt. Transport completion may still reach its captured native
owner; retiring the projection does not claim transport cancellation or roll back an admitted action.

Each action admits once while its own request is pending, including two clicks in one React commit.
Controls stay explicit and retain current validation, saved-cap bounds, deferred buffer-clear
disposition, cache partitions and process-generation checks. No action changes default memory
limits, grants permissions, starts a stopped Engine or introduces a background retry. Mounted controls
verify these renderer fences; native/model memory and prefix-reuse acceptance remain separate.
