// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon

/// A one-forward view of a target layer's plain cache for tree verification
/// (specs/orvlet-engine-dynamic-draft-trees.md): the forward's tokens get their own rotary positions
/// and the tree attention mask; storage, trimming and state stay the wrapped cache's.
final class NativeDraftTreeCacheView: OrvletTokenPositionedKVCache, KVCacheAttentionProtocol {
  let inner: KVCacheSimple
  let orvletTokenPositions: MLXArray?
  private let mask: MLXArray
  /// Row 2166: attend each query token on its own, one vector-kernel launch each, so a verify row
  /// computes exactly what plain one-token decoding computes even when the block is wider than the
  /// pinned MLX's vector / quantized-matvec row limits. Off keeps the stock multi-row attention.
  private let perTokenAttention: Bool
  /// Row 2225: per query row, the appended entries it sees after the committed prefix, in path
  /// order. When set, every row attends exactly its visible keys with no mask, one launch per
  /// row: the call plain decoding makes at that position, over the same keys in the same order.
  /// A masked sum also runs over masked-out sibling columns, whose places differ per tree shape,
  /// so the same path row rounded differently under different schedules. Nil keeps the masked forms.
  private let visible: [[Int]]?

  init(_ inner: KVCacheSimple, positions: MLXArray, mask: MLXArray, perTokenAttention: Bool = false,
    visible: [[Int]]? = nil) {
    self.inner = inner
    self.orvletTokenPositions = positions
    self.mask = mask
    self.perTokenAttention = perTokenAttention
    self.visible = visible
  }

  var offset: Int { inner.offset }
  var ropeOffset: RoPEOffset { inner.ropeOffset }
  var maxSize: Int? { inner.maxSize }
  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) { inner.update(keys: keys, values: values) }
  var state: [MLXArray] {
    get { inner.state }
    set { inner.state = newValue }
  }
  var metaState: [String] {
    get { inner.metaState }
    set { inner.metaState = newValue }
  }
  var isTrimmable: Bool { inner.isTrimmable }
  @discardableResult func trim(_ n: Int) -> Int { inner.trim(n) }
  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    precondition(n == mask.dim(0), "the tree mask covers this forward's tokens")
    return .array(mask)
  }

  /// `attentionWithCacheUpdate` routes here for any cache conforming to `KVCacheAttentionProtocol`.
  /// With `perTokenAttention` every query token is one `scaledDotProductAttention` call over the
  /// whole cache under its own mask row: a single-query-row launch, the same kernel family and
  /// accumulation order plain decoding uses. Masked-out columns contribute exact zeros.
  func updateAndAttend(queries: MLXArray, keys: MLXArray, values: MLXArray, scale: Float,
    mask incoming: MLXFast.ScaledDotProductAttentionMaskMode) -> MLXArray {
    let (cachedKeys, cachedValues) = inner.update(keys: keys, values: values)
    if let visible {
      let tokens = queries.dim(2)
      precondition(visible.count == tokens, "one visible path per verify row")
      let prefix = cachedKeys.dim(2) - tokens
      if let fused = NativeRowExactMultiQuerySDPA.attendTreeVisible(
        queries: queries, keys: cachedKeys, values: cachedValues, prefixLength: prefix, visible: visible, scale: scale)
      {
        return fused
      }
      var rows: [MLXArray] = []
      rows.reserveCapacity(tokens)
      for token in 0 ..< tokens {
        let path = visible[token]
        let rowKeys: MLXArray, rowValues: MLXArray
        if path == Array(0 ..< path.count) {
          // The path is the first appended entries in storage order: the slice plain decoding
          // attends at this position.
          let end = prefix + path.count
          rowKeys = cachedKeys[0..., 0..., ..<end, 0...]
          rowValues = cachedValues[0..., 0..., ..<end, 0...]
        } else {
          let index = MLXArray(path.map { Int32(prefix + $0) })
          rowKeys = concatenated([cachedKeys[0..., 0..., ..<prefix, 0...], cachedKeys[0..., 0..., index, 0...]], axis: 2)
          rowValues = concatenated([cachedValues[0..., 0..., ..<prefix, 0...], cachedValues[0..., 0..., index, 0...]], axis: 2)
        }
        rows.append(MLXFast.scaledDotProductAttention(queries: queries[0..., 0..., token ..< (token + 1), 0...],
          keys: rowKeys, values: rowValues, scale: scale, mask: .none))
      }
      return concatenated(rows, axis: 2)
    }
    guard perTokenAttention else {
      let mode = mask.dim(0) == queries.dim(2) ? MLXFast.ScaledDotProductAttentionMaskMode.array(mask) : incoming
      return MLXFast.scaledDotProductAttention(queries: queries, keys: cachedKeys, values: cachedValues,
        scale: scale, mask: mode)
    }
    let tokens = queries.dim(2)
    precondition(mask.dim(0) == tokens, "the tree mask covers this forward's tokens")
    var rows: [MLXArray] = []
    rows.reserveCapacity(tokens)
    for token in 0 ..< tokens {
      let row = mask[token].reshaped(1, 1, 1, mask.dim(1))
      rows.append(MLXFast.scaledDotProductAttention(queries: queries[0..., 0..., token ..< (token + 1), 0...],
        keys: cachedKeys, values: cachedValues, scale: scale, mask: .array(row)))
    }
    return concatenated(rows, axis: 2)
  }
  func copy() -> any KVCache { inner.copy() }
  func innerState() -> [MLXArray] { inner.innerState() }
}

