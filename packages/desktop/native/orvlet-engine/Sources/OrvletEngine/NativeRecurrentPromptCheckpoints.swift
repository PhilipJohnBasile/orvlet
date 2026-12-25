// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// A recurrent cache layer whose complete state round-trips through a settable `state` list and a
/// settable `offset`: the two-slot Gated DeltaNet `MambaCache` and the four-slot PLE host cache
/// `NativeQwen4ExpPLECache` (slots 0/1 GDN convolution + recurrent, slots 2/3 PLE token + dilated
/// convolution history). The checkpoint recorder holds these layers' state and rewinds them.
protocol NativeRecurrentStateCarrier: AnyObject, KVCache {
  var state: [MLXArray] { get set }
  var offset: Int { get set }
}
extension MambaCache: NativeRecurrentStateCarrier {}
extension NativeQwen4ExpPLECache: NativeRecurrentStateCarrier {}

/// Prompt reuse for qualified hybrid models (specs/native-sampling-cache-qualification.md,
/// "Qualified hybrid prompt reuse").
///
/// A hybrid model's linear-attention layers (Gated DeltaNet `MambaCache`) keep a recurrent state that
/// cannot be rewound like attention keys and values. The prompt boundary therefore keeps references
/// to those layers' state at the last complete step-size chunk ends of the prompt's fixed schedule and
/// at the prompt's end. MLX arrays are immutable values, so a reference is an exact copy for as long
/// as it is held (a held array is never donated to a later update). A later prompt that shares the
/// prefix through one of those positions resumes there, with the attention layers trimmed to it, and
/// executes the remaining chunks of its own cold schedule, so its output equals a cold run.
struct NativeRecurrentCheckpoints {
  /// In-memory precision tier for recurrent state checkpoints (Phase 2 `StateTier`).
  enum StateTier: String, Sendable, Equatable {
    /// Tier 1 (Active GDN state, Tail-0/1/2, structural `sys+tools` pin): exact unquantized FP32.
    case exact
    /// Tier 2 (Deep resting geometric-ladder checkpoints): value-axis symmetric INT8 (~3.9x smaller).
    case int8Resting
  }

  /// Symmetric per-row (value-axis) INT8 representation of a resting FP32 recurrent tensor.
  struct Int8QuantizedTensor: @unchecked Sendable {
    let values: MLXArray
    let scales: MLXArray
    let originalDType: DType

    var nbytes: UInt64 { UInt64(values.nbytes + scales.nbytes) }

    static func quantize(_ tensor: MLXArray) -> Int8QuantizedTensor {
      let f32 = tensor.dtype == .float32 ? tensor : tensor.asType(.float32)
      let amax = MLX.max(MLX.abs(f32), axis: -1, keepDims: true)
      let safeScale = MLX.where(amax .> MLXArray(Float(0)), amax / MLXArray(Float(127.0)), MLXArray(Float(1.0)))
      let q = MLX.clip(MLX.round(f32 / safeScale), min: -127.0, max: 127.0).asType(.int8)
      let effectiveScale = MLX.where(amax .> MLXArray(Float(0)), safeScale, MLXArray(Float(0.0)))
      eval(q, effectiveScale)
      return Int8QuantizedTensor(values: q, scales: effectiveScale, originalDType: tensor.dtype)
    }

    func dequantize() -> MLXArray {
      let restored = values.asType(.float32) * scales
      return originalDType == .float32 ? restored : restored.asType(originalDType)
    }
  }

  struct Checkpoint {
    let position: Int
    /// One state list per recurrent layer, in `layers` order. Entries compressed in `restingInt8`
    /// hold a 0-element placeholder so their FP32 buffers are released immediately.
    let states: [[MLXArray]]
    /// Set when the state is kept half-size (row 2531): the dtype each array had before it was narrowed to bfloat16,
    /// which `restore` widens it back to.
    var narrowedFrom: [[DType]]? = nil
    /// Packed recurrent tensors by layer slot. The convolution tensors stay in `states`.
    var compressed: [Int: NativeDASCCompressedState] = [:]
    /// Tier-2 resting INT8 tensors keyed by `[layerSlot: [stateIndex: Int8QuantizedTensor]]`.
    var restingInt8: [Int: [Int: Int8QuantizedTensor]] = [:]
    /// Precision tier of this checkpoint (`.exact` for Tail-0/1/2 & pinned `sys+tools`; `.int8Resting` for deep ladder).
    var tier: StateTier = .exact
    /// True when this checkpoint pins a structural `sys+tools` boundary protected from MARCONI eviction.
    var pinned: Bool = false

