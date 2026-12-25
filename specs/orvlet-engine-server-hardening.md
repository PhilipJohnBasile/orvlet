# Orvlet Engine server hardening (rows 2232, 2247, 2262, 2264, 2266, 2259, 2268, 2284, 2256)

The loopback engine server (`LocalModelServer`) is the front door of local models, Flint included. These
rules keep it answering instead of resetting, bounded, stoppable and observable.

## Request bodies (2232)
- `Transfer-Encoding: chunked` request bodies (as Envoy and streaming SDKs send them) are decoded within the
  endpoint's existing body limit (413 past it). Chunk extensions and trailers are accepted and ignored.
- A request naming both `Transfer-Encoding` and `Content-Length`, any coding other than exactly `chunked`, a
  chunked GET, or a malformed chunk size is refused with 400.

## Admission and health (2247, 2262)
- At most 9 inference requests (`POST` chat completions, completions, messages, embeddings) are in flight
  (running or waiting for the engine). A tenth gets `503 engine_busy` with `Retry-After: 2`.
- `/health` still answers liveness and adds `busy`, `queued` (in flight minus the one running), `in_flight` and
  `stopping`. While the engine is stopping it answers `503` with `status: "stopping"`.
- A connection that arrives past every connection limit gets a short `503 engine_busy` instead of a reset
  (the unread request is read out first so the close is not a reset).

## Stopping (2264)
- `LocalModelServer.drain(seconds:)` marks the engine stopping, refuses new inference requests, waits up to
  `seconds` for running requests, then cancels the rest; a cancelled stream ends with its terminal
  `request_cancelled` error event (never `[DONE]`). The engine's stop path drains for 1 s before closing the
  listener and releasing the model; the stop deadline is 3 s.

## Disconnects (2266)
- A client that closes the connection of a request cancels it (the existing hang-up watch); generation stops and
  its admission slot and connection permit are freed within a second.

## Executed
- `swift test --filter EngineServerHardeningTests` (10 tests pass; synthetic responder, raw sockets).

## Unknown fields, metrics, key, readiness (2259, 2268, 2284, 2256)
- Unknown top-level request fields are ignored and logged once per distinct name per session (sampling controls and
  supported fields are never warned).
- `orvletEngineMetricsFile` (Settings, Model library) opts in to one JSONL line per request with token counts, time to
  first token, decode rate and finish reason; it never contains prompt or output text.
- The engine access key lives in `access-key` (0600), is compared in constant time and is never logged.
  `rotateAccessToken` replaces it live; the old token is refused at once.
- A load is ready only after the checkpoint manifest `model_id` matches and a one-token generation succeeds; a
  failure names the failing check.

## Flint protocol (2208, 2211, 2214, 2217, 2229)
- A tool result's protocol markers (`<tool_response>`, `<tool_call>`, `<arg_key>`, `<arg_value>`, `<think>` pairs and
  `<|`) have their `<` written as `&lt;` before the template renders them.
- The grammar refuses the literal `</tool_call>` inside any string argument.
- Truncated reasoning is reasoning only: empty content, reasoning in `reasoning_content` or a `thinking` block,
  finish `length` / `max_tokens`, in all four modes.
- A turn whose only call sits inside the reasoning ends `tool_call_in_reasoning`; the agent shows a retryable error.
- Integer arguments replay as integers (30000, never 30000.0).

## Executed
- Real Flint (`ORVLET_ENGINE_TEST_FLINT_FOLDER="$ORVLET_LOCAL_MODELS_DIR/RecursiveSI--flint-int4"`, 2026-11-04 receipt `docs/parity-workstreams/receipts/row2262-20261104-l21/`): `EngineServerHardeningTests` (10/10), `EngineServerSecretsAndMetricsTests` (6/6), `EngineReadinessAndFieldsTests` (4/4), `FlintServerRealHardeningTests` (3/3: `FLINT_2232` chunked chat answered and `TE+CL` refused 400; `FLINT_2247` 16 simultaneous connections answered `[200 x 9, 503 x 7]`; `FLINT_2262` 9 in flight, 10th refused `503 engine_busy`, `/health` reports `busy: true, in_flight: 9`, and `FLINT_2266` disconnect frees all slots in `0.0964 s`), `FlintPromptRenderRealModelTests` (2/2), and `FlintServerProtocolRealModelTests` (5/5: `FLINT_2211` adversarial argument `{"text":"</tool_call >"}` with `tool_grammar: "armed"`, `FLINT_2214` truncated reasoning returns 81 reasoning chars identical across all 4 modes with empty text content and `finish_reason: "length"` / `stop_reason: "max_tokens"`). Total: 30/30 tests across 6 suites pass.
- Row 2211 adversarial generation (2026-10-30, installed 2026.10.30 engine, real `RecursiveSI--flint-int4`): prompts spelled
  the closer with JSON escapes, HTML entities or split character lists (so the template could not strip a literal control token); the
  model's reasoning decoded it and intended `</tool_call>`, while every response returned one `tool_calls` turn whose `note` argument
  never contained the literal closer (`</tool_call >`, `</tool_call</tool_call</tool_call`, `</tool_call >`) and `usage.tool_grammar` was
  `armed`. One character-list prompt returned HTTP 502 (refused); no scenario produced a second call.
- Synthetic: 62 targeted tests pass alone. A whole-package `swift test` run failed in unrelated suites (an MLX file-read fatal error) and several timing tests under load; not triaged.
- `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm check:english` clean.


The optional metrics file derives decode_tokens_per_second from the request meter's completed
prefill-to-last-output interval and actual output count, matching the server timings object. It
records decode_rate_basis = server_phase_timing. Without a reported prefill boundary this field
is absent; a burst of buffered visible content near request completion must not become an
inflated model decode rate. Counts and time-to-first-visible-token remain available separately.
