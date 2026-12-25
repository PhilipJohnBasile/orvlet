# Orvlet Engine: context shift and the rolling GGUF prompt cache

Part of the Orvlet Engine (`specs/orvlet-engine.md`); follows the loopback API's security model and
the cache partitions of `specs/orvlet-engine-cache-and-reasoning.md` unchanged. Ledger rows 1103
(context shift past the context limit), 1106 (shifting the key/value cache instead of re-reading the
prompt) and 1342 (a rolling prompt cache across turns by shifting token positions). Reference (read,
not copied): llama.cpp's server `--context-shift`, `n_keep` and `--cache-reuse`.

## Context shift (rows 1103, 1106; GGUF)

- A load setting **`contextShift: true`** (control `load`, presets, Load options; default off, as in
  llama.cpp). Only GGUF models: an MLX load with it is refused (MLX's caches keep positions baked
  into their rotated keys and the pinned MLX Swift LM cannot re-rotate them). A GGUF model whose
  llama.cpp memory cannot shift (`llama_memory_can_shift` false, for example recurrent state) is
  refused with the reason at load.
- With it, a request is no longer limited to the context: when the next token would not fit, the
  engine keeps the first `n_keep` tokens, discards half of the tokens after them
  (`llama_memory_seq_rm`) and moves the rest down (`llama_memory_seq_add`, which re-rotates the
  cached keys inside llama.cpp): the kept keys and values are **reused, nothing is evaluated again**.
  Generation then continues. The output limit is still the request's `max_tokens` (at most 32,768).
- A prompt that does not fit is **truncated** the way llama.cpp does: the first `n_keep` tokens are
  kept, then the last part of the prompt in blocks of half the free context, so the prompt fills at
  most half the context. Without `contextShift` such a prompt is refused as before.
- `n_keep` (llama.cpp's request field, accepted by `/v1/chat/completions` and `/v1/completions`): the
  tokens at the start never discarded; -1 keeps the whole prompt (then only generated tokens are
  discarded, and a prompt that does not fit is refused). A value above the prompt is capped at the
  prompt. A beginning-of-sequence token is always kept.
- **Default for chat requests: the system prompt and tools are kept.** When a chat request sends no
  `n_keep`, the engine keeps the prefix up to the first message that is not a system message: it
  renders the leading system messages with the request's tools through the same template path as the
  request (the isolated renderer when the chat template is edited), without a generation prompt,
  tokenizes it and keeps its common prefix with the request's prompt. Unlike llama.cpp's default of
  0, a shift or truncation never silently drops the instructions or the tool definitions. When a
  shift or truncation is needed and that prefix leaves less than 64 tokens of room, the request fails
  with `context_too_large` ("the system prompt and tools fill the context ...") instead of dropping
  them. A raw completion (`/v1/completions`) has no system prompt: its default stays 0.
- Batched loads (`parallel`) shift each request's own sequence; prefix sharing is off with
  `contextShift`, because a shared cell has one position for all the sequences that use it.
- The response tells it in llama.cpp's `timings` object: `context_shifts` (shifts made),
  `n_discarded` (tokens discarded in all), `truncated` and `n_truncated` (prompt tokens dropped);
  the receipt (`LocalChatCompletion.contextShift`) carries `{shifts, discarded, truncated}`.
- **Orvlet shows it.** The engine monitor's request entries (and its log lines) carry
  `contextShifts`, `discardedTokens` and `truncatedPromptTokens`, shown next to the request's tokens
  on the Engine page. The agent's model adapter reads the `timings` fields into the turn's
  performance (`serverContextShifts`, `serverDiscardedTokens`, `serverTruncatedTokens`), and the
  turn footer then says "context trimmed" with the counts in its detail line.
- Observed 2026-09-30 (Llama 3.2 1B GGUF, 512-token context): a 53-token prompt generated 700 tokens
  with one shift discarding 255 tokens and the story continuing coherently; a 1,000-token prompt was
  truncated by 510 tokens and still answered "Red fox"; a batched load (2 slots) shifted both requests.

## Rolling prompt cache (row 1342; GGUF one-at-a-time loads)

- With the engine option `promptReuse` (on by default), a GGUF model loaded one at a time keeps the
  llama.cpp context of its last request, with the tokens its cells hold (prompt, generated tokens,
  after any shift), for that request's partition. The context's memory stays reserved with the
  governor while it is kept.
- The next request of the **same partition and context size** reuses it:
  1. the longest common prefix of the kept tokens and the new prompt is kept as it is;
  2. then, as llama.cpp's `--cache-reuse`, runs of at least 64 kept tokens that appear later in the
     new prompt are **moved to their new positions** (`llama_memory_seq_rm` of the gap,
     `llama_memory_seq_add` of the run) instead of evaluated again. This is what keeps the cache
     rolling when a conversation drops or shortens older turns, or when context shift discarded
     them;
  3. everything else is removed and the rest of the prompt is evaluated.
  The receipt's `cachedPromptTokens` (and `timings.cache_n`) count the tokens reused both ways.
- **Multi-partition warm KV session pool (GGUF).** When a rolling request for another partition
  arrives while a kept context is held, instead of discarding the previous partition's KV state,
  llama.cpp snapshots the populated sequence (`llama_state_seq_get_data`) into a bounded in-memory
  LRU pool (up to 4 partitions and 256 MiB total) and reuses the live `llama_context` when context
  dimensions match. If the incoming partition already has a warm slot with matching dimensions, its
  sequence is restored (`llama_state_seq_set_data`) before prefix matching — so background requests
  (title generation, memory extraction, subagents) or alternating conversations preserve turn-to-turn
  KV reuse without leaking tokens across partitions.
- `Clear cache` (all, or a named partition), turning prompt reuse off, unload, a model change and a
  batched load release and zero-fill both the active kept context and any matching in-memory warm
  slots (advancing `kept_epoch` and clearing the reservation). Only a request that ended normally in
  llama.cpp keeps its context or updates a warm slot.
- **llama.cpp and the engine never disagree about it.** When llama.cpp kept the context but the
  Swift side then fails (the request was cancelled right after generation, or its answer failed
  validation, or a warming call was cancelled), the engine adopts the kept context with the turn's
  reservation all the same, so statistics and `Clear cache` see it and its memory stays reserved.
  Every release (`Clear cache`, reuse off, another partition, unload) frees llama.cpp's kept context
  whether or not the engine was tracking one.
- `Clear cache` never waits for a running turn, warming call or slot operation on the model: one
  that arrives meanwhile is applied when that operation ends, so the context it would leave behind
  (all partitions, or the cleared one) is released instead of kept. `cleared` counts a kept context
  only when one was held when the clear arrived.
- One kept context for the model means a request of another caller replaces the previous caller's
  context; the replacement tells nothing of that caller's prompt (a caller only ever reuses cells of
  its own partition), only that the engine served someone, which any shared engine's timing shows.
