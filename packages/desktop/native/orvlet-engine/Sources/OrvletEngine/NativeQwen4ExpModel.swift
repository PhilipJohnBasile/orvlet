// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Adapted from Osaurus vmlx-swift Qwen4Exp (MIT); see THIRD-PARTY-NOTICES.md.
// Modified by Orvlet: port to public MLX Swift operations, reusing the JANGH2 Metal banks; the
// vision tower and media prefill live in NativeQwen4ExpVision.swift; EXL3 routed experts and YaRN
// rotary follow specs/exl3-sushi-packs.md and specs/qwen4-exp-architecture.md.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import MLXVLM

extension NativeQwen4ExpContract.ComputeType {
  var dtype: DType {
    switch self {
    case .bfloat16: return .bfloat16
    case .float16: return .float16
    case .float32: return .float32
    }
  }
}

// MARK: - Norms

/// Load-time derived array owned by one module. Weight updates clear it, so a
/// forward never reads a value derived from replaced parameters.
final class NativeQwen4ExpDerivedArray: @unchecked Sendable {
  private let lock = NSLock()
  private var stored: MLXArray?
  func clear() { lock.withLock { stored = nil } }
  func store(_ value: MLXArray) { lock.withLock { stored = value } }
  func value(dtype: DType) -> MLXArray? { lock.withLock { stored?.dtype == dtype ? stored : nil } }
}

/// Qwen4Exp RMSNorm. Checkpoint weights are centered at zero and applied as
/// `1 + weight` unless the bundle declares the shift already applied
/// (`shift == 0`). Grouped norms normalize each `group`-wide stream slice.
final class NativeQwen4ExpRMSNorm: Module {
  @ParameterInfo(key: "weight") var weight: MLXArray
  let eps: Float
  let shift: Float
  let group: Int?
  private let derived = NativeQwen4ExpDerivedArray()

  init(dimensions: Int, eps: Float, shift: Float, group: Int? = nil) {
    precondition(group.map { $0 > 0 && dimensions.isMultiple(of: $0) } ?? true)
    self.eps = eps
    self.shift = shift
    self.group = group
    _weight.wrappedValue = shift == 0 ? MLXArray.ones([dimensions]) : MLXArray.zeros([dimensions])
    super.init()
  }

  private static func effective(_ weight: MLXArray, shift: Float, dtype: DType) -> MLXArray {
    guard shift != 0 else { return weight.dtype == dtype ? weight : weight.asType(dtype) }
    return (weight.asType(.float32) + shift).asType(dtype)
  }

  /// Precomputes the applied weight in the activation dtype at load.
  func prepareEffectiveWeight(dtype: DType) -> MLXArray {
    let value = Self.effective(weight, shift: shift, dtype: dtype)
    derived.store(value)
    return value
  }

  func effectiveWeight(dtype: DType) -> MLXArray {
    derived.value(dtype: dtype) ?? Self.effective(weight, shift: shift, dtype: dtype)
  }

  @discardableResult
  override func update(
    parameters: ModuleParameters, verify: VerifyUpdate, path: [String] = [],
    modulePath: [String] = []
  ) throws -> Self {
    // Only this module's own weight feeds the derived value; recursive
    // updates that carry no weight (adapter installs elsewhere) keep it.
    if parameters["weight"] != nil { derived.clear() }
    return try super.update(
      parameters: parameters, verify: verify, path: path, modulePath: modulePath)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let applied = derived.value(dtype: x.dtype) ?? Self.effective(weight, shift: shift, dtype: x.dtype)
    guard let group else { return MLXFast.rmsNorm(x, weight: applied, eps: eps) }
    let shape = x.shape
    let grouped = x.reshaped(Array(shape.dropLast()) + [-1, group])
    return MLXFast.rmsNorm(grouped, weight: .mlxNone, eps: eps).reshaped(shape) * applied
  }
}

/// Gated DeltaNet output norm: an ordinary (not zero-centered) RMSNorm times
/// the declared gate activation, evaluated in F32 and cast once.
final class NativeQwen4ExpGatedNorm: Module {
  @ParameterInfo(key: "weight") var weight: MLXArray
  let eps: Float
  let activation: NativeQwen4ExpContract.GateActivation

  init(dimensions: Int, eps: Float, activation: NativeQwen4ExpContract.GateActivation) {
    self.eps = eps
    self.activation = activation
    _weight.wrappedValue = MLXArray.ones([dimensions])
    super.init()
  }

  func callAsFunction(_ x: MLXArray, gate: MLXArray) -> MLXArray {
    let applied = weight.dtype == x.dtype ? weight : weight.asType(x.dtype)
    let normalized = MLXFast.rmsNorm(x, weight: applied, eps: eps).asType(.float32)
    let g = gate.asType(.float32)
    return (normalized * (activation == .sigmoid ? sigmoid(g) : silu(g))).asType(x.dtype)
  }
}

// MARK: - QSA cache

/// Attention keys and values for one QSA segment: 16-bit, or affine-quantized
/// `(packed, scales, biases)` tuples when the cache stores them quantized.
enum NativeQwen4ExpAttendedKV {
  case dense(MLXArray, MLXArray)
  case quantized((MLXArray, MLXArray, MLXArray?), (MLXArray, MLXArray, MLXArray?))
}

/// Model-owned transactional QSA cache: attention keys/values and the layer's
/// raw indexer keys (pre-norm, pre-rope, `[B, T, indexer_head_dim]`) are
/// appended, trimmed and restored together so block selection never reads
/// keys from other positions. Completed pooled index blocks are a derived lane
/// rebuilt from the raw lane after any trim or restore; it is never serialized.
///
/// With a `Quantization` the keys and values are stored with the pinned
/// `QuantizedKVCache` (affine, from the first token) and attended with
/// `quantizedScaledDotProductAttention`; the indexer lane stays 16-bit, as
/// `KVCacheGeometry` prices it. `ropeDelta` is the M-RoPE position shift media
/// prefill leaves for later text (zero for text-only prompts).
final class NativeQwen4ExpQSACache: KVCache {
  struct Quantization: Equatable, Sendable {
    let bits: Int
    let groupSize: Int
  }

  static let identifier = "qwen4-exp-qsa-v1"
  static let quantizedStep = 256
  let quantization: Quantization?
  private var dense = KVCacheSimple()
  private var packed: QuantizedKVCache?
  private var indexStorage: MLXArray?
  private(set) var indexCount = 0
  fileprivate var pooled: MLXArray?
  fileprivate var pooledCount = 0
  var ropeDelta = 0

  init(quantization: Quantization? = nil) {
    if let quantization {
      precondition(
        [4, 8].contains(quantization.bits) && [32, 64, 128].contains(quantization.groupSize),
        "unsupported Qwen4Exp QSA cache quantization")
    }
    self.quantization = quantization
    packed = quantization.map { QuantizedKVCache(groupSize: $0.groupSize, bits: $0.bits) }
  }

  private var kv: any KVCache { packed ?? dense }
  var offset: Int { kv.offset }
  var maxSize: Int? { nil }

  func innerState() -> [MLXArray] { kv.innerState() + [indexStorage, pooled].compactMap { $0 } }

  fileprivate func dropPooled() {
    pooled = nil
    pooledCount = 0
  }

  /// Appends one segment atomically and returns the complete keys, values and
  /// raw indexer keys.
  func append(keys: MLXArray, values: MLXArray, indexKeys: MLXArray) -> (NativeQwen4ExpAttendedKV, MLXArray) {
    precondition(indexCount == kv.offset, "Qwen4Exp QSA indexer lane is out of step with its keys")
    precondition(
      indexKeys.ndim == 3 && keys.ndim == 4 && indexKeys.dim(0) == keys.dim(0)
        && indexKeys.dim(1) == keys.dim(2),
      "Qwen4Exp QSA segment geometry mismatch")
    let attended: NativeQwen4ExpAttendedKV
    if let packed {
      let (k, v) = packed.updateQuantized(keys: keys, values: values)
      attended = .quantized(k, v)
    } else {
      let (k, v) = dense.update(keys: keys, values: values)
      attended = .dense(k, v)
    }
    let previous = indexCount, end = previous + indexKeys.dim(1)
    if let storage = indexStorage {
      precondition(
        storage.dim(0) == indexKeys.dim(0) && storage.dim(2) == indexKeys.dim(2),
        "Qwen4Exp QSA indexer geometry changed")
    }
    if indexStorage == nil || end > indexStorage!.dim(1) || indexStorage!.dtype != indexKeys.dtype {
      let step = max(1, packed == nil ? dense.step : Self.quantizedStep)
      let capacity = (indexKeys.dim(1) + step - 1) / step * step
      let fresh = MLXArray.zeros([indexKeys.dim(0), capacity, indexKeys.dim(2)], dtype: indexKeys.dtype)
      if let storage = indexStorage, previous > 0 {
        indexStorage = concatenated([storage[0..., ..<previous, 0...].asType(indexKeys.dtype), fresh], axis: 1)
      } else {
        indexStorage = fresh
      }
    }
    indexStorage![0..., previous..<end, 0...] = indexKeys
    indexCount = end
    return (attended, indexStorage![0..., ..<end, 0...])
  }

  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    preconditionFailure("Qwen4Exp QSA caches append keys, values and indexer keys atomically")
  }

  /// 16-bit: `[keys, values, indexKeys]`. Quantized: the pinned
  /// `QuantizedKVCache` state (4 or 6 arrays) followed by `indexKeys`.
  var state: [MLXArray] {
    get {
      let inner = kv.state
      guard !inner.isEmpty, let indexStorage else { return [] }
      return inner + [indexStorage[0..., ..<indexCount, 0...]]
    }
    set {
      dropPooled()
      guard !newValue.isEmpty else {
        dense = KVCacheSimple()
        packed = quantization.map { QuantizedKVCache(groupSize: $0.groupSize, bits: $0.bits) }
        indexStorage = nil
        indexCount = 0
        return
      }
      let index = newValue[newValue.count - 1]
      precondition(
        index.ndim == 3 && newValue[0].ndim == 4 && index.dim(1) == newValue[0].dim(2)
          && index.dim(0) == newValue[0].dim(0)
          && (quantization == nil ? newValue.count == 3 : [5, 7].contains(newValue.count)),
        "invalid Qwen4Exp QSA cache state")
      if let quantization, let packed {
        packed.state = Array(newValue.dropLast())
        packed.metaState = [
          String(Self.quantizedStep), String(index.dim(1)), String(quantization.groupSize),
          String(quantization.bits),
        ]
      } else {
        dense.state = [newValue[0], newValue[1]]
      }
      indexStorage = index
      indexCount = index.dim(1)
    }
  }

  /// `[identifier]` for a 16-bit cache without a media shift (the persisted
  /// layout); otherwise `[identifier, precision, ropeDelta]`.
  var metaState: [String] {
    get {
      guard quantization != nil || ropeDelta != 0 else { return [Self.identifier] }
      return [Self.identifier, precisionTag, String(ropeDelta)]
    }
    set {
      if newValue == [Self.identifier], quantization == nil {
        ropeDelta = 0
        return
      }
      precondition(
        newValue.count == 3 && newValue[0] == Self.identifier && newValue[1] == precisionTag
          && Int(newValue[2]) != nil,
        "invalid Qwen4Exp QSA cache metadata")
      ropeDelta = Int(newValue[2])!
    }
  }

  private var precisionTag: String {
    quantization.map { "affine\($0.bits)g\($0.groupSize)" } ?? "float16"
  }

  var isTrimmable: Bool { true }

  @discardableResult
  func trim(_ n: Int) -> Int {
    let trimmed = kv.trim(n)
    indexCount -= trimmed
    if trimmed > 0 { dropPooled() }
    return trimmed
  }

  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    n > 1 ? .causal : .none
  }

  func copy() -> any KVCache {
    let result = NativeQwen4ExpQSACache(quantization: quantization)
    if let packed {
      result.packed = (packed.copy() as! QuantizedKVCache)
    } else {
      result.dense = dense.copy() as! KVCacheSimple
    }
    result.indexStorage = indexStorage.map { $0[0..., ..<indexCount, 0...] }
    result.indexCount = indexCount
    result.pooled = pooled
    result.pooledCount = pooledCount
    result.ropeDelta = ropeDelta
    return result
  }
}

