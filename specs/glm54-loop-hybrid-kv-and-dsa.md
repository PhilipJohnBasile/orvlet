---
id: glm54-loop-hybrid-kv-and-dsa
type: architecture-design
status: draft
title: GLM-5.4 Day-0 Loop Hybrid KV Cache, Joint Two-Bank Softmax, and Tiled DSA
references:
  - glm53-native-drafting-and-dsa
  - orvlet-engine-dory-self-speculation-row-2265
---

# GLM-5.4 Day-0 Loop Hybrid KV Cache, Joint Two-Bank Softmax, and Tiled DSA

## Goal

Provide standalone, mathematically verified Day-0 Swift architecture primitives in `OrvletEngine` for GLM-5.4's looped Hybrid-KV + DeepSeek Sparse Attention (DSA) architecture prior to public checkpoint availability:

- 78 physical layers mapped onto 106 logical visits (`26 + 28 * 2 + 24`),
- pass-bound Gated Progressive Updates,
- Hybrid KV caching (Pass-1 `.appendOnly` global bank + Pass-2 128-token `.snapshot` local window ring with read-only global borrow and exact speculative verify undo journal),
- single-softmax joint two-bank sparse attention that preserves both representations at overlapping token positions,
- forward-local Pass-1 DSA selection epoch reuse,
- exact live and interior-checkpoint memory pricing, and
- generalized `LoopSpeculationPolicy` admission gating in `NativeDorySelfSpeculation`.

All Wave 4B-2 runtime primitives are CPU-verified on synthetic float32 fixtures; live GLM-5.4 checkpoint loading, Metal kernels, and real-weight acceptance qualification remain explicitly deferred until GLM-5.4 weights are released and GPU qualification runs execute.

## Ownership and boundaries

- **`NativeGlm54LoopHybridKV.swift` (standalone module in `OrvletEngine`):** Owns `Glm54LoopTopology`, `Glm54PassBoundParameterID`, `Glm54GatedProgressiveUpdate`, `Glm54SelectionEpoch`, `Glm54HybridLocalWindowCache`, `glm54JointTwoBankSparseAttention`, and `Glm54LoopKVMemoryModel`. Conforms `Glm54HybridLocalWindowCache` directly to `MLXLMCommon.KVCache` and `NativePromptCheckpointLeaf` without modifying `NativeUniversalPromptCheckpoints.swift`.
- **`NativeGlmMoeDSA.swift`:** Owns bounded tiled sparse gather for `NativeGlmDSAAttention` and optional forward-local `selectionSink` / `reusedSelection` hooks so Pass-1 layers can export per-layer, per-query-range top-k selections and Pass-2 layers can bypass the indexer.
- **`NativeDorySelfSpeculation.swift`:** Owns `LoopSpeculationPolicy` and fail-closed reduced-depth self-speculation admission on `NativeDorySelfSpeculation.Configuration`.

## Loop topology and indexer schedule

`Glm54LoopTopology` defines the default GLM-5.4 physical-to-logical execution schedule:

- **Physical layers:** `78` (`0..<78`).
- **Prelude:** physical layers `0..<26` (26 logical visits, pass 0).
  - Layers `0` and `1` run standalone `.full` indexers.
  - Layers `2..<26` run six groups of 4 (`(full, shared, shared, shared)` starting at `2, 6, 10, 14, 18, 22`).
- **Looped core:** physical layers `26..<54` (28 physical layers, `loopPasses = 2` -> 56 logical visits).
  - **Pass 1 (`passIndex == 0`):** seven groups of 4 (`(full, shared, shared, shared)` starting at `26, 30, 34, 38, 42, 46, 50`). Writes to each layer's Pass-1 `.appendOnly` global KV bank and records per-producer top-k selections into the forward-local `Glm54SelectionEpoch`.
  - **Pass 2 (`passIndex == 1`):** all 28 visits have indexer mode `.bypass`. Each visit borrows the Pass-1 global KV bank read-only, consumes the Pass-1 selection produced by its group leader `selectionProducerLayer`, and writes only to its own Pass-2 `Glm54HybridLocalWindowCache` (default `localWindowSize = 128`, `sparseTopK = 2048`).
