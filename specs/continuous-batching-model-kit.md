# Continuous Batching Model Kit Specification

> **Status: superseded by [orvlet-engine-mlx-continuous-batching-v153-row-678.md](orvlet-engine-mlx-continuous-batching-v153-row-678.md)
> and [orvlet-engine-mlx-continuous-batching-v153-row-1120.md](orvlet-engine-mlx-continuous-batching-v153-row-1120.md)
> (MLX), and by [orvlet-engine-serving.md](orvlet-engine-serving.md) (GGUF slots, priorities and caps).**
> Continuous batching is implemented inside the Orvlet Engine as the `parallel` load setting, not as
> a separate model-kit service. The text after "Original plan" is kept for history only. The
> `ContinuousBatchingDialog`, the quick pick entry, `ContinuousBatchingService`, the KV slot allocator
> and the token interleaver it draws do not exist and will not be built as drawn. A work-in-progress
> simulation of that design was removed on 2026-09-29 because it returned invented results. Where this
> file differs from the engine specifications, the engine specifications are authoritative.

## What exists instead

- **Parallel requests.** A model loaded with `parallel` between 2 and 8 serves that many requests at
  once. Settings show it as "Parallel requests", in the load options and in engine presets. The
  default of one request keeps the one-at-a-time path. On MLX, `parallel` applies only to the
  qualified full-attention text models (the pinned Qwen2, Qwen3 and Llama forward types, with a
  16-bit cache and no adapter, draft or MTP model). The engine refuses any other MLX load with
  `parallel` above one and says why. The load options leave `parallel` out, with a note, when the
  chosen cache, draft or MTP settings rule it out.
- **Continuous batching.** Requests join and leave between decode steps. Concurrent one-token decode
  forwards of an MLX model run as one model call. Prompt chunks run one forward at a time, alternating
  with the other rows' decode steps. Each request keeps its own cache, sampler, stop rules and
  cancellation. GGUF models use the llama.cpp batcher described in `orvlet-engine-serving.md`.
- **Capacity and memory.** The slot limit is `parallel`. The Host turn gate keeps its priority,
  background and per-caller caps. The load's context fit prices one live cache per slot and refuses a
  load that cannot fit. Each request reserves its own memory before any model work and is refused with
  `resource_pressure` when it does not fit. Running rows are not disturbed.
- **Scheduler status.** The engine's `status` reports `batching` (slots, running, waiting, peak rows,
  decode steps, shared decode steps, summed decode rows and single-request forwards). The counts come
  from actual model calls. The engine reports them to Orvlet over its local control channel. They are
  not sent anywhere else, and there is no telemetry.

## Original plan (historical, not implemented as written)

### Overview

The Continuous Batching Model Kit service provides continuous request batching and dynamic scheduler controls for local inference engines (such as Apple MLX and llama.cpp). In conformance with Orvlet's standalone desktop workbench principles, all token stream interleaving, KV cache slot allocation, and queue concurrency limits are calculated on-device.

### Key Capabilities

1. **Continuous Dynamic Batching**:
   - Accepts streaming generation requests asynchronously and dynamically merges incoming generation tokens into active batch iteration steps.
   - Interleaves prompt prefill steps with active token decode iterations to avoid stalling running streams.

2. **Concurrency Capacity & Memory Guardrails**:
   - Enforces configurable maximum concurrency caps (`maxActiveSlots`, e.g., 4 to 16 concurrent requests).
   - Monitors KV cache pressure and pauses new sequence admissions when memory headroom approaches thresholds.

3. **Batch Scheduling Telemetry**:
   - Reports live scheduler telemetry: active slots, queued requests, throughput (tokens/sec across all active slots), and average slot occupancy.

### Architecture

```
+-------------------------------------------------------------+
|                     Orvlet Workbench                        |
|                                                             |
|  +--------------------------------+  +-------------------+  |
|  | ContinuousBatchingDialog       |  | Quick Pick        |  |
|  +---------------+----------------+  +---------+---------+  |
|                  |                             |            |
|  +---------------v-----------------------------v---------+  |
|  | ContinuousBatchingService (Scheduler & Slot Manager)  |  |
|  +---------------+-----------------------------+---------+  |
|                  |                             |            |
|  +---------------v------------+  +-------------v---------+  |
|  | KV Slot Allocator          |  | Token Interleaver     |  |
|  +----------------------------+  +-----------------------+  |
+-------------------------------------------------------------+
```

### Security & Privacy

- All scheduling and inference queuing happens locally in memory.
