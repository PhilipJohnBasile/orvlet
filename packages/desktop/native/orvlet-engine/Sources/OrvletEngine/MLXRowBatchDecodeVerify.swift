// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import ObjectiveC
import MLX
import MLXLMCommon

/// One request row's cache inside a shared decode or verify forward (rows 2020, 2126, 2133, 2298).
///
/// Attention layers keep one real cache per row and attend each row over that row's own entries
/// with its own RoPE positions. A row is never padded, copied into a shared tensor or visible to
/// another row. Plain full-attention models already use this route for one-token decode; the same
/// view accepts several verified tokens per row so a speculative verify block can share the forward
/// with the other streams.
final class MLXRowBatchAttentionCache: BatchPositionedKVCache, KVCacheAttentionProtocol {
  private let caches: [any KVCache]
  private let sharedOffsets: MLXArray?

  init(caches: [any KVCache], batchOffset: MLXArray? = nil) {
    precondition(!caches.isEmpty, "A row-batched cache needs at least one row.")
    self.caches = caches
    self.sharedOffsets = batchOffset
  }

  var rows: Int { caches.count }

  var offset: Int { caches.map(\.offset).max() ?? 0 }
  var maxSize: Int? { nil }
  var batchOffset: MLXArray { sharedOffsets ?? MLXArray(caches.map { Int32($0.offset) }) }
  var ropeOffset: RoPEOffset { .batch(batchOffset) }
  var state: [MLXArray] {
    get { [] }
    set { /* The temporary row view is never restored from serialized state. */ }
  }
  var metaState: [String] {
    get { [""] }
    set { /* This temporary view has no serialized metadata. */ }
  }
  var isTrimmable: Bool { false }

  func innerState() -> [MLXArray] { [] }

  /// Raw backing arrays of each underlying row cache for a single `asyncEval` without per-row slice nodes.
  func backingState() -> [MLXArray] {
    var arrays: [MLXArray] = []
    arrays.reserveCapacity(caches.count * 2)
    for cache in caches {
      let raw = cache.innerState()
      arrays.append(contentsOf: raw.isEmpty ? cache.state : raw)
    }
    return arrays
  }
  func isTrimmable(after positions: Int) -> Bool { false }
  @discardableResult func trim(_ count: Int) -> Int { 0 }
  func prepare(lengths: [Int]?) {}
  func prepare(lengths: MLXArray?) {}
  func finalize() {}

  /// Rows carry their own masks inside `updateAndAttend`; a model-wide mask would have to encode
  /// every row's different prefix length, so the shared call is unmasked.
  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    .none
  }

  func updateAndAttend(queries: MLXArray, keys: MLXArray, values: MLXArray, scale: Float,
    mask: MLXFast.ScaledDotProductAttentionMaskMode) -> MLXArray {
    precondition(queries.dim(0) == caches.count && keys.dim(0) == caches.count && values.dim(0) == caches.count,
      "The row-batched attention view carries one row per request.")
    let tokens = queries.dim(2)
    precondition(keys.dim(2) == tokens && values.dim(2) == tokens,
      "The row-batched attention view carries the same token count in queries, keys and values.")
    let qRows = caches.count > 1 ? MLX.split(queries, parts: caches.count, axis: 0) : [queries]
    let kRows = caches.count > 1 ? MLX.split(keys, parts: caches.count, axis: 0) : [keys]
    let vRows = caches.count > 1 ? MLX.split(values, parts: caches.count, axis: 0) : [values]
    var outputs: [MLXArray] = []
    outputs.reserveCapacity(caches.count)
    for (index, cache) in caches.enumerated() {
      let rowQ = qRows[index], rowK = kRows[index], rowV = vRows[index]
      let before = cache.offset
      if tokens == 1 {
        if let attnCache = cache as? any KVCacheAttentionProtocol {
          outputs.append(attnCache.updateAndAttend(
            queries: rowQ, keys: rowK, values: rowV, scale: scale, mask: .none))
        } else if cache is any QuantizedKVCacheProtocol {
          outputs.append(attentionWithCacheUpdate(
            queries: rowQ, keys: rowK, values: rowV, cache: cache, scale: scale, mask: .none))
        } else {
          let (rowKeys, rowValues) = cache.update(keys: rowK, values: rowV)
          outputs.append(MLXFast.scaledDotProductAttention(
            queries: rowQ, keys: rowKeys, values: rowValues, scale: scale, mask: .none))
        }
      } else {
        let (rowKeys, rowValues) = cache.update(keys: rowK, values: rowV)
        // Row 2766: attend each verified token with one unmasked query row over its causal prefix
        // (`..<visible`), matching `NativeRowExactAttentionCache` and 1-token `batched`/`plain`
        // decode even when `tokens * (qHeads / kvHeads) > 8` or `visible > 1024`.
        if let fused = NativeRowExactMultiQuerySDPA.attendCausal(
          queries: rowQ, keys: rowKeys, values: rowValues, prefixLength: before, scale: scale)
        {
          outputs.append(fused)
        } else {
          var tokenOutputs: [MLXArray] = []
          tokenOutputs.reserveCapacity(tokens)
          for token in 0..<tokens {
            let visible = before + token + 1
            tokenOutputs.append(MLXFast.scaledDotProductAttention(
              queries: rowQ[0..., 0..., token..<(token + 1), 0...],
              keys: rowKeys[0..., 0..., ..<visible, 0...],
              values: rowValues[0..., 0..., ..<visible, 0...],
              scale: scale, mask: .none))
          }
          outputs.append(concatenated(tokenOutputs, axis: 2))
        }
      }
    }
    return concatenated(outputs, axis: 0)
  }

  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    preconditionFailure("Row-batched attention rows attend through their own caches; dense updates are refused.")
  }

  func copy() -> any KVCache { MLXRowBatchAttentionCache(caches: caches.map { $0.copy() }, batchOffset: sharedOffsets) }
}

