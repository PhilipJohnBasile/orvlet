# MLX continuous batching (rows 678, 1120)

The Orvlet Engine may serve multiple requests on one loaded MLX text model when a
load explicitly sets `parallel` above one. Concurrent one-token decode forwards
run as one batched model call. Prompt prefill, tokenizer processing, sampling,
output parsing, stop handling, cancellation, and request accounting remain owned
by each request's existing generation pipeline. Prompt chunks run one forward at
a time between the decode steps of the other requests.

## Admission and ownership

- `parallel` is a slot limit, not an authentication or entitlement. The existing
  turn gate admits at most that many compatible requests, subject to its
  priority, background and caller fairness rules (`specs/orvlet-engine-serving.md`).
- Context fitting prices all requested slots before accepting the load: one
  live cache per slot. The driver enforces that capacity again while admitting
  late arrivals.
- The engine owns the loaded model and its batch driver. One driver holds the
  `ModelContainer.perform` lease while admitted requests execute, so another
  model operation cannot race those forwards.
- Every request has its own prompt cache, token iterator, sampler, response
  parser, cancellation state, and memory reservation. Batched forwards join
  only their model math; they never join request state or user data.
- Only compatible text-only full-attention MLX models can opt into batching.
  Qualification needs all three: the exact pinned `Qwen2Model`, `Qwen3Model` or
  `LlamaModel` forward type (Llama also serves Mistral checkpoints), unbounded
  `KVCacheSimple` layers from the runtime's own cache factory, and a traced
  two-row decode graph (built over probe caches, never evaluated) in which every
  layer reads per-row RoPE positions from its cache and routes attention through
  the cache exactly once. Sliding, recurrent, composite, quantized, and model
  bounded caches are refused. An unexpected runtime cache layout or call shape
  uses single-request forwards and does not increment shared batch metrics. A
  load without `parallel > 1` retains the existing serial behavior.

## Decode batching

- The batch coordinator collects ready one-token decode calls up to the loaded
  slot limit, then invokes the loaded model once with a batch dimension. It waits
  at most a short coalescing window (4 ms), and only for the rows of the previous
  step that have not come back yet; a row that has finished is dropped after one
  window, and a lone row with no expected peers goes at once.
- Each row carries its own RoPE offset. In the shared forward every layer writes
  each row's new key and value into that row's own `KVCacheSimple` and runs
  attention for that row over that cache alone (one fused attention call per
  row). No row is padded, aligned into a shared tensor, copied, or visible to
  another row, and no attention mask is built. The projections, norms and MLP
  run once for all rows.
- The model's batched logits are split back into the original callers. Each
  caller continues sampling and applying its own stop, tool, JSON/regex, log
  probability, and cancellation rules.
- Every decode forward's graph is built while the coordinator exclusively owns
  the base model; its evaluation is then scheduled asynchronously (pipelined),
  so the GPU runs step N while the rows sample, stream and submit step N+1 and
  the leader builds the next graph. Each row's later reads (its sampled token,
  its next forward) depend on that evaluation through the GPU stream, and each
  request's token loop synchronizes the stream before its cache, turn and memory
  reservation are released. Prompt chunks and other single-request forwards are
  still evaluated before the coordinator is released.
  `ORVLET_ENGINE_BATCH_PIPELINE=0` restores synchronous decode evaluation
  (measurement and troubleshooting). A cancelled row remains active until its
  operation unwinds; model unload waits for the complete perform-owned driver to
  drain.
- Status counters accumulate actual calls across successive drivers for the
  same loaded profile and reset only when that profile is unloaded: decode
  steps, shared steps, peak rows, `decodeRows` (rows summed over decode steps;
  divided by steps it is the mean batch width) and `exclusiveForwards` (prompt
  chunks and other single-request forwards).
- A single ready request can make progress without waiting. One request
  stopping or cancelling cannot cancel another row's forward.
- Status reports decode steps and shared decode steps from actual model calls.
  Configuration or an observed scheduler queue alone is not evidence of
  batching.

## Prompt chunks between decode steps

- For the qualified bases, whose prompt preparation is `LLMModel`'s own, the
  batch view runs the serial prompt boundary's fixed schedule (fixed-boundary-v4:
  same step size and chunk edges, and for a prompt longer than one step a last
  chunk that stops one token short), but each chunk is its own forward that is
  materialized before the model is released. The prompt's final token is the
  request's first one-token forward and so joins the other rows' shared decode
  step. A prompt therefore forwards exactly the shapes it forwards on a serial
  load. (Before 2026-10-24 the batch view sent the whole remainder in one forward,
  so a prompt longer than one step could round differently from serial and its
  greedy text could diverge.) Other forwards (a whole prompt of another base, an
  unsupported shape) run alone.