/// Shared slot-indexed recurrent cache interface for Gated DeltaNet (`MambaCache` / `ArraysCache`)
/// and 4-slot PLE host layers (`NativeQwen4ExpPLECache`).
protocol NativeQwen4ExpSlotCache: AnyObject, KVCache {
  subscript(index: Int) -> MLXArray? { get set }
  var offset: Int { get set }
}

extension ArraysCache: NativeQwen4ExpSlotCache {}

/// Four-slot recurrent cache for a `qwen4_exp` PLE host layer (slot 0: GDN convolution history,
/// slot 1: GDN recurrent state, slot 2: PLE token history, slot 3: PLE dilated convolution history)
/// with bounded per-prefix speculative checkpoints.
///
/// `isTrimmable` reports true so `MTPSpeculativeTokenIterator` admits hybrid speculative rounds
/// alongside `MambaCache` and `NativeQwen4ExpQSACache`, while `trim(_:)` is strictly fail-closed:
/// it succeeds ONLY when a matching speculative checkpoint exists for `roundLength - n`, restoring
/// all four slots and `offset` atomically, and returns `0` for any uncheckpointed trim.
final class NativeQwen4ExpPLECache: NativeQwen4ExpSlotCache {
  static let identifier = "qwen4-exp-ple-v1"

  private struct SpeculativeCheckpoint {
    var slots: [MLXArray?]
    var offset: Int
  }

  private var slots: [MLXArray?] = Array(repeating: nil, count: 4)
  var offset: Int = 0
  var maxSize: Int? { nil }
  private var speculativeCheckpoints: [Int: SpeculativeCheckpoint] = [:]
  private var speculativeRoundLength: Int?

  subscript(index: Int) -> MLXArray? {
    get { slots[index] }
    set { slots[index] = newValue }
  }

  func innerState() -> [MLXArray] { slots.compactMap { $0 } }

  var state: [MLXArray] {
    get { slots.compactMap { $0 } }
    set {
      discardSpeculativeCheckpoints()
      guard !newValue.isEmpty else {
        slots = Array(repeating: nil, count: 4)
        offset = 0
        return
      }
      precondition(newValue.count <= 4, "invalid Qwen4Exp PLE cache state")
      slots = Array(repeating: nil, count: 4)
      for (index, array) in newValue.enumerated() { slots[index] = array }
    }
  }

  var metaState: [String] {
    get { [Self.identifier, String(offset)] }
    set {
      if newValue.count == 2, newValue[0] == Self.identifier, let restored = Int(newValue[1]) {
        offset = restored
      }
    }
  }

  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    preconditionFailure("Qwen4Exp PLE caches use slot subscript access")
  }

  func saveSpeculativeCheckpoints(
    _ checkpoints: [(prefix: Int, slots: [MLXArray?])], startOffset: Int, roundLength: Int
  ) {
    speculativeCheckpoints = [:]
    for checkpoint in checkpoints {
      speculativeCheckpoints[checkpoint.prefix] = SpeculativeCheckpoint(
        slots: checkpoint.slots, offset: startOffset + checkpoint.prefix)
    }
    speculativeRoundLength = roundLength
  }

  func discardSpeculativeCheckpoints() {
    speculativeCheckpoints = [:]
    speculativeRoundLength = nil
  }

  var hasSpeculativeCheckpoint: Bool { !speculativeCheckpoints.isEmpty }

  var isTrimmable: Bool { true }

  func isTrimmable(after positions: Int) -> Bool { true }

  @discardableResult
  func trim(_ n: Int) -> Int {
    guard n > 0, let roundLength = speculativeRoundLength else { return 0 }
    let prefix = roundLength - n
    guard let checkpoint = speculativeCheckpoints[prefix] else { return 0 }
    slots = checkpoint.slots
    offset = checkpoint.offset
    // Keep shorter checkpoints so early finalization can rewind committed lookahead too.
    speculativeCheckpoints = speculativeCheckpoints.filter { $0.key < prefix }
    speculativeRoundLength = prefix
    return n
  }

  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    .none
  }

  func copy() -> any KVCache {
    let result = NativeQwen4ExpPLECache()
    result.slots = slots.map { $0?[.ellipsis] }
    result.offset = offset
    return result
  }
}

// MARK: - Gated DeltaNet

/// Qwen3.5-family Gated DeltaNet with the declared output gate. Recurrent
/// state stays F32 (`mamba_ssm_dtype`) through the pinned public kernel.
final class NativeQwen4ExpGatedDeltaNet: Module {
  let geometry: NativeQwen4ExpContract.LinearAttention
  @ModuleInfo(key: "conv1d") var conv1d: Conv1d
  @ModuleInfo(key: "in_proj_qkv") var inProjQKV: Linear
  @ModuleInfo(key: "in_proj_z") var inProjZ: Linear
  @ModuleInfo(key: "in_proj_b") var inProjB: Linear
  @ModuleInfo(key: "in_proj_a") var inProjA: Linear
  @ParameterInfo(key: "dt_bias") var dtBias: MLXArray
  @ParameterInfo(key: "A_log") var aLog: MLXArray
  @ModuleInfo(key: "norm") var norm: NativeQwen4ExpGatedNorm
  @ModuleInfo(key: "out_proj") var outProj: Linear

  init(_ c: NativeQwen4ExpContract) {
    let g = c.linear
    geometry = g
    _conv1d.wrappedValue = Conv1d(
      inputChannels: g.convolutionWidth, outputChannels: g.convolutionWidth,
      kernelSize: g.convolutionKernel, stride: 1, padding: 0, dilation: 1,
      groups: g.convolutionWidth, bias: false)
    _inProjQKV.wrappedValue = Linear(c.hiddenDimensions, g.convolutionWidth, bias: false)
    _inProjZ.wrappedValue = Linear(c.hiddenDimensions, g.valueWidth, bias: false)
    _inProjB.wrappedValue = Linear(c.hiddenDimensions, g.valueHeads, bias: false)
    _inProjA.wrappedValue = Linear(c.hiddenDimensions, g.valueHeads, bias: false)
    _dtBias.wrappedValue = MLXArray.ones([g.valueHeads])
    _aLog.wrappedValue = MLXArray.zeros([g.valueHeads])
    _norm.wrappedValue = NativeQwen4ExpGatedNorm(
      dimensions: g.valueDimensions, eps: Float(c.normEpsilon), activation: c.gateActivation)
    _outProj.wrappedValue = Linear(g.valueWidth, c.hiddenDimensions, bias: false)
    super.init()
  }

  /// Slots 0 (convolution history) and 1 (recurrent state) of `cache`.
  /// When `checkpointAfter` is set (`1 ..< length`), captures conv + recurrent checkpoints after
  /// each prefix `1...requested` so speculative verification can rewind in place on rejection.
  func callAsFunction(
    _ x: MLXArray, cache: (any NativeQwen4ExpSlotCache)?, checkpointAfter: Int? = nil
  ) -> (output: MLXArray, checkpoints: [(prefix: Int, conv: MLXArray, recurrent: MLXArray)]) {
    let g = geometry
    let batch = x.dim(0), length = x.dim(1)
    let qkv = inProjQKV(x)
    let z = inProjZ(x).reshaped(batch, length, g.valueHeads, g.valueDimensions)
    let b = inProjB(x)
    let a = inProjA(x)
    let history = g.convolutionKernel - 1
    let convState = cache?[0] ?? MLXArray.zeros([batch, history, g.convolutionWidth], dtype: x.dtype)
    let convInput = concatenated([convState, qkv], axis: 1)
    let mixed = silu(conv1d(convInput))
    let parts = split(mixed, indices: [g.keyWidth, 2 * g.keyWidth], axis: -1)
    let q = parts[0].reshaped(batch, length, g.keyHeads, g.keyDimensions)
    let k = parts[1].reshaped(batch, length, g.keyHeads, g.keyDimensions)
    let v = parts[2].reshaped(batch, length, g.valueHeads, g.valueDimensions)
    let inverse = pow(Float(g.keyDimensions), -0.5)
    let qNormed = MLXArray(inverse * inverse).asType(q.dtype)
      * MLXFast.rmsNorm(q, weight: .mlxNone, eps: 1e-6)
    let kNormed = MLXArray(inverse).asType(k.dtype) * MLXFast.rmsNorm(k, weight: .mlxNone, eps: 1e-6)
    let output: MLXArray
    let state: MLXArray
    var checkpoints: [(prefix: Int, conv: MLXArray, recurrent: MLXArray)] = []
    if let requested = checkpointAfter, requested > 0, requested < length {
      func convCheckpoint(after prefix: Int) -> MLXArray {
        history > 0
          ? contiguous(convInput[0..., prefix..<(prefix + history), 0...])
          : MLXArray.zeros([batch, 0, g.convolutionWidth], dtype: x.dtype)
      }
      let snapped = gatedDeltaUpdate(
        q: qNormed, k: kNormed, v: v, a: a, b: b, aLog: aLog, dtBias: dtBias,
        state: cache?[1], mask: nil, useKernel: true, snapshots: requested)
      if let snapshotStates = snapped.2 {
        output = snapped.0
        state = snapped.1
        checkpoints.reserveCapacity(requested)
        for index in 0..<requested {
          let prefix = index + 1
          checkpoints.append((
            prefix: prefix, conv: convCheckpoint(after: prefix), recurrent: snapshotStates[index]))
        }
      } else {
        var boundaries = Array(0...requested)
        boundaries.append(length)
        var outputs: [MLXArray] = []
        outputs.reserveCapacity(boundaries.count - 1)
        var running = cache?[1]
        checkpoints.reserveCapacity(requested)
        for index in 0..<(boundaries.count - 1) {
          let start = boundaries[index], end = boundaries[index + 1]
          let (chunkOut, chunkState, _) = gatedDeltaUpdate(
            q: qNormed[0..., start..<end, 0..., 0...],
            k: kNormed[0..., start..<end, 0..., 0...],
            v: v[0..., start..<end, 0..., 0...],
            a: a[0..., start..<end, 0...],
            b: b[0..., start..<end, 0...],
            aLog: aLog, dtBias: dtBias, state: running, mask: nil, useKernel: true)
          outputs.append(chunkOut)
          running = chunkState
          if end <= requested {
            checkpoints.append((
              prefix: end, conv: convCheckpoint(after: end), recurrent: chunkState))
          }
        }
        output = concatenated(outputs, axis: 1)
        state = running!
      }
    } else {
      let updated = gatedDeltaUpdate(
        q: qNormed, k: kNormed, v: v, a: a, b: b, aLog: aLog, dtBias: dtBias,
        state: cache?[1], mask: nil, useKernel: true)
      output = updated.0
      state = updated.1
    }
    if let cache {
      cache[0] = convInput[0..., (convInput.dim(1) - history)..., 0...]
      cache[1] = state
      if let mamba = cache as? MambaCache {
        if !checkpoints.isEmpty {
          mamba.orvletSaveSpeculativeCheckpoints(checkpoints, advancedBy: length)
        } else {
          mamba.orvletSaveSpeculativeCheckpoints([], advancedBy: nil)
        }
        mamba.advance(length)
      }
      cache.offset += length
    }
    let gated = norm(output, gate: z)
    return (outProj(gated.reshaped(batch, length, -1)), checkpoints)
  }
}

