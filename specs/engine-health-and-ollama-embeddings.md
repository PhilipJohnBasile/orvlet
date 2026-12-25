# Engine health and Ollama embeddings

Ledger rows 574 and 622. Extends `orvlet-engine.md`,
`orvlet-engine-structured-output.md` and `orvlet-engine-lan-sharing.md`.

## Ownership and admission

Both routes use the existing loopback listener, exact Host check, browser Origin
refusal and token validation. They do not expose a new listener, token or account.
The native `EngineModelHost` remains the only configured/resident embedding owner;
requests use its existing arrival-order gate and recheck the selected encoder
after waiting. Main, the UI and HTTP adapters own no parallel accepted state.
No persistence migration or new setting is required.

## Health

Authenticated `GET /health` (trailing slash allowed) returns
`{"status":"ok","service":"orvlet-engine","version":"…"}`. This means that
the listener admitted and answered the request. It does not claim model readiness,
available memory or successful inference. No model is loaded, discovered or
selected; it succeeds with an empty home and no configured encoder. Other methods
receive 405. Stopped listeners have no health response. Existing connection limits
still apply; this is not an out-of-band emergency listener.

## Ollama embeddings

`POST /api/embed` (trailing slash allowed) accepts a model id and `input` text or
an array of up to 64 texts, at most 64 KiB combined UTF-8 content and 192 KiB
encoded JSON. It serves only the encoder chosen through **Use for embeddings**.
The configured encoder may load on first use; requests never choose another
encoder or unload/replace the chat model. No configured encoder is 400; a different,
missing or non-encoder id is 404. Names are exact native Library ids.

Missing/null input, an empty scalar string, or an empty array is a preload/lifetime
request. It uses the same owner and returns an empty `embeddings` array with zero
encoded tokens. Empty strings inside a batch retain their position and encode the
tokenizer's real boundary-only input; Ollama text whitespace is preserved. These
behaviors do not relax the existing OpenAI/knowledge nonempty-input contract.

- `truncate` is a boolean, default true. True encodes the first complete token
  window, preserving the tokenizer's boundary tokens. False rejects an input that
  exceeds that window with 400. No silent window averaging occurs on this route.
- Optional `dimensions` is a positive integer up to 4096. Values below the native
  dimension select that vector prefix and L2-normalize it, following Ollama's
  explicit reduction behavior; values at or above the native dimension return the
  native vector. The OpenAI route's native-dimension-only contract is unchanged.
- `keep_alive` is seconds as a JSON number or a duration string (`h`, `m`, `s`,
  `ms`, `us`/`µs`, `ns`, including composite durations). Zero releases only the
  encoder after the call; a negative duration keeps it resident until a later
  hint, configure, explicit unload or shutdown. A positive duration starts an
  encoder-only expiry at completion. Omission restores the existing app idle
  policy. It never changes the configured encoder or unloads/replaces chat.
- `options.num_ctx` is an integer token ceiling from 1 to 1048576 for this request, capped
  by the trained encoder window; tokenizer boundary tokens count against it.
  It controls truncation/refusal, not weight loading or a fabricated context size.
  The effective preprocessing choice participates in vector identity.

| Runtime option                                                                                | Capability                                                                                                                                          |
| --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `num_ctx`                                                                                     | Per-call input ceiling, at most the encoder's trained window.                                                                                       |
| Sampling (`temperature`, `top_p`, `top_k`, `min_p`, `seed`, penalties, `stop`, `num_predict`) | Refused: a deterministic sentence encoder has no generated-token sampler.                                                                           |
| `num_gpu`, `main_gpu`, `num_thread`, `num_batch`, `use_mmap`, `use_mlock`, `low_vram`         | Refused: the bundled MLX/GGUF encoder owns its Metal placement, admitted memory and execution configuration. No unsupported placement/timing claim. |
| Any other option                                                                              | Refused by name; never silently ignored.                                                                                                            |