- **Coda:** physical layers `54..<78` (24 logical visits, pass 0) in six groups of 4 (`(full, shared, shared, shared)` starting at `54, 58, 62, 66, 70, 74`).
- **Totals:** `26 + 28 * 2 + 24 = 106` logical visits, `21` `.full` indexers, `28` `.bypass` visits, and `28` Pass-2 local window caches.

## Pass-bound gated progressive updates

`Glm54GatedProgressiveUpdate` implements the progressive state interpolation update:

```text
beta_i = sigmoid(Linear_i(RMSNorm_i(x_{i-1})))
x_i    = x_{i-1} + beta_i * (h_i - x_{i-1})
```

Invariants:

1. **Weight layout support:** Supports both scalar-per-token gates (`outDim == 1`, broadcasting across hidden channels) and channelwise gates (`outDim == hiddenSize`).
2. **Pass-bound parameter identity:** Each gate carries a `Glm54PassBoundParameterID(physicalLayer, passIndex, role)` whose parameter prefix (`model.layers.<layer>.pass_<pass>.<role>`) is strictly distinct across passes of the same physical layer.
3. **Bounded convex update:** Because `beta_i` lies strictly in `(0, 1)` for finite activations, `x_i = (1 - beta_i) * x_{i-1} + beta_i * h_i` is an elementwise convex combination of the prior state and candidate state, bounding activation norm growth compared with ungated overwrite or additive residual accumulation.

## Hybrid KV cache and verify undo journal

`Glm54HybridLocalWindowCache` owns one Pass-2 128-token local ring buffer (`capacity = 128` default) storing `(K, V)` tensors of shape `[B, H, capacity, D]`:

1. **Ring state invariant:** Tracks exact `(absoluteEnd, validCount, writeCursor, capacity)` where `offset == absoluteEnd`, `0 <= validCount <= capacity`, and `0 <= writeCursor < capacity`. The oldest valid slot is `(writeCursor - validCount + capacity) % capacity`.
2. **Read-only global borrow:** Pass-1 global caches remain `.appendOnly` leaves (`KVCacheSimple` or MLA/DSA append-only caches) and are never mutated during Pass 2. Pass 2 updates only `Glm54HybridLocalWindowCache`.
3. **Universal prompt checkpoint leaf (`.snapshot`):** Conforms to `NativePromptCheckpointLeaf` with `promptCheckpointKind == .snapshot`. Captures only the `validCount = min(p, W)` active chronological rows into detached contiguous tensors alongside `(capacity, absoluteEnd, validCount, writeCursor)` metadata (stored via `ExactLeafSnapshot.naiveWindowed` with a dedicated `glm54-hybrid-local-window-v1:` identifier so `NativeUniversalPromptCheckpoints.swift` requires zero edits and no snapshot can cross-restore into another cache class). Restoring reconstructs the exact ring slot layout, `absoluteEnd`, `validCount`, and `writeCursor`.
4. **Honest trimmability:** `isTrimmable` is `true` only while `absoluteEnd <= capacity` (no pre-wrap overwrites have occurred); `isTrimmable(after: positions)` is `true` iff `absoluteEnd + positions <= capacity`.
5. **Bounded verify undo journal:** Speculative verification calls `updateForVerify(keys:values:)` to journal overwritten pre-verify live slots before appending `M` speculative tokens (bounded to `min(M, validCount, capacity)` saved pre-verify slots, plus overflow verify history only when `M > capacity`). Calling `commitVerify(keptTokens:)` (or `commitVerify(acceptedDrafts:includesAnchor:)`) for ANY partial acceptance `a in 0...d` restores every rejected ring slot and exact `(absoluteEnd, validCount, writeCursor)` with 100% bit exactness even across ring wraps. Nested uncommitted verify journals and out-of-range commit counts fail closed with `CoreFailure`.

