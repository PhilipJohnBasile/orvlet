# Routed-expert paging and next-layer prefetch (row 2293)

## Problem

`NativeRoutedExpertPagerRow2293.swift` already serves whole DeepSeek V4.1 routed experts from
`pread` into a bounded LRU cache, and `NativeDeepseekRoutedExpertPagingPlan` prices the Engram tables
beside the paged experts. Four pieces the row's wording needs were still absent: no coordinator ties
next-layer read-ahead to the forward that will need those experts, no single budget holds the Engram
mapped tables and staging buffer plus the routed-expert cache, no integrity check refuses a shard
whose bytes changed after the layout was read, and the eviction order was an implementation detail of
whichever read completed first rather than a stated deterministic policy. The page path also had no
proof that paged execution produces exactly the resident result.

## Behaviour

### Engram co-budget

`NativeRoutedExpertPagingBudget.read(totalBytes:engramMappedBytes:engramStagingRows:engramRowBytes:denseAndWorkingBytes:expertBytes:)`
is the one admission for a V4.1 load. It subtracts, in this order:

1. the memory-mapped Engram tables (`engram_layer_ids` × rows × heads × dim × 4, as the plan already
   computes),
2. the Engram prefetch staging buffer (`rows × rowBytes`, the buffer `NativeEngramPrefetcher` gathers
   into),
3. dense weights, cache and the turn's working memory,

and rounds what remains down to whole routed experts. It refuses, before any file is opened:

- a budget where Engram tables and staging exceed the total (`engramExceedsBudget`),
- a budget whose remaining capacity cannot hold one expert (`capacityBelowOneExpert`),
- any arithmetic overflow (`overflow`).

The routed-expert cache capacity is exactly `routedCapacityBytes`; the same bytes are never counted
twice.

### Next-layer prefetch coordinator

`NativeRoutedExpertPrefetchCoordinator` owns the pager and the plan. Given the layer a forward is
running, `prefetchNextLayer(after:predicted:)` resolves the next MoE layer from
`plan.moeLayers`, filters predicted expert ids to the checkpoint's range, removes duplicates keeping
the first occurrence, and reads ahead at most the plan's prefetch depth. `prefetch(layer:experts:)`
does the same for the current layer. The normalisation is a pure function, so the scheduled order
does not depend on completion timing. Prefetch never changes what a forward reads: a demand call
either waits for the in-flight read or reads synchronously.

Engram rows share the budget: `canStageEngram(rows:dimension:)` is false when the requested staging
rows exceed `engramStagingBytes`; the coordinator never stages more than the co-budget allows.

### Fail-closed integrity

`NativeRoutedExpertIntegrityManifest` is an optional `routed_experts.integrity.json` sidecar next to
`model.safetensors.index.json`:

```json
{"version": 1, "algorithm": "sha256",
 "experts": [{"layer": 1, "expert": 0, "bytes": 14155776, "digest": "…64 hex…"}]}
```

It is bounded (32 MiB), must use version 1 and SHA-256, must not repeat an expert, and must cover
exactly the experts the safetensors layout names. `NativeVerifiedRoutedExpertPager` refuses a layout
without complete coverage, verifies every fetched expert's byte length and SHA-256 before returning
it, and throws `integrityMismatch` on a changed byte. A failed expert is never cached or replaced by
zeros; a read failure stays a failure.

### Deterministic LRU and prefetch eviction

`NativeExpertLRUPolicy` states the eviction order the pager's cache must follow: least recently used
first, but an entry inserted by read-ahead is evicted before any demand entry. An entry the forward
actually consumes becomes a demand entry. Ties are resolved by insertion order, never by dictionary
iteration. The policy is a value type, the pager's cache uses it, and its tests assert the exact
eviction sequence.

### Resident/paged output parity

`NativeRoutedExpertForward` runs a routed mixture-of-experts step (gate/up/down projections, limited
SwiGLU, weighted sum in routing order) from a throwing expert-weight provider. Moving an expert
between a resident array and a real safetensors file served by the verified pager changes no byte of
the expert weights, so the output must be bit-identical.

## Admission test (synthetic)

`NativeRoutedExpertPagingRow2293Tests` proves, without weights or a GPU:

- the co-budget splits total bytes among Engram tables, staging, working set and whole expert slots,
  and refuses an over-Engram or sub-expert budget and an overflowing one;
- next-layer prefetch resolves `1 → 3 → 5`, normalises duplicate and out-of-range ids
  deterministically, and schedules at most the depth;
- the LRU policy evicts oldest demand first and read-ahead before demand with an asserted sequence;
- a synthetic two-shard safetensors expert bank served through the verified pager produces
  byte-identical routed-expert output to the resident arrays, and a flipped shard byte is refused by
  digest;
- Engram staging beyond the co-budget is refused.

## Limits (not run)

- No DeepSeek-V4.1-Flash-1017 checkpoint is on this Mac (510.3 GB, MIT,
  `deepseek-ai/DeepSeek-V4.1-Flash-1017`), so there is no real V4.1 forward, no real routed-expert
  read rate, no decode tok/s with or without the draft head, and no real Engram hash parity.
- The pager and coordinator move bytes, not tensors; the MLX adapter
  (`NativeRoutedExpertPager.tensor(layer:expert:shape:)`) wraps a fetched buffer but no production
  V4.1 model is registered to call it.
- The integrity manifest is a sidecar a pack build must generate; the real checkpoint ships no such
  file, so the verified pager's coverage proof is exercised on synthetic shards.

## Verification (2026-11-23)