- `GET /v1/cache/stats` shows it as the GGUF model's only entry (`format: "gguf"`, its partition,
  tokens and bytes) and counts GGUF lookups, hits and reused tokens like MLX's.
- Batched loads keep no context between requests (their sequences share one context per load).

## GGUF multimodal (`mtmd`) vision safety, leased serialization, and rolling KV prefix reuse

GGUF chat vision (`lab_gguf_generate_chat_multimodal`, sibling `mmproj*.gguf` projector) is separated
from Qwen3-ASR speech transcription (`lab_gguf_audio_transcribe`) inside `CLabGGUF`:

- **Explicit modality separation (`is_vision` vs `is_audio` / `has_media`).** `generate_rendered`
  never overloads an audio pointer to mean vision. `is_audio` applies only to PCM audio inputs;
  `is_vision` applies to RGB24 image inputs; `has_media` marks any `mtmd` turn.
  - **Control-token injection guard preserved for GGUF vision.** GGUF vision chat turns run the
    row-1694 prompt guard (`lab_guard_prompt_spans`) over message and tool content (excluding the
    attached `mtmd` media marker), isolating any content-origin control-token spellings as byte spans
    and tokenizing them as ordinary text via `mtmd_tokenize_from_parts(..., parse_special = false)`
    while keeping structural template tokens and media markers intact. Only speech transcription
    (`is_audio`) and unguarded raw prompts bypass the chat guard.
  - **Context shift stays off on multimodal turns (`!has_media`).** Shifting KV positions via
    `llama_memory_seq_add` across non-causal or M-RoPE image blocks is unsafe and remains disabled
    explicitly for multimodal inputs.