// MARK: - Qwen sparse attention

enum NativeQwen4ExpQSA {
  /// Boolean attention mask `[B, 1, T, keyLength]` from block scores: each
  /// query keeps its top `blockTopK` complete blocks plus the incomplete tail,
  /// and rows with too few complete blocks stay dense-causal. Nil when every
  /// query is still below the sparse threshold.
  static func selectedTokenMask(
    query: MLXArray, pooledKeys: MLXArray, pastLength: Int, compressRatio: Int,
    blockTopK: Int, keyLength: Int
  ) -> MLXArray? {
    let batch = query.dim(0), length = query.dim(2), width = query.dim(3)
    let blocks = pooledKeys.dim(2)
    guard blocks > blockTopK else { return nil }
    // Selection is a discrete choice: score in F32 so rounding cannot flip
    // blocks near the cut-off.
    var scores = matmul(query.asType(.float32), pooledKeys.asType(.float32).transposed(0, 1, 3, 2))
    scores = maximum(scores, MLXArray(Float(0))).sum(axis: 1) / Float(width).squareRoot()
    // Index ranges are generated on the device: they grow with the context.
    let ends = MLXArray.arange(pastLength + 1, pastLength + length + 1, dtype: .int32)
    let complete = floorDivide(ends, MLXArray(Int32(compressRatio)))
    let blockIndex = MLXArray.arange(blocks, dtype: .int32).reshaped(1, 1, blocks)
    scores = MLX.where(blockIndex .< complete.reshaped(1, length, 1), scores, MLXArray(-Float.infinity))
    let kth = blocks - blockTopK
    let selected = argPartition(scores, kth: kth, axis: -1)[.ellipsis, kth...].asType(.int32)
    let blockSlots = (keyLength + compressRatio - 1) / compressRatio
    let membership = putAlong(
      MLXArray.zeros([batch, length, blockSlots], dtype: .bool), selected, values: MLXArray(true),
      axis: -1)
    let tokens = broadcast(
      membership.expandedDimensions(axis: -1), to: [batch, length, blockSlots, compressRatio]
    ).reshaped(batch, length, blockSlots * compressRatio)[0..., 0..., ..<keyLength]
    let tokenIndex = MLXArray.arange(keyLength, dtype: .int32).reshaped(1, 1, keyLength)
    let causal = tokenIndex .< ends.reshaped(1, length, 1)
    let tailStart = (complete * MLXArray(Int32(compressRatio))).reshaped(1, length, 1)
    let tail = logicalAnd(tokenIndex .>= tailStart, causal)
    let sparse = (complete .> MLXArray(Int32(blockTopK))).reshaped(1, length, 1)
    return MLX.where(sparse, logicalOr(tokens, tail), causal).expandedDimensions(axis: 1)
  }
}

final class NativeQwen4ExpIndexer: Module {
  let geometry: NativeQwen4ExpContract.Indexer
  let rope: NativeQwen4ExpTextRoPE
  @ModuleInfo(key: "index_qk_proj") var projection: Linear
  @ModuleInfo(key: "q_layernorm") var queryNorm: NativeQwen4ExpRMSNorm
  @ModuleInfo(key: "k_layernorm") var keyNorm: NativeQwen4ExpRMSNorm

  init(_ c: NativeQwen4ExpContract, rotary: NativeQwen4ExpContract.Rotary? = nil) {
    geometry = c.indexer
    rope = NativeQwen4ExpTextRoPE(rotary ?? c.rotary)
    _projection.wrappedValue = Linear(
      c.hiddenDimensions, (c.indexer.heads + 1) * c.indexer.dimensions, bias: false)
    _queryNorm.wrappedValue = NativeQwen4ExpRMSNorm(
      dimensions: c.indexer.dimensions, eps: Float(c.normEpsilon), shift: c.normShift)
    _keyNorm.wrappedValue = NativeQwen4ExpRMSNorm(
      dimensions: c.indexer.dimensions, eps: Float(c.normEpsilon), shift: c.normShift)
    super.init()
  }

  /// Mean-pools complete blocks, normalizes them and rotates each at its block
  /// start position. Row-independent, so incremental and full builds agree.
  func pooledBlocks(_ keys: MLXArray, _ range: Range<Int>) -> MLXArray {
    let ratio = geometry.compressRatio, batch = keys.dim(0)
    let rows = keys[0..., (range.lowerBound * ratio)..<(range.upperBound * ratio), 0...]
      .reshaped(batch, range.count, ratio, geometry.dimensions)
      .asType(.float32).mean(axis: 2).asType(keys.dtype)
    let rotated = rope(
      keyNorm(rows).expandedDimensions(axis: 1), offset: range.lowerBound, scale: Float(ratio))
    return rotated[0..., 0, 0..., 0...]
  }

  func mask(
    queries projected: MLXArray, keys: MLXArray, pastLength: Int, cache: NativeQwen4ExpQSACache?
  ) -> MLXArray? {
    let g = geometry
    let total = keys.dim(1), blocks = total / g.compressRatio
    guard blocks > g.blockTopK else { return nil }
    let batch = projected.dim(0), length = projected.dim(1)
    var query = queryNorm(projected.reshaped(batch, length, g.heads, g.dimensions))
      .transposed(0, 2, 1, 3)
    query = rope(query, offset: pastLength)
    let pooled: MLXArray
    if let cache {
      if cache.pooledCount > blocks { cache.dropPooled() }
      if blocks > cache.pooledCount {
        let fresh = pooledBlocks(keys, cache.pooledCount..<blocks)
        cache.pooled = cache.pooled.map { concatenated([$0, fresh], axis: 1) } ?? fresh
        cache.pooledCount = blocks
      }
      pooled = cache.pooled!
    } else {
      pooled = pooledBlocks(keys, 0..<blocks)
    }
    return NativeQwen4ExpQSA.selectedTokenMask(
      query: query, pooledKeys: pooled.expandedDimensions(axis: 1), pastLength: pastLength,
      compressRatio: g.compressRatio, blockTopK: g.blockTopK, keyLength: total)
  }
}

final class NativeQwen4ExpAttention: Module {
  let heads: Int
  let kvHeads: Int
  let headDimensions: Int
  let rope: NativeQwen4ExpTextRoPE
  let scale: Float
  let indexerQueryWidth: Int
  @ModuleInfo(key: "q_proj") var queryProjection: Linear
  @ModuleInfo(key: "k_proj") var keyProjection: Linear
  @ModuleInfo(key: "v_proj") var valueProjection: Linear
  @ModuleInfo(key: "o_proj") var outputProjection: Linear
  @ModuleInfo(key: "q_norm") var queryNorm: NativeQwen4ExpRMSNorm
  @ModuleInfo(key: "k_norm") var keyNorm: NativeQwen4ExpRMSNorm
  @ModuleInfo(key: "indexer") var indexer: NativeQwen4ExpIndexer

  init(_ c: NativeQwen4ExpContract, rotary: NativeQwen4ExpContract.Rotary? = nil) {
    heads = c.attentionHeads
    kvHeads = c.kvHeads
    headDimensions = c.headDimensions
    rope = NativeQwen4ExpTextRoPE(rotary ?? c.rotary)
    scale = pow(Float(c.headDimensions), -0.5)
    indexerQueryWidth = c.indexer.heads * c.indexer.dimensions
    // q_proj carries the per-head output gate beside the query.
    _queryProjection.wrappedValue = Linear(c.hiddenDimensions, heads * headDimensions * 2, bias: false)
    _keyProjection.wrappedValue = Linear(c.hiddenDimensions, kvHeads * headDimensions, bias: false)
    _valueProjection.wrappedValue = Linear(c.hiddenDimensions, kvHeads * headDimensions, bias: false)
    _outputProjection.wrappedValue = Linear(heads * headDimensions, c.hiddenDimensions, bias: false)
    _queryNorm.wrappedValue = NativeQwen4ExpRMSNorm(
      dimensions: headDimensions, eps: Float(c.normEpsilon), shift: c.normShift)
    _keyNorm.wrappedValue = NativeQwen4ExpRMSNorm(
      dimensions: headDimensions, eps: Float(c.normEpsilon), shift: c.normShift)
    _indexer.wrappedValue = NativeQwen4ExpIndexer(c, rotary: rotary)
    super.init()
  }

