// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Mixed-precision quantized key/value cache for Flint's full-attention layers
// (specs/orvlet-engine-flint-long-context-row-2037.md), after rec's MixedQuantizedKVCache
// (github.com/recursive-oss/rec, engine/src/rec_mlx/model.py, revision 497c9035923e6886fbaa6f9bc557b30eb3857a42,
// Apache-2.0, whose licence text is in third-party/upstream).
// Modified by Orvlet: changes are listed in third-party/copied-components.json and
// specs/orvlet-engine-flint-long-context-row-2037.md.
// Modified by Orvlet contributors, 2026: rewritten for MLX Swift with the pinned library's cache protocol, geometric
// growth, trimming, copying and serialization; keys and values may use different bit widths.

import Foundation
import MLX
import MLXLMCommon

/// Keys and values stored as affine-quantized words, scales and biases, each at its own bit width.
final class NativeFlintMixedKVCache: KVCache {
  typealias Quantized = (words: MLXArray, scales: MLXArray, biases: MLXArray)

  static let minimumGrowth = 1024
  static let supportedBits: Set<Int> = [4, 8]
  static let supportedGroups: Set<Int> = [32, 64, 128]

  let groupSize: Int
  let keyBits: Int
  let valueBits: Int
  private var keys: Quantized?
  private var values: Quantized?
  private(set) var offset = 0
  var maxSize: Int? { nil }

  init(groupSize: Int, keyBits: Int, valueBits: Int) {
    precondition(Self.supportedGroups.contains(groupSize) && Self.supportedBits.contains(keyBits)
      && Self.supportedBits.contains(valueBits), "unsupported Flint KV quantization")
    self.groupSize = groupSize
    self.keyBits = keyBits
    self.valueBits = valueBits
  }

  private var capacity: Int { keys?.words.dim(-2) ?? 0 }

  /// Quantized bytes one token costs in one layer, scales and biases included, for `kvHeads` heads.
  static func bytesPerToken(kvHeads: Int, headDim: Int, groupSize: Int, keyBits: Int, valueBits: Int, elementBytes: Int = 2) -> Int {
    func row(_ bits: Int) -> Int { headDim * bits / 8 + headDim / groupSize * 2 * elementBytes }
    return kvHeads * (row(keyBits) + row(valueBits))
  }

  func innerState() -> [MLXArray] {
    [keys?.words, keys?.scales, keys?.biases, values?.words, values?.scales, values?.biases].compactMap { $0 }
  }

  private func zeros(like source: Quantized, rows: Int) -> Quantized {
    func block(_ array: MLXArray) -> MLXArray {
      var shape = array.shape
      shape[shape.count - 2] = rows
      return MLXArray.zeros(shape, dtype: array.dtype)
    }
    return (block(source.words), block(source.scales), block(source.biases))
  }

  private func concatenate(_ a: Quantized, _ b: Quantized) -> Quantized {
    (concatenated([a.words, b.words], axis: -2), concatenated([a.scales, b.scales], axis: -2),
      concatenated([a.biases, b.biases], axis: -2))
  }

  private func prefix(_ q: Quantized, _ count: Int) -> Quantized {
    (q.words[.ellipsis, ..<count, 0...], q.scales[.ellipsis, ..<count, 0...], q.biases[.ellipsis, ..<count, 0...])
  }

  private func quantize(_ array: MLXArray, bits: Int) -> Quantized {
    let result = MLX.quantized(array, groupSize: groupSize, bits: bits, mode: .affine)
    return (result.wq, result.scales, result.biases ?? MLXArray.zeros(like: result.scales))
  }

  /// Makes room for `needed` rows. Capacity grows geometrically, in multiples of 256 rows, and only live rows are copied.
  private func ensureCapacity(_ needed: Int, like k: Quantized, _ v: Quantized) {
    func rounded(_ rows: Int) -> Int { (rows + 255) / 256 * 256 }
    guard let currentKeys = keys, let currentValues = values else {
      let rows = rounded(max(Self.minimumGrowth, needed))
      keys = zeros(like: k, rows: rows)
      values = zeros(like: v, rows: rows)
      return
    }
    guard needed > capacity else { return }
    let newCapacity = capacity + rounded(max(Self.minimumGrowth, capacity / 4, needed - capacity))
    keys = concatenate(prefix(currentKeys, offset), zeros(like: currentKeys, rows: newCapacity - offset))
    values = concatenate(prefix(currentValues, offset), zeros(like: currentValues, rows: newCapacity - offset))
  }

  /// Appends `keys` and `values` (`[batch, heads, steps, dim]`) and returns the whole quantized history.
  func updateMixed(keys newKeys: MLXArray, values newValues: MLXArray) -> (keys: Quantized, values: Quantized) {
    let steps = newKeys.dim(2)
    let previous = offset
    let quantizedKeys = quantize(newKeys, bits: keyBits)
    let quantizedValues = quantize(newValues, bits: valueBits)
    ensureCapacity(previous + steps, like: quantizedKeys, quantizedValues)
    write(quantizedKeys, quantizedValues, at: previous)
    offset = previous + steps
    return history()
  }

