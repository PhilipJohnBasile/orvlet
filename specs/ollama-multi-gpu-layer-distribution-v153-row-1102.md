# Ollama multi-GPU layer allocation

## Product boundary

Orvlet's desktop package targets Apple Silicon Macs. The local Apple GPU and CPU share unified
memory, and Orvlet does not expose per-device GPU layer placement controls for its local engine.
`/doctor` reports the shared-memory constraint; it is not a GPU placement settings surface.

An Ollama provider is a user-configured endpoint. Orvlet can send model requests to that endpoint,
but the endpoint's owner controls the Ollama process, its device discovery, and how it places model
layers. A provider URL does not authorize Orvlet to rewrite the server's launch arguments or
process environment. The typed provider request-option path supports service tier, verbosity, and
reasoning summary; it has no GPU-placement field. Orvlet must not present per-GPU sliders unless an
actual supported runtime contract can apply and read back those values.

## Distributed inference is separate

Splitting model layers across independent Macs over a network is a distributed inference system,
not a per-device GPU splitter. It needs explicit peer identity, model-shard placement, transfer,
failure, resume, and trust behavior. That work is assigned separately to multi-Mac model sharding
(rows 502, 1113, and 1197); the hardware diagnostic and this scope do not implement or qualify it.

## Current behavior and acceptance

- `checkHardware()` reports that Apple Silicon CPU and GPU share memory and does not imply that a
  user can configure layer placement.
- Hardware diagnostics on a Linux remote workspace host report its CPU and memory only. They do not
  infer or claim that the host has a CUDA device or that Orvlet can control its GPU placement.
- No GPU split preference, persisted setting, environment mutation, or network control request is
  added by this scope.
- `tests/ollama-multi-gpu-scope-v153-row-1102.test.ts` checks these diagnostic boundaries; the
  existing hardware diagnostics test covers the production report and local hardware reader.

Revisit this scope only if the supported local runtime gains multiple independently addressable
GPU devices and a public, runtime-validated placement contract, or if Orvlet adds a separately
specified distributed-inference implementation. Such a change needs its own UI, ownership,
persistence, failure, and acceptance design before implementation.

## Per-peer custom allocation (accepted Mac reframe)

The ledger's accepted Mac-scope reading of this row is a user-chosen layer allocation across the
user's own Macs, on top of the distributed pipeline contract in
`specs/orvlet-engine-distributed-pipeline-v153-row-1113.md`. The engine primitive for that is
`DistributedPipelinePlan.make(modelDigest:layerWeightBytes:nodes:layerCounts:)` in
`packages/desktop/native/orvlet-engine/Sources/OrvletEngine/DistributedPipeline.swift`:

- `layerCounts[i]` is the number of contiguous layers peer `nodes[i]` runs, in the cluster's
  user-approved membership order. The plan covers the model in order, exactly once.
- Every peer gets at least one layer, every count is bounded to `1...layerCount` before any
  arithmetic, and the counts must sum to the model's layer count; otherwise the plan fails with
  `invalidLayerCounts`. Absurd counts (for example `Int.max`) therefore throw instead of trapping
  on integer overflow. A range heavier than that peer's declared layer capacity fails with
  `layerCountsExceedCapacity(nodeID:weightBytes:layerCapacityBytes:)`. The engine never trims,
  rebalances, or falls back to the capacity-weighted cut on its own.
- The result is an ordinary `DistributedPipelinePlan`: same digest, validation, activation-frame
  and admission rules as the balanced planner, so a custom allocation is reproducible across peers
  and a frame from a different allocation is rejected.

This primitive is not wired into `MLXEngine`, `EngineControl`, Main, Settings or any UI, because
the distributed runtime it would configure (rows 502, 1113 and 1197) does not exist yet. There is
no slider, setting, or persisted allocation. The row stays Missing until that runtime exists and
the gate below is met.

### Acceptance gate

The row's next gate is a real two-Mac sharded inference run that loads a model under a
user-chosen per-peer allocation, generates through the public API, and recovers from a peer
failure as `specs/orvlet-engine-shard-failover-v153-row-1278.md` describes, with per-peer
placement evidence. `DistributedPipelineTests` covers only the planner contract above; it does
not qualify multi-Mac inference.