/// Target-side tree operations on a plain Qwen3 cache, or on a hybrid Qwen3.5-class cache whose
/// Gated-DeltaNet layers continue every slot from its parent slot (row 2225).
enum NativeDraftTreeTarget {
  struct Verification {
    /// The target's greedy token after each slot (root first).
    let greedy: [Int32]
    /// The verify rows' logits in slot order (root first), uncast: seeded exact acceptance
    /// (row 2138) samples these rows exactly as plain decoding samples its own rows.
    let logits: MLXArray
    /// `[1, slots, 3 x hidden]` features for the EAGLE-3 head.
    let features: MLXArray
  }

  /// Plain attention caches only; anything else keeps the chain.
  static func plainCaches(_ cache: [KVCache]) -> [KVCacheSimple]? {
    let plain = cache.compactMap { $0 as? KVCacheSimple }
    return plain.count == cache.count && !plain.isEmpty ? plain : nil
  }

  /// Row 2225: a hybrid target's layers, plain attention caches beside Gated-DeltaNet state.
  struct HybridCaches {
    let layers: [KVCache]
    let attention: [KVCacheSimple]
    let recurrent: [MambaCache]
  }

  /// Plain attention caches with at least one Gated-DeltaNet layer that already holds state;
  /// anything else (quantized, rotating, batched or empty recurrent caches) is refused.
  static func hybridCaches(_ cache: [KVCache]) -> HybridCaches? {
    let attention = cache.compactMap { $0 as? KVCacheSimple }
    let recurrent = cache.filter { type(of: $0) == MambaCache.self }.map { $0 as! MambaCache }
    guard !attention.isEmpty, !recurrent.isEmpty, attention.count + recurrent.count == cache.count,
      recurrent.allSatisfy({ $0[0] != nil && $0[1] != nil && $0[1]!.dim(0) == 1 }) else { return nil }
    return HybridCaches(layers: cache, attention: attention, recurrent: recurrent)
  }

  /// Fresh hybrid caches before prompt prefill: plain attention layers at offset 0 beside empty
  /// Gated-DeltaNet `MambaCache` layers (quantized or rotating KV caches remain refused).
  static func freshHybridCaches(_ cache: [KVCache]) -> HybridCaches? {
    let attention = cache.compactMap { $0 as? KVCacheSimple }
    let recurrent = cache.filter { type(of: $0) == MambaCache.self }.map { $0 as! MambaCache }
    guard !attention.isEmpty, !recurrent.isEmpty, attention.count + recurrent.count == cache.count,
      attention.allSatisfy({ $0.offset == 0 }),
      recurrent.allSatisfy({ $0[0] == nil && $0[1] == nil })
    else { return nil }
    return HybridCaches(layers: cache, attention: attention, recurrent: recurrent)
  }

