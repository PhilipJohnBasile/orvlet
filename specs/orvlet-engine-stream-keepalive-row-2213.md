# Orvlet Engine: streaming keepalives during a long prefill (row 2213)

## Product rule

A streamed request whose prompt takes longer than the idle interval to prefill receives a keepalive at least every
15 seconds, without `return_progress`, so a client with a 60 s body timeout completes it. The idle interval is 10 s
(`EngineStreamKeepalive.interval`). Each dialect uses its own harmless frame:

| Route | Keepalive |
| --- | --- |
| `/v1/chat/completions` | a `chat.completion.chunk` with `delta: {}` and `finish_reason: null` |
| `/v1/completions` | a `text_completion` chunk with `text: ""` |
| `/v1/messages` | an `event: ping` frame |
| `/v1/responses` | a `response.in_progress` event |

## State ownership

- `LocalModelStream.keepaliveEvents()` (EngineStreamKeepalive.swift) owns the clock: it yields a `.tick` when no model
  event and no earlier tick came for the whole interval, so the longest silence is the interval. A fast reply never sees
  a tick.
- Each route owns its frame and the write; there is one writer per connection.
- The event stream begins with the first event or the first tick. Before it begins an error is an ordinary HTTP status;
  after it a failure is the dialect's terminal error frame, as for any other stream already under way. The opening frame
  (`role` chunk, `message_start`, `response.created`) always precedes the first keepalive.

## Acceptance scenario

A responder stays silent for 1.6 s with a 0.2 s interval and the client reads with a 0.7 s receive timeout: each
route completes, carries at least four keepalives, never goes quiet for 0.6 s, and one opening frame; a 20 ms reply
carries none; a failure after the keepalives is an in-stream error frame without `[DONE]`.

Tests: `StreamKeepaliveRow2213Tests`.

## Executed

- `swift build --build-tests` then `swift test --skip-build --filter StreamKeepaliveRow2213Tests`: 6 tests pass (chat,
  messages, responses, completions during a 1.6 s silent prefill with a 0.7 s client timeout; a fast reply sends none;
  an error after keepalives is an in-stream error frame).
- Regression, same runner: EngineServerHardeningTests (20), LocalModelServerTests (4), RequestCancellationTests (6),
  ResponsesWebSocketTests (8), StoredResponsesAndCompletionsTests (13), ContextOverflowWireTests (2), KeepAliveTests (5),
  OllamaCompatibleAPITests (11) pass.
- Real weights, `StreamingRealModelRows2213_2258_2261Tests/aPrefillOverThirtySeconds…` with
  `ORVLET_ENGINE_TEST_LONG_PREFILL_FOLDER=~/.orvlet/models/mlx-community--Qwen3.8-27B-4bit`, a 2200-repeat prompt, the
  default 10 s interval and a client body timeout of 20 s: chat completions prefill 61 s, 7 keepalive frames, longest
  silence 10.0 s; messages 60 s, 5 pings, 10.0 s; responses 59 s, 5 in_progress events, 10.0 s; every request completed.
  Qwen3-8B-4bit prefills the same prompt in 19-20 s (its 40k context cannot hold a longer one), so it cannot prove the
  30 s case; Qwen3.8-27B-4bit is the smallest model on disk that does.

## Not run

- A client with a literal 60 s timeout (the real run used 20 s against a 60 s prefill, a stricter ratio).
- `/v1/responses` over WebSocket and `return_load_progress` streams: unchanged, they keep their own framing.