  /// `keys` and `values` as the cache would store and later read them: quantized at this cache's widths, then dequantized.
  /// A tree verify row attends its own block's keys through this so it sees what a committed row would be.
  func storedForm(keys: MLXArray, values: MLXArray) -> (keys: MLXArray, values: MLXArray) {
    let k = quantize(keys, bits: keyBits), v = quantize(values, bits: valueBits)
    return (MLX.dequantized(k.words, scales: k.scales, biases: k.biases, groupSize: groupSize, bits: keyBits, mode: .affine, dtype: keys.dtype),
      MLX.dequantized(v.words, scales: v.scales, biases: v.biases, groupSize: groupSize, bits: valueBits, mode: .affine, dtype: values.dtype))
  }

  /// Appends rows without building the dequantized history (the commit of a tree round, row 2125).
  func append(keys newKeys: MLXArray, values newValues: MLXArray) { _ = updateMixed(keys: newKeys, values: newValues) }

  private func write(_ k: Quantized, _ v: Quantized, at start: Int) {
    let end = start + k.words.dim(-2)
    guard let currentKeys = keys, let currentValues = values else { return }
    currentKeys.words[.ellipsis, start ..< end, 0...] = k.words
    currentKeys.scales[.ellipsis, start ..< end, 0...] = k.scales
    currentKeys.biases[.ellipsis, start ..< end, 0...] = k.biases
    currentValues.words[.ellipsis, start ..< end, 0...] = v.words
    currentValues.scales[.ellipsis, start ..< end, 0...] = v.scales
    currentValues.biases[.ellipsis, start ..< end, 0...] = v.biases
  }

  private func history() -> (keys: Quantized, values: Quantized) {
    guard let k = keys, let v = values else {
      NativeForwardFailureLatch.recordCurrent(
        code: "provider_failure",
        message: "An empty Flint mixed KV cache was read before any keys or values were written.")
      let empty = Quantized(
        words: MLXArray.zeros([1, 1, 0, 1], dtype: .uint32),
        scales: MLXArray.zeros([1, 1, 0, 1], dtype: .float16),
        biases: MLXArray.zeros([1, 1, 0, 1], dtype: .float16))
      return (empty, empty)
    }
    return (prefix(k, offset), prefix(v, offset))
  }

  /// Keys and values dequantized to `dtype` for the fused prefill attention.
  func dequantizedHistory(dtype: DType) -> (keys: MLXArray, values: MLXArray) {
    guard keys != nil, values != nil else {
      NativeForwardFailureLatch.recordCurrent(
        code: "provider_failure",
        message: "An empty Flint mixed KV cache was dequantized before any keys or values were written.")
      let empty = MLXArray.zeros([1, 1, 0, 1], dtype: dtype)
      return (empty, empty)
    }
    let h = history()
    return (MLX.dequantized(h.keys.words, scales: h.keys.scales, biases: h.keys.biases, groupSize: groupSize, bits: keyBits, mode: .affine, dtype: dtype),
      MLX.dequantized(h.values.words, scales: h.values.scales, biases: h.values.biases, groupSize: groupSize, bits: valueBits, mode: .affine, dtype: dtype))
  }

  /// The protocol's append for callers that want ordinary arrays: appends, then returns the dequantized history.
  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    _ = updateMixed(keys: keys, values: values)
    let h = dequantizedHistory(dtype: keys.dtype)
    return (h.keys, h.values)
  }

  var state: [MLXArray] {
    get {
      guard keys != nil, offset > 0 else { return [] }
      let h = history()
      return [h.keys.words, h.keys.scales, h.keys.biases, h.values.words, h.values.scales, h.values.biases]
    }
    set {
      if newValue.isEmpty {
        keys = nil
        values = nil
        offset = 0
        return
      }
      guard newValue.count == 6 else {
        keys = nil
        values = nil
        offset = 0
        return
      }
      keys = (newValue[0], newValue[1], newValue[2])
      values = (newValue[3], newValue[4], newValue[5])
    }
  }

  var metaState: [String] {
    get { [String(offset), String(groupSize), String(keyBits), String(valueBits)] }
    set {
      guard newValue.count == 4, let offset = Int(newValue[0]), Int(newValue[1]) == groupSize,
        Int(newValue[2]) == keyBits, Int(newValue[3]) == valueBits, offset >= 0 else {
        keys = nil
        values = nil
        self.offset = 0
        return
      }
      self.offset = offset
    }
  }

  var isTrimmable: Bool { true }

  @discardableResult
  func trim(_ n: Int) -> Int {
    let trimmed = max(0, min(offset, n))
    offset -= trimmed
    return trimmed
  }

  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    if n == 1 { return .none }
    if returnArray || (windowSize != nil && n > windowSize!) {
      return .array(createCausalMask(n: n, offset: offset, windowSize: windowSize))
    }
    return .causal
  }

  func copy() -> any KVCache {
    let copy = NativeFlintMixedKVCache(groupSize: groupSize, keyBits: keyBits, valueBits: valueBits)
    let current = state
    if !current.isEmpty { copy.state = current.map { $0[.ellipsis] } }
    copy.offset = offset
    return copy
  }
}