## Joint two-bank single-softmax sparse attention

`glm54JointTwoBankSparseAttention` executes Pass-2 attention over both banks in **one single numerically stable float32 softmax**:

- **Bank 1 (Global sparse bank):** Read-only Pass-1 `(globalKeys, globalValues)` gathered per query tile using `globalIndices` (`<= sparseTopK` rows per query; or dense causal prefix when `globalIndices == nil` for `T <= sparseTopK`).
- **Bank 2 (Local window bank):** Pass-2 `(localKeys, localValues)` tagged with exact absolute token positions `localPositions`.

Mandatory invariants:

1. **Single joint softmax denominator:** Global scores (`[B * Q_tile, H_kv, G, K]`) and local scores (`[B * Q_tile, H_kv, G, L_local]`) are concatenated along the key axis and normalized through one single max-shifted float32 softmax (`exp(s - m) / sum(exp(s - m))`), never split into two independent softmaxes.
2. **Preserve duplicate representations at overlapping positions:** When an absolute token position `t` appears in both Bank 1 (Pass-1 sparse selection) and Bank 2 (Pass-2 local window), BOTH `(K_global[t], V_global[t])` and `(K_local[t], V_local[t])` MUST be retained in the joint softmax because Pass 1 and Pass 2 produce distinct hidden representations for position `t`.
3. **Exact per-query causality (`p + j`):** Masking for query `j in 0..<Q` always uses `qPos = queryStartPosition + j`, NEVER the already-advanced global cache length `globalKeys.dim(2)`:
   - Global bank entry `idx` is visible iff `0 <= idx < T_global` and `idx <= qPos`.
   - Local bank entry with position `pos_l` is visible iff `0 <= pos_l <= qPos`, and when `localWindowSize = W` is provided, `pos_l > qPos - W`.
4. **Bounded working memory:** Processes queries in tiles of size `queryTileSize` bounded by an element budget without ever materializing a `[B, 1, Q, T_global]` mask or duplicating `localKeys`/`localValues` per query row.

## Pass-1 DSA selection epoch

`Glm54SelectionEpoch` is a forward-local, producer-keyed in-memory map `(physicalLayer, queryRange) -> topKIndices` guarded by a monotonic `epochID`:

- `record(physicalLayer:queryRange:indices:epochID:)` rejects mismatched epochs, released epochs, empty/negative query ranges, mismatched query-axis shapes, and duplicate recordings.
- `consume(physicalLayer:queryRange:epochID:)` rejects mismatched epochs, released epochs, and missing `(physicalLayer, queryRange)` keys.
- `releaseAfterPass2()` drops every retained `MLXArray`, sets `isReleased = true`, and zeroes `retainedBytes`.
- `Glm54SelectionEpoch` is intentionally non-`Codable` and non-`KVCache` so forward-local selection tensors can never be serialized into persistent prompt checkpoints or disk caches.

## Memory pricing model

`Glm54LoopKVMemoryModel` prices live KV residency and interior prompt checkpoints directly from per-layer global bytes `g_i`, local bytes `l_i`, and local window size `W_i` (`W_i = 0` outside `loopRange`):

- **Live KV memory at context length `T`:**

```text
M_live(T) = sum_i [ T * g_i + min(T, W_i) * l_i ]
```

- **Interior prompt checkpoint incremental memory at position `p`:**

```text
M_checkpoint(p) = sum_i [ min(p, W_i) * l_i ]
```

Because every Pass-1 global leaf is `.appendOnly` (rewound in `O(1)` via `trim`), interior prompt checkpoints incur **zero global copy cost** and saturate at `sum_i (W_i * l_i)` once `p >= W_i`.

## Generalized `LoopSpeculationPolicy`

`NativeDorySelfSpeculation.swift` introduces `LoopSpeculationPolicy`:

