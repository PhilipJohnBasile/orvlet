// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon

/// One packed layer. GDN state is [batch, value heads, value dimension, key dimension].
struct NativeDASCCompressedState {
  let packed: MLXArray
  let headCount: Int
  let retainedHeads: [Int]

  var bytes: UInt64 { UInt64(packed.nbytes) }

  /// Increasing A_log decreases the reference retention horizon, so this comparison is exact
  /// even when the expression for the horizon would saturate at either end.
  static func retainedHeads(aLog: [Float], keepRatio: Double) -> [Int]? {
    guard !aLog.isEmpty, aLog.allSatisfy(\.isFinite), keepRatio > 0, keepRatio < 1 else { return nil }
    let count = max(1, Int(Double(aLog.count) * keepRatio))
    return Array(aLog.indices.sorted {
      aLog[$0] == aLog[$1] ? $0 < $1 : aLog[$0] < aLog[$1]
    }.prefix(count)).sorted()
  }

  init?(state: MLXArray, headCount: Int, retainedHeads: [Int]) {
    guard state.ndim == 4, state.dim(1) == headCount, !retainedHeads.isEmpty,
      retainedHeads.count < headCount, retainedHeads.allSatisfy({ (0..<headCount).contains($0) }) else { return nil }
    self.headCount = headCount
    self.retainedHeads = retainedHeads
    packed = contiguous(state.take(MLXArray(retainedHeads.map(Int32.init)), axis: 1))
    eval(packed)
  }

  func restored() -> MLXArray {
    let zero = MLXArray.zeros([packed.dim(0), 1, packed.dim(2), packed.dim(3)], dtype: packed.dtype)
    var source = Array(repeating: retainedHeads.count, count: headCount)
    for (index, head) in retainedHeads.enumerated() { source[head] = index }
    return concatenated([packed, zero], axis: 1).take(MLXArray(source.map(Int32.init)), axis: 1)
  }
}

enum NativeHybridReusePolicy: String, Sendable {
  case exactCheckpoint = "exact-checkpoint"
  case approximateTailReplay = "approximate-tail-replay"

  static let configured = Self(rawValue: ProcessInfo.processInfo.environment["ORVLET_ENGINE_HYBRID_REUSE_POLICY"] ?? "")
    ?? .exactCheckpoint
}

/// This context exists inside the loaded model's serial generation operation. It borrows the
/// resident model only while that operation owns it, and is never retained by a cache entry.
final class NativeHybridReuseExperiment: @unchecked Sendable {
  @TaskLocal static var current: NativeHybridReuseExperiment?
  static let compresses = ProcessInfo.processInfo.environment["ORVLET_ENGINE_DASC"] == "1"
  static var enabled: Bool { compresses || NativeHybridReusePolicy.configured == .approximateTailReplay }

  struct HeadSelection {
    let headCount: Int
    let retained: [Int]
  }

  let model: any LanguageModel
  let compression: [Int: HeadSelection]
  let policy: NativeHybridReusePolicy

  init?(model: any LanguageModel, compresses: Bool = NativeHybridReuseExperiment.compresses,
    policy: NativeHybridReusePolicy = .configured) {
    guard compresses || policy == .approximateTailReplay else { return nil }
    let target = (model as? NativeHalfPrecisionKVModelAdapter)?.base ?? model
    guard target is Qwen35TextModel || target is Qwen35Model else { return nil }
    self.model = model
    self.policy = policy
    compression = compresses ? Self.headSelections(target) : [:]
  }

  private static func headSelections(_ model: any LanguageModel) -> [Int: HeadSelection] {
    var selections: [Int: HeadSelection] = [:]
    for (path, module) in model.namedModules() {
      let parts = path.split(separator: ".")
      guard parts.count >= 4, parts.last == "linear_attn",
        parts[parts.count - 3] == "layers", let index = Int(parts[parts.count - 2]),
        let weight = module.parameters().flattened().first(where: { $0.0 == "A_log" })?.1,
        weight.ndim == 1 else { continue }
      let aLog = weight.asType(.float32).asArray(Float.self)
      guard let retained = NativeDASCCompressedState.retainedHeads(aLog: aLog, keepRatio: 0.35) else { continue }
      selections[index] = HeadSelection(headCount: aLog.count, retained: retained)
    }
    return selections
  }