  /// Resets every layer of a hybrid cache back to its empty initial state (used on fail-closed
  /// prefill refusal before any token is emitted).
  static func resetHybridCaches(_ cache: HybridCaches) {
    for layer in cache.attention { layer.trim(layer.offset) }
    for layer in cache.recurrent {
      layer.orvletSaveSpeculativeCheckpoints([], advancedBy: nil)
      layer[0] = nil
      layer[1] = nil
      layer.offset = 0
    }
  }

  struct RecurrentLayerSnapshot {
    let conv: MLXArray?
    let recurrent: MLXArray?
    let offset: Int
  }

  static func snapshotRecurrent(_ cache: HybridCaches) -> [RecurrentLayerSnapshot] {
    cache.recurrent.map { RecurrentLayerSnapshot(conv: $0[0], recurrent: $0[1], offset: $0.offset) }
  }

  static func restoreRecurrent(_ cache: HybridCaches, to snapshot: [RecurrentLayerSnapshot], rewindAdvance: Int = 0) {
    for (layer, saved) in zip(cache.recurrent, snapshot) {
      layer.orvletSaveSpeculativeCheckpoints([], advancedBy: nil)
      layer[0] = saved.conv
      layer[1] = saved.recurrent
      layer.offset = saved.offset
      if rewindAdvance != 0 { layer.advance(-rewindAdvance) }
    }
  }

  /// Runs a target forward and extracts the head's feature tensor (`[1, expectedSlots, ...]`).
  /// On `Qwen35TextModel` with explicit `auxiliaryLayers` (3-layer feature heads such as
  /// `NativeShortlistDrafter` / `NativeEagle3Drafter`), captures the input residual streams through
  /// `Qwen35LayerCapture`; otherwise reads `mtpLastHiddenStatesKey` directly.
  static func captureFeatures(model: any LanguageModel, auxiliaryLayers: [Int]?, expectedSlots: Int,
    body: () -> LMOutput) throws -> (output: LMOutput, features: MLXArray) {
    if model is Qwen35TextModel, let layers = auxiliaryLayers, !layers.isEmpty {
      let capture = Qwen35LayerCapture(layerIDs: layers.map { $0 - 1 })
      let output = Qwen35LayerCapture.$current.withValue(capture) { body() }
      var streams: [MLXArray] = []
      streams.reserveCapacity(layers.count)
      for layerID in layers {
        guard let tensor = capture.values[layerID - 1], tensor.dim(1) == expectedSlots else {
          throw CoreFailure(code: "unavailable_capability",
            message: "The hybrid target did not capture the draft head's auxiliary feature layers.")
        }
        streams.append(tensor)
      }
      return (output, concatenated(streams, axis: -1))
    }
    let output = body()
    guard let features = output.state?[mtpLastHiddenStatesKey], features.dim(1) == expectedSlots else {
      throw CoreFailure(code: "unavailable_capability", message: "The target did not emit EAGLE-3 features for the tree.")
    }
    return (output, features)
  }

  /// `[slots, cache + slots]` boolean mask: every cached entry, then the tree's ancestor pattern.
  static func mask(cacheLength: Int, ancestors: [Bool], slots: Int) -> MLXArray {
    let tree = MLXArray(ancestors, [slots, slots])
    guard cacheLength > 0 else { return tree }
    return concatenated([MLXArray.ones([slots, cacheLength], dtype: .bool), tree], axis: 1)
  }