    var storedStates: [[MLXArray]] {
      states.enumerated().map { slot, state in
        var items = state.filter { $0.size > 0 }
        if let packed = compressed[slot] { items.append(packed.packed) }
        if let qMap = restingInt8[slot] {
          for idx in qMap.keys.sorted() {
            items.append(qMap[idx]!.values)
            items.append(qMap[idx]!.scales)
          }
        }
        return items
      }
    }
    var bytes: UInt64 {
      var total: UInt64 = 0
      for state in storedStates { for array in state { total += UInt64(array.nbytes) } }
      return total
    }
  }

  /// Complete-chunk checkpoints kept per prompt besides its end when using the legacy trailing-2 cap.
  static let retainedChunkCheckpoints = 2

  /// Row 2531 (specs/native-recurrent-state-bf16-row2531.md): keep each checkpoint's float32 recurrent state as
  /// bfloat16, half the bytes, widened back to float32 when it is restored. Off by default: a restored state is then
  /// bfloat16-accurate rather than bit-exact, so the output stays within tolerance of float32 but is not identical.
  static let halfSizeState = LockedBox(false)

  /// Indices of the recurrent layers in the model's cache list.
  let layers: [Int]
  /// Complete-chunk checkpoints in ascending position.
  var chunks: [Checkpoint]
  /// The state at the prompt's end. Once the cache is rewound to the prompt it is the cache's own
  /// recurrent state, so it costs nothing beyond the cache.
  let end: Checkpoint
  /// Optional pinned `sys+tools` grid position protected from MARCONI eviction.
  var structuralPin: Int? = nil

  /// Memory the complete-chunk checkpoints hold beyond the cache itself.
  var retainedBytes: UInt64 {
    var total: UInt64 = 0
    for checkpoint in chunks { total += checkpoint.bytes }
    return total
  }

  /// The checkpoints as cache carriers, so the session-wipe zeroizer reaches their buffers.
  var carriers: [[KVCache]] {
    (chunks + [end]).map { checkpoint in
      checkpoint.storedStates.map { state -> KVCache in
        let carrier = ArraysCache(size: state.count)
        carrier.state = state
        return carrier
      }
    }
  }

  /// The recurrent layer indices of a cache the boundary can rewind exactly: every layer is an
  /// ordinary `KVCacheSimple` (or its float16 form, `NativeHalfPrecisionKVCache`) or the QSA
  /// sparse-attention cache, or an exact `MambaCache` or four-slot `NativeQwen4ExpPLECache`, with at
  /// least one recurrent and one attention layer. Nil otherwise (no recurrent layer, quantized or
  /// paged keys, sliding windows, other custom caches).
  static func recurrentLayers(_ cache: [KVCache]) -> [Int]? {
    var recurrent: [Int] = []
    var attention = 0
    for (index, layer) in cache.enumerated() {
      if type(of: layer) == MambaCache.self || type(of: layer) == NativeQwen4ExpPLECache.self {
        recurrent.append(index)
      } else if type(of: layer) == KVCacheSimple.self || type(of: layer) == NativeHalfPrecisionKVCache.self
        || type(of: layer) == NativeQwen4ExpQSACache.self || type(of: layer) == NativeAsymmetricKVCache.self {
        attention += 1
      } else { return nil }
    }
    return recurrent.isEmpty || attention == 0 ? nil : recurrent
  }

  /// References to the recurrent layers' current state. A Gated DeltaNet layer holds both the
  /// convolution and the recurrent slot; LFM2's short-convolution layers hold only the convolution
  /// slot; a `qwen4_exp` PLE host layer holds up to four slots. One to four non-empty arrays are all
  /// exact. Nil when a layer is not a recurrent carrier or holds no state yet.
  static func capture(_ cache: [KVCache], layers: [Int], position: Int) -> Checkpoint? {
    guard position > 0 else { return nil }
    var states: [[MLXArray]] = []
    states.reserveCapacity(layers.count)
    for index in layers {
      guard cache.indices.contains(index), let layer = cache[index] as? NativeRecurrentStateCarrier else { return nil }
      let state = layer.state
      guard (1...4).contains(state.count) else { return nil }
      states.append(state)
    }
    return Checkpoint(position: position, states: states)
  }