- `.selfSpecExact`: Permits reduced-depth (1-loop) drafting verified against the full-loop target; requires `kvMode == .perLoop` (existing Dory behavior).
- `.promptLookupOnly`: Permits prompt n-gram lookup drafting only and refuses reduced-depth loop drafting. Gated 2-pass models such as GLM-5.4 default to `.promptLookupOnly` (`LoopSpeculationPolicy.gatedTwoPassDefault`) until live checkpoint acceptance rates and exact batched-verify parity are qualified.
- `.disabled`: Disables speculative drafting (plain target decoding only) and refuses reduced-depth self-speculation.

Fail-closed rule: `NativeDorySelfSpeculation.Configuration.validateReducedDepthSelfSpeculation()` (and `Configuration.init` when `policy == .selfSpecExact`) throws `CoreFailure(code: "unavailable_capability", ...)` whenever `policy != .selfSpecExact` or `kvMode != .perLoop`.

## Verification and honest qualification scope

### Verified (pure CPU synthetic float32 unit tests)

`Glm54HybridKVAndTiledDSAWave4Tests` and `NativeDorySelfSpeculationRow2265Tests` run strictly on CPU (`Device.setDefault(device: .init(.cpu))` + `Device.withDefaultDevice(.cpu)`, zero Metal/GPU execution):

1. Tiled sparse gather in `NativeGlmDSAAttention` matches the dense `[B, 1, Q, T]` masked DSA reference within `< 1e-5` (both unabsorbed `kv_b_proj` and absorbed `embed_q` / `unembed_out`), bounds tile working memory at `Q = 512, T = 1,000,000, K = 2048`, exports selections via `selectionSink`, and bypasses `NativeGlmDSAIndexer` when `reusedSelection` is supplied.
2. `glm54JointTwoBankSparseAttention` matches the naive concatenated single-softmax float32 reference within `< 1e-5` when positions overlap between Pass-1 global and Pass-2 local banks, enforces `p + j` causality even when `globalKeys` already extends past `p + j`, and differs measurably from both position deduplication and two-separate-softmax averaging.
3. `Glm54GatedProgressiveUpdate` supports scalar-per-token (`outDim == 1`) and channelwise (`outDim == hiddenSize`) gates, keeps `beta in (0, 1)`, enforces distinct pass-bound parameter IDs across passes, and bounds activation norm growth relative to ungated overwrite/accumulation.
4. `Glm54HybridLocalWindowCache` proves exact snapshot/restore via `NativePromptCheckpointLeaf` and `NativeUniversalPromptCheckpoints` across `W - 1`, `W`, `W + 1`, and post-wrap positions (`> 2W`), plus verify undo-journal bit-exactness for every partial acceptance `a = 0, 1, ..., d` pre-wrap, straddling wrap, post-wrap, and when `d > W`.
5. `Glm54SelectionEpoch` enforces monotonic epoch validation, rejects stale epochs and mismatched query ranges, and releases all tensor memory after Pass-2 consumption.
6. `Glm54LoopTopology` validates the exact `78 -> 106` (`26 + 28 * 2 + 24`) visit schedule and indexer layout, and `Glm54LoopKVMemoryModel` validates exact `M_live(T)` and zero-global-copy `M_checkpoint(p)` pricing.
7. `LoopSpeculationPolicy` enforces fail-closed refusal of reduced-depth drafting whenever `policy != .selfSpecExact` or `kvMode != .perLoop`, and verifies `.promptLookupOnly` and `.disabled` behavior in `NativeDorySelfSpeculation`.

### Not yet qualified (deferred to live GLM-5.4 weights and GPU runs)

- Live GLM-5.4 checkpoint tensor naming, weight loading, and quantization formats (pending public checkpoint availability).
- Metal/GPU kernel performance, 1M-context peak GPU residency, and real-checkpoint logit parity.
- Real-checkpoint speculative acceptance rates and BF16 batched-verify exactness under `.selfSpecExact`.