- **Leased exclusive serialization on batched GGUF loads (`parallel > 1`).** Multimodal GGUF turns
  bypass llama.cpp's continuous text batcher (`owner->batcher`), allocate a standalone
  `llama_context`, and invoke the non-thread-safe `mtmd` encoder (`mtmd_encode_chunk` /
  `mtmd_helper_eval_chunk_single`):
  - **Single serialization boundary:** `EngineModelHost.sharesTurn` refuses shared admission for
    multimodal requests on batched GGUF slots (`EngineTurnGate` acquires an exclusive turn, draining
    active shared text turns and queueing new ones), `NativeMLXEngine.respondToAPI` enters `beginBusy()`
    (rejecting any overlap with `sharedTurns > 0` or another exclusive turn with `busy_service`), and
    `lab_gguf_model::media_mutex` guards `mtmd` chunk evaluation as a native backstop.
  - **Governor memory lease:** On batched GGUF loads, a multimodal turn reserves
    `ggufTurnEstimate(selection)` through `core.reserveModelMemory(...)` before calling into
    `CLabGGUF` (just like a solo GGUF turn) and releases that lease immediately when the turn finishes
    (batched loads never keep a rolling context between requests). A tight budget refuses the turn
    with `resource_pressure` instead of allocating an unreserved context.
- **Rolling GGUF vision context reuse & atomic media-digest-gated KV prefix reuse (solo loads).**
  On one-at-a-time GGUF loads with `promptReuse` enabled (`!is_audio && !owner->batcher`):
  - **No context thrash:** Consecutive rolling vision (and mixed text/vision) turns reuse the live
    kept `llama_context` whenever dimensions are compatible (`kept_n_ctx == n_ctx`,
    `kept_n_batch == n_batch`, `kept_n_ubatch >= required_ubatch`, `kept_n_rs_seq == n_rs_seq`).
    Non-causal vision models whose image chunk requires a larger `n_ubatch` than the kept context
    cleanly recreate the context instead of failing decode.
  - **Cryptographic media digests:** Each RGB24 image bitmap is tagged via `mtmd_bitmap_set_id` with
    the lowercase hex SHA-256 digest of `"rgb24|<width>x<height>|"` followed by its tightly packed
    `width * height * 3` RGB24 bytes.
  - **Atomic chunk & position-gated prefix matching (`lab_gguf_media_cache.hpp`):** The kept
    sequence records both the flattened token timeline (`LLAMA_TOKEN_NULL` for media tokens) and
    ordered `media_spans` (`token_offset`, `token_count`, `pos_start`, `pos_count`, `chunk_type`,
    `non_causal`, `mrope`, non-empty `digest`), along with `total_pos` and `pos_max` (preserved
    through `warm_slots` on cross-partition swaps and zeroed/cleared on wipe/eviction).
    - A media chunk is reused only atomically when every metadata field and its non-empty SHA-256
      digest match identically at the exact same token offset and decoder position AND at least one
      subsequent token remains to evaluate for final logits. Missing digests never match.
    - `--cache-reuse` token-run shifting (`llama_memory_seq_add`) is never executed when either the
      cached or incoming sequence contains media spans.
    - KV trimming removes cells from `reused_pos` (decoder position units, distinct from token count
      for M-RoPE models) and verifies `llama_memory_seq_pos_max(memory, 0) < reused_pos`. Any
      mismatch, invalid span metadata, or position divergence clears sequence 0 and falls back
      cleanly to fresh prefill inside the reused context.
    - Text-only saved disk cache slots (`lab_gguf_kept_cache_info` / `export`) do not export
      multimodal KV states whose disk envelope does not store media digests.
- **Accelerated RGBA→RGB24 packing (`GGUFVisionSupport`).** Converting rendered 32-bit sRGB RGBA
  frames to tightly packed RGB24 uses Accelerate's `vImageConvert_RGBA8888toRGB888` directly into the
  destination `Data` buffer (with a bounds-checked unsafe-pointer stride fallback), producing output
  byte-identical to the scalar layout.

## Memory-pressure eviction for warm KV pools

Both local inference runtimes (`orvlet-engine` and `orvlet-foundation-models`) observe macOS
`DispatchSource.makeMemoryPressureSource` events and apply tiered eviction to idle warm KV state
without disrupting any in-flight request:

- **Non-disruption invariant.** An in-flight generation never has its live context, KV cache, or
  checked-out session mutated or freed underneath it. Eviction targets idle warm entries immediately
  and defers clearing an in-flight turn's resulting cache until that turn finishes.