/// One layer's recurrent (Gated DeltaNet / Mamba) caches merged for a shared forward, and what is
/// needed to split the result back into the same per-row caches.
struct MLXRowBatchMambaPlan {
  let rows: [MambaCache]
  let offsets: [Int]
  let merged: MambaCache
}

/// Row 2298: the stacked state one shared forward produced, and which row of it each row cache
/// holds. Attached to every row cache of the forward, so it lives exactly as long as those rows.
private final class MLXRowBatchMambaStack {
  let merged: [MLXArray]
  init(merged: [MLXArray]) { self.merged = merged }
}

private final class MLXRowBatchMambaOrigin {
  let stack: MLXRowBatchMambaStack
  let row: Int
  let rows: Int
  /// The arrays the split assigned; any later write to the row cache replaces them.
  let slices: [MLXArray]
  init(stack: MLXRowBatchMambaStack, row: Int, rows: Int, slices: [MLXArray]) {
    self.stack = stack
    self.row = row
    self.rows = rows
    self.slices = slices
  }
}

nonisolated(unsafe) private var mambaOriginKey: UInt8 = 0

enum MLXRowBatchMamba {
  /// `ORVLET_ENGINE_BATCH_STICKY_STATE=0` concatenates every step (measurement and troubleshooting).
  static let reusesStackedState = ProcessInfo.processInfo.environment["ORVLET_ENGINE_BATCH_STICKY_STATE"] != "0"

  private static func origin(of cache: MambaCache) -> MLXRowBatchMambaOrigin? {
    objc_getAssociatedObject(cache, &mambaOriginKey) as? MLXRowBatchMambaOrigin
  }

