# Orvlet Engine: preallocated token ring for streaming (row 1276)

Ledger row 1276 asks for a preallocated circular buffer that carries generated tokens to the
streaming consumer without per-token overhead. This spec covers the Orvlet Engine's serial MLX
raw-token path, the path an ordinary chat request without tools takes
(`NativeAPIGeneration.rawTextTask`).

## Before

mlx-swift-lm's `generateTokenTask` ran the token loop on its own queue and yielded every token into
an unbounded `AsyncStream`. A pump task read that stream, detokenized and yielded text chunks into a
second unbounded `AsyncStream`, which the request loop read. Neither stream applied backpressure:
when the consumer fell behind, both buffers grew.

## Design (`NativeTokenRing.swift`)

- `NativeTokenRing` holds a fixed number of token IDs (`Int32`) in storage allocated once, when the
  request starts. The default is 1024 tokens (4 KiB). The capacity is fixed for the request and
  must be 1 to 65,536.
- One producer, the token loop, writes. When the ring is full the producer blocks on a condition
  variable until the consumer has read. Generation waits; no token is dropped or overwritten.
- One consumer, the request's stream, reads tokens in batches of up to 256 into a buffer allocated
  once. When the ring is empty it suspends on an unsafe continuation, which needs no heap allocation,
  until a token arrives or the ring ends.
- `close()` ends the ring after the last token; tokens already written are still read. `cancel()`
  ends it at once from either side: a blocked producer wakes, its write fails and the loop stops.
  A waiting reader wakes.
- `NativeRingTokenLoop` is the token loop on its own serial dispatch queue, off the cooperative
  pool, since a full ring blocks it. It keeps mlx-swift-lm's raw-token semantics:
  - cancellation is checked before every step;
  - the model's end-of-sequence tokens (configuration, tokenizer and extra end tokens) and the
    unknown token end the answer and are not delivered;
  - `maxTokens` gives `length`;
  - the same `GenerateCompletionInfo` timing receipt is produced;
  - the Metal stream is synchronized before the task ends.
- The events stream is pulled (`AsyncStream(unfolding:)`): each `next()` reads from the ring,
  detokenizes, and returns the next text chunk, so the ring is the only buffer between the token loop
  and the request loop. The receipt is returned after the ring ends and the loop task has returned,
  including when a stop sequence cancelled the loop early.
- Cancelling the request, the consumer stopping at a stop sequence, an error in the request loop and
  the declared benchmark producer fault all cancel the ring and the loop. The joined producer task the
  request awaits ends only after the Metal stream has synchronized, as before.

## Scope and limits

- The ring removes per-token allocation and unbounded buffering between the token loop and the
  request loop. Text chunks are Swift strings, and most single-token chunks fit Swift's inline small
  string with no allocation. The request loop's snapshot callback, the model host's
  `AsyncThrowingStream` of deltas and the SSE writer are unchanged. That stream still buffers if an
  HTTP client reads more slowly than the request loop produces.
- The tool-protocol, Harmony, prompt-lookup, speculative (draft, MTP, DFlash) and GGUF paths keep
  their existing streams. GGUF already hands only the newest text snapshot across
  (`bufferingNewest(1)`).
- No user-visible speed claim is made: the loop does the same model work per token. Backpressure
  bounds memory when a consumer stalls.

## Verification

- `NativeTokenRingRow1276Tests` (no model):
  - order through many wraparounds: 20,000 tokens through an 8-token ring in 3-token reads;
  - a full ring makes the producer wait and drops nothing;
  - cancellation wakes a blocked producer and a waiting reader, and buffered tokens are still read;
  - steady state allocates nothing per token: libmalloc's `malloc_logger` hook counts allocations on
    all threads while 199,000 tokens move after warm-up, and the bound is under 200;
  - a negative control shows the counting hook sees allocations.
- `NativeTokenRingRow1276ModelTests` (real `mlx-community/Qwen3-0.6B-4bit` when
  `ORVLET_ENGINE_TEST_MODEL_HOME` holds it):
  - the ring-backed stream's token IDs and text equal a plain synchronous greedy `TokenIterator` loop
    over the same prompt, with the default ring and with a 4-token ring and a consumer slower than
    decode; the latter shows producer waits and a peak of at most 4;
  - a streamed `/v1/chat/completions` answer equals the non-streamed one.
- Existing raw-path suites: `EngineStageClocksTests` (raw-token stage clocks and the injected
  producer fault), `LocalStopSequencesTests` and `StopSequencesModelTests` (stop sequences cancel
  the loop and still report the token count), and `RequestCancellationTests`.