  /// One forward over `[root] + layout.tokens`, root at the cache length and each node at the
  /// cache length plus its depth. Appends `slots` entries to every layer.
  /// `gathered` (row 2225): every row attends exactly its visible keys, which makes a row
  /// bit-identical whatever the tree's shape. On a plain target it is opt-in — nil reads
  /// `ORVLET_DRAFT_TREE_GATHERED=1` — because a row off the storage prefix copies the committed
  /// prefix once per attention layer (measured in specs/orvlet-engine-hybrid-row-exact-verify-row-2225.md);
  /// the masked forward stays the default there until one attention kernel takes a shared prefix
  /// and a per-row tail.
  static func verify(model: any LanguageModel, cache: [KVCacheSimple], root: Int32,
    layout: NativeDraftTree.Layout, perTokenAttention: Bool = false, gathered: Bool? = nil) throws -> Verification {
    try verify(model: model, layers: cache, length: cache[0].offset, recurrent: false, root: root,
      layout: layout, perTokenAttention: perTokenAttention,
      gathered: gathered ?? (ProcessInfo.processInfo.environment["ORVLET_DRAFT_TREE_GATHERED"] == "1"),
      auxiliaryLayers: nil)
  }

  /// Row 2225 / 1689: the same forward on a hybrid target. Every Gated-DeltaNet layer keeps its
  /// state from before the forward and records one `(conv, recurrent)` checkpoint per slot;
  /// `compact(_:layout:keep:)` installs the accepted path's leaf state or rolls back cleanly on
  /// `keep: []`. Supports both branching trees (`layout.count > 0`) and root-only rounds
  /// (`layout.count == 0`, transactional single-token verify).
  static func verify(model: any LanguageModel, cache: HybridCaches, root: Int32,
    layout: NativeDraftTree.Layout, auxiliaryLayers: [Int]? = nil) throws -> Verification {
    let preLength = cache.attention[0].offset
    if layout.count == 0 {
      let saved = snapshotRecurrent(cache)
      var emit = LMOutput.State()
      emit[mtpEmitFlagKey] = true
      do {
        let (output, features) = try captureFeatures(model: model, auxiliaryLayers: auxiliaryLayers,
          expectedSlots: 1) {
          model(LMInput.Text(tokens: MLXArray([root])[.newAxis, 0...]), cache: cache.layers, state: emit)
        }
        var postStates: [(conv: MLXArray, recurrent: MLXArray)] = []
        postStates.reserveCapacity(cache.recurrent.count)
        for layer in cache.recurrent {
          guard let conv = layer[0], let rec = layer[1] else {
            throw CoreFailure(code: "provider_failure",
              message: "The hybrid target did not populate recurrent state during root verification.")
          }
          postStates.append((conv: conv, recurrent: rec))
        }
        restoreRecurrent(cache, to: saved, rewindAdvance: 1)
        for (layer, post) in zip(cache.recurrent, postStates) {
          layer.orvletSaveSpeculativeCheckpoints([(prefix: 1, conv: post.conv, recurrent: post.recurrent)],
            advancedBy: 1)
        }
        let greedy = argMax(output.logits[0], axis: -1).asType(.int32)
        eval(greedy, features)
        return Verification(greedy: greedy.asArray(Int32.self), logits: output.logits[0], features: features)
      } catch {
        for layer in cache.attention { layer.trim(Swift.max(0, layer.offset - preLength)) }
        restoreRecurrent(cache, to: saved, rewindAdvance: 1)
        throw error
      }
    }
    return try OrvletGatedDeltaKernel.$treeParents.withValue([-1] + layout.parentSlots.map(Int32.init)) {
      do {
        return try verify(model: model, layers: cache.layers, length: preLength, recurrent: true,
          root: root, layout: layout, perTokenAttention: false, gathered: true, auxiliaryLayers: auxiliaryLayers)
      } catch {
        for layer in cache.attention { layer.trim(Swift.max(0, layer.offset - preLength)) }
        for layer in cache.recurrent { layer.orvletSaveSpeculativeCheckpoints([], advancedBy: nil) }
        throw error
      }
    }
  }

