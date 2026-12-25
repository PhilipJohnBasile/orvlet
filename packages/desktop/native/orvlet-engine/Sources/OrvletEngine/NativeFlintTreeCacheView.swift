// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// What every layer's view of one Flint tree round shares (row 2125,
/// specs/orvlet-engine-flint-draft-tree-row-2125.md): the rotary position of each block row, the
/// block's own ancestor visibility, and the prefix masks the layers of one kind can reuse.
final class NativeFlintTreeContext {
  let round: NativeFlintTreeRound
  let positions: MLXArray
  let blockMask: MLXArray
  private var prefixMasks: [String: MLXArray] = [:]

  init(round: NativeFlintTreeRound) {
    self.round = round
    positions = MLXArray(round.positions.map(Int32.init))
    blockMask = MLXArray(round.blockMask, [round.width, round.width])
  }

  var width: Int { round.width }

  /// Visibility of the retained rows for every block row in a full-attention layer: all of them.
  func fullPrefixMask(rows: Int) -> MLXArray {
    let key = "full|\(rows)"
    if let cached = prefixMasks[key] { return cached }
    let mask = MLXArray.ones([width, rows], dtype: .bool)
    prefixMasks[key] = mask
    return mask
  }

  /// Visibility of the retained rows in a sliding layer: the rows whose position is at most `window - 1` before the block
  /// row's own position. Layers whose rotating caches hold the same rows share one mask (`key`).
  func slidingPrefixMask(key: String, window: Int, rowPositions: () -> [Int32]) -> MLXArray {
    if let cached = prefixMasks[key] { return cached }
    let columns = MLXArray(rowPositions()).expandedDimensions(axis: 0)
    let floor = (positions - Int32(window - 1)).expandedDimensions(axis: 1)
    let mask = columns .>= floor
    prefixMasks[key] = mask
    return mask
  }
}

/// One layer's view of the target cache during a Flint tree round.
///
/// The round's forward runs the block's rows through the layer with their own rotary positions and the
/// tree mask, attending the retained rows plus the block, and leaves the wrapped cache untouched. The
/// block's keys and values are kept here; `commit(slots:)` then appends only the root and the accepted
/// path to the real cache, in path order. That append is the compaction: the rejected rows were never
/// written, so the 513-token rotating window and the quantized full-attention cache need no gather or
/// rewind, and a wrapped ring loses nothing.
final class NativeFlintTreeCacheView: KVCache {
  private(set) var inner: KVCache
  let context: NativeFlintTreeContext
  private var blockKeys: MLXArray?
  private var blockValues: MLXArray?

  init(_ inner: KVCache, context: NativeFlintTreeContext) {
    self.inner = inner
    self.context = context
  }

  /// Caches the tree forward can read without writing: the mixed quantized cache of full-attention layers, the rotating
  /// window of sliding layers, and the plain cache the tests use.
  static func supports(_ cache: KVCache) -> Bool {
    if cache is NativeFlintMixedKVCache || cache is KVCacheSimple { return true }
    if let rotating = cache as? RotatingKVCache { return rotating.preservedPrefixTokensIsZero }
    return false
  }

  /// Rotates `x` (`[1, heads, width, headDim]`) with each block row at its own position: the rows move to the batch axis
  /// so the array-offset form of RoPE gives every row its own offset.
  func rotate<R: RoPELayer>(_ rope: R, _ x: MLXArray) -> MLXArray {
    precondition(x.dim(0) == 1 && x.dim(2) == context.width, "one position per block row")
    return applyRotaryPosition(rope, to: x.transposed(2, 1, 0, 3), offset: .batch(context.positions)).transposed(2, 1, 0, 3)
  }

