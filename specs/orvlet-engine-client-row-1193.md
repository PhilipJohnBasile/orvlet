# Embeddable Orvlet Engine client for isolated tools (row 1193)

## Goal

Ledger row 1193 was revised in v239 from "Pure Rust Embeddable Inference Micro-Engine" to a small
typed, embeddable native client that isolated command-line and edge tools on this Mac use to send a
bounded request to the user's existing, explicitly selected Orvlet Engine. It is a client, not a
second engine: it adds no model runtime, model state or memory owner (see
`specs/pure-rust-inference-row-1193-scope-2026-09-30.md` for why a second engine stays out).

The package is `packages/desktop/native/orvlet-engine-client`:

- `OrvletEngineClient`, a Swift library product with a typed request/response API.
- `orvlet-engine-client`, a command-line tool built on that library that any program can run over
  standard input and output (the public stdio caller).

## Ownership and request path

```text
isolated tool (embeds OrvletEngineClient, or runs orvlet-engine-client over stdio)
  -> POST /v1/chat/completions, streamed (loopback Engine API-key gateway, Bearer key,
     X-Orvlet-Model-Load: never)
  -> the model the user already loaded in Orvlet Engine
  -> validated text, finish reason and usage
```

- Orvlet Engine (supervised by Main, or the `orvlet engine up` daemon) owns models, memory admission
  and generation. The key gateway (`specs/orvlet-engine-api-keys.md`) owns key checks, scopes, rate
  limits, `X-Orvlet-Model-Load: never` and the cancellation of a generation whose client hung up.
- The client owns one bounded request at a time. It never starts or stops the Engine, never loads,
  replaces or unloads a model, never spawns a process, never stores or logs a key, never retries and
  never falls back to another endpoint, model or hosted service.

## Explicit selection

A request is sent only with all three of:

- an endpoint: `http://127.0.0.1:<port>/v1`, `http://localhost:<port>/v1` or `http://[::1]:<port>/v1`
  (port 1024–65535, no user, password, query or fragment);
- a gateway key: a named key `orvlet-key-<16 hex>-<64 hex>` (scope `inference`) or an agent key
  `orvlet-agent-<64 hex>`. Orvlet's private per-process Engine token is never accepted;
- the id of the model to use, which must already be loaded (keys never load a model).

There is no discovery, default endpoint, default model or environment fallback.

## Budget

Every request is bounded before any connection is made; a request outside the bounds is refused with
`invalid_request` and nothing is sent:

- 1–256 messages with roles `system`, `user` and `assistant`, at most `maxInputBytes` of UTF-8 text in
  all (default 256 KiB, at most 1 MiB);
- `maxOutputTokens` 1–8192 (default 256), always sent as `max_tokens`;
- an optional `temperature` from 0 to 2;
- a deadline of 1–600 seconds (default 120). When it passes, the request is cancelled and fails with
  `deadline_exceeded`.

## Validated output

The client reads the server-sent events and accepts the answer only when:

- every event is a JSON chat-completion chunk, and a `model` field, when present, names the selected
  model;
- only text content is streamed; a reasoning or tool-call delta fails with `invalid_response`, because
  this client is text-only;
- the stream ends with `[DONE]` after a finish reason of `stop` or `length`;
- usage is present with `prompt_tokens` ≥ 1, `completion_tokens` ≤ `maxOutputTokens` and cached prompt
  tokens ≤ prompt tokens;
- the text is at most 4 MiB.

The result is `{text, finishReason, model, usage: {promptTokens, completionTokens, cachedPromptTokens}}`.

## Errors

Stable codes with English messages that never contain the key or a response body:
`invalid_configuration`, `invalid_request`, `engine_unavailable` (nothing listens at the endpoint),
`model_not_loaded` (404), `unauthorized` (401 or 403: an invalid, revoked or expired key, or a
missing scope), `engine_busy` (429 or 503), `http_status`, `engine_error` (the Engine ended the
stream with an error event; its message, at most 512 characters, is included), `invalid_response`,
`deadline_exceeded` and `cancelled`.