  /// `rotary` carries explicit multimodal (M-RoPE) factors for a media
  /// prefill; otherwise positions continue from the cache offset plus its
  /// media shift. The indexer always uses sequential token positions
  /// (vmlx `Qwen4ExpQSAIndexer`). When `rowExact` is true during a multi-row
  /// speculative verify pass, each query row runs through the 1-row attention
  /// kernel (or fused row-exact causal SDPA when dense) so verify logits match
  /// single-token decoding bit-for-bit.
  func callAsFunction(
    _ x: MLXArray, cache: NativeQwen4ExpQSACache?, rotary: NativeQwen4ExpRotary? = nil,
    rowExact: Bool = false
  ) -> MLXArray {
    let batch = x.dim(0), length = x.dim(1)
    let past = cache?.offset ?? 0
    let indexed = split(indexer.projection(x), indices: [indexerQueryWidth], axis: -1)
    let gated = queryProjection(x).reshaped(batch, length, heads, headDimensions * 2)
      .split(parts: 2, axis: -1)
    var queries = queryNorm(gated[0]).transposed(0, 2, 1, 3)
    let gate = gated[1].reshaped(batch, length, -1)
    var keys = keyNorm(keyProjection(x).reshaped(batch, length, kvHeads, headDimensions))
      .transposed(0, 2, 1, 3)
    let values = valueProjection(x).reshaped(batch, length, kvHeads, headDimensions)
      .transposed(0, 2, 1, 3)
    if let rotary {
      queries = rotary.apply(queries)
      keys = rotary.apply(keys)
    } else {
      let start = past + (cache?.ropeDelta ?? 0)
      queries = rope(queries, offset: start)
      keys = rope(keys, offset: start)
    }
    let attendedKV: NativeQwen4ExpAttendedKV, indexKeys: MLXArray
    if let cache {
      (attendedKV, indexKeys) = cache.append(keys: keys, values: values, indexKeys: indexed[1])
    } else {
      (attendedKV, indexKeys) = (.dense(keys, values), indexed[1])
    }
    let sparse = indexer.mask(queries: indexed[0], keys: indexKeys, pastLength: past, cache: cache)
    let attended: MLXArray
    if rowExact, length > 1 {
      let g = indexer.geometry
      switch attendedKV {
      case .dense(let allKeys, let allValues):
        if sparse == nil,
          let fused = NativeRowExactMultiQuerySDPA.attendCausal(
            queries: queries, keys: allKeys, values: allValues, prefixLength: past, scale: scale)
        {
          attended = fused
        } else {
          var outputs: [MLXArray] = []
          outputs.reserveCapacity(length)
          for row in 0..<length {
            let visible = past + row + 1
            let rowMask: MLXFast.ScaledDotProductAttentionMaskMode
            if let sparse, visible / g.compressRatio > g.blockTopK {
              rowMask = .array(sparse[0..., 0..., row..<(row + 1), ..<visible])
            } else {
              rowMask = .none
            }
            outputs.append(MLXFast.scaledDotProductAttention(
              queries: queries[0..., 0..., row..<(row + 1), 0...],
              keys: allKeys[0..., 0..., ..<visible, 0...],
              values: allValues[0..., 0..., ..<visible, 0...],
              scale: scale, mask: rowMask))
          }
          attended = concatenated(outputs, axis: 2)
        }
      case .quantized(let allKeys, let allValues):
        let q = cache!.quantization!
        var outputs: [MLXArray] = []
        outputs.reserveCapacity(length)
        for row in 0..<length {
          let visible = past + row + 1
          let rowMask: MLXFast.ScaledDotProductAttentionMaskMode
          if let sparse, visible / g.compressRatio > g.blockTopK {
            rowMask = .array(sparse[0..., 0..., row..<(row + 1), ..<visible])
          } else {
            rowMask = .none
          }
          let kSlice = (
            allKeys.0[0..., 0..., ..<visible, 0...],
            allKeys.1[0..., 0..., ..<visible, 0...],
            allKeys.2.map { $0[0..., 0..., ..<visible, 0...] }
          )
          let vSlice = (
            allValues.0[0..., 0..., ..<visible, 0...],
            allValues.1[0..., 0..., ..<visible, 0...],
            allValues.2.map { $0[0..., 0..., ..<visible, 0...] }
          )
          outputs.append(quantizedScaledDotProductAttention(
            queries: queries[0..., 0..., row..<(row + 1), 0...],
            quantizedKeys: kSlice, quantizedValues: vSlice, scale: scale,
            mask: rowMask, groupSize: q.groupSize, bits: q.bits))
        }
        attended = concatenated(outputs, axis: 2)
      }
    } else {
      // The sparse mask is itself causal; dense rows fall back to the ordinary
      // bottom-right causal mode over the cached prefix.
      let mask: MLXFast.ScaledDotProductAttentionMaskMode =
        sparse.map { .array($0) } ?? (length > 1 ? .causal : .none)
      switch attendedKV {
      case .dense(let allKeys, let allValues):
        attended = MLXFast.scaledDotProductAttention(
          queries: queries, keys: allKeys, values: allValues, scale: scale, mask: mask)
      case .quantized(let allKeys, let allValues):
        let q = cache!.quantization!
        attended = quantizedScaledDotProductAttention(
          queries: queries, quantizedKeys: allKeys, quantizedValues: allValues, scale: scale,
          mask: mask, groupSize: q.groupSize, bits: q.bits)
      }
    }
    let merged = attended.transposed(0, 2, 1, 3).reshaped(batch, length, -1)
    return outputProjection(merged * sigmoid(gate))
  }
}

/// Sequential-position text rotary. Default rotary passes `rope_theta`
/// unchanged; YaRN passes its blended periods (`1 / inverse frequency`) and
/// multiplies the rotated dimensions by the attention factor, which equals
/// scaling cos and sin as transformers does. The indexer rotates with the
/// same spectrum (sushi@3fb7c409 `src/qwen4_qsa.zig`).
struct NativeQwen4ExpTextRoPE {
  let dimensions: Int
  let base: Float
  let periods: MLXArray?
  let attentionFactor: Float

  init(_ rotary: NativeQwen4ExpContract.Rotary) {
    dimensions = rotary.dimensions
    base = Float(rotary.theta)
    if rotary.yarn != nil {
      periods = MLXArray(rotary.inverseFrequencies.map { Float(1 / $0) })
      attentionFactor = Float(rotary.attentionFactor)
    } else {
      periods = nil
      attentionFactor = 1
    }
  }

  func callAsFunction(_ x: MLXArray, offset: Int, scale: Float = 1) -> MLXArray {
    guard let periods else {
      return MLXFast.RoPE(x, dimensions: dimensions, traditional: false, base: base, scale: scale, offset: offset)
    }
    let rotated = MLXFast.RoPE(
      x, dimensions: dimensions, traditional: false, base: nil, scale: scale, offset: offset, freqs: periods)
    guard attentionFactor != 1 else { return rotated }
    let factor = MLXArray(attentionFactor).asType(rotated.dtype)
    guard dimensions < rotated.dim(-1) else { return rotated * factor }
    return concatenated(
      [rotated[.ellipsis, ..<dimensions] * factor, rotated[.ellipsis, dimensions...]], axis: -1)
  }
}

/// Explicit rotary factors `[B, 1, T, rotaryDimensions]` (F32) for the
/// attention's non-interleaved rotate-half rotation over its first rotary
/// dimensions; built by `NativeQwen4ExpMRoPE`.
struct NativeQwen4ExpRotary {
  let cos: MLXArray
  let sin: MLXArray

  func sliced(_ range: Range<Int>) -> NativeQwen4ExpRotary {
    .init(cos: cos[0..., 0..., range, 0...], sin: sin[0..., 0..., range, 0...])
  }

  func apply(_ x: MLXArray) -> MLXArray {
    let width = cos.dim(-1), half = width / 2
    let rotating = x[.ellipsis, ..<width].asType(.float32)
    let turned = concatenated([-rotating[.ellipsis, half...], rotating[.ellipsis, ..<half]], axis: -1)
    let rotated = (rotating * cos + turned * sin).asType(x.dtype)
    return width < x.dim(-1) ? concatenated([rotated, x[.ellipsis, width...]], axis: -1) : rotated
  }
}

// MARK: - Mixture of experts