  /// `checkpoint` with every array that is a strided view (the compiled single-token Gated DeltaNet step
  /// returns its convolution state as a view of a wider buffer) replaced by a row-major copy in its own
  /// buffer; arrays that already are row-major are kept as they are.
  static func compacted(_ checkpoint: Checkpoint) -> Checkpoint {
    guard checkpoint.compressed.isEmpty, checkpoint.restingInt8.isEmpty else { return checkpoint }
    let flat = checkpoint.states.flatMap { $0 }
    if !flat.isEmpty { eval(flat) }
    var replaced: [MLXArray] = []
    let rowMajor = checkpoint.states.map { state in
      state.map { array in
        let next = detachIfStrided(array)
        if next !== array { replaced.append(next) }
        return next
      }
    }
    if !replaced.isEmpty { eval(replaced) }
    guard halfSizeState.value, checkpoint.narrowedFrom == nil else {
      return Checkpoint(position: checkpoint.position, states: rowMajor, narrowedFrom: checkpoint.narrowedFrom,
        tier: checkpoint.tier, pinned: checkpoint.pinned)
    }
    // Only float32 arrays narrow (the Gated DeltaNet recurrent state); a bfloat16 convolution state is already small.
    let original = rowMajor.map { $0.map(\.dtype) }
    let narrowed = rowMajor.map { state in state.map { $0.dtype == .float32 ? $0.asType(.bfloat16) : $0 } }
    eval(narrowed.flatMap { $0 })
    guard original != narrowed.map({ $0.map(\.dtype) }) else {
      return Checkpoint(position: checkpoint.position, states: rowMajor, tier: checkpoint.tier, pinned: checkpoint.pinned)
    }
    return Checkpoint(position: checkpoint.position, states: narrowed, narrowedFrom: original,
      tier: checkpoint.tier, pinned: checkpoint.pinned)
  }

  /// Compresses large `.float32` recurrent tensors (`>= minTensorBytes`, default 4096 bytes) into
  /// value-axis symmetric INT8 (`StateTier.int8Resting`), cutting resting checkpoint RAM by ~3.9x.
  /// Structural `pinned` (`sys+tools`) checkpoints are NEVER downgraded from `.exact`.
  static func quantizeResting(_ checkpoint: Checkpoint, minTensorBytes: Int = 4096) -> Checkpoint {
    guard !checkpoint.pinned, checkpoint.tier == .exact, checkpoint.compressed.isEmpty, checkpoint.restingInt8.isEmpty else {
      return checkpoint
    }
    var newStates = checkpoint.states
    var quantizedMap: [Int: [Int: Int8QuantizedTensor]] = [:]
    let emptyPlaceholder = MLXArray([Int8]())
    for slot in newStates.indices {
      var slotMap: [Int: Int8QuantizedTensor] = [:]
      for idx in newStates[slot].indices {
        let arr = newStates[slot][idx]
        if arr.dtype == .float32 && arr.nbytes >= minTensorBytes {
          slotMap[idx] = Int8QuantizedTensor.quantize(arr)
          newStates[slot][idx] = emptyPlaceholder
        }
      }
      if !slotMap.isEmpty { quantizedMap[slot] = slotMap }
    }
    guard !quantizedMap.isEmpty else { return checkpoint }
    return Checkpoint(
      position: checkpoint.position,
      states: newStates,
      narrowedFrom: checkpoint.narrowedFrom,
      compressed: checkpoint.compressed,
      restingInt8: quantizedMap,
      tier: .int8Resting,
      pinned: checkpoint.pinned)
  }

  /// Applies the 3-tier recurrent precision policy across retained chunks: `end` (Tail-0), the
  /// trailing `recentExactCount` chunks (default 2: Tail-1 and Tail-2), and every `pinned`
  /// (`sys+tools`) checkpoint stay strictly `.exact`; deeper geometric-ladder checkpoints downgrade
  /// to `.int8Resting` (~3.9x smaller).
  @discardableResult
  mutating func applyStateTiers(recentExactCount: Int = 2, minTensorBytes: Int = 4096) -> UInt64 {
    let keepExactStart = max(0, chunks.count - max(0, recentExactCount))
    var savedBytes: UInt64 = 0
    for idx in 0 ..< keepExactStart {
      guard !chunks[idx].pinned, chunks[idx].tier == .exact else { continue }
      let before = chunks[idx].bytes
      let next = Self.quantizeResting(chunks[idx], minTensorBytes: minTensorBytes)
      let after = next.bytes
      if after < before { savedBytes += (before - after) }
      chunks[idx] = next
    }
    return savedBytes
  }

