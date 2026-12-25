// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// Full-attention keys and values of a float32 model kept in float16, with the attention computed in
/// float16 and returned in the model's own dtype (specs/orvlet-engine-prism-hadamard-qwen35.md,
/// "Half-precision attention"). Storage grows like the pinned `KVCacheSimple` (256-row steps) and trims
/// the same way. The pinned attention dispatch hands this cache the whole step through
/// `KVCacheAttentionProtocol`, so queries are cast together with the stored keys and values and MLX
/// never widens the cache back to float32.
final class NativeHalfPrecisionKVCache: KVCacheAttentionProtocol, CustomDebugStringConvertible {
  static let storage: DType = .float16
  static let step = 256
  private var keys: MLXArray?
  private var values: MLXArray?

  private(set) var offset = 0
  var maxSize: Int? { nil }
  var ropeOffset: RoPEOffset { .scalar(offset) }
  var isTrimmable: Bool { true }
  var metaState: [String] {
    get { [""] }
    set {
      guard newValue.count == 1 && newValue[0].isEmpty else {
        fatalError("This cache has no meta_state but a meta_state was set.")
      }
    }
  }

  init() {}

  func innerState() -> [MLXArray] { [keys, values].compactMap { $0 } }
  func isTrimmable(after positions: Int) -> Bool { true }
  func prepare(lengths: [Int]?) {}
  func prepare(lengths: MLXArray?) {}
  func finalize() {}

  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    if n == 1 { return .none }
    if returnArray || (windowSize != nil && n > windowSize!) {
      return .array(createCausalMask(n: n, offset: offset, windowSize: windowSize))
    }
    return .causal
  }

  func update(keys newKeys: MLXArray, values newValues: MLXArray) -> (MLXArray, MLXArray) {
    let k = newKeys.dtype == Self.storage ? newKeys : newKeys.asType(Self.storage)
    let v = newValues.dtype == Self.storage ? newValues : newValues.asType(Self.storage)
    let previous = offset
    if keys == nil || previous + k.dim(2) > (keys?.dim(2) ?? 0) {
      let steps = (Self.step + k.dim(2) - 1) / Self.step
      let grownKeys = MLXArray.zeros([k.dim(0), k.dim(1), steps * Self.step, k.dim(3)], dtype: Self.storage)
      let grownValues = MLXArray.zeros([v.dim(0), v.dim(1), steps * Self.step, v.dim(3)], dtype: Self.storage)
      if var currentKeys = keys, var currentValues = values {
        if previous % Self.step != 0 {
          currentKeys = currentKeys[.ellipsis, ..<previous, 0...]
          currentValues = currentValues[.ellipsis, ..<previous, 0...]
        }
        keys = concatenated([currentKeys, grownKeys], axis: 2)
        values = concatenated([currentValues, grownValues], axis: 2)
      } else {
        keys = grownKeys
        values = grownValues
      }
    }
    offset += k.dim(2)
    keys?[.ellipsis, previous ..< offset, 0...] = k
    values?[.ellipsis, previous ..< offset, 0...] = v
    return (keys![.ellipsis, ..<offset, 0...], values![.ellipsis, ..<offset, 0...])
  }

  func updateAndAttend(queries: MLXArray, keys: MLXArray, values: MLXArray, scale: Float,
    mask: MLXFast.ScaledDotProductAttentionMaskMode) -> MLXArray {
    let (cachedKeys, cachedValues) = update(keys: keys, values: values)
    let output = MLXFast.scaledDotProductAttention(queries: queries.asType(Self.storage), keys: cachedKeys,
      values: cachedValues, scale: scale, mask: mask)
    return output.dtype == queries.dtype ? output : output.asType(queries.dtype)
  }

  var state: [MLXArray] {
    get {
      guard let keys, let values else { return [] }
      if offset == keys.dim(2) { return [keys, values] }
      return [keys[.ellipsis, ..<offset, 0...], values[.ellipsis, ..<offset, 0...]]
    }
    set {
      guard newValue.count == 2 else {
        keys = nil; values = nil; offset = 0
        return
      }
      keys = newValue[0]
      values = newValue[1]
      offset = newValue[0].dim(2)
    }
  }

  @discardableResult
  func trim(_ n: Int) -> Int {
    let trimmed = min(offset, n)
    offset -= trimmed
    return trimmed
  }

  func copy() -> any KVCache {
    let new = NativeHalfPrecisionKVCache()
    let current = state
    if !current.isEmpty { new.state = current.map { $0[.ellipsis] } }
    return new
  }

  var debugDescription: String {
    "NativeHalfPrecisionKVCache offset: \(offset), keys: \(keys?.shape.description ?? "-")"
  }
}

/// Whether a load keeps its full-attention caches in float16 (specs/orvlet-engine-prism-hadamard-qwen35.md,
/// "Half-precision attention"). Off unless the operator opts in with ORVLET_ENGINE_FLOAT16_ATTENTION=1,
/// and then only for a single-request language load of a model that computes in float32 (its
/// geometry prices cached elements at 4 bytes), at the default full-precision cache with no other
/// cache mode, paging or batching.
enum NativeHalfPrecisionAttention {
  static let operatorVariable = "ORVLET_ENGINE_FLOAT16_ATTENTION"
  static let cacheMode = "float16-attention-v1"

  static func requested(_ environment: [String: String] = ProcessInfo.processInfo.environment) -> Bool {
    environment[operatorVariable] == "1"
  }

  static func applies(requested: Bool, loader: NativeModelLoader, geometry: KVCacheGeometry?,
    precision: KVCachePrecision, kvCacheMode: NativeKVCacheMode?, paged: Bool, slots: Int) -> Bool {
    requested && loader == .language && geometry?.cacheElementBytes == 4 && (geometry?.fullAttentionLayers ?? 0) > 0
      && precision == .float16 && kvCacheMode == nil && !paged && slots == 1
  }
}

/// Wraps a loaded float32 model so its full-attention caches are `NativeHalfPrecisionKVCache`; every
/// other cache (recurrent state, windows) stays the model's own. Forwards every call to the model,
/// so its prefill schedule is the model's (`NativePromptSchedule`).
final class NativeHalfPrecisionKVModelAdapter: Module, LanguageModel {
  let base: any LanguageModel
  var toolCallFormat: ToolCallFormat? { base.toolCallFormat }
  var reasoningConfig: ReasoningConfig? { base.reasoningConfig }

  init(base: any LanguageModel) {
    self.base = base
    super.init()
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] { base.sanitize(weights: weights) }
  func sanitize(weights: [String: MLXArray], metadata: [String: String]) -> [String: MLXArray] {
    base.sanitize(weights: weights, metadata: metadata)
  }
  func prepare() throws { try base.prepare() }
  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?,
    prefill: PrefillParameters) throws -> PrepareResult {
    try base.prepare(input, cache: cache, state: state, prefill: prefill)
  }
  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput {
    base(input, cache: cache, state: state)
  }
  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray { base(inputs, cache: cache) }
  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    try base.newCache(parameters: parameters).map { cache -> KVCache in
      type(of: cache) == KVCacheSimple.self ? NativeHalfPrecisionKVCache() : cache
    }
  }
}