final class NativeQwen4ExpMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear

  init(dimensions: Int, hidden: Int) {
    _gate.wrappedValue = Linear(dimensions, hidden, bias: false)
    _up.wrappedValue = Linear(dimensions, hidden, bias: false)
    _down.wrappedValue = Linear(hidden, dimensions, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray { down(silu(gate(x)) * up(x)) }
}

/// JANGH2 codebook banks for one qwen4_exp `switch_mlp`, computed by the
/// shared Metal decode (fused gate/up + weighted down) and prefill kernels.
/// The kernel contract is looked up in the converter's bank namespace.
final class NativeQwen4ExpJANGHExperts: Module {
  @ModuleInfo(key: "gate_proj") var gate: NativeJANGHProjection
  @ModuleInfo(key: "up_proj") var up: NativeJANGHProjection
  @ModuleInfo(key: "down_proj") var down: NativeJANGHProjection
  private let block: NativeJANGHRoutedBlock
  private let hiddenDimensions: Int

  init(contract: NativeJANGHFormatContract, layer: Int, c: NativeQwen4ExpContract) throws {
    let parent = "model.layers.\(layer).mlp.switch_mlp"
    func bits(_ role: String) throws -> Int {
      guard let projection = contract.projections[parent + "." + role] else {
        throw NativeJANGHMetadata.invalid("missing JANGH projection \(parent).\(role)")
      }
      return projection.bits
    }
    _gate.wrappedValue = NativeJANGHProjection(
      experts: c.expertCount, input: c.hiddenDimensions, output: c.expertDimensions,
      bits: try bits("gate_proj"))
    _up.wrappedValue = NativeJANGHProjection(
      experts: c.expertCount, input: c.hiddenDimensions, output: c.expertDimensions,
      bits: try bits("up_proj"))
    _down.wrappedValue = NativeJANGHProjection(
      experts: c.expertCount, input: c.expertDimensions, output: c.hiddenDimensions,
      bits: try bits("down_proj"))
    hiddenDimensions = c.hiddenDimensions
    block = try NativeJANGHRoutedBlock(
      contract: contract, parentModule: parent, gate: _gate.wrappedValue, up: _up.wrappedValue,
      down: _down.wrappedValue, hiddenDimensions: c.hiddenDimensions)
    super.init()
  }

  /// Router-weighted routed sum; qwen4_exp applies no SwiGLU clamp.
  func callRouted(_ input: MLXArray, indices: MLXArray, scores: MLXArray) -> MLXArray {
    let tokens = input.size / hiddenDimensions, routes = indices.dim(-1)
    precondition(
      input.dim(-1) == hiddenDimensions && indices.shape == scores.shape
        && indices.size == tokens * routes,
      "JANGH routed input does not match the admitted qwen4_exp architecture")
    do {
      let result = try block.routed(
        input.reshaped(tokens, hiddenDimensions),
        indices: indices.reshaped(tokens, routes).asType(.uint32),
        scores: scores.reshaped(tokens, routes).asType(.float32), outputDType: input.dtype,
        training: training)
      return result.reshaped(input.shape)
    } catch {
      // Module forwards are non-throwing; fail closed via the request latch instead of aborting.
      NativeForwardFailureLatch.recordCurrent(
        code: "provider_failure",
        message: "JANGH routed execution rejected an admitted qwen4_exp bank: \(error)")
      return MLXArray.zeros(input.shape, dtype: input.dtype)
    }
  }
}

final class NativeQwen4ExpSparseMoE: Module, UnaryLayer {
  let experts: Int
  let routes: Int
  let normalizeRoutes: Bool
  @ModuleInfo(key: "gate") var router: Linear
  @ModuleInfo(key: "switch_mlp") var switchMLP: Module
  @ModuleInfo(key: "shared_expert") var shared: NativeQwen4ExpMLP
  @ModuleInfo(key: "shared_expert_gate") var sharedGate: Linear

  /// `routed` is a JANGH2 or EXL3 bank backend; nil builds MLX affine/dense
  /// `SwitchGLU` experts.
  init(_ c: NativeQwen4ExpContract, routed: Module?) {
    experts = c.expertCount
    routes = c.routes
    normalizeRoutes = c.normalizeRoutes
    _router.wrappedValue = Linear(c.hiddenDimensions, c.expertCount, bias: false)
    if let routed {
      precondition(routed is NativeQwen4ExpJANGHExperts || routed is NativeEXL3RoutedExperts)
      _switchMLP.wrappedValue = routed
    } else {
      _switchMLP.wrappedValue = SwitchGLU(
        inputDims: c.hiddenDimensions, hiddenDims: c.expertDimensions, numExperts: c.expertCount)
    }
    _shared.wrappedValue = NativeQwen4ExpMLP(
      dimensions: c.hiddenDimensions, hidden: c.sharedExpertDimensions)
    _sharedGate.wrappedValue = Linear(c.hiddenDimensions, 1, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let (indices, scores) = NativeHotPathTopKRouter.route(
      logits: router(x), bias: nil, topK: routes,
      scoreMode: .softmax, normalize: normalizeRoutes, routeScale: 1.0)
    let routed: MLXArray
    if let banks = switchMLP as? NativeQwen4ExpJANGHExperts {
      routed = banks.callRouted(x, indices: indices, scores: scores)
    } else if let exl3 = switchMLP as? NativeEXL3RoutedExperts {
      routed = exl3.callRouted(x, indices: indices, scores: scores)
    } else {
      let selected = (switchMLP as! SwitchGLU)(x, indices)
      routed = NativeHotPathWeightedMoESum.reduce(
        experts: selected, weights: scores, outputDType: x.dtype)
    }
    return routed + sigmoid(sharedGate(x)) * shared(x)
  }
}

// MARK: - Hyper-connections

/// Manifold hyper-connection mixer over `hc_count` residual streams. Trunk
/// mixers also emit the per-stream injection weights of their block.
final class NativeQwen4ExpHyperConnection: Module {
  private struct StageVariant: Hashable, Sendable {
    let batch: Int
    let length: Int
    let dtype: String
    let weightDType: String
    let hasInject: Bool
  }

  let streams: Int
  let hidden: Int
  private let mixStage = NativeCompiledDecodeStage<StageVariant>(maxEntries: 16)
  private let combineStage = NativeCompiledDecodeStage<StageVariant>(maxEntries: 16)
  @ModuleInfo(key: "hc_norm") var norm: NativeQwen4ExpRMSNorm
  @ModuleInfo(key: "input_mix_weight_down") var mixDown: Linear
  @ModuleInfo(key: "input_mix_weight_up") var mixUp: Linear
  @ModuleInfo(key: "block_inject_weight") var inject: Linear?

  init(_ c: NativeQwen4ExpContract, combines: Bool) {
    streams = c.hyperConnections
    hidden = c.hiddenDimensions
    _norm.wrappedValue = NativeQwen4ExpRMSNorm(
      dimensions: c.hyperWidth, eps: Float(c.normEpsilon), shift: c.normShift,
      group: c.hiddenDimensions)
    _mixDown.wrappedValue = Linear(c.hyperWidth, c.hyperLowRank, bias: false)
    _mixUp.wrappedValue = Linear(c.hyperLowRank, c.hyperWidth, bias: false)
    _inject.wrappedValue = combines ? Linear(c.hyperWidth, c.hyperConnections, bias: false) : nil
    super.init()
  }

  func clearCompiledStages() {
    mixStage.clear()
    combineStage.clear()
  }

  @discardableResult
  override func update(
    parameters: ModuleParameters, verify: VerifyUpdate, path: [String] = [],
    modulePath: [String] = []
  ) throws -> Self {
    clearCompiledStages()
    return try super.update(
      parameters: parameters, verify: verify, path: path, modulePath: modulePath)
  }

  @discardableResult
  override func update(
    modules: ModuleChildren, verify: VerifyUpdate, path: [String] = [],
    modulePath: [String] = []
  ) throws -> Self {
    clearCompiledStages()
    return try super.update(
      modules: modules, verify: verify, path: path, modulePath: modulePath)
  }

  func mix(_ hyper: MLXArray) -> (mixed: MLXArray, injection: MLXArray?) {
    let plainLinears = type(of: mixDown) == Linear.self && mixDown.bias == nil
      && type(of: mixUp) == Linear.self && mixUp.bias == nil
      && (inject == nil || (type(of: inject!) == Linear.self && inject!.bias == nil))
    let canCompile = plainLinears
      && norm.group == hidden
      && hyper.ndim == 3
      && hyper.dim(0) == 1
      && hyper.dim(1) <= NativeCompiledDecodeStage<StageVariant>.maxCompiledTokens
    guard canCompile else {
      let normalized = norm(hyper)
      let leading = Array(hyper.shape.dropLast())
      let activated = silu(mixDown(normalized) / Float(streams))
      let weights = sigmoid(mixUp(activated)).reshaped(leading + [streams, hidden])
      let groups = normalized.reshaped(leading + [streams, hidden])
      let mixed = (weights * groups).mean(axis: -2).asType(hyper.dtype)
      let injection = inject.map { (sigmoid($0(normalized) / Float(streams)) * 2).asType(hyper.dtype) }
      return (mixed, injection)
    }

    // Pass every weight leaf explicitly as a compile input so the compiled graph is a 100% pure
    // function (safe for unevaluated synthetic test weights and direct child-module `.update`).
    let normW = norm.effectiveWeight(dtype: hyper.dtype)
    let downW = mixDown.weight
    let upW = mixUp.weight
    let eps = norm.eps
    let streamCount = streams
    let hiddenWidth = hidden
    var inputs: [MLXArray] = [hyper, normW, downW, upW]
    if let inject { inputs.append(inject.weight) }
    let hasInject = inject != nil
    let out = mixStage.run(
      variant: StageVariant(
        batch: hyper.dim(0),
        length: hyper.dim(1),
        dtype: String(describing: hyper.dtype),
        weightDType: String(describing: downW.dtype),
        hasInject: hasInject),
      enabled: true,
      inputs: inputs
    ) { ins in
      let h = ins[0], nw = ins[1], dw = ins[2], uw = ins[3]
      let leading = Array(h.shape.dropLast())
      let grouped = h.reshaped(leading + [streamCount, hiddenWidth])
      let normalized = MLXFast.rmsNorm(grouped, weight: .mlxNone, eps: eps).reshaped(h.shape) * nw
      let activated = silu(matmul(normalized, dw.transposed()) / Float(streamCount))
      let weights = sigmoid(matmul(activated, uw.transposed())).reshaped(leading + [streamCount, hiddenWidth])
      let groups = normalized.reshaped(leading + [streamCount, hiddenWidth])
      let mixed = (weights * groups).mean(axis: -2).asType(h.dtype)
      if hasInject {
        let iw = ins[4]
        let inj = (sigmoid(matmul(normalized, iw.transposed()) / Float(streamCount)) * 2).asType(h.dtype)
        return [mixed, inj]
      }
      return [mixed]
    }
    return (out[0], out.count > 1 ? out[1] : nil)
  }

  /// Adds the block output into every stream, weighted by its injection.
  func combine(_ hyper: MLXArray, block: MLXArray, injection: MLXArray) -> MLXArray {
    let canCompile = hyper.ndim == 3
      && hyper.dim(0) == 1
      && hyper.dim(1) <= NativeCompiledDecodeStage<StageVariant>.maxCompiledTokens
    let out = combineStage.run(
      variant: StageVariant(
        batch: hyper.ndim >= 1 ? hyper.dim(0) : 0,
        length: hyper.ndim >= 2 ? hyper.dim(1) : 0,
        dtype: String(describing: hyper.dtype),
        weightDType: "",
        hasInject: false),
      enabled: canCompile,
      inputs: [hyper, block, injection]
    ) { ins in
      let h = ins[0], blk = ins[1], inj = ins[2]
      let value = blk.expandedDimensions(axis: -2) * inj.expandedDimensions(axis: -1)
      return [(h + value.reshaped(h.shape)).asType(h.dtype)]
    }
    return out[0]
  }
}

// MARK: - Per-layer n-gram embedding

/// Hashed n-gram PLE on a linear-attention host layer. Rows come from the
/// file-backed table (never GPU-resident weights); slots 2 (token history) and
/// 3 (dilated convolution history) of the host's ArraysCache carry its state.
final class NativeQwen4ExpPLE: Module {
  let ple: NativeQwen4ExpContract.PLE
  let layout: NativeQwen4ExpPLELayout
  let source: any NativeQwen4ExpPLESource
  let streams: Int
  let hidden: Int
  @ModuleInfo(key: "key_proj") var keyProjection: Linear
  @ModuleInfo(key: "value_proj") var valueProjection: Linear
  @ModuleInfo(key: "norm_key") var keyNorm: NativeQwen4ExpRMSNorm
  @ModuleInfo(key: "norm_query") var queryNorm: NativeQwen4ExpRMSNorm
  @ModuleInfo(key: "norm_conv") var convNorm: NativeQwen4ExpRMSNorm
  @ParameterInfo(key: "conv1d_weight") var convWeight: MLXArray

  init(
    _ c: NativeQwen4ExpContract, ple: NativeQwen4ExpContract.PLE, slot: Int,
    source: any NativeQwen4ExpPLESource
  ) {
    self.ple = ple
    layout = NativeQwen4ExpPLELayout(ple, vocabulary: c.vocabularySize, pleIndex: slot)
    self.source = source
    streams = c.hyperConnections
    hidden = c.hiddenDimensions
    _keyProjection.wrappedValue = Linear(ple.embedDimensions, c.hyperWidth, bias: false)
    _valueProjection.wrappedValue = Linear(ple.embedDimensions, c.hiddenDimensions, bias: false)
    func groupedNorm() -> NativeQwen4ExpRMSNorm {
      NativeQwen4ExpRMSNorm(
        dimensions: c.hyperWidth, eps: Float(c.normEpsilon), shift: c.normShift,
        group: c.hiddenDimensions)
    }
    _keyNorm.wrappedValue = groupedNorm()
    _queryNorm.wrappedValue = groupedNorm()
    _convNorm.wrappedValue = groupedNorm()
    _convWeight.wrappedValue = MLXArray.zeros([c.hyperWidth, ple.kernel])
    super.init()
  }

  /// The hashed row ids this call reads and the token history it will store. The same computation
  /// runs ahead of the forward for the prefetch, so both paths read exactly the same rows (row 2403).
  func rowIDs(
    tokens: MLXArray, cache: (any NativeQwen4ExpSlotCache)?, precomputedTokenIDs: [Int32]? = nil
  ) -> (rows: [Int64], history: [[Int64]]) {
    let batch = tokens.dim(0), length = tokens.dim(1), context = ple.contextLength
    let ids = precomputedTokenIDs ?? tokens.asType(.int32).asArray(Int32.self)
    let prior = cache?[2]?.asType(.int32).asArray(Int32.self)
      ?? [Int32](repeating: Int32(ple.eos), count: batch * context)
    precondition(prior.count == batch * context, "Qwen4Exp PLE history geometry mismatch")
    let history = (0..<batch).map { row in
      prior[(row * context)..<((row + 1) * context)].map(Int64.init)
        + ids[(row * length)..<((row + 1) * length)].map(Int64.init)
    }
    let rows = NativeQwen4ExpNGramHash.rows(
      history: history, length: length, multipliers: layout.multipliers, sizes: layout.sizes,
      offsets: layout.offsets, ngram: ple.ngram, headsPerNgram: ple.headsPerNgram,
      eos: Int64(ple.eos))
    return (rows, history)
  }

  /// Starts this layer's row reads before the layers ahead of it run (row 2403), returning the
  /// hashed row ids and history so `callAsFunction` reuses them without a second CPU hash pass.
  @discardableResult
  func prefetch(
    tokens: MLXArray, cache: (any NativeQwen4ExpSlotCache)?, precomputedTokenIDs: [Int32]? = nil
  ) -> (rows: [Int64], history: [[Int64]]) {
    let plan = rowIDs(tokens: tokens, cache: cache, precomputedTokenIDs: precomputedTokenIDs)
    source.prefetch(plan.rows)
    return plan
  }

  func callAsFunction(
    _ hyper: MLXArray, tokens: MLXArray, cache: (any NativeQwen4ExpSlotCache)?,
    checkpointAfter: Int? = nil,
    precomputedPlan: (rows: [Int64], history: [[Int64]])? = nil
  ) -> (output: MLXArray, checkpoints: [(prefix: Int, tokenHistory: MLXArray, convHistory: MLXArray)]) {
    let batch = tokens.dim(0), length = tokens.dim(1)
    let (rows, history) = precomputedPlan ?? rowIDs(tokens: tokens, cache: cache)
    let values: [Float]
    do { values = try source.gather(rows) } catch {
      // Module forwards are non-throwing; fail closed via the request latch instead of aborting.
      NativeForwardFailureLatch.recordCurrent(
        code: "provider_failure",
        message: "Qwen4Exp PLE row read failed: \(error)")
      return (MLXArray.zeros(hyper.shape, dtype: hyper.dtype), [])
    }
    let embedding = MLXArray(values, [batch, length, ple.embedDimensions]).asType(hyper.dtype)
    if let cache {
      cache[2] = MLXArray(history.flatMap { $0.suffix(ple.contextLength).map { Int32($0) } }, [batch, ple.contextLength])
    }
    let key = keyNorm(keyProjection(embedding)).reshaped(batch, length, streams, hidden)
    let value = valueProjection(embedding)
    let query = queryNorm(hyper).reshaped(batch, length, streams, hidden)
    var gate = (key * query).sum(axis: -1, keepDims: true) / Float(hidden).squareRoot()
    // The signed square-root gate is evaluated in F32; the output returns to
    // the activation dtype.
    gate = sqrt(maximum(abs(gate), MLXArray(Float(1e-6)))) * sign(gate)
    let gated = (sigmoid(gate) * value.expandedDimensions(axis: -2))
      .reshaped(batch, length, streams * hidden).asType(hyper.dtype)
    let normalized = convNorm(gated)
    let state = cache?[3]
      ?? MLXArray.zeros([batch, ple.stateLength, streams * hidden], dtype: normalized.dtype)
    let full = concatenated([state, normalized], axis: 1)
    if let cache { cache[3] = full[0..., (full.dim(1) - ple.stateLength)..., 0...] }
    var checkpoints: [(prefix: Int, tokenHistory: MLXArray, convHistory: MLXArray)] = []
    if let requested = checkpointAfter, requested > 0, requested < length {
      checkpoints.reserveCapacity(requested)
      for prefix in 1...requested {
        let tokHist = MLXArray(
          history.flatMap { $0[prefix..<(prefix + ple.contextLength)].map { Int32($0) } },
          [batch, ple.contextLength])
        let convHist = contiguous(full[0..., prefix..<(prefix + ple.stateLength), 0...])
        checkpoints.append((prefix: prefix, tokenHistory: tokHist, convHistory: convHist))
      }
    }
    // Depthwise causal convolution dilated by the n-gram size.
    let weight = convWeight.asType(full.dtype).expandedDimensions(axis: -1)
    let convolved = conv1d(
      full, weight, stride: 1, padding: 0, dilation: ple.ngram, groups: streams * hidden)
    return (gated + silu(convolved).asType(gated.dtype), checkpoints)
  }
}

// MARK: - Decoder

final class NativeQwen4ExpDecoderLayer: Module {
  let kind: NativeQwen4ExpContract.LayerKind
  @ModuleInfo(key: "linear_attn") var linearAttention: NativeQwen4ExpGatedDeltaNet?
  @ModuleInfo(key: "self_attn") var attention: NativeQwen4ExpAttention?
  @ModuleInfo(key: "mlp") var mlp: NativeQwen4ExpSparseMoE
  @ModuleInfo(key: "attn_hyper_connection") var attentionMixer: NativeQwen4ExpHyperConnection
  @ModuleInfo(key: "mlp_hyper_connection") var mlpMixer: NativeQwen4ExpHyperConnection
  @ModuleInfo(key: "ple") var ple: NativeQwen4ExpPLE?

  convenience init(
    _ c: NativeQwen4ExpContract, layer: Int, routed: Module?, ple: NativeQwen4ExpPLE?
  ) {
    self.init(c, kind: c.layerKinds[layer], routed: routed, ple: ple)
  }

  /// A layer of an explicit kind: the native MTP head adds a full-attention (sparse) layer that is
  /// not part of the decoder schedule, so it cannot index `layerKinds`.
  init(
    _ c: NativeQwen4ExpContract, kind: NativeQwen4ExpContract.LayerKind, routed: Module?,
    ple: NativeQwen4ExpPLE?, rotary: NativeQwen4ExpContract.Rotary? = nil
  ) {
    self.kind = kind
    _linearAttention.wrappedValue = kind == .linear ? NativeQwen4ExpGatedDeltaNet(c) : nil
    _attention.wrappedValue = kind == .sparse ? NativeQwen4ExpAttention(c, rotary: rotary) : nil
    _mlp.wrappedValue = NativeQwen4ExpSparseMoE(c, routed: routed)
    _attentionMixer.wrappedValue = NativeQwen4ExpHyperConnection(c, combines: true)
    _mlpMixer.wrappedValue = NativeQwen4ExpHyperConnection(c, combines: true)
    _ple.wrappedValue = ple
    super.init()
  }

  func callAsFunction(
    _ input: MLXArray, tokens: MLXArray, cache: KVCache?, rotary: NativeQwen4ExpRotary? = nil,
    checkpointAfter: Int? = nil, rowExact: Bool = false,
    precomputedPLE: (rows: [Int64], history: [[Int64]])? = nil
  ) -> MLXArray {
    var hyper = input
    let slotCache = cache as? any NativeQwen4ExpSlotCache
    let startOffset = slotCache?.offset ?? 0
    var pleCheckpoints: [(prefix: Int, tokenHistory: MLXArray, convHistory: MLXArray)] = []
    if let ple {
      let result = ple(
        hyper, tokens: tokens, cache: slotCache, checkpointAfter: checkpointAfter,
        precomputedPlan: precomputedPLE)
      hyper = hyper + result.output
      pleCheckpoints = result.checkpoints
    }
    let (attentionInput, injection) = attentionMixer.mix(hyper)
    let block: MLXArray
    if kind == .linear {
      let result = linearAttention!(
        attentionInput, cache: slotCache, checkpointAfter: checkpointAfter)
      block = result.output
      if let pleCache = cache as? NativeQwen4ExpPLECache {
        if let requested = checkpointAfter, requested > 0, requested < input.dim(1),
          result.checkpoints.count == requested, pleCheckpoints.count == requested
        {
          let combined = zip(result.checkpoints, pleCheckpoints).map { gdn, pleCP in
            (
              prefix: gdn.prefix,
              slots: [gdn.conv, gdn.recurrent, pleCP.tokenHistory, pleCP.convHistory] as [MLXArray?]
            )
          }
          pleCache.saveSpeculativeCheckpoints(
            combined, startOffset: startOffset, roundLength: input.dim(1))
        } else {
          pleCache.discardSpeculativeCheckpoints()
        }
      }
    } else {
      block = attention!(
        attentionInput, cache: cache as? NativeQwen4ExpQSACache, rotary: rotary, rowExact: rowExact)
    }
    hyper = attentionMixer.combine(hyper, block: block, injection: injection!)
    let (mlpInput, mlpInjection) = mlpMixer.mix(hyper)
    return mlpMixer.combine(hyper, block: mlp(mlpInput), injection: mlpInjection!)
  }
}

final class NativeQwen4ExpTextModel: Module {
  @ModuleInfo(key: "embed_tokens") var embedding: Embedding
  @ModuleInfo(key: "layers") var layers: [NativeQwen4ExpDecoderLayer]
  @ModuleInfo(key: "hyper_connection_mixer") var mixer: NativeQwen4ExpHyperConnection

  /// Issues each PLE layer's row prefetch as the forward starts, so the table reads overlap the
  /// GPU work of the layers before that PLE layer (row 2403). Extracts token ids once across all
  /// PLE layers and returns each layer's precomputed plan so `callAsFunction` never hashes twice.
  func prefetchPLE(tokens: MLXArray, cache: [KVCache]?) -> [Int: (rows: [Int64], history: [[Int64]])] {
    guard NativeQwen4ExpPLEPrefetch.enabled, let cache else { return [:] }
    let hasPLE = layers.contains { $0.ple != nil }
    guard hasPLE else { return [:] }
    let tokenIDs = tokens.asType(.int32).asArray(Int32.self)
    var plans: [Int: (rows: [Int64], history: [[Int64]])] = [:]
    for (index, layer) in layers.enumerated() {
      guard let ple = layer.ple, let slotCache = cache[index] as? any NativeQwen4ExpSlotCache else { continue }
      plans[index] = ple.prefetch(tokens: tokens, cache: slotCache, precomputedTokenIDs: tokenIDs)
    }
    return plans
  }

  init(
    _ c: NativeQwen4ExpContract, banks: NativeJANGHFormatContract?,
    exl3: [Int: [NativeEXL3Bank]], tables: [Int: any NativeQwen4ExpPLESource]
  ) throws {
    _embedding.wrappedValue = Embedding(embeddingCount: c.vocabularySize, dimensions: c.hiddenDimensions)
    _layers.wrappedValue = try (0..<c.layerCount).map { layer in
      let routed: Module?
      if let banks {
        routed = try NativeQwen4ExpJANGHExperts(contract: banks, layer: layer, c: c)
      } else if let quant = c.expertQuant {
        routed = try NativeEXL3RoutedExperts(qwen4Exp: c, quant: quant, banks: exl3[layer] ?? [])
      } else {
        routed = nil
      }
      let ple = c.pleIndex(layer: layer).map { slot in
        NativeQwen4ExpPLE(c, ple: c.ple!, slot: slot, source: tables[layer]!)
      }
      return NativeQwen4ExpDecoderLayer(c, layer: layer, routed: routed, ple: ple)
    }
    _mixer.wrappedValue = NativeQwen4ExpHyperConnection(c, combines: false)
    super.init()
  }
}

/// mlx-vlm checkpoint namespace: `language_model.{model,lm_head}`.
final class NativeQwen4ExpLanguageModel: Module {
  @ModuleInfo(key: "model") var model: NativeQwen4ExpTextModel
  @ModuleInfo(key: "lm_head") var head: Linear

  init(model: NativeQwen4ExpTextModel, head: Linear) {
    _model.wrappedValue = model
    _head.wrappedValue = head
    super.init()
  }
}

/// Qwen3.8-Flash-Next text backbone (`qwen4_exp`): hybrid Gated DeltaNet and
/// Qwen sparse attention over four hyper-connection streams, a softmax-routed
/// MoE with a gated shared expert, and a file-backed hashed n-gram PLE. The
/// Qwen3-VL-style vision tower is built only by the vision loader (`vision`);
/// the native MTP head is not built (specs/qwen4-exp-architecture.md).
final class NativeQwen4ExpModel: Module, LLMModel {
  let contract: NativeQwen4ExpContract
  let vision: NativeQwen4ExpVisionContract?
  @ModuleInfo(key: "language_model") var language: Module?
  @ModuleInfo(key: "model") var rootModel: NativeQwen4ExpTextModel?
  @ModuleInfo(key: "lm_head") var rootHead: Linear?
  @ModuleInfo(key: "visual") var visual: NativeQwen4ExpVisionTower?
  /// Optional embedded MTP head (only built when `includeMTP: true`, e.g. standalone module tests;
  /// runtime trunk loads leave this nil so `NativeMTPModel` owns `NativeQwen4ExpMTPDraftModel`).
  @ModuleInfo(key: "mtp") var mtp: NativeQwen4ExpMTPHead?
  /// Engine-owned projected-feature cache (specs/orvlet-engine-vlm-feature-cache-v153-row-1041.md).
  var imageFeatureStore: (any VLMImageFeatureStore)?

  init(
    _ c: NativeQwen4ExpContract, banks: NativeJANGHFormatContract? = nil,
    exl3: [Int: [NativeEXL3Bank]] = [:], tables: [Int: any NativeQwen4ExpPLESource] = [:],
    vision: NativeQwen4ExpVisionContract? = nil, includeMTP: Bool = false
  ) throws {
    let pleLayers = Set(c.ple?.decoderLayers ?? [])
    guard Set(tables.keys) == pleLayers else {
      throw NativeQwen4ExpContract.invalid("PLE tables must cover exactly the declared PLE layers.")
    }
    if let ple = c.ple {
      for (slot, layer) in ple.decoderLayers.enumerated() {
        let layout = NativeQwen4ExpPLELayout(ple, vocabulary: c.vocabularySize, pleIndex: slot)
        guard let table = tables[layer], table.rowCount == layout.paddedRows,
          table.rowDimensions == ple.rowDimensions
        else { throw NativeQwen4ExpContract.invalid("layer \(layer) PLE table geometry mismatch.") }
      }
    }
    if banks != nil, c.expertQuant != nil {
      throw NativeQwen4ExpContract.invalid("JANGH2 banks and EXL3 expert_quant cannot both own the routed experts.")
    }
    if c.expertQuant != nil, Set(exl3.keys) != Set(0..<c.layerCount) {
      throw NativeQwen4ExpContract.invalid("EXL3 banks must be admitted for every decoder layer.")
    }
    if c.expertQuant == nil, !exl3.isEmpty {
      throw NativeQwen4ExpContract.invalid("EXL3 banks were supplied without an EXL3 expert_quant declaration.")
    }
    if banks != nil {
      guard c.hiddenDimensions.isMultiple(of: 32), c.expertDimensions.isMultiple(of: 32) else {
        throw NativeJANGHMetadata.invalid("JANGH banks require 32-aligned qwen4_exp expert dimensions")
      }
    }
    contract = c
    self.vision = vision
    _visual.wrappedValue = vision.map { NativeQwen4ExpVisionTower($0) }
    let text = try NativeQwen4ExpTextModel(c, banks: banks, exl3: exl3, tables: tables)
    _mtp.wrappedValue = (includeMTP && c.mtpLayers > 0) ? NativeQwen4ExpMTPHead(c) : nil
    let head = Linear(c.hiddenDimensions, c.vocabularySize, bias: false)
    switch c.namespace {
    case .flat:
      _language.wrappedValue = text
      _rootModel.wrappedValue = nil
      _rootHead.wrappedValue = head
    case .nested:
      _language.wrappedValue = NativeQwen4ExpLanguageModel(model: text, head: head)
      _rootModel.wrappedValue = nil
      _rootHead.wrappedValue = nil
    case .model:
      _language.wrappedValue = nil
      _rootModel.wrappedValue = text
      _rootHead.wrappedValue = head
    }
    super.init()
  }

  var text: NativeQwen4ExpTextModel {
    if let rootModel { return rootModel }
    return (language as? NativeQwen4ExpTextModel) ?? (language as! NativeQwen4ExpLanguageModel).model
  }

  var head: Linear { rootHead ?? (language as! NativeQwen4ExpLanguageModel).head }

  var loraLayers: [Module] { text.layers }

  /// MTP logits for a draft step from the trunk's hyper state and the current token embedding; nil
  /// when this model instance was built without an embedded MTP head.
  func mtpLogits(embedding: MLXArray, hidden: MLXArray, tokens: MLXArray?, cache: KVCache?) -> MLXArray? {
    guard let mtp else { return nil }
    return mtp.logits(
      embedding: embedding, hidden: hidden, tokens: tokens, cache: cache, head: head)
  }

  /// The template's Qwen3-Coder XML function envelope
  /// (`<tool_call><function=…><parameter=…>`).
  var toolCallFormat: ToolCallFormat? { .xmlFunction }

  /// Think-XML reasoning toggled by the template's `enable_thinking` flag
  /// (on by default; the generation prompt opens the span). The template's
  /// `reasoning_effort` (xhigh, medium, low) is a template kwarg, not budget
  /// enforcement, so no budget transition is declared.
  var reasoningConfig: ReasoningConfig? {
    // Delimiter literals stay split so this source never contains a complete
    // assistant reasoning span.
    ReasoningConfig(
      startDelimiter: "<" + "think" + ">", endDelimiter: "</" + "think" + ">",
      promptStrategy: .templateFlag(key: "enable_thinking", defaultOn: true),
      isSpecialToken: true)
  }

  /// Sparse layers store keys and values at the precision the parameters
  /// request (`kvBits`/`kvGroupSize` or an `affine4`/`affine8` scheme, from
  /// the first token), or refuse one their head width cannot group.
  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    let quantization = try Self.quantization(parameters, headDimensions: contract.headDimensions)
    return contract.layerKinds.enumerated().map { layer, kind -> KVCache in
      switch kind {
      case .sparse: return NativeQwen4ExpQSACache(quantization: quantization)
      case .linear: return contract.pleIndex(layer: layer) == nil ? MambaCache() : NativeQwen4ExpPLECache()
      }
    }
  }

  /// Precomputes applied norm weights in the activation dtype.
  func prepare() throws {
    var derived: [MLXArray] = []
    for case let norm as NativeQwen4ExpRMSNorm in modules() {
      derived.append(norm.prepareEffectiveWeight(dtype: contract.computeType?.dtype ?? norm.weight.dtype))
    }
    for case let hc as NativeQwen4ExpHyperConnection in modules() {
      hc.clearCompiledStages()
    }
    eval(derived)
  }

  static func quantization(_ parameters: GenerateParameters?, headDimensions: Int) throws
    -> NativeQwen4ExpQSACache.Quantization?
  {
    guard let parameters else { return nil }
    let scheme = resolveAffineScheme(parameters.kvScheme)
    guard let bits = scheme?.bits ?? parameters.kvBits else { return nil }
    let group = scheme?.groupSize ?? parameters.kvGroupSize
    guard [4, 8].contains(bits), [32, 64, 128].contains(group), headDimensions.isMultiple(of: group),
      parameters.quantizedKVStart == 0
    else {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "Qwen3.8-Flash-Next stores its sparse-attention cache at 16 bits or \(bits)-bit groups"
          + " dividing its \(headDimensions)-wide heads from the first token; this request asks otherwise.")
    }
    return .init(bits: bits, groupSize: group)
  }

  /// Media input runs through the vision tower when the vision loader built
  /// it; otherwise it is refused instead of answered without the media.
  func prepare(
    _ input: LMInput, cache: [KVCache], state: LMOutput.State?, prefill: PrefillParameters
  ) throws -> PrepareResult {
    if input.image != nil || input.video != nil {
      guard visual != nil, let vision else {
        throw CoreFailure(
          code: "unavailable_capability",
          message: "This Qwen3.8-Flash-Next model was loaded text-only; its vision tower is not loaded.")
      }
      return try prepareMedia(input, vision: vision, cache: cache, prefill: prefill)
    }
    if cache.allSatisfy({ $0.offset == 0 }) {
      for case let qsa as NativeQwen4ExpQSACache in cache { qsa.ropeDelta = 0 }
    }
    // The MTP iterator opts into drafter state by setting this flag on the prefill call. It needs
    // one hidden row per prompt token, so the prompt is evaluated by the iterator's own forward
    // (with the flag still set) instead of this method's chunked, hidden-discarding loop.
    if state?[mtpEmitFlagKey] == true {
      return .tokens(input.text)
    }
    let stepSize = prefill.resolvedStepSize()
    let text = input.text
    let total = text.tokens.size
    guard total > stepSize else { return .tokens(text) }
    var processed = 0
    try withPreparedCache(cache, lengths: text.sequenceLengths) {
      var state = state
      processed = try prefill.forEachChunk(
        total: total, reserving: prefill.chunking == .remainder ? stepSize : 1
      ) { range in
        let output = self(text[.newAxis, range], cache: cache.isEmpty ? nil : cache, state: state)
        state = output.state
        asyncEval(cache)
      }
      if processed > 0 { eval(cache) }
    }
    return .tokens(text[processed...])
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    forward(inputs, cache: cache)
  }

  /// `embeddings` replace the token embeddings (media rows scattered in);
  /// `rotary` carries their M-RoPE factors. Tokens still drive PLE hashing.
  func forward(
    _ inputs: MLXArray, embeddings: MLXArray? = nil, rotary: NativeQwen4ExpRotary? = nil,
    cache: [KVCache]?
  ) -> MLXArray {
    forwardWithHidden(inputs, embeddings: embeddings, rotary: rotary, cache: cache).logits
  }

  /// Maximum verify block width (`1 bonus + 3 candidates`) supported for native speculative rewind.
  static let maximumSpeculativeVerifyWidth = 4

  /// The same forward, also returning the pre-mixdown hyper-connection state. The native MTP head
  /// reads the hyper state (rows 2013 & 2616); ordinary decoding discards it.
  func forwardWithHidden(
    _ inputs: MLXArray, embeddings: MLXArray? = nil, rotary: NativeQwen4ExpRotary? = nil,
    cache: [KVCache]?, checkpointAfter: Int? = nil, rowExact: Bool = false
  ) -> (logits: MLXArray, hyper: MLXArray) {
    let tokens = inputs.ndim == 1 ? inputs.expandedDimensions(axis: 0) : inputs
    precondition(tokens.ndim == 2, "Qwen4Exp expects [batch, tokens] input ids")
    if let cache {
      precondition(cache.count == contract.layerCount, "Qwen4Exp cache layer count mismatch")
      var attentionOffset: Int?
      for (layer, kind) in contract.layerKinds.enumerated() {
        switch kind {
        case .sparse:
          precondition(cache[layer] is NativeQwen4ExpQSACache, "Qwen4Exp QSA cache required")
          if attentionOffset == nil { attentionOffset = cache[layer].offset }
        case .linear:
          if contract.pleIndex(layer: layer) != nil {
            precondition(
              cache[layer] is NativeQwen4ExpPLECache
                || (cache[layer] is ArraysCache && !(cache[layer] is MambaCache)),
              "Qwen4Exp PLE recurrent cache required")
          } else {
            precondition(cache[layer] is ArraysCache, "Qwen4Exp recurrent cache required")
          }
        }
      }
      // `MambaCache.restoreSpeculativeCheckpoint` restores the pre-round offset; sync back to the
      // QSA offset before the next forward advances it so every layer reports the true position.
      if let attentionOffset {
        for layer in cache {
          if let mamba = layer as? MambaCache, mamba.offset != attentionOffset {
            mamba.offset = attentionOffset
          }
        }
      }
    }
    let compute = contract.computeType?.dtype
    var hidden = embeddings ?? text.embedding(tokens)
    if let compute, hidden.dtype != compute { hidden = hidden.asType(compute) }
    hidden = tiled(hidden, repetitions: [1, 1, contract.hyperConnections])
    // Row 2403: the per-layer embedding rows are read while the GPU runs the layers before them.
    let plePlans = text.prefetchPLE(tokens: tokens, cache: cache)
    // Dispatch the layers ahead of every PLE layer so their GPU work runs concurrently while the
    // prefetch's file reads are in flight; the PLE gather joins the reads at its layer.
    for (index, layer) in text.layers.enumerated() {
      if layer.ple != nil, index != 0, !plePlans.isEmpty { asyncEval(hidden) }
      hidden = layer(
        hidden, tokens: tokens, cache: cache?[index], rotary: rotary,
        checkpointAfter: checkpointAfter, rowExact: rowExact, precomputedPLE: plePlans[index])
    }
    var logits = head(text.mixer.mix(hidden).mixed)
    if let compute, logits.dtype != compute { logits = logits.asType(compute) }
    return (logits, hidden)
  }

  /// Step entry point that can emit the hyper state and speculative checkpoints the native MTP
  /// verifier needs (`mtpEmitFlagKey`, `mtpCacheCheckpointIndexKey`, rows 2013 & 2616). Every
  /// other caller keeps the logits-only path.
  func callAsFunction(
    _ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?
  ) -> LMOutput {
    let emit = state?[mtpEmitFlagKey] == true
    let requestedCheckpoint = state?[mtpCacheCheckpointIndexKey]
    guard emit || requestedCheckpoint != nil else {
      return LMOutput(logits: forward(input.tokens, cache: cache))
    }
    let length = input.tokens.dim(-1)
    // On a degenerate PLE-only model with no non-PLE MambaCache, `MTPSpeculativeTokenIterator`
    // uses `AppendOnlyRoundStrategy` (leaving `mtpCacheCheckpointIndexKey` nil) and trims rejected
    // rows directly on `NativeQwen4ExpPLECache`; capture per-prefix checkpoints for verify passes.
    let pleOnlyVerifyCheckpoint: Int? =
      requestedCheckpoint == nil && emit
        && length > 1 && length <= Self.maximumSpeculativeVerifyWidth
        && (cache?.contains(where: { $0 is NativeQwen4ExpPLECache }) == true)
        && (cache?.contains(where: { $0 is MambaCache }) == false)
        && (cache?.allSatisfy({ $0.offset > 0 }) == true)
      ? length - 1 : nil
    let checkpointAfter = requestedCheckpoint ?? pleOnlyVerifyCheckpoint
    let output = forwardWithHidden(
      input.tokens, cache: cache, checkpointAfter: checkpointAfter,
      rowExact: checkpointAfter != nil)
    var next = state ?? LMOutput.State()
    if emit {
      next[mtpLastHiddenStatesKey] = output.hyper
      // NativeQwen4ExpMTPDraftModel keeps its own private QSA cache (`requiresSharedTargetKV == false`),
      // so publish an empty shared-KV marker map: `MTPSpeculativeTokenIterator.prepare` then keeps
      // the full prompt hidden rows returned by `NativePromptBoundary` instead of re-priming a single token.
      if next[mtpSharedKVStatesKey] == nil {
        next[mtpSharedKVStatesKey] = [:]
        next[mtpSharedKVSourceIndicesKey] = [:]
      }
    }
    next[mtpCacheCheckpointIndexKey] = nil
    return LMOutput(logits: output.logits, state: next)
  }

  // MARK: Weights

  private enum Destination {
    case trunk(String)
    case head(String)
  }

  static let visionPrefixes = ["visual.", "model.visual.", "vision_tower.", "model.vision_tower."]

  /// Checkpoint families that are not part of the text backbone: the vision
  /// tower (when this model was built text-only), the native MTP head (not
  /// built) and the PLE row tables plus their derived hash constants (read
  /// from disk, never loaded).
  static func isDropped(_ key: String, keepsVision: Bool = false, keepsMTP: Bool = false) -> Bool {
    if !keepsMTP, mtpSuffix(key) != nil { return true }
    if !keepsVision,
      visionPrefixes.contains(where: key.hasPrefix) || NativeSafetensorsIndex.isVisionTensor(key)
    {
      return true
    }
    return key.range(
      of: #"\.ple\.(ple_embedding\.)?(ngram_embedding\.|layer_multipliers|ngram_heads_)"#,
      options: .regularExpression) != nil
  }

  /// The suffix of an MTP tensor name under any checkpoint namespace, or nil for a non-MTP key.
  static func mtpSuffix(_ key: String) -> String? {
    for prefix in ["model.language_model.mtp.", "language_model.mtp.", "model.mtp.", "mtp."]
    where key.hasPrefix(prefix) {
      return String(key.dropFirst(prefix.count))
    }
    return nil
  }

  private static func destination(_ key: String) -> Destination? {
    for prefix in ["lm_head.", "language_model.lm_head."] where key.hasPrefix(prefix) {
      return .head(String(key.dropFirst(prefix.count)))
    }
    for prefix in ["model.language_model.", "language_model.model.", "language_model.", "model."]
    where key.hasPrefix(prefix) {
      let rest = String(key.dropFirst(prefix.count))
      guard ["layers.", "embed_tokens.", "hyper_connection_mixer."].contains(where: rest.hasPrefix)
      else { return nil }
      return .trunk(rest)
    }
    return nil
  }

  /// Maps raw Hugging Face, mlx-vlm and vmlx/JANG spellings (including the
  /// JANGH2 bank namespace `model.layers.N.mlp.switch_mlp`) onto this model's
  /// namespace. Values are never rescaled: norm conventions are applied by
  /// the norm modules. Unknown keys pass through so strict loading names them.
  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    let trunk: String
    let headPrefix: String
    switch contract.namespace {
    case .flat:
      trunk = "language_model."
      headPrefix = "lm_head."
    case .nested:
      trunk = "language_model.model."
      headPrefix = "language_model.lm_head."
    case .model:
      trunk = "model."
      headPrefix = "lm_head."
    }
    var output: [String: MLXArray] = [:]
    output.reserveCapacity(weights.count)
    for (key, value) in weights
    where !Self.isDropped(key, keepsVision: vision != nil, keepsMTP: mtp != nil)
    {
      if let suffix = Self.mtpSuffix(key), mtp != nil {
        for (name, tensor) in Self.normalizeExperts(suffix, value) { output["mtp." + name] = tensor }
        continue
      }
      if let vision, let prefix = Self.visionPrefixes.first(where: key.hasPrefix) {
        if let (name, tensor) = NativeQwen4ExpVisionTower.sanitize(
          String(key.dropFirst(prefix.count)), value, vision)
        {
          output["visual." + name] = tensor
        }
        continue
      }
      switch Self.destination(key) {
      case .head(let suffix): output[headPrefix + suffix] = value
      case .trunk(let rest):
        for (name, tensor) in Self.normalizeTrunk(rest, value) { output[trunk + name] = tensor }
      case nil: output[key] = value
      }
    }
    return output
  }

  /// Normalizes raw HF fused `mlp.experts.{gate_up_proj,down_proj}` into `mlp.switch_mlp.*`
  /// (shared by both trunk and MTP head sanitizers).
  static func normalizeExperts(_ key: String, _ value: MLXArray) -> [(String, MLXArray)] {
    // Raw fused experts: gate_up_proj [E, 2I, H] splits at its midpoint row.
    if let range = key.range(of: ".mlp.experts.gate_up_proj") {
      let suffix = key[range.upperBound...]
      guard suffix.isEmpty || [".weight", ".scales", ".biases"].contains(String(suffix)) else {
        return [(key, value)]
      }
      let parameter = suffix.isEmpty ? "weight" : String(suffix.dropFirst())
      let stem = String(key[..<range.lowerBound]) + ".mlp.switch_mlp."
      let half = value.dim(-2) / 2
      return [
        (stem + "gate_proj." + parameter, value[.ellipsis, ..<half, 0...]),
        (stem + "up_proj." + parameter, value[.ellipsis, half..., 0...]),
      ]
    }
    if let range = key.range(of: ".mlp.experts.down_proj") {
      let suffix = key[range.upperBound...]
      if suffix.isEmpty || [".weight", ".scales", ".biases"].contains(String(suffix)) {
        let parameter = suffix.isEmpty ? "weight" : String(suffix.dropFirst())
        return [(String(key[..<range.lowerBound]) + ".mlp.switch_mlp.down_proj." + parameter, value)]
      }
    }
    return [(key, value)]
  }

  private static func normalizeTrunk(_ key: String, _ value: MLXArray) -> [(String, MLXArray)] {
    var key = key.replacingOccurrences(of: ".ple.ple_embedding.", with: ".ple.")
    var value = value
    if key.hasSuffix(".ple.conv1d.weight"), value.ndim == 3 {
      // HF [C, 1, K] or MLX Conv1d [C, K, 1] → [C, K].
      value = value.dim(2) == 1 ? value.squeezed(axis: 2) : value.squeezed(axis: 1)
      key = String(key.dropLast("conv1d.weight".count)) + "conv1d_weight"
    } else if key.hasSuffix(".linear_attn.conv1d.weight"), value.ndim == 3, value.dim(-1) != 1 {
      // HF depthwise [C, 1, K] → MLX Conv1d [C, K, 1].
      value = value.movedAxis(source: 2, destination: 1)
    }
    return normalizeExperts(key, value)
  }
}