  static func compress(_ checkpoint: Checkpoint, layers: [Int],
    selections: [Int: NativeHybridReuseExperiment.HeadSelection]) -> Checkpoint {
    guard !selections.isEmpty, checkpoint.compressed.isEmpty, checkpoint.narrowedFrom == nil else { return checkpoint }
    var states = checkpoint.states
    var compressed: [Int: NativeDASCCompressedState] = [:]
    for (slot, layer) in layers.enumerated() where states.indices.contains(slot) && states[slot].count == 2 {
      guard let selection = selections[layer],
        let packed = NativeDASCCompressedState(state: states[slot][1], headCount: selection.headCount,
          retainedHeads: selection.retained) else { continue }
      states[slot].removeLast()
      compressed[slot] = packed
    }
    return Checkpoint(position: checkpoint.position, states: states, compressed: compressed,
      pinned: checkpoint.pinned)
  }

  private static func isRowMajor(_ array: MLXArray) -> Bool {
    let data = array.asData(access: .noCopy)
    var rowMajor = Array(repeating: 1, count: data.shape.count)
    for index in stride(from: data.shape.count - 2, through: 0, by: -1) {
      rowMajor[index] = rowMajor[index + 1] * data.shape[index + 1]
    }
    return data.strides == rowMajor
  }

  private static func detachIfStrided(_ array: MLXArray) -> MLXArray {
    guard !isRowMajor(array) else { return array }
    let shape = array.shape
    return (array.reshaped([-1]) + MLXArray(0, dtype: array.dtype)).reshaped(shape)
  }

  static func compact(_ array: MLXArray) -> MLXArray {
    eval(array)
    let next = detachIfStrided(array)
    if next !== array { eval(next) }
    return next
  }

  /// The common position of the attention layers, nil when they disagree or there are none.
  static func attentionPosition(_ cache: [KVCache], layers: [Int]) -> Int? {
    let recurrent = Set(layers)
    let offsets = cache.indices.filter { !recurrent.contains($0) }.map { cache[$0].offset }
    guard let first = offsets.first, offsets.allSatisfy({ $0 == first }) else { return nil }
    return first
  }

  /// Sets the recurrent layers to `checkpoint` and trims every attention layer to its position.
  /// The recurrent layers' `offset` is set to the position too (the pinned GDN layers never move it),
  /// so every layer of the rewound cache reports the prompt position it holds.
  static func restore(_ cache: [KVCache], layers: [Int], to checkpoint: Checkpoint) -> Bool {
    guard checkpoint.states.count == layers.count, layers.allSatisfy({ cache.indices.contains($0) }),
      let offset = attentionPosition(cache, layers: layers), offset >= checkpoint.position else { return false }
    let recurrent = Set(layers)
    if offset > checkpoint.position {
      let trim = offset - checkpoint.position
      for index in cache.indices where !recurrent.contains(index) {
        guard cache[index].isTrimmable, cache[index].trim(trim) == trim else { return false }
      }
    }
    for (slot, index) in layers.enumerated() {
      guard let layer = cache[index] as? NativeRecurrentStateCarrier,
        (1...4).contains(checkpoint.states[slot].count) else { return false }
      var state = checkpoint.states[slot]
      if let qMap = checkpoint.restingInt8[slot] {
        for (idx, q) in qMap where state.indices.contains(idx) {
          state[idx] = q.dequantize()
        }
      }
      if let compressed = checkpoint.compressed[slot] { state.append(compressed.restored()) }
      if let original = checkpoint.narrowedFrom?[slot], original.count == state.count {
        state = zip(state, original).map { $0.dtype == $1 ? $0 : $0.asType($1) }
      }
      layer.state = state
      layer.offset = checkpoint.position
    }
    return true
  }

  /// Rewinds a cache that ran past its prompt (generation) back to the prompt's end.
  func rewindToEnd(_ cache: [KVCache]) -> Bool { Self.restore(cache, layers: layers, to: end) }