  /// The retained rows as arrays, and a way to read the position of each when the layer is a sliding one.
  private func retained(dtype: DType) -> (keys: MLXArray, values: MLXArray, positions: (() -> [Int32])?)? {
    if let mixed = inner as? NativeFlintMixedKVCache {
      guard mixed.offset > 0 else { return nil }
      let history = mixed.dequantizedHistory(dtype: dtype)
      return (history.keys, history.values, nil)
    }
    if let rotating = inner as? RotatingKVCache {
      let state = rotating.state
      guard state.count == 2 else { return nil }
      let meta = rotating.metaState
      guard meta.count >= 5, let offset = Int(meta[3]), let next = Int(meta[4]) else {
        preconditionFailure("A rotating cache reports its offset and write index.")
      }
      let rows = state[0].dim(2)
      // The newest row sits just before the write index; older rows precede it, wrapping around the ring.
      return (state[0], state[1], {
        (0 ..< rows).map { row in Int32(offset - 1 - (((next - 1 - row) % rows) + rows) % rows) }
      })
    }
    let state = inner.state
    guard state.count == 2, inner.offset > 0 else { return nil }
    return (state[0], state[1], nil)
  }

  /// Attention for the block under the tree mask. `queries` and `keys` are already rotated.
  func attend(queries: MLXArray, keys: MLXArray, values: MLXArray, scale: Float, sinks: MLXArray) -> MLXArray {
    blockKeys = keys
    blockValues = values
    var blockK = keys, blockV = values
    if let mixed = inner as? NativeFlintMixedKVCache { (blockK, blockV) = mixed.storedForm(keys: keys, values: values) }
    let window = (inner as? RotatingKVCache)?.maxSize
    guard let prefix = retained(dtype: keys.dtype) else {
      return MLXFast.scaledDotProductAttention(queries: queries, keys: blockK, values: blockV, scale: scale,
        mask: .array(context.blockMask), sinks: sinks.asType(queries.dtype))
    }
    let rows = prefix.keys.dim(2)
    let prefixMask: MLXArray
    if let window, let positions = prefix.positions {
      let meta = inner.metaState
      prefixMask = context.slidingPrefixMask(key: "slide|\(rows)|\(meta[3])|\(meta[4])|\(window)", window: window, rowPositions: positions)
    } else {
      prefixMask = context.fullPrefixMask(rows: rows)
    }
    let mask = concatenated([prefixMask, context.blockMask], axis: 1)
    return MLXFast.scaledDotProductAttention(queries: queries,
      keys: concatenated([prefix.keys, blockK], axis: 2), values: concatenated([prefix.values, blockV], axis: 2),
      scale: scale, mask: .array(mask), sinks: sinks.asType(queries.dtype))
  }

  /// Appends the kept block rows to the wrapped cache, in the order given (the root first, then the accepted path).
  func commit(slots: [Int]) {
    guard let blockKeys, let blockValues, !slots.isEmpty else { return }
    let keys: MLXArray, values: MLXArray
    if slots == Array(0 ..< slots.count) {
      keys = blockKeys[0..., 0..., ..<slots.count, 0...]
      values = blockValues[0..., 0..., ..<slots.count, 0...]
    } else {
      let index = MLXArray(slots.map(Int32.init))
      keys = blockKeys[0..., 0..., index, 0...]
      values = blockValues[0..., 0..., index, 0...]
    }
    if let mixed = inner as? NativeFlintMixedKVCache { mixed.append(keys: keys, values: values) } else { _ = inner.update(keys: keys, values: values) }
    self.blockKeys = nil
    self.blockValues = nil
  }

  var offset: Int { inner.offset }
  var maxSize: Int? { inner.maxSize }
  var ropeOffset: RoPEOffset { inner.ropeOffset }
  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    preconditionFailure("A Flint tree view attends through attend(...); it never appends directly.")
  }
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
  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode { .none }
  func copy() -> any KVCache { inner.copy() }
  func innerState() -> [MLXArray] { inner.innerState() }
}

private extension RotatingKVCache {
  /// The tree view reads a ring by its write index and offset; a pinned prefix (`keep > 0`) breaks that layout.
  var preservedPrefixTokensIsZero: Bool { metaState.first == "0" }
}
