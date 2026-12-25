# MLX continuous batching (parity row 1120)

Status: the native loader and API generator wire the decode driver for eligible MLX profiles. Real-model equality, throughput, cancellation, bounded latency, memory pressure, model switch and restart are covered by `MLXBatchingGoalRealModelTests` and the engine-process test `tests/orvlet-engine-mlx-batching-process.test.ts`; packaged-app qualification remains a separate gate.

The parity ledger row 1120 describes multiple parallel subagent queries sharing GPU forward passes. The vMLX reference advertises continuous batching in its [upstream feature list](https://github.com/jjang-ai/vmlx#features). Orvlet's existing llama.cpp GGUF batcher and one-shot System One candidate-score batch are separate paths and do not establish batched MLX text generation.

## Behavior and configuration

- MLX continuous batching is opt-in through the existing model `parallel` load setting (1–8). The default remains one request, preserving the current single-request path. Orvlet's Engine presets expose it as "Parallel requests".
- With `parallel > 1`, concurrent eligible requests for the same loaded MLX language model share a scheduler. Prompt preparation stays request-local; each prompt chunk is its own forward, run between the decode steps of the other requests. After prefill, each decode step combines the active requests' next-token rows into one MLX model forward call. Two prompts' chunks are not combined into one forward.
- The model, its settings, and `ModelContainer` remain one resident instance. Requests for other models, profile mismatches, loads, unloads, embeddings, image generation, and other exclusive engine work keep the existing exclusive turn.
- A model is eligible only when its runtime-produced text KV-cache topology can represent independent batch rows and positions. The implementation inspects the actual model cache rather than inferring support from its repository name. Recurrent, hybrid, rotating/sliding, unsupported quantized-cache, vision, and audio paths stay on their existing behavior unless separately qualified.
- Cache type inspection alone is not a batch capability proof. The pinned MLX Swift LM's `BatchPositionedKVCache` hook supplies per-row RoPE offsets, and `KVCacheAttentionProtocol` lets a cache own a layer's attention. Eligibility requires the exact pinned `Qwen2Model`, `Qwen3Model` or `LlamaModel` type, `KVCacheSimple` layers, and a load-time trace: one two-row decode graph is built (not evaluated) over probe caches, and every layer must read per-row positions from its cache and attend through it exactly once. A model that attends over a dense `update` result is refused.
- The shared wrapper changes only the model forward call: each request keeps the existing tool-call parser, guided output, stop handling, log-probabilities, reasoning controls and sampler. Media is refused for these text-only models. Draft/MTP models, adapters and quantized cache policies are refused at load when `parallel > 1`. Cache warming is refused while this profile is loaded. No hidden serial fallback reports a shared step.

## Ownership and ordering

- `EngineModelHost` owns model selection, preset resolution, and the existing priority/arrival turn gate. It admits only requests bound to the exact loaded model profile as shared MLX turns, preserving the existing owner/caller-scope caps and the background cap (`specs/orvlet-engine-serving.md`, "Priorities").
- The per-model `NativeMLXEngine` owns one `MLXDecodeBatchDriver`. That driver is the only owner of queued jobs, task continuations and aggregate counters; each job keeps its generation pipeline and its own cache rows, sampler history, generated tokens and cancellation. No renderer or parallel inference service has a second accepted queue.
- `ModelContainer.perform` remains the only path to the loaded model. The pinned MLX LM implementation holds its `SerialAccessContainer` lock for the entire awaited `perform` closure, so independent per-request `perform` calls cannot reach a shared model wrapper at the same time. One perform-owned driver therefore coordinates the admitted requests and their token iterators inside that protected closure. Model weights and mutable cache objects never escape the closure.
- Admission order is Host turn-gate priority/aging then arrival order. Within an admitted batch, every request remains a distinct row with its own cache position, token history, seed/sampler, output limit, cancellation, and stream. A combined forward pass is the only shared state.
- New work may join between decode steps up to the loaded slot capacity. A decode step waits at most the 4 ms coalescing window, and only for rows of the previous step that have not come back yet.
- Each request's result is delivered only to its own continuation. Cancellation removes that row and releases its admission/memory ticket after outstanding Metal work synchronizes; it cannot cancel or complete a sibling row.

## Cache and memory invariants

- Prompt preparation builds each request's existing request-local cache without padding it to a sibling's prompt length. In a decode microbatch each row writes its next key and value into its own cache and attends over that cache alone with its own RoPE position; nothing is copied into a shared or aligned tensor and no padding exists. The next decode position is each request's true token count.
- A cache row can rejoin a later batch without copying tokens or attention state between requests. Cache identity includes the existing request cache partition. No prompt or KV state is shared across caller partitions unless an already-qualified cache contract explicitly permits it.
- The engine's MLX turn admission continues to reserve each live request's memory before its work. The load's context fit accounts for `parallel` active cache rows (one live cache each), not just one row. If the complete requested capacity cannot fit, the load is refused with a resource-pressure error rather than overcommitted. A request whose own admission does not fit is refused before any model work; running rows keep their reservations.
- A failed combined step must leave every request either with a valid row cache and its own continuation, or with a surfaced error. The implementation never reuses a partially mutated cache as if the step had succeeded.

## Failure and migration

- `parallel: 1` continues to use the current `NativeAPIGeneration` path.
- `parallel > 1` is refused for a model whose actual cache topology or traced forward fails the batch capability probe. Existing settings and model data are not migrated or deleted.
- Invalid requests, cancellation and model changes keep their existing error and stale-model rules. Unsupported models retain their serial profile.
- No credentials, network behavior, tool approvals, persistence, or model artifact content changes.

## Acceptance

- Deterministic scheduler tests show bounded coalescing, slot capacity, FIFO within the already admitted priority, row identity, prompt-length bookkeeping, per-row completion/removal, cancellation isolation, failure cleanup, row-local attention equal to a one-row forward, and prompt chunks alternating with decode steps.
- A real cached MLX text model test uses the Local Model Server production request route with concurrent requests. It asserts more than one request row appears in an actual model forward call, all responses complete independently, unequal prompt/output lengths remain correct, a cancelled row does not cancel its peers, and serial versus batched greedy outputs match.
- `MLXContinuousBatchV153Row1120Tests.lateRequestJoinsActiveDecodeAndReusesShortRowsSlot` stages a late API request after an earlier decode step, then replaces a completed short row while a long row remains active. It requires later shared-forward counter increments and independent successful responses across both overlaps.
- `MLXBatchingGoalRealModelTests` and `tests/orvlet-engine-mlx-batching-process.test.ts` measure aggregate throughput against one-at-a-time decoding with equal greedy outputs, the release of every reservation after a cancelled row, the longest pause of a running row while a long prompt is read, refusal under a lowered memory limit without leaks, a model switch that waits for the batch, and an engine-process restart that starts with clean counters.
- `apps/orvlet-cli/packages/bootstrap/test/subagent-batching-real-model.test.ts` covers concurrent agent tasks end to end: the real protocol agent (desktop surface, disposable home) is asked to launch three subagents in one reply against a real engine process loaded with `parallel: 3`, through a loopback relay that records request overlap. The Agent tool is offered only by the Full prompt, which needs a known window of at least 65,536 tokens (`specs/provider-neutral-models.md`, "Prompt size"), so the test loads a model trained for at least that window (default `mlx-community/Qwen3-4B-Instruct-2507-4bit`) at exactly 65,536 tokens and tells the agent the same window; it asserts the engine's loaded and trained windows rather than claiming a larger window than the engine holds. Only the Agent tool is approved. It requires a completed parent turn, successful model requests, at least three Agent tool calls, a final answer that reports all three subagent answers, at least two overlapping agent requests, engine running rows within capacity, a shared-forward counter that advances while two or more agent requests are in flight, and no row left running and every reservation back at its baseline afterwards. Overlapping HTTP requests alone do not pass it.
- Test support without `ORVLET_ENGINE_TEST_MODEL_HOME` is a skip, not runtime evidence.

## Row 1120 integration review checks

The row-specific acceptance must exercise continuous arrival, not just a one-time group of simultaneous requests:

1. Start a long generation, observe at least one real model forward, then enqueue another request while the first is still decoding. Record the request identities and row width at the actual `context.model` call; one later forward must contain both requests.
2. Let a short row finish while a long row remains active, then enqueue another request. A later forward must contain the survivor and the newly admitted row, proving the freed slot is reusable without restarting the batch.
3. Cancel one stream only after its row has entered a real forward. That request must stop receiving deltas and finish its own cancellation path; a sibling must continue to completion and must not inherit its token/cache state.
4. Exercise a request-specific generation error alongside a valid row. A bad row cannot leave a checked continuation unresolved or cause a successful peer's answer to be returned to the wrong caller.
5. Observe owner and gateway callers through the existing Host turn gate. The batch must not admit more than the configured shared capacity or bypass the gateway/per-caller caps; prompt-cache partitioning remains request-scoped even when rows share a matrix operation.
6. Keep the engine turn, wired-memory ticket, and cache state alive until the last Metal forward has synchronized. Unload/reload cannot invalidate a live batch, and a canceled row cannot make its slot appear idle before its in-flight model work has ended.
7. Report both aggregate submitted work and actual multi-row forwards. A queue length, shared-turn count, status label, or concurrent HTTP receipt by itself is not evidence of batching.
8. Use unequal prompt lengths and compare every row's logits or greedy output against an independent serial reference. This checks the model's actual attention call path and per-row positions; equal-length prompts alone cannot prove row isolation.

The checked-out MLX Swift LM revision in `packages/desktop/native/orvlet-engine/Package.resolved` exposes `BatchPositionedKVCache` as a `batchOffset` protocol and `ropeOffset` adapter (`Libraries/MLXLMCommon/RoPEApplication.swift`) and `KVCacheAttentionProtocol` for cache-owned attention (`Libraries/MLXLMCommon/KVCache.swift`, routed by `attentionWithCacheUpdate`). It does not provide a concrete batched cache. Per-row offsets use the general RoPE kernel (one offset per row), which also avoids the pinned core's single-offset `rope_single` defect on batches of one-token rows (see the row 1200 fix). Qwen2, Qwen3 and Llama pass `cache?.first` to the single-cache `createAttentionMask` overload, which delegates to the cache's `makeMask`; the batch view returns no mask because each row attends alone.

## Integrated path

`NativeMLXEngine.load` qualifies the actual unwrapped model and all
`KVCacheSimple` leaves before recording the parallel profile. Context fitting
scales cache and working memory by the requested slots. `respondToAPI` preserves
the Host shared turn, reserves each request, then submits its existing generator
inside the driver's single container lease. The driver admits at most the slot
limit, builds each forward under its exclusive lease (prompt chunks evaluated before release, decode steps pipelined as in row 678), drains before unload and
retains cumulative counters. Completed snapshot reuse for owner-local explicit partitions uses the single
cache owner as described below. Persisted caches and ordinary lookup speculation
pause for this profile; the serial path retains them.

## Completed prefix integration successor

Row1280 connects eligible owner-local explicit partitions to independent copies
of completed snapshots in the existing NativePromptReuse owner. Active rows use
separate admissions; clear and retention reservations remain fenced. Persistence
and prompt lookup remain paused for this batch profile. The existing model-backed
concurrent prefix/output acceptance is required in the combined native wave.