  /// Rewinds the cache to the latest complete-chunk checkpoint at or before `position`, returning the
  /// checkpoints a request resuming there inherits. Nil when there is none.
  func rewind(_ cache: [KVCache], toAtMost position: Int) -> (position: Int, inherited: [Checkpoint])? {
    guard let index = chunks.lastIndex(where: { $0.position <= position && $0.position < end.position }),
      Self.restore(cache, layers: layers, to: chunks[index]) else { return nil }
    return (chunks[index].position, Array(chunks[...index]))
  }

  /// MARCONI marginal-utility eviction (`gapTokens / checkpointBytes`): drops the lowest-utility
  /// interior checkpoint first, protecting Tail-1 and `pinned` (`sys+tools`) until no unprotected
  /// interior checkpoints remain.
  @discardableResult
  mutating func evictLowestUtilityCheckpoint() -> UInt64? {
    guard !chunks.isEmpty else { return nil }
    let tailIndex = chunks.count - 1
    let unprotected = chunks.indices.filter { $0 != tailIndex && !chunks[$0].pinned }
    let candidates: [Int]
    if !unprotected.isEmpty {
      candidates = unprotected
    } else if chunks.count > 1 {
      candidates = chunks.indices.filter { $0 != tailIndex }
    } else {
      candidates = [tailIndex]
    }
    guard let victim = candidates.min(by: { lhs, rhs in
      let lhsPrev = lhs > 0 ? chunks[lhs - 1].position : 0
      let rhsPrev = rhs > 0 ? chunks[rhs - 1].position : 0
      let lhsUtil = Double(max(1, chunks[lhs].position - lhsPrev)) / Double(max(1, chunks[lhs].bytes))
      let rhsUtil = Double(max(1, chunks[rhs].position - rhsPrev)) / Double(max(1, chunks[rhs].bytes))
      if lhsUtil != rhsUtil { return lhsUtil < rhsUtil }
      return chunks[lhs].position < chunks[rhs].position
    }) else { return nil }
    let freed = chunks[victim].bytes
    chunks.remove(at: victim)
    return freed
  }

  /// Sheds unprotected interior checkpoints under `.warning` memory pressure while keeping Tail-1
  /// and `pinned` (`sys+tools`).
  @discardableResult
  mutating func trimUnprotectedForMemoryPressure() -> UInt64 {
    guard chunks.count > 1 else { return 0 }
    let tailPosition = chunks.last?.position
    var freed: UInt64 = 0
    chunks.removeAll { checkpoint in
      let keep = checkpoint.pinned || checkpoint.position == tailPosition
      if !keep { freed += checkpoint.bytes }
      return !keep
    }
    return freed
  }

  /// Cold-tier carrier checkpoints to persist alongside `end`: the trailing complete chunk and
  /// (when distinct) the pinned `sys+tools` boundary, materialized as `MambaCache` arrays for
  /// `NativeColdKVBlocks.write`.
  func coldPersistenceCarriers() -> [(position: Int, caches: [KVCache])] {
    var selected: [Checkpoint] = []
    if let pinned = chunks.first(where: { $0.pinned && $0.position < end.position }) {
      selected.append(pinned)
    }
    if let tail = chunks.last, tail.position < end.position,
      !selected.contains(where: { $0.position == tail.position }) {
      selected.append(tail)
    }
    return selected.compactMap { checkpoint in
      guard checkpoint.compressed.isEmpty else { return nil }
      var restoredCaches: [KVCache] = []
      restoredCaches.reserveCapacity(checkpoint.states.count)
      for (slot, raw) in checkpoint.states.enumerated() {
        var state = raw
        if let qMap = checkpoint.restingInt8[slot] {
          for (idx, q) in qMap where state.indices.contains(idx) {
            state[idx] = q.dequantize()
          }
        }
        if let original = checkpoint.narrowedFrom?[slot], original.count == state.count {
          state = zip(state, original).map { $0.dtype == $1 ? $0 : $0.asType($1) }
        }
        let mamba = MambaCache()
        mamba.state = state
        mamba.offset = checkpoint.position
        restoredCaches.append(mamba)
      }
      return (checkpoint.position, restoredCaches)
    }
  }
}