  private static func verify(model: any LanguageModel, layers: [KVCache], length: Int, recurrent: Bool,
    root: Int32, layout: NativeDraftTree.Layout, perTokenAttention: Bool, gathered: Bool,
    auxiliaryLayers: [Int]?) throws -> Verification {
    let slots = layout.count + 1
    let tokens = MLXArray([root] + layout.tokens)[.newAxis, 0...]
    let positions = MLXArray([Int32(length)] + layout.depths.map { Int32(length + $0) })
    // Row 2225: every schedule — chain-shaped or branching — takes the same tree-masked forward,
    // so the reply is independent of the tree's shape and of which rows share the forward. A
    // chain's mask row is its causal pattern at the same positions, so behavior is unchanged
    // while the kernel path becomes identical across schedules (the old chain-shaped plain
    // shortcut dispatched a different kernel and broke bitwise schedule independence).
    let treeMask = mask(cacheLength: length, ancestors: layout.ancestorMask, slots: slots)
    // Row 2225: every row attends exactly its visible keys (the committed prefix in cache order,
    // then its path in path order), so attention boundaries are fixed by position alone. A
    // hybrid target always gathers; a plain target can take the masked forward for a measurement.
    let visible = gathered || recurrent ? layout.visibleSlots : nil
    let viewed: [KVCache] = layers.map { layer in
      guard let plain = layer as? KVCacheSimple else { return layer }
      return NativeDraftTreeCacheView(plain, positions: positions, mask: treeMask,
        perTokenAttention: perTokenAttention, visible: visible)
    }
    var emit = LMOutput.State()
    emit[mtpEmitFlagKey] = true
    let (output, features) = try captureFeatures(model: model, auxiliaryLayers: auxiliaryLayers,
      expectedSlots: slots) {
      model(LMInput.Text(tokens: tokens), cache: viewed, state: emit)
    }
    let greedy = argMax(output.logits[0], axis: -1).asType(.int32)
    eval(greedy, features)
    return Verification(greedy: greedy.asArray(Int32.self), logits: output.logits[0], features: features)
  }

  /// Row 2225: after a hybrid verify, keeps the accepted root path `keep` (slots in path order,
  /// root first). Attention layers keep those entries; every Gated-DeltaNet layer takes the state
  /// its last kept slot recorded. An empty `keep` drops the whole forward.
  static func compact(_ cache: HybridCaches, layout: NativeDraftTree.Layout, keep: [Int]) throws {
    if let last = keep.last {
      guard keep == layout.visibleSlots[last] else {
        throw CoreFailure(code: "invalid_input", message: "A hybrid tree keeps one root path.")
      }
    }
    for layer in cache.recurrent {
      defer { layer.orvletSaveSpeculativeCheckpoints([], advancedBy: nil) }
      guard let last = keep.last else { continue }
      guard let state = layer.orvletSpeculativeCheckpoints().first(where: { $0.prefix == last + 1 }) else {
        throw CoreFailure(code: "provider_failure", message: "The tree verify recorded no state for the accepted slot.")
      }
      layer[0] = state.conv
      layer[1] = state.recurrent
      layer.advance(keep.count)
    }
    compact(cache.attention, appended: layout.count + 1, keep: keep)
  }

  /// Keeps `keep` (offsets into the last `appended` entries, ascending path order) and drops the
  /// rest of them from every layer.
  static func compact(_ cache: [KVCacheSimple], appended: Int, keep: [Int]) {
    precondition(keep.count <= appended && keep.allSatisfy { (0 ..< appended).contains($0) }, "kept entries")
    if keep == Array(0 ..< keep.count) {
      for layer in cache { layer.trim(appended - keep.count) }
      return
    }
    let base = cache[0].offset - appended
    let index = MLXArray(keep.map { Int32(base + $0) })
    var gathered: [(MLXArray, MLXArray)] = []
    for layer in cache {
      let state = layer.state
      gathered.append((state[0][0..., 0..., index, 0...], state[1][0..., 0..., index, 0...]))
    }
    eval(gathered.flatMap { [$0.0, $0.1] })
    for (layer, entry) in zip(cache, gathered) {
      layer.trim(appended)
      _ = layer.update(keys: entry.0, values: entry.1)
    }
  }
}