## Cancellation and cleanup

Cancelling the calling Swift task, or reaching the deadline, cancels the URL task, which closes the
gateway connection; the gateway then cancels the Engine generation, as for any client that hangs up,
so the Engine turn is released. Because the client loads nothing and starts nothing, a malformed,
unavailable, cancelled or over-budget request leaves no child process and no model owner behind; the
Engine keeps the model the user loaded.

## Stdio caller

`orvlet-engine-client` reads one JSON request line of at most 2 MiB from standard input:

```json
{"endpoint":"http://127.0.0.1:18123/v1","apiKey":"orvlet-key-…","model":"mlx-community/Qwen3-0.6B-4bit",
 "messages":[{"role":"user","content":"Hello"}],"maxOutputTokens":64,"temperature":0,"deadlineSeconds":60}
```

Unknown fields are refused. The key travels only on standard input, never in arguments or the
environment. The tool writes exactly one JSON line to standard output, `{"ok":true,"result":{…}}` or
`{"ok":false,"error":{"code","message"}}`, and exits 0 on success, 1 on a request failure, 2 on
invalid input and 130 when cancelled. It watches its parent process with a kernel process-exit
notification: when the program that started it exits (or is killed), the tool cancels the request
and exits, as it does on SIGINT, SIGTERM and SIGHUP, so it never outlives that program. End of
standard input after the request line is normal (`echo '{…}' | orvlet-engine-client` works).

## Dependencies and license

Apache-2.0, like the rest of Orvlet's own code. The package depends only on the Swift standard
library and Apple's Foundation from the macOS SDK; it declares no package dependencies and adds no
third-party code. It needs macOS 14 or later (the desktop app itself requires macOS 27). It makes no
network request except to the configured loopback endpoint and has no telemetry.

## Verification

- `swift test` in the package: endpoint, key and model validation; budget refusals before any
  connection; streamed text, usage and finish-reason validation; refusal of reasoning and tool-call
  deltas, a wrong model, missing usage, over-budget usage and a missing `[DONE]`; status mapping;
  cancellation and the deadline closing the connection; the stdio request parser.
- `tests/orvlet-engine-client-live.test.ts` runs the built `orvlet-engine-client` and the minimal
  consumer in `Examples/MinimalTool` against the real `orvlet-engine` binary started with Main's own
  process starter, a named key created by Main's own key store and a Qwen3 MLX model already on disk.
  It checks a validated answer with usage; a malformed request, an unloaded model, an unavailable
  Engine, a cancelled request (SIGTERM, and separately the death of the tool's parent process) and
  an over-budget deadline each fail with their code, leave no client process running, and leave the
  Engine idle with the user's model still loaded and able to serve the next request. The answer is repeated inside a `sandbox-exec` profile
  that allows only loopback network connections. It is skipped without the built client, the Engine
  binary or the model.

## Verification record (10 October 2026)

JSON numbers are read with a Core Foundation boolean check: on Darwin a decoded `0` or `1` also
bridges to `Bool`, so a plain `is Bool` test refused choice index 0, usage counts of 0 or 1, and
`temperature` or `maxOutputTokens` of 0 or 1. The tool's parent-exit and signal handlers are
`@Sendable`, so they do not inherit the main actor while running on a global dispatch queue.

Executed:

- `swift test` in the package before the repair: 10 tests, 8 failures (choice index 0 refused). After
  it: 10 tests, 0 failures, including new regressions for 0/1 numbers and refused JSON booleans.
- `swift build -c release` of `orvlet-engine-client` and of `Examples/MinimalTool`.
- `tests/orvlet-engine-client-live.test.ts` with `ORVLET_ENGINE_TEST_BINARY` set to the release
  `orvlet-engine` built from the same commit, and `mlx-community/Qwen3-0.6B-4bit` from the local
  Hugging Face cache: 1 test, pass. Results are in
  `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1193/`.

Not run: the repository-wide type check, lint and architecture gates (the controller runs them after
merging); the Orvlet desktop app (the client does not involve it); any model other than Qwen3-0.6B.