// MARK: - Registration

/// One registration task completes before callers query the shared MLX
/// registry or load a model. Construction validates the architecture
/// contract; `NativeQwen4ExpPreflight` admits the directory (JANGH2 bank
/// headers and PLE row tables) before any weight byte is loaded.
enum NativeQwen4ExpArchitectureRegistration {
  private static let registration = Task {
    await LLMTypeRegistry.shared.registerModelType("qwen4_exp") { data in
      // Unpatched checkouts cannot decode JANGH2 packs at all; refuse loudly.
      precondition(orvletJANGHOwnedQuantizationRevision == 1)
      return try NativeQwen4ExpModel.make(configuration: data, prepared: NativeQwen4ExpPreflight.prepared)
    }
    // The vision loader builds the same model with its vision tower
    // (specs/qwen4-exp-architecture.md, "Vision").
    await VLMTypeRegistry.shared.registerModelType("qwen4_exp") { data in
      precondition(orvletJANGHOwnedQuantizationRevision == 1)
      return try NativeQwen4ExpModel.make(
        configuration: data, prepared: NativeQwen4ExpPreflight.prepared, vision: true)
    }
  }

  static func register() async { await registration.value }
}

extension NativeQwen4ExpModel {
  /// Builds the model the configuration declares, or refuses it.
  static func make(
    configuration data: Data, prepared: NativeQwen4ExpPreparedBundle?, vision: Bool = false,
    includeMTP: Bool = false
  ) throws -> NativeQwen4ExpModel {
    let contract = try NativeQwen4ExpContract(data: data)
    let visionContract = try vision ? NativeQwen4ExpVisionContract(data: data, text: contract) : nil
    if let prepared, prepared.configurationDigest != NativeQwen4ExpPreparedBundle.digest(data) {
      throw NativeQwen4ExpContract.invalid("config.json changed between admission and load.")
    }
    var tables: [Int: any NativeQwen4ExpPLESource] = [:]
    if let ple = contract.ple {
      guard let prepared else {
        throw NativeQwen4ExpContract.invalid(
          "its n-gram (PLE) table is read from the model folder; this load path did not admit the folder.")
      }
      for layer in ple.decoderLayers {
        guard let table = prepared.tables[layer] else {
          throw NativeQwen4ExpContract.invalid("layer \(layer) has no admitted PLE table.")
        }
        tables[layer] = table
      }
    }
    var banks: NativeJANGHFormatContract?
    if NativeJANGHFormatContract.declaresCustomFormat(configuration: data, sidecar: prepared?.sidecar) {
      let admission = try NativeQwen4ExpJANGHAdmission(configuration: data, sidecar: prepared?.sidecar)
      guard admission.bankLayers == Set(0..<contract.layerCount) else {
        throw NativeJANGHMetadata.invalid("JANGH custom banks do not cover every qwen4_exp decoder layer")
      }
      banks = admission.contract
    }
    var exl3: [Int: [NativeEXL3Bank]] = [:]
    if contract.expertQuant != nil {
      guard let prepared, !prepared.exl3Banks.isEmpty else {
        throw NativeQwen4ExpContract.invalid(
          "its EXL3 expert banks are admitted from the model folder; this load path did not admit the folder.")
      }
      exl3 = prepared.exl3Banks
    }
    return try NativeQwen4ExpModel(
      contract, banks: banks, exl3: exl3, tables: tables, vision: visionContract,
      includeMTP: includeMTP)
  }
}