  func replay(_ cache: [KVCache], layers: [Int], tokens: [Int], position: Int) -> Bool {
    guard policy == .approximateTailReplay else { return false }
    return NativeTailReplay.restore(cache, layers: layers, tokens: tokens, position: position) { chunk, replayCache in
      let input = LMInput.Text(tokens: MLXArray(chunk.map(Int32.init)).reshaped(1, chunk.count))
      _ = MLXRowExactQuantizedMatvec.$isPrefill.withValue(true) {
        model(input, cache: replayCache, state: nil)
      }
      try NativeForwardFailureLatch.checkCurrent()
      eval(layers.flatMap { replayCache[$0].state })
    } != nil
  }
}

enum NativeTailReplay {
  static func replayLength(prefix: Int, fraction: Double = 0.08) -> Int {
    guard prefix > 0, fraction.isFinite, (0...1).contains(fraction) else { return 0 }
    return min(prefix, max(256, Int(Double(prefix) * fraction)))
  }

  /// Uses exact stored attention KV for each replay query, including earlier rows of its chunk.
  /// State and offsets on the live cache are committed only after the replay has succeeded.
  static func restore(_ cache: [KVCache], layers: [Int], tokens: [Int], position: Int,
    fraction: Double = 0.08, forward: (ArraySlice<Int>, [KVCache]) throws -> Void) -> Int? {
    let count = replayLength(prefix: position, fraction: fraction)
    guard count > 0, position <= tokens.count, !layers.isEmpty, Set(layers).count == layers.count,
      layers.allSatisfy({ cache.indices.contains($0) && type(of: cache[$0]) == MambaCache.self
        && cache[$0].state.count == 2 }),
      let offset = NativeRecurrentCheckpoints.attentionPosition(cache, layers: layers), offset >= position else { return nil }

    let first = position - count
    let recurrent = Set(layers)
    var scratch: [KVCache] = []
    for (index, layer) in cache.enumerated() {
      if recurrent.contains(index) {
        scratch.append(MambaCache())
      } else {
        let half = type(of: layer) == NativeHalfPrecisionKVCache.self
        guard half || type(of: layer) == KVCacheSimple.self else { return nil }
        let state = layer.state
        guard state.count == 2, state.allSatisfy({ $0.ndim == 4 && $0.dim(2) >= position }) else { return nil }
        scratch.append(ReplayAttention(state: state, start: first, halfPrecision: half))
      }
    }
    do {
      for start in stride(from: first, to: position, by: 256) {
        try Task.checkCancellation()
        try forward(tokens[start..<min(position, start + 256)], scratch)
      }
      try Task.checkCancellation()
    } catch { return nil }
    guard scratch.indices.allSatisfy({ recurrent.contains($0) ? scratch[$0].state.count == 2
      : scratch[$0].offset == position }) else { return nil }
    for index in cache.indices where !recurrent.contains(index) {
      guard cache[index].trim(offset - position) == offset - position else { return nil }
    }
    for index in layers {
      guard let live = cache[index] as? MambaCache else { return nil }
      live.state = scratch[index].state
      live.offset = position
    }
    return count
  }

  private final class ReplayAttention: KVCacheAttentionProtocol {
    private let stored: [MLXArray]
    private let halfPrecision: Bool
    private(set) var offset: Int
    var maxSize: Int? { nil }
    var isTrimmable: Bool { false }
    var metaState: [String] {
      get { [] }
      set { precondition(newValue.isEmpty) }
    }
    var state: [MLXArray] {
      get { stored.map { $0[.ellipsis, ..<offset, 0...] } }
      set { preconditionFailure("Tail replay attention is read-only.") }
    }

    init(state: [MLXArray], start: Int, halfPrecision: Bool) {
      stored = state
      self.halfPrecision = halfPrecision
      offset = start
    }

    func innerState() -> [MLXArray] { state }
    func trim(_ n: Int) -> Int { 0 }
    func copy() -> any KVCache { ReplayAttention(state: stored, start: offset, halfPrecision: halfPrecision) }

    func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
      if n == 1 { return .none }
      if returnArray || windowSize.map({ n > $0 }) == true {
        return .array(createCausalMask(n: n, offset: offset, windowSize: windowSize))
      }
      return .causal
    }

    func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
      offset += keys.dim(2)
      return (stored[0][.ellipsis, ..<offset, 0...], stored[1][.ellipsis, ..<offset, 0...])
    }

    func updateAndAttend(queries: MLXArray, keys: MLXArray, values: MLXArray, scale: Float,
      mask: MLXFast.ScaledDotProductAttentionMaskMode) -> MLXArray {
      let (k, v) = update(keys: keys, values: values)
      let q = halfPrecision ? queries.asType(NativeHalfPrecisionKVCache.storage) : queries
      let output = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: mask)
      return output.dtype == queries.dtype ? output : output.asType(queries.dtype)
    }
  }
}