/// LFM2/LFM2.5 (lfm2, lfm2_moe): a hybrid stack of short-convolution layers and full-attention
/// layers. Its convolution layers are exact `MambaCache` slots, so the same checkpoint contract
/// applies with one state array per layer (specs/native-sampling-cache-qualification.md,
/// "Qualified hybrid prompt reuse"). Metadata only; the recorder still refuses any other layout.
enum NativeShortConvPromptReuse {
  static let families: Set<String> = ["lfm2", "lfm2_moe"]

  static func declares(directory: URL) -> Bool {
    guard let config = HubModelFiles.json(directory.appendingPathComponent("config.json")),
      let family = config["model_type"] as? String, families.contains(family),
      let types = config["layer_types"] as? [String], types.count > 0 else { return false }
    return types.contains("conv") && types.contains("full_attention")
  }
}

/// Qwen3.5/3.6/3.8 dense and MoE (`qwen3_5`, `qwen3_5_text`, `qwen3_5_moe`, `qwen3_5_moe_text`):
/// Gated DeltaNet layers (exact two-array `MambaCache`) interleaved with full-attention layers,
/// the same layout the Prism Qwen3.5 contract already qualifies. Metadata only; the recorder still
/// refuses any other layout, and the draft, DFlash and MTP routes keep their own gates
/// (`specs/native-sampling-cache-qualification.md`, "Qualified hybrid prompt reuse").
enum NativeQwen35PromptReuse {
  static let families: Set<String> = ["qwen3_5", "qwen3_5_text", "qwen3_5_moe", "qwen3_5_moe_text"]

  static func declares(directory: URL) -> Bool {
    guard let config = HubModelFiles.json(directory.appendingPathComponent("config.json")) else { return false }
    let text = config["text_config"] as? [String: Any] ?? config
    guard let family = text["model_type"] as? String ?? config["model_type"] as? String, families.contains(family),
      let types = text["layer_types"] as? [String] else { return false }
    return types.contains("linear_attention") && types.contains("full_attention")
  }
}

/// Qwen3.8-Flash-Next (`qwen4_exp`): Gated DeltaNet + 4-slot PLE host layers interleaved with sparse
/// QSA attention. Its recurrent layers are `MambaCache` (non-PLE linear attention) and
/// `NativeQwen4ExpPLECache` (PLE host), its attention layers are `NativeQwen4ExpQSACache`, so the
/// recorder keeps the PLE + GDN recurrent state and trims the QSA lanes
/// (`specs/native-sampling-cache-qualification.md`, "`qwen4_exp` hybrid prefix-cache reuse").
enum NativeQwen4ExpPromptReuse {
  static func declares(directory: URL) -> Bool {
    guard let config = HubModelFiles.json(directory.appendingPathComponent("config.json")) else { return false }
    let text = config["text_config"] as? [String: Any] ?? config
    guard (config["model_type"] as? String) == "qwen4_exp",
      (text["model_type"] as? String) == "qwen4_exp_text",
      let types = text["layer_types"] as? [String] else { return false }
    return types.contains("linear_attention")
      && types.contains(where: { $0 == "full_attention" || $0 == "qwen_sparse_attention" })
  }
}

/// Nemotron-H / Nemotron 3.5 Lightning & Super-VL (`nemotron_h`, `nemotron_h_omni`, rows 2009/2148/2669):
/// Mamba-2 recurrent layers (exact two-array `MambaCache`) interleaved with full-attention layers
/// (`KVCacheSimple`) and stateless MoE/MLP blocks. Metadata only; the recorder still refuses any
/// other cache layout.
enum NativeNemotronHPromptReuse {
  static func declares(directory: URL) -> Bool {
    guard let config = HubModelFiles.json(directory.appendingPathComponent("config.json")) else { return false }
    let text = (config["text_config"] as? [String: Any])
      ?? (config["llm_config"] as? [String: Any]) ?? config
    let modelType = ((config["model_type"] as? String) ?? (text["model_type"] as? String) ?? "").lowercased()
    guard ["nemotron_h", "nemotron_h_omni"].contains(modelType) else { return false }
    if let types = (text["layers_block_type"] as? [String]) ?? (config["layers_block_type"] as? [String]) {
      return types.contains("mamba") && types.contains("attention")
    }
    if let pattern = (text["hybrid_override_pattern"] as? String) ?? (config["hybrid_override_pattern"] as? String) {
      return pattern.contains("M") && pattern.contains("*")
    }
    if let parts = (text["hybrid_override_pattern"] as? [String]) ?? (config["hybrid_override_pattern"] as? [String]) {
      let joined = parts.joined()
      return joined.contains("M") && joined.contains("*")
    }
    return false
  }
}