- Success is Ollama JSON: `model`, `embeddings` (ordered finite L2-normalized
  vectors), `total_duration` and `load_duration` in measured nanoseconds, and
  `prompt_eval_count` for tokens actually encoded, including boundary tokens.
  Warm calls have zero load duration; total duration includes admission/load/work.
- Route failures use Ollama `{error: "…"}` and existing HTTP status mapping and
  Retry-After semantics. Transport admission errors retain the shared server shape.
  Request bodies, texts and vectors are not logged; metrics retain only model,
  status, timing and token counts.

The existing `/v1/embeddings`, knowledge embedding and rerank paths retain complete
token-window aggregation and their existing vector identity. The new per-call
policy is explicit below the same owner and participates in returned native vector
identity whenever it differs from complete-window aggregation. No embedding-vector
cache is introduced. A settings change while queued is revalidated before work;
cancellation and artifact validation remain in the existing encoder paths.

### Encoder lifetime and stale work

`request → existing owner gate → generation/selection check → candidate load →
recheck → resident commit → encode → recheck → apply hint → release gate`.
The owner captures a selection/library revision before admission, then a residency
generation after acquiring the gate and before loading. Configuration takes the same
exclusive gate: active work completes against its admitted identity before a changed
setting or library root invalidates both revisions and clears residency and hints.
Requests queued behind that change fail their stale-identity check without restoring
the old encoder. Detached
GGUF loading receives cancellation through its existing native control. Work in a
native embedding window remains cooperatively cancellable between windows.

Expiry takes the same gate and rechecks the exact generation and deadline. It
cannot release a model while a request owns a reference; queued calls/expiries have
normal arrival ordering. New accepted hints invalidate older timers. Explicit
Unload and shutdown release all models; ordinary chat idle unload preserves an
encoder with an explicit positive/pinned hint. A later embedding request with no
hint returns that encoder to the existing app idle policy. No timer or hint is
persisted across Engine restart.

The explicit idle-retirement hook follows the same owner gate even when only an encoder
is resident. It may retire an unhinted idle encoder without a chat slot, while preserving
active/queued work, positive/pinned encoder hints and pinned chat slots. It does not alter
the normal TTL timer or its configured duration.

## LAN boundary

The LAN allowlist remains unchanged. Both `/health` and `/api/embed` are known
Engine routes refused with 403 after LAN authentication. Existing LAN
`/v1/embeddings` behavior is preserved.

## Acceptance gates

Focused HTTP tests cover empty-host health without model/encoder admission;
missing/wrong token, Host and Origin; methods/trailing slash; input bounds/types;
single/batched embedding shape, timings and identity; truncate/reject policies;
unset/mismatched/missing/cleared encoder; shared error/Retry-After behavior; and LAN
denials. Existing `/v1` behavior and policy-specific native identity are regressions.

Real native acceptance uses a read-only copy of a cached encoder with pinned Hub
revision, hashes and retained license/provenance. Verify finite normalized vectors,
input order and semantic similarity, processed-token counts, long-input truncation
versus refusal, unchanged `/v1` full-window behavior, unchanged resident chat model,
and no-model health. Rebuild resources before claiming runtime parity. Model tests
without their explicit fixture are skipped and do not qualify the feature.

`scripts/verify-engine-health-embeddings.mjs [binary]` drives the real stdin control
protocol and authenticated HTTP listener in an isolated home/state directory. It
requires the existing read-only BGE and Qwen fixtures under
`/private/tmp/orvlet-parity-fixtures`, records the binary/model hashes and semantic
and token measurements in `receipt.json`, verifies the encoder file is unchanged,
and closes the process after success or failure. Its five-minute watchdog bounds
the run. The default binary is the rebuilt desktop resource executable.

## Status values (row 2713)

`GET /health` also returns `uptime_seconds` (since the local server started listening) and, when the responder unloads idle models, `keep_alive_seconds` (the engine's idle-unload setting; 0 means no limit). The engine status RPC returns `uptimeSeconds` beside `idleUnloadSeconds`, and the Local models engine card shows "Engine <version> · up <time> · models unload after <n> min idle" from those values. An older engine without `uptimeSeconds` shows only the keep-alive.