`MLX_ENABLE_TF32=0 node packages/desktop/scripts/run-orvlet-engine-swift.mjs test --filter "Row2293|Row2271"`
builds the engine and runs **36 tests in 4 suites, all passing**: this file's 9 tests, the existing
`NativeRoutedExpertPagerRow2293Tests` 8, the Q2_0 bank's 8 and the existing Q2_0 pack's 11. Gates:
`pnpm lint` (0 warnings, 0 errors), `pnpm spec:lint` (1505 specs, 0 findings),
`pnpm architecture:check` (0 violations). `pnpm typecheck` was not run because no TypeScript file
changed.

## AX-9: MoE-CORE nonuniform residency, frequency-recency replacement and cross-layer prefetch

MoE-CORE (`NativeMoECoreResidency.swift`) provides standalone residency and prefetch policies.
Connecting them to Row 2293's pager and model forward pass remains follow-up work.

### Nonuniform layer-wise residency

`NativeMoECoreNonuniformAllocator.allocate` splits the global resident expert slot budget across MoE
layers in proportion to a per-layer demand signal (routing entropy, skew or miss penalty). Every layer
keeps one slot while slots allow; the remainder is apportioned by the largest-remainder method so the
sum of per-layer caps never exceeds the total. Hot layers earn more resident experts than cold ones
under the identical global byte cap.

### Frequency-recency replacement

`NativeMoECoreReplacementPolicy` models LFU+LRU: least frequently used first,
ties by oldest touch, then insertion order, with an optional coding-domain warm pin list exempt from
eviction while any unpinned entry remains. The policy keeps its returned resident set within its
slot capacity.

### Cross-layer transition predictor

`NativeCrossLayerExpertPredictor` tracks `P(expert_{l+1} | expert_l)` counts with exponential decay
and predicts the top-K next-layer experts. `predictedNextLayer(after:fromExpert:k:)` emits the exact
expert list in the format accepted by `prefetchNextLayer(after:predicted:)`.

### Alternating double-buffered prefill stager

`NativeMoECoreDoubleBufferPlan` splits a multi-token prefill into chunks no larger than
`tokensPerBuffer`; `NativeMoECoreDoubleBufferStager` replays the byte accounting for the next buffer
overlapping the current one. The replay measures the modeled peak across two buffers.

## Admission test (synthetic, AX-9)

`NativeMoECoreResidencyTests` proves, without weights or a GPU:

- the nonuniform allocator sums to the global budget, favours hot layers and never exceeds the cap;
- frequency-recency evicts cold entries before hot and warm pins last;
- nonuniform allocation plus frequency-recency strictly beats uniform LRU hit rate under the identical
  global slot budget, replayed over a skewed multi-layer routing trace;
- the cross-layer predictor recovers correlated transitions with high top-K accuracy, and decay lets a
  recent regime dominate;
- the double-buffered stager keeps peak resident staging bytes at or below two buffers while
  overlapping every stage/consume pair.

## Routing-Trace Simulator, Contiguous Cold-Expert Triplets & Production MoE Forward Wiring

Closing the gap between standalone residency policies and production MoE execution:

### 1. Pre-offload routing-trace simulator (`NativeMoERoutingTraceSimulator`)

Before writing or enabling offload for a model, `NativeMoERoutingTraceSimulator.simulate(...)`
replays recorded `[layer: [expertIDs]]` per-token routing traces across candidate residency levels
(e.g., `224/256`, `208/256`, `192/256`) and policy modes (`staticHotOnly`, `staticHotPlusLRU`,
`staticHotPlusFrequencyDecayAndPrefetch`), reporting:

- `residentBytesSaved`, `hitRate`, `coldMissesPerToken`, `uniqueExpertsPerLayer`,
- `reuseDistanceQuantiles` (`p50`, `p90`, `p99`),
- `ssdBytesPerToken`, `prefetchPrecision`, `prefetchRecall`,
- `predictedStallMsPerToken` (from modeled NVMe bandwidth + per-miss latency),
- `worstLayer` and `worstLayerMissConcentration`,
- `justifiedForDailyUse` (requires warmed `hitRate >= minHitRate`, default `0.97`).

### 2. Contiguous page-aligned cold-expert triplet pack & reusable staging pool (`NativeColdExpertTripletStore`)

- Stores each cold expert's `(gate_proj / w1, down_proj / w2, up_proj / w3)` weights as a **single
  contiguous 4096-byte page-aligned triplet block** so a cold miss requires one sequential `pread`
  instead of three scattered reads.
- Records an immutable JSON manifest mapping `(layer, expert)` to `{offset, length, gateBytes,
  upBytes, downBytes, sha256}`, verifying SHA-256 on every cold load (fail-closed on any byte flip).
- Reads cold triplets into a **bounded pool of reusable aligned staging buffers** (zero per-miss
  heap allocation churn), leaving the canonical cold file immutable.

### 3. Two-part Static-Hot + Admission-Controlled Dynamic Cache & Production MoE Forward (`NativeMoECoreHybridCache` + `NativePagedMoEForward`)

- `NativeMoECoreHybridCache` partitions each layer's resident slots into a **pinned static-hot set**
  (never evicted) and a **dynamic capacity pool** guarded by **burst admission control** (a cold
  expert must be touched `admissionMinHits` times in the recent window — default `2` — before
  displacing a resident dynamic entry, preventing one-off bursts from thrashing the stable working
  set).
- `NativePagedMoEForward` wires `NativeMoECoreHybridCache`, `NativeColdExpertTripletStore`, and
  `NativeCrossLayerExpertPredictor` directly into a real MLX routed MoE forward step (`gate/up/down`
  `SwiGLU` projections + weighted sum), serving hot experts straight from resident MLX tensors and
  fetching cold triplets on demand while recording cross-layer transition predictions for the next
  layer. Unit tests prove **bit-identical MLX output** between fully resident MoE execution and
  hybrid hot-resident + cold-triplet paged execution, plus fail-closed rejection on a flipped cold
  triplet byte.