- When decode rows and single-request forwards both wait, they alternate: after
  a prompt chunk the waiting decode rows (or rows expected back within the
  coalescing window) take the next forward; after a decode step the waiting
  chunk of the earliest-arrived request goes. Prompts are served in request
  arrival order: a request's later chunks (and its final remainder forward) keep
  the place its first chunk took, so one prompt completes before the next one
  starts and its first token is not held back by the other prompts' chunks.
  (A per-chunk round robin made every simultaneous request wait for all of the
  prompts.) `ORVLET_ENGINE_BATCH_PROMPT_ORDER=chunk` restores per-chunk arrival
  order for measurement. A long prompt therefore delays the running rows by
  about one chunk per token, a stream of decode steps cannot starve a prompt,
  and a later short prompt waits for an earlier long prompt's chunks.

## Shared projection kernel

The engine's MLX parity patch (`patches/mlx-swift-quantized-kernel-parity-rows-1120-1280.patch`)
keeps MLX's `qmv_wide` kernel off because it rounds differently from the one-row
`qmv` kernel. Without a replacement, the pinned MLX multiplies a 2-12 row decode
batch with the one-row kernel once per row, so a four-row step reads every
quantized weight four times and costs about three single-row steps.

For a load with `parallel > 1` the engine therefore replaces the model's plain
`QuantizedLinear` layers (exactly MLX's class; subclasses that carry their own
forward are left alone) with a layer that multiplies 2-8 rows in one dispatch of
an engine-owned Metal kernel (`MLXRowExactQuantizedMatvec`). The kernel runs
MLX's `qmv_fast` per-thread arithmetic, its pack factors, `load_vector` and
`qdot` copied verbatim from MLX `quantized.h` (MIT), for every row of the block it
has loaded, in the same order, so each row's result is bit-for-bit the one-row
kernel's. It applies only to affine-quantized layers with `qmv_fast` alignment
(output rows a multiple of 8, input width a multiple of the kernel block),
group size 32/64/128, 2/3/4/5/6/8 bits and matching activation and scale dtypes.
One row, prompt chunks of more than eight rows and every other shape keep MLX's
own path, so single-request output and prompt preparation are unchanged.

Before replacing anything, the load probes every distinct layer shape on the
loaded weights: the kernel's product of `parallel` (at most 8) random rows must
equal MLX's one-row product of each row exactly, and every row count from 2 to
the slot count must compile and match on one layer. Any difference leaves the
whole model on MLX's kernel and the load logs that the row-exact projections are
not used. The probe also compiles the batch shapes' pipelines before the first
request. `ORVLET_ENGINE_BATCH_ROW_KERNEL=0` keeps MLX's per-row kernel
(measurement and troubleshooting).

## Profiling

`ORVLET_ENGINE_BATCH_TRACE=1` writes one `batch-trace` line per coordinator
forward to the engine's standard error: the forward kind (decode or exclusive),
rows, tokens, the wait before it (coalescing or queue), graph construction time
and synchronous evaluation time. It records counts and durations only, never
prompt or output content, and is off by default.

Trace records also carry the actual underlying model-call count (`calls`) and
whether those calls used the shared row path (`shared`). A multi-row scheduler
step that falls back to one forward per row must report those separate calls;
its row count alone cannot establish shared weight traffic. The coordinator is
the sole owner of these counters; the trace writer only formats its result.