/// inclusionAI Ling 3.x / Ring (`bailing_hybrid`, `bailing_moe_linear`, `bailing_moe_v3`, row 3336):
/// KDA or Lightning GLA linear layers (`MambaCache`) interleaved with MLA or GQA global layers
/// (`KVCacheSimple`) at every `layer_group_size` boundary.
enum NativeBailingPromptReuse {
  static func declares(directory: URL) -> Bool {
    guard let config = HubModelFiles.json(directory.appendingPathComponent("config.json")),
      let decoded = try? NativeBailingConfiguration.decode(config)
    else { return false }
    return decoded.linearLayerCount > 0 && decoded.globalLayerCount > 0
  }
}

/// Records a prefill's recurrent checkpoints for `NativePromptBoundary` on the fixed cold grid
/// using the budget-aware Structural (`sys+tools`) + Geometric Sparse Ladder policy.
final class NativeRecurrentCheckpointRecorder {
  let layers: [Int]
  let promptTokens: Int
  let policy: NativePromptCheckpointPolicy
  private let wanted: Set<Int>
  private let resolvedPin: Int?
  private var inherited: [NativeRecurrentCheckpoints.Checkpoint]
  private var captured: [NativeRecurrentCheckpoints.Checkpoint] = []
  private(set) var end: NativeRecurrentCheckpoints.Checkpoint?

  /// `inherited` are the checkpoints a reused prefix already had (positions at or before the reuse).
  init(layers: [Int], schedule: NativePromptSchedule, step: Int,
    inherited: [NativeRecurrentCheckpoints.Checkpoint] = [],
    policy: NativePromptCheckpointPolicy = NativePromptCheckpointPolicy()) {
    self.layers = layers
    self.policy = policy
    promptTokens = schedule.tokens
    var position = 0, complete: [Int] = []
    for chunk in schedule.chunks {
      position += chunk
      if chunk == step, position < schedule.tokens { complete.append(position) }
    }
    resolvedPin = policy.resolvedStructuralPin(in: complete)
    wanted = Set(policy.wantedPositions(fromCompleteGrid: complete, step: step))
    self.inherited = inherited
  }

  /// After the forward that ends at absolute `position`.
  func chunkEnded(at position: Int, cache: [KVCache]) {
    guard wanted.contains(position), !captured.contains(where: { $0.position == position }),
      !inherited.contains(where: { $0.position == position }),
      var checkpoint = NativeRecurrentCheckpoints.capture(cache, layers: layers, position: position) else { return }
    checkpoint.pinned = (position == resolvedPin)
    captured.append(NativeRecurrentCheckpoints.compacted(checkpoint))
  }

  /// After the prompt's final forward (or on an exact replay, with the replayed cache), BEFORE decode mutates state.
  func promptEnded(cache: [KVCache]) {
    end = NativeRecurrentCheckpoints.capture(cache, layers: layers, position: promptTokens)
      .map(NativeRecurrentCheckpoints.compacted)
  }

  /// The checkpoints to keep with this prompt, nil when the prompt's end was not recorded. Every kept
  /// array owns a row-major buffer (`NativeRecurrentCheckpoints.compacted`), so a session wipe can
  /// overwrite it in place.
  var checkpoints: NativeRecurrentCheckpoints? {
    guard let end else { return nil }
    var byPosition: [Int: NativeRecurrentCheckpoints.Checkpoint] = [:]
    for var item in inherited where item.position < end.position {
      if item.position == resolvedPin { item.pinned = true }
      byPosition[item.position] = NativeRecurrentCheckpoints.compacted(item)
    }
    for item in captured where item.position < end.position {
      byPosition[item.position] = item
    }
    var bundle = NativeRecurrentCheckpoints(
      layers: layers,
      chunks: byPosition.values.sorted { $0.position < $1.position },
      end: end,
      structuralPin: resolvedPin)
    while bundle.chunks.count > policy.maxCheckpoints {
      if bundle.evictLowestUtilityCheckpoint() == nil { break }
    }
    return bundle
  }
}