- **`orvlet-engine` (GGUF and MLX), wired through `NativeResourceMonitor` → `EngineGovernor.record`
  and testable via `EngineModelHost.handleMemoryPressure(level:)` /
  `NativeMLXEngine.handleMemoryPressure(level:)`:**
  - **`.warning` (level 1):**
    - GGUF: evicts and zero-fills stashed in-memory `warm_slots` via `lab_gguf_trim_warm_slots`
      while keeping the active `kept` context intact (if idle) and never bumping `kept_epoch` (so
      an in-flight turn completes normally).
    - MLX: trims older idle prompt-cache entries in `reuse` (and any attached draft model's
      `reuse`), retaining at most the single most-recently-used idle entry while leaving running,
      staged, and batch-admitted partitions untouched.
  - **`.critical` (level 2):**
    - GGUF: evicts and zero-fills all stashed `warm_slots` immediately; if idle, also releases and
      zero-fills the active `kept` context (`clearGGUFKept(nil)` / `releaseGGUFKept()`, dropping
      its governor lease). If a GGUF turn is in-flight (`busy`), marks a deferred clear so the
      context is released when `finishOperation()` completes instead of remaining cached.
    - MLX: evicts all idle entries across `reuse` (and any attached draft model's `reuse`),
      releasing their governor reservations; if a turn is currently engaged, marks a deferred clear
      so no newly committed entry remains cached once the engine becomes idle.
    - Never unloads the resident model weights (preserving the existing critical-pressure invariant).
- **`orvlet-foundation-models` (`WarmSessionPool`):**
  - Observes macOS `DispatchSource.makeMemoryPressureSource(eventMask: [.normal, .warning, .critical], ...)`
    on a dedicated utility queue and exposes `WarmSessionPool.handleMemoryPressure(level:)`.
  - Checked-out in-flight sessions are already removed from the pool for the turn's duration and are
    never touched.
  - **`.warning`:** evicts idle warm sessions beyond the 1 most-recently-used entry and caps
    check-ins at 1 while warning pressure persists.
  - **`.critical`:** evicts all idle warm sessions immediately and drops returning sessions on
    `checkin` while critical pressure persists so finishing in-flight turns cannot refill the pool.
  - **`.normal`:** restores normal idle pool capacity (2 entries).

## Verification

- `ContextShiftModelTests.swift` (with `ORVLET_ENGINE_TEST_MODEL_HOME`, the Llama 3.2 1B GGUF at a
  512-token context): a request generating 700 tokens finishes with shifts reported and coherent
  output continuing past the limit; a 900-token prompt is truncated and answered; without
  `contextShift` both are refused or stop at the limit; `n_keep: -1` refuses the long prompt; an MLX
  load with `contextShift` is refused; a batched load shifts too.
- `RollingCacheModelTests.swift` (observed 2026-09-30): turn 2 of a conversation reused 48 of 230
  prompt tokens (turn 1's 46-token prompt and its answer); with the first turn dropped, the later
  turn was found further back and moved: 210 of 211 tokens reused; answers equal to fresh requests of
  other partitions; `Clear cache` released the context.
- The rolling cache: a second turn of one conversation reuses the first turn's prompt and answer
  (cachedPromptTokens close to the previous prompt plus answer); a conversation whose first turns
  are dropped still reuses the later turns by moving them (cachedPromptTokens > 0 with no common
  prefix beyond the system prompt); another partition reuses nothing; `Clear cache` releases it;
  answers with and without reuse are the same at temperature 0.
- `ServingModelTests.swift`: through the loopback API, a default GGUF load reuses a repeated
  prompt, `POST /orvlet/cache/clear` answers `cleared: 1`, llama.cpp's kept context is freed and the
  next identical request reports `cached_tokens: 0` with the same answer.
- `MemoryPressureEvictionTests.swift`: verifies tiered `.warning` vs `.critical` eviction across
  MLX `NativePromptReuse`, C++ `lab_gguf_trim_warm_slots` (LRU eviction, zero-fill, and invariant
  `kept_epoch`), `EngineModelHost.handleMemoryPressure(level:)` (including deferred clear while
  busy and governor lease release when idle), and automatic dispatch through `EngineGovernor.record`.
- `GGUFVisionTests.swift`: verifies Accelerate `vImageConvert_RGBA8888toRGB888` RGB24 packing matches
  the scalar reference byte-for-byte across odd/aligned dimensions; verifies atomic
  media-digest/position-gated KV prefix reuse (M-RoPE, multi-image, non-causal, digest/position/flag
  invalidation, context dimension & `n_ubatch` reuse compatibility, RGB24 SHA-256 digesting, and
  vision control-token span guarding preserving template framing and `<__media__>`); and verifies
  batched GGUF multimodal turns take exclusive `EngineTurnGate` turns and acquire/release a full
  `EngineGovernor` memory lease in `NativeMLXEngine`.