The row2973 trace assessor requires a successful referee with matching outputs,
explicit call accounting in both arms, and a full-width shared decode step
before it can report reduced estimated bytes per token. Missing legacy fields,
failed referees, and per-row fallback cannot pass. It retains the raw trace and
referee summary on failure. The generated-token baseline excludes multi-token
exclusive prefill forwards. Checkpoint bytes multiplied by model calls are an
estimated traffic proxy, not measured physical memory bandwidth. A passing
assessor alone does not verify row2973: source/kernel-route evidence must also
establish shared layer weight operations for the measured model and settings.
Hybrid one-token steps use the merged coordinator and are traced as `verify`;
when tokens equal rows they count as decode steps. Multi-token verification
blocks remain excluded from this plain-decode traffic assessment.
The traffic harness compares two independent loads of the same multi-slot
profile: the reference load receives one outstanding request at a time; the
other receives four concurrent streams. This keeps the coordinator trace
available in both arms and changes stream occupancy rather than model/profile
math. The referee records `soloParallel` explicitly. Its ordinary one-slot
reference remains the default for other callers. The traffic harness must not
invent one-slot trace data: a load without a batch driver emits no such trace.
Lone-row and unmergeable merged-coordinator calls must emit accounting too.
Their fallback interleaves graph construction and evaluation, so its trace
reports that combined duration in `eval` rather than claiming a split timing.
Traffic qualification disables additional warm-up loops and reuses the independent
serial reference for parity. Production load verification still generates its
normal readiness reply and must remain enabled. The logger waits for both the
load acknowledgement and that reply's native completion summary before emitting
a measured-start boundary. It waits for all measured native completion summaries
before the end boundary, even if HTTP completion reaches the client first.
Only records between those boundaries count; load-probe records under the same
arm label are excluded. The proxy compares the entire measured decode arm, including tails
and fallback, rather than cherry-picking shared steps from warm-up.
Both trace arms explicitly await the ordinary `load` control acknowledgement
for the same four-slot, 4096-token profile before issuing generation requests.
This separates resident-model batching from requests queued during cold-load
admission without suppressing the production readiness generation. The referee's stdout
summary must retain the workload mode and both load acknowledgements; the
assessor rejects their absence rather than inferring them from row counts.
Processed input rows and emitted output tokens are separate counters. The
per-generated-token denominator is HTTP `completion_tokens`, reconciled with
the measured native request summaries. Input rows may differ because model
forwarding and emitted-token accounting are different events. Full-width
sharing is reported as input rows per model call, not generated tokens per
step. Missing boundaries, missing usage or mismatched completion counts fail
closed.

## Scope and acceptance

This behavior batches decode forwards and interleaves prompt chunks with them; it
does not batch two prompts' chunks into one forward. Eligible owner-local
explicit partitions can clone completed immutable prompt snapshots through the
row1280 integration below. Automatic persisted cache restore and ordinary
prompt lookup speculation remain disabled in this parallel profile, and the
cross-request Recall store (row 1702) proposes no drafts for it: a draft's
multi-token verify forward would run alone between the shared decode steps.
(Before 2026-10-24 Recall drafts still reached batched requests and turned on
the lookup iterator for them.) Adapters,
draft/MTP models, quantized cache policies, cache warming and media do not enter
this profile. Each request prices its live cache only; retained snapshots
reserve actual KV bytes and host-copy peaks.

Focused native tests prove that simultaneous generation requests produce
correct independent outputs, that at least one underlying model call receives
more than one row, that every row attends exactly as a one-row forward over its
own cache, and that prompt chunks alternate with decode steps. Real-model tests
(`MLXBatchingGoalRealModelTests`, `tests/orvlet-engine-mlx-batching-process.test.ts`)
compare batched greedy output with one-at-a-time decoding and measure
throughput, cancellation release, bounded latency under a long prompt, memory
pressure, model switch and process restart. Packaged Electron acceptance remains
a separate gate.

## Completed prefix integration successor

Row1280 connects eligible owner-local explicit partitions to independent copies
of completed snapshots in the existing NativePromptReuse owner. Active rows use
separate admissions; clear and retention reservations remain fenced. Persistence
and prompt lookup remain paused for this batch profile. The existing model-backed
concurrent prefix/output acceptance is required in the combined native wave.

## Refusal advice for concurrent streams (row 2974)

A request that does not fit the memory budget is refused with `resource_pressure` before any model work. When other
streams hold reservations (`EngineGovernor.activeReservationCount()` minus the model's own), the message also says how
many other streams are running and names both ways out: run fewer streams at once, or shorten this one to the number of
tokens that still fits (`NativeTurnAdmissionPlan.advice(... runningStreams:)`). Peak memory of a request is already
reported in its result (`peakBytes`). Unit tests: `StreamAdmissionAdviceRow2974Tests`. Not yet measured: eight MTP streams at
81K context against oMLX on a 128 GB Mac.

## Shared-weight batched decode scaling and hybrid state reuse (row 2972)

See `specs/orvlet-engine-batched-decode-row2972.md` for canonical row ordering in `MLXDecodeBatchCoordinator`, deterministic sticky recurrent stack reuse in `MLXRowBatchMamba`, shared per-step `batchOffset` tensors across `MLXRowBatchAttentionCache` and `MLXDecodeBatchKVCache`, register-lean accumulation and multi-width load-time warmup in `MLXRowExactQuantizedMatvec`, `nextTokenLogits` (`lastTokenOnly: true`) forwarding through `MLXDecodeBatchModel` and `NativePromptBoundary`, and immediate slot retirement (`retire(cache:)`) when a request's token loop completes.