  private static func setOrigin(_ origin: MLXRowBatchMambaOrigin?, on cache: MambaCache) {
    objc_setAssociatedObject(cache, &mambaOriginKey, origin, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
  }

  /// The previous shared forward's stacked state when exactly the same rows, in the same order,
  /// meet again and none of their states changed since that forward's split. Reusing it skips a
  /// concatenation of every row's state; the values are the same arrays, so results are unchanged.
  static func reusableStack(_ rows: [MambaCache]) -> [MLXArray]? {
    guard reusesStackedState, let first = rows.first.flatMap(origin(of:)), first.rows == rows.count else { return nil }
    for (index, cache) in rows.enumerated() {
      guard let origin = origin(of: cache), origin.stack === first.stack, origin.row == index else { return nil }
      let state = cache.state
      guard state.count == origin.slices.count, zip(state, origin.slices).allSatisfy({ $0 === $1 }) else { return nil }
    }
    return first.stack.merged
  }

  /// Merge one layer's recurrent caches. Each row cache must hold a one-row recurrent state; the
  /// merged cache stacks the rows on the batch axis, which the recurrence carries independently.
  static func merge(_ rows: [MambaCache]) -> MLXRowBatchMambaPlan? {
    guard let first = rows.first, !rows.isEmpty else { return nil }
    let offsets = rows.map(\.offset)
    if let stacked = reusableStack(rows) {
      let merged = MambaCache()
      merged.state = stacked
      merged.offset = offsets.max() ?? 0
      return MLXRowBatchMambaPlan(rows: rows, offsets: offsets, merged: merged)
    }
    let slots = first.state.count
    guard slots > 0, rows.allSatisfy({ $0.state.count == slots }) else { return nil }
    var stacked: [MLXArray] = []
    stacked.reserveCapacity(slots)
    for slot in 0..<slots {
      let arrays = rows.map { $0.state[slot] }
      guard arrays.allSatisfy({ $0.dim(0) == 1 && $0.shape.dropFirst() == arrays[0].shape.dropFirst() }) else {
        return nil
      }
      stacked.append(concatenated(arrays, axis: 0))
    }
    let merged = MambaCache()
    merged.state = stacked
    merged.offset = offsets.max() ?? 0
    return MLXRowBatchMambaPlan(rows: rows, offsets: offsets, merged: merged)
  }

  /// Write one merged layer's result back into its row caches. The row cache keeps exactly the
  /// metadata a single-row forward would have written: state, offset, and the speculative
  /// checkpoints of this pass by verified prefix.
  static func split(_ plan: MLXRowBatchMambaPlan, tokens: Int, savesCheckpoints: Bool) {
    let mergedState = plan.merged.state
    let count = plan.rows.count
    let checkpoints = savesCheckpoints ? plan.merged.orvletSpeculativeCheckpoints() : []
    let stack = reusesStackedState && count > 1 ? MLXRowBatchMambaStack(merged: mergedState) : nil
    // Split each stacked state tensor once (`MLX.split`) instead of `count` individual slices per slot.
    let splitStates: [[MLXArray]] = count > 1
      ? mergedState.map { MLX.split($0, parts: count, axis: 0) }
      : mergedState.map { [$0] }
    let splitCheckpoints: [(prefix: Int, conv: [MLXArray], recurrent: [MLXArray])] = checkpoints.map { cp in
      (prefix: cp.prefix,
        conv: count > 1 ? MLX.split(cp.conv, parts: count, axis: 0) : [cp.conv],
        recurrent: count > 1 ? MLX.split(cp.recurrent, parts: count, axis: 0) : [cp.recurrent])
    }
    for (index, cache) in plan.rows.enumerated() {
      var rowState: [MLXArray] = []
      rowState.reserveCapacity(splitStates.count)
      for slot in splitStates { rowState.append(slot[index]) }
      cache.state = rowState
      setOrigin(stack.map { MLXRowBatchMambaOrigin(stack: $0, row: index, rows: count, slices: rowState) },
        on: cache)
      cache.offset = plan.offsets[index]
      if !splitCheckpoints.isEmpty {
        cache.orvletSaveSpeculativeCheckpoints(splitCheckpoints.map {
          (prefix: $0.prefix, conv: $0.conv[index], recurrent: $0.recurrent[index])
        }, advancedBy: tokens)
      }
      cache.offset = plan.offsets[index] + tokens
    }
  }
}

/// The result of building one shared forward's caches: what the model receives and how each row's
/// caches are reconciled when it returns.
struct MLXRowBatchCachePlan {
  let caches: [KVCache]
  let mamba: [MLXRowBatchMambaPlan]

  static func isSupportedAttentionCache(_ cache: any KVCache) -> Bool {
    type(of: cache) == KVCacheSimple.self
      || cache is KVCacheSimple
      || cache is RotatingKVCache
      || cache is any QuantizedKVCacheProtocol
      || cache is NativeFusedInt8KVCache
      || cache is NativeFusedInt4KVCache
      || cache is LabPagedKVCache
  }

  /// Build per-layer shared caches for `rows`. Attention layers get a row view; recurrent layers
  /// get a stacked `MambaCache`. Any other cache topology is refused so the caller can run the
  /// calls alone instead.
  static func make(rows: [[KVCache]]) -> MLXRowBatchCachePlan? {
    guard let first = rows.first, rows.count > 1, !first.isEmpty,
      rows.allSatisfy({ $0.count == first.count }) else { return nil }
    var caches: [KVCache] = []
    var mamba: [MLXRowBatchMambaPlan] = []
    caches.reserveCapacity(first.count)
    var referenceAttentionOffsets: [Int]?
    var sharedAttentionOffsets: MLXArray?
    for layer in first.indices {
      let layerCaches = rows.map { $0[layer] }
      if layerCaches.allSatisfy({ type(of: $0) == MambaCache.self }) {
        guard let plan = MLXRowBatchMamba.merge(layerCaches.map { $0 as! MambaCache }) else { return nil }
        mamba.append(plan)
        caches.append(plan.merged)
      } else if layerCaches.allSatisfy({ isSupportedAttentionCache($0) }) {
        let positions = layerCaches.map(\.offset)
        let batchOffset: MLXArray?
        if let referenceAttentionOffsets {
          batchOffset = positions == referenceAttentionOffsets ? sharedAttentionOffsets : MLXArray(positions.map { Int32($0) })
        } else {
          referenceAttentionOffsets = positions
          let created = MLXArray(positions.map { Int32($0) })
          sharedAttentionOffsets = created
          batchOffset = created
        }
        caches.append(MLXRowBatchAttentionCache(caches: layerCaches, batchOffset: batchOffset))
      } else {
        return nil
      }
    }
    return MLXRowBatchCachePlan(caches: caches, mamba: mamba)
  }
}
