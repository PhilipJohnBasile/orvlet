// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Standalone Day-0 GLM-5.4 Loop Hybrid-KV, Joint Two-Bank Softmax, Pass-Bound Gated Progressive
// Updates, Forward-Local DSA Selection Epoch, and Memory Pricing (`specs/glm54-loop-hybrid-kv-and-dsa.md`).
//
// Qualification status: CPU-verified synthetic parity. Live GLM-5.4 checkpoint loading, Metal
// kernels, and real-weight qualification wait on public checkpoint availability and post-training GPU runs.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

// MARK: - 1. 78 -> 106 Loop Topology & Indexer Schedule

/// GLM-5.4 physical-to-logical loop topology and DSA indexer schedule.
///
/// Default layout: 78 physical layers mapped to 106 logical visits (`26 + 28 * 2 + 24`):
/// - Prelude (`0..<26`): standalone full indexers at `0, 1`, followed by six 4-layer groups.
/// - Pass-1 loop (`26..<54`): seven 4-layer groups writing to Pass-1 `.appendOnly` global KV caches.
/// - Pass-2 loop (`26..<54`): all 28 visits `.bypass` the indexer, reuse Pass-1 selections,
///   borrow Pass-1 global KV read-only, and append only to 128-token local window caches.
/// - Coda (`54..<78`): six 4-layer groups.
struct Glm54LoopTopology: Sendable, Equatable {
  enum IndexerMode: String, Sendable, Equatable {
    case full
    case shared
    case bypass
  }

  enum Segment: String, Sendable, Equatable {
    case prelude
    case loop
    case coda
  }

  struct LogicalVisit: Sendable, Equatable {
    let visitIndex: Int
    let physicalLayer: Int
    let passIndex: Int
    let segment: Segment
    let indexerMode: IndexerMode
    /// Physical layer that produces the Pass-1 DSA top-k selection consumed by this visit.
    let selectionProducerLayer: Int

    /// True for prelude, Pass-1 loop, and coda visits that write to the `.appendOnly` global KV bank.
    var writesGlobalKV: Bool { passIndex == 0 }

    /// True for Pass-2+ loop visits that borrow Pass-1 global KV read-only and write to a local window.
    var usesHybridLocalWindow: Bool { segment == .loop && passIndex > 0 }
  }

  let physicalLayers: Int
  let loopRange: Range<Int>
  let loopPasses: Int
  let localWindowSize: Int
  let sparseTopK: Int
  let standaloneFullPrefix: Int
  let indexerGroupSize: Int
  let logicalVisits: [LogicalVisit]

  static let defaultPhysicalLayers = 78
  static let defaultLoopRange = 26..<54
  static let defaultLoopPasses = 2
  static let defaultLocalWindowSize = 128
  static let defaultSparseTopK = 2048
  static let defaultStandaloneFullPrefix = 2
  static let defaultIndexerGroupSize = 4

  static let glm54Default: Glm54LoopTopology = {
    do {
      return try Glm54LoopTopology()
    } catch {
      preconditionFailure("Invalid default GLM-5.4 loop topology: \(error)")
    }
  }()

  init(
    physicalLayers: Int = Glm54LoopTopology.defaultPhysicalLayers,
    loopRange: Range<Int> = Glm54LoopTopology.defaultLoopRange,
    loopPasses: Int = Glm54LoopTopology.defaultLoopPasses,
    localWindowSize: Int = Glm54LoopTopology.defaultLocalWindowSize,
    sparseTopK: Int = Glm54LoopTopology.defaultSparseTopK,
    standaloneFullPrefix: Int = Glm54LoopTopology.defaultStandaloneFullPrefix,
    indexerGroupSize: Int = Glm54LoopTopology.defaultIndexerGroupSize
  ) throws {
    guard physicalLayers >= 1 else {
      throw CoreFailure(code: "invalid_model", message: "GLM-5.4 physicalLayers must be >= 1.")
    }
    guard loopRange.lowerBound >= 0, loopRange.upperBound <= physicalLayers, !loopRange.isEmpty else {
      throw CoreFailure(
        code: "invalid_model",
        message: "GLM-5.4 loopRange \(loopRange) must be a non-empty subrange of 0..<\(physicalLayers).")
    }
    guard loopPasses >= 1 else {
      throw CoreFailure(code: "invalid_model", message: "GLM-5.4 loopPasses must be >= 1.")
    }
    guard localWindowSize >= 1 else {
      throw CoreFailure(code: "invalid_model", message: "GLM-5.4 localWindowSize must be >= 1.")
    }
    guard sparseTopK >= 1 else {
      throw CoreFailure(code: "invalid_model", message: "GLM-5.4 sparseTopK must be >= 1.")
    }
    guard standaloneFullPrefix >= 0, standaloneFullPrefix <= loopRange.lowerBound else {
      throw CoreFailure(
        code: "invalid_model",
        message: "GLM-5.4 standaloneFullPrefix \(standaloneFullPrefix) must lie in 0...\(loopRange.lowerBound).")
    }
    guard indexerGroupSize >= 1 else {
      throw CoreFailure(code: "invalid_model", message: "GLM-5.4 indexerGroupSize must be >= 1.")
    }

    self.physicalLayers = physicalLayers
    self.loopRange = loopRange
    self.loopPasses = loopPasses
    self.localWindowSize = localWindowSize
    self.sparseTopK = sparseTopK
    self.standaloneFullPrefix = standaloneFullPrefix
    self.indexerGroupSize = indexerGroupSize

    var visits: [LogicalVisit] = []
    let totalVisits = loopRange.lowerBound + loopRange.count * loopPasses + (physicalLayers - loopRange.upperBound)
    visits.reserveCapacity(totalVisits)

    // 1. Prelude: standalone full prefix (default layers 0, 1) followed by groups of `indexerGroupSize`.
    for layer in 0 ..< loopRange.lowerBound {
      let mode: IndexerMode
      let producer: Int
      if layer < standaloneFullPrefix {
        mode = .full
        producer = layer
      } else {
        let offsetInGrouped = layer - standaloneFullPrefix
        mode = offsetInGrouped % indexerGroupSize == 0 ? .full : .shared
        producer = standaloneFullPrefix + (offsetInGrouped / indexerGroupSize) * indexerGroupSize
      }
      visits.append(LogicalVisit(
        visitIndex: visits.count,
        physicalLayer: layer,
        passIndex: 0,
        segment: .prelude,
        indexerMode: mode,
        selectionProducerLayer: producer
      ))
    }

    // 2. Looped core: Pass 1 runs grouped indexers; Pass 2+ bypasses the indexer and reuses Pass-1 producers.
    for pass in 0 ..< loopPasses {
      for layer in loopRange {
        let offsetInLoop = layer - loopRange.lowerBound
        let producer = loopRange.lowerBound + (offsetInLoop / indexerGroupSize) * indexerGroupSize
        let mode: IndexerMode
        if pass == 0 {
          mode = offsetInLoop % indexerGroupSize == 0 ? .full : .shared
        } else {
          mode = .bypass
        }
        visits.append(LogicalVisit(
          visitIndex: visits.count,
          physicalLayer: layer,
          passIndex: pass,
          segment: .loop,
          indexerMode: mode,
          selectionProducerLayer: producer
        ))
      }
    }

    // 3. Coda: grouped indexers over trailing physical layers.
    for layer in loopRange.upperBound ..< physicalLayers {
      let offsetInCoda = layer - loopRange.upperBound
      let producer = loopRange.upperBound + (offsetInCoda / indexerGroupSize) * indexerGroupSize
      let mode: IndexerMode = offsetInCoda % indexerGroupSize == 0 ? .full : .shared
      visits.append(LogicalVisit(
        visitIndex: visits.count,
        physicalLayer: layer,
        passIndex: 0,
        segment: .coda,
        indexerMode: mode,
        selectionProducerLayer: producer
      ))
    }

    self.logicalVisits = visits
  }

  var preludeLayerCount: Int { loopRange.lowerBound }
  var loopPhysicalLayerCount: Int { loopRange.count }
  var loopLogicalVisitCount: Int { loopRange.count * loopPasses }
  var codaLayerCount: Int { physicalLayers - loopRange.upperBound }
  var logicalLayerCount: Int { logicalVisits.count }
  var fullIndexerCount: Int { logicalVisits.filter { $0.indexerMode == .full }.count }
  var bypassVisitCount: Int { logicalVisits.filter { $0.indexerMode == .bypass }.count }
  var pass2LocalWindowCount: Int { max(0, loopPasses - 1) * loopRange.count }

  /// Returns the Pass-1 (`passIndex == 0`) visit descriptor for `physicalLayer`.
  func pass1Visit(forPhysicalLayer layer: Int) -> LogicalVisit? {
    logicalVisits.first { $0.physicalLayer == layer && $0.passIndex == 0 }
  }
}

// MARK: - 2. Pass-Bound Gated Progressive Updates

/// Distinct pass-bound parameter identity so Pass-1 and Pass-2 gates attached to the same
/// physical layer never alias or share parameter keys.
struct Glm54PassBoundParameterID: Hashable, Sendable, CustomStringConvertible {
  let physicalLayer: Int
  let passIndex: Int
  let role: String

  init(physicalLayer: Int, passIndex: Int, role: String = "progressive_gate") {
    self.physicalLayer = physicalLayer
    self.passIndex = passIndex
    self.role = role
  }

  var parameterPrefix: String {
    "model.layers.\(physicalLayer).pass_\(passIndex).\(role)"
  }

  var description: String { parameterPrefix }
}

/// Supported projection weight layouts for `Glm54GatedProgressiveUpdate`.
enum Glm54ProgressiveGateMode: String, Sendable, Equatable {
  /// Scalar gate per token (`proj` output dimension == 1, broadcasts across hidden channels).
  case scalarPerToken = "scalar_per_token"
  /// Per-channel gate (`proj` output dimension == `hiddenSize`).
  case channelwise = "channelwise"
}

/// Gated progressive state update for GLM-5.4 looped layers:
/// `beta_i = sigmoid(Linear_i(RMSNorm_i(x_{i-1})))`
/// `x_i = x_{i-1} + beta_i * (h_i - x_{i-1})`.
final class Glm54GatedProgressiveUpdate: Module {
  let parameterID: Glm54PassBoundParameterID
  let hiddenSize: Int
  let mode: Glm54ProgressiveGateMode
  var outDim: Int { mode == .scalarPerToken ? 1 : hiddenSize }

  @ModuleInfo(key: "norm") var norm: RMSNorm
  @ModuleInfo(key: "proj") var proj: Linear

  init(
    physicalLayer: Int,
    passIndex: Int,
    hiddenSize: Int,
    mode: Glm54ProgressiveGateMode = .channelwise,
    eps: Float = 1e-6,
    bias: Bool = true,
    role: String = "progressive_gate"
  ) {
    precondition(physicalLayer >= 0, "Glm54GatedProgressiveUpdate requires physicalLayer >= 0")
    precondition(passIndex >= 0, "Glm54GatedProgressiveUpdate requires passIndex >= 0")
    precondition(hiddenSize > 0, "Glm54GatedProgressiveUpdate requires hiddenSize > 0")
    self.parameterID = Glm54PassBoundParameterID(
      physicalLayer: physicalLayer, passIndex: passIndex, role: role)
    self.hiddenSize = hiddenSize
    self.mode = mode
    _norm.wrappedValue = RMSNorm(dimensions: hiddenSize, eps: eps)
    _proj.wrappedValue = Linear(hiddenSize, mode == .scalarPerToken ? 1 : hiddenSize, bias: bias)
    super.init()
  }

  /// Infers whether a checkpoint gate projection weight is scalar-per-token (`[1, hiddenSize]`)
  /// or channelwise (`[hiddenSize, hiddenSize]`).
  static func inferMode(projWeightShape: [Int], hiddenSize: Int) throws -> Glm54ProgressiveGateMode {
    guard projWeightShape.count == 2, projWeightShape[1] == hiddenSize else {
      throw CoreFailure(
        code: "invalid_model",
        message: "GLM-5.4 progressive gate weight shape \(projWeightShape) does not match hiddenSize \(hiddenSize).")
    }
    switch projWeightShape[0] {
    case 1: return .scalarPerToken
    case hiddenSize: return .channelwise
    default:
      throw CoreFailure(
        code: "invalid_model",
        message: "GLM-5.4 progressive gate outDim \(projWeightShape[0]) must be 1 or \(hiddenSize).")
    }
  }

  /// Computes `beta_i = sigmoid(Linear_i(RMSNorm_i(previous)))` in `(0, 1)`.
  func gate(for previous: MLXArray) -> MLXArray {
    let logits = proj(norm(previous))
    return sigmoid(logits.asType(.float32)).asType(previous.dtype)
  }

  /// Computes `x_i = x_{i-1} + beta_i * (candidate - x_{i-1})` and returns `(output, gate)`.
  func callAsFunction(previous: MLXArray, candidate: MLXArray) -> (output: MLXArray, gate: MLXArray) {
    let beta = gate(for: previous)
    let updated = previous + beta * (candidate - previous)
    return (updated, beta)
  }

  /// Convenience returning only the updated hidden state `x_i`.
  func apply(previous: MLXArray, candidate: MLXArray) -> MLXArray {
    callAsFunction(previous: previous, candidate: candidate).output
  }
}

// MARK: - 3. Forward-Local Pass-1 DSA Selection Epoch

/// Forward-local, producer-keyed map `(physicalLayer, queryRange) -> topKIndices` shared from
/// Pass-1 full indexers to Pass-2 `.bypass` visits within a single forward epoch.
///
/// Intentionally non-`Codable`, non-`KVCache`, and non-`NativePromptCheckpointLeaf` so transient
/// selection indices are never serialized into persistent prompt checkpoints or disk caches.
final class Glm54SelectionEpoch {
  struct Key: Hashable, Sendable {
    let physicalLayer: Int
    let queryRange: Range<Int>
  }

  enum Error: Swift.Error, Equatable, Sendable {
    case epochMismatch(expected: UInt64, actual: UInt64)
    case released(epochID: UInt64)
    case invalidQueryRange(Range<Int>)
    case invalidSelectionShape(expectedQueryCount: Int, actualShape: [Int])
    case duplicateRecord(physicalLayer: Int, queryRange: Range<Int>)
    case missingSelection(physicalLayer: Int, queryRange: Range<Int>)
  }

  let epochID: UInt64
  private(set) var isReleased: Bool = false
  private var entries: [Key: MLXArray] = [:]
  private var consumptionCounts: [Key: Int] = [:]

  init(epochID: UInt64) {
    self.epochID = epochID
  }

  var entryCount: Int { entries.count }

  var retainedBytes: UInt64 {
    entries.values.reduce(0) { $0 + UInt64($1.nbytes) }
  }

  func consumptionCount(physicalLayer: Int, queryRange: Range<Int>) -> Int {
    consumptionCounts[Key(physicalLayer: physicalLayer, queryRange: queryRange)] ?? 0
  }

  /// Records a Pass-1 top-k index tensor (`[B, 1, Q, K]` or `[B, Q, K]`) for `(physicalLayer, queryRange)`.
  func record(
    physicalLayer: Int,
    queryRange: Range<Int>,
    indices: MLXArray,
    epochID: UInt64
  ) throws {
    guard !isReleased else { throw Error.released(epochID: self.epochID) }
    guard epochID == self.epochID else {
      throw Error.epochMismatch(expected: self.epochID, actual: epochID)
    }
    guard queryRange.lowerBound >= 0, !queryRange.isEmpty else {
      throw Error.invalidQueryRange(queryRange)
    }
    let queryDim: Int
    if indices.ndim == 4 {
      queryDim = indices.dim(2)
    } else if indices.ndim == 3 {
      queryDim = indices.dim(1)
    } else {
      queryDim = -1
    }
    guard queryDim == queryRange.count else {
      throw Error.invalidSelectionShape(expectedQueryCount: queryRange.count, actualShape: indices.shape)
    }
    let key = Key(physicalLayer: physicalLayer, queryRange: queryRange)
    guard entries[key] == nil else {
      throw Error.duplicateRecord(physicalLayer: physicalLayer, queryRange: queryRange)
    }
    entries[key] = indices
  }

  /// Consumes a recorded Pass-1 top-k index tensor for `(physicalLayer, queryRange)`.
  func consume(
    physicalLayer: Int,
    queryRange: Range<Int>,
    epochID: UInt64
  ) throws -> MLXArray {
    guard !isReleased else { throw Error.released(epochID: self.epochID) }
    guard epochID == self.epochID else {
      throw Error.epochMismatch(expected: self.epochID, actual: epochID)
    }
    guard queryRange.lowerBound >= 0, !queryRange.isEmpty else {
      throw Error.invalidQueryRange(queryRange)
    }
    let key = Key(physicalLayer: physicalLayer, queryRange: queryRange)
    guard let indices = entries[key] else {
      throw Error.missingSelection(physicalLayer: physicalLayer, queryRange: queryRange)
    }
    consumptionCounts[key, default: 0] += 1
    return indices
  }

  /// Consumes the Pass-1 producer selection assigned to `visit`.
  func consume(
    for visit: Glm54LoopTopology.LogicalVisit,
    queryRange: Range<Int>,
    epochID: UInt64
  ) throws -> MLXArray {
    try consume(physicalLayer: visit.selectionProducerLayer, queryRange: queryRange, epochID: epochID)
  }

  /// Explicitly releases all forward-local selection tensors after Pass-2 completes.
  func releaseAfterPass2() {
    entries.removeAll(keepingCapacity: false)
    consumptionCounts.removeAll(keepingCapacity: false)
    isReleased = true
  }
}

// MARK: - 4. Hybrid Local Window Ring Cache (`.snapshot` Leaf + Verify Undo Journal)

/// Pass-2 128-token local ring buffer for GLM-5.4 hybrid KV caching.
///
/// Conforms to `KVCache` and `NativePromptCheckpointLeaf` (`.snapshot`) without editing
/// `NativeUniversalPromptCheckpoints.swift`. Supports:
/// - Exact `(absoluteEnd, validCount, writeCursor, capacity)` ring snapshot and restore whose
///   detached tensor cost is `min(p, capacity) * localBytesPerToken`.
/// - Bounded speculative verify undo journal (`updateForVerify` + `commitVerify`) restoring
///   overwritten ring slots with 100% bit exactness for every partial acceptance `a in 0...d`
///   even across ring wraps.
final class Glm54HybridLocalWindowCache: KVCache, TransactionalPromptLeaf, CustomDebugStringConvertible {
  static let defaultCapacity = Glm54LoopTopology.defaultLocalWindowSize
  private static let snapshotIdentifierPrefix = "glm54-hybrid-local-window-v1"

  /// Detached, typed snapshot of the local window ring at an exact logical position.
  struct Snapshot {
    let capacity: Int
    let absoluteEnd: Int
    let validCount: Int
    let writeCursor: Int
    /// Chronological active keys `[B, H, validCount, Dk]`, or `nil` when `validCount == 0`.
    let keys: MLXArray?
    /// Chronological active values `[B, H, validCount, Dv]`, or `nil` when `validCount == 0`.
    let values: MLXArray?

    var bytes: UInt64 {
      UInt64((keys?.nbytes ?? 0) + (values?.nbytes ?? 0))
    }
  }

  /// Bounded pre-verify undo journal recording overwritten pre-verify live slots.
  struct VerifyUndoJournal {
    let priorAbsoluteEnd: Int
    let priorValidCount: Int
    let priorWriteCursor: Int
    let verifyTokenCount: Int
    /// Distinct pre-verify live ring slot indices overwritten by the verify write (`<= min(M, W)`).
    let overwrittenSlots: [Int]
    let savedKeys: MLXArray?
    let savedValues: MLXArray?
    /// Populated only when `verifyTokenCount > capacity` so overwritten early verify tokens remain
    /// recoverable for small acceptance counts.
    let overflowVerifyKeys: MLXArray?
    let overflowVerifyValues: MLXArray?

    var journaledSlotCount: Int { overwrittenSlots.count }
  }

  let capacity: Int
  private(set) var absoluteEnd: Int = 0
  private(set) var validCount: Int = 0
  private(set) var writeCursor: Int = 0

  private var keyRing: MLXArray?
  private var valueRing: MLXArray?
  private(set) var activeUndoJournal: VerifyUndoJournal?

  init(capacity: Int = Glm54HybridLocalWindowCache.defaultCapacity) {
    precondition(capacity > 0, "Glm54HybridLocalWindowCache requires capacity > 0")
    self.capacity = capacity
  }

  // MARK: KVCache conformance

  var offset: Int { absoluteEnd }
  var maxSize: Int? { capacity }

  var isTrimmable: Bool {
    activeUndoJournal == nil && absoluteEnd <= capacity
  }

  func isTrimmable(after positions: Int) -> Bool {
    activeUndoJournal == nil && positions >= 0 && absoluteEnd + positions <= capacity
  }

  func innerState() -> [MLXArray] {
    [keyRing, valueRing].compactMap { $0 }
  }

  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    let win = windowSize ?? capacity
    if n > 1 {
      return .array(createCausalMask(n: n, offset: min(win - 1, validCount), windowSize: win))
    }
    return .none
  }

  /// Chronological `(keys, values, positions)` for all currently valid ring entries (`validCount`).
  func chronologicalKeysValuesAndPositions() -> (keys: MLXArray, values: MLXArray, positions: MLXArray)? {
    guard let keyRing, let valueRing, validCount > 0 else { return nil }
    let oldestSlot = (writeCursor - validCount + capacity) % capacity
    let k: MLXArray
    let v: MLXArray
    if oldestSlot + validCount <= capacity {
      k = keyRing[.ellipsis, oldestSlot ..< (oldestSlot + validCount), 0...]
      v = valueRing[.ellipsis, oldestSlot ..< (oldestSlot + validCount), 0...]
    } else {
      let firstLen = capacity - oldestSlot
      let secondLen = validCount - firstLen
      k = concatenated([
        keyRing[.ellipsis, oldestSlot ..< capacity, 0...],
        keyRing[.ellipsis, 0 ..< secondLen, 0...],
      ], axis: 2)
      v = concatenated([
        valueRing[.ellipsis, oldestSlot ..< capacity, 0...],
        valueRing[.ellipsis, 0 ..< secondLen, 0...],
      ], axis: 2)
    }
    let positions = arange(absoluteEnd - validCount, absoluteEnd, dtype: .int32)
    return (k, v, positions)
  }

  /// Trailing `count` (`<= validCount`) chronological entries currently in the ring.
  private func trailingChronological(count: Int) -> (keys: MLXArray, values: MLXArray)? {
    guard count > 0, let chrono = chronologicalKeysValuesAndPositions() else { return nil }
    let takeCount = min(count, validCount)
    if takeCount == validCount { return (chrono.keys, chrono.values) }
    let start = validCount - takeCount
    return (
      chrono.keys[.ellipsis, start..., 0...],
      chrono.values[.ellipsis, start..., 0...]
    )
  }

  /// Writes `sliceK/sliceV` (with length `1...capacity`) into the physical ring starting at `startCursor`.
  private func writeContiguousSliceIntoRing(
    keys sliceK: MLXArray,
    values sliceV: MLXArray,
    startCursor: Int
  ) {
    let count = sliceK.dim(2)
    guard count > 0 else { return }
    precondition(count <= capacity, "writeContiguousSliceIntoRing requires count <= capacity")
    let firstPart = min(count, capacity - startCursor)
    keyRing![.ellipsis, startCursor ..< (startCursor + firstPart), 0...] = sliceK[.ellipsis, 0 ..< firstPart, 0...]
    valueRing![.ellipsis, startCursor ..< (startCursor + firstPart), 0...] = sliceV[.ellipsis, 0 ..< firstPart, 0...]
    if firstPart < count {
      let rem = count - firstPart
      keyRing![.ellipsis, 0 ..< rem, 0...] = sliceK[.ellipsis, firstPart ..< count, 0...]
      valueRing![.ellipsis, 0 ..< rem, 0...] = sliceV[.ellipsis, firstPart ..< count, 0...]
    }
  }

  private func ensureRingAllocated(matching keys: MLXArray, values: MLXArray) {
    if keyRing == nil || valueRing == nil {
      let b = keys.dim(0), h = keys.dim(1), dk = keys.dim(3), dv = values.dim(3)
      keyRing = MLXArray.zeros([b, h, capacity, dk], dtype: keys.dtype)
      valueRing = MLXArray.zeros([b, h, capacity, dv], dtype: values.dtype)
    }
  }

  private func appendIntoRing(keys newKeys: MLXArray, values newValues: MLXArray) {
    let added = newKeys.dim(2)
    guard added > 0 else { return }
    ensureRingAllocated(matching: newKeys, values: newValues)
    let oldCursor = writeCursor
    if added >= capacity {
      let tailStart = added - capacity
      let tailCursor = (oldCursor + tailStart) % capacity
      writeContiguousSliceIntoRing(
        keys: newKeys[.ellipsis, tailStart..., 0...],
        values: newValues[.ellipsis, tailStart..., 0...],
        startCursor: tailCursor
      )
      validCount = capacity
    } else {
      writeContiguousSliceIntoRing(keys: newKeys, values: newValues, startCursor: oldCursor)
      validCount = min(capacity, validCount + added)
    }
    writeCursor = (oldCursor + added) % capacity
    absoluteEnd += added
  }

  /// Appends Pass-2 local `(keys, values)` into the ring and returns the exact chronological view
  /// (`min(priorValid, capacity - 1)` prior entries + incoming chunk) and its exact absolute positions.
  func updateForPass2(keys newKeys: MLXArray, values newValues: MLXArray) -> (keys: MLXArray, values: MLXArray, positions: MLXArray) {
    precondition(activeUndoJournal == nil, "Commit or discard the active verify undo journal before calling updateForPass2")
    let added = newKeys.dim(2)
    let oldEnd = absoluteEnd
    if added == 0 {
      if let chrono = chronologicalKeysValuesAndPositions() { return chrono }
      return (newKeys, newValues, MLXArray([Int32]()))
    }
    let priorKeep = min(validCount, max(0, capacity - 1))
    let viewK: MLXArray
    let viewV: MLXArray
    if priorKeep > 0, let prior = trailingChronological(count: priorKeep) {
      viewK = concatenated([prior.keys, newKeys], axis: 2)
      viewV = concatenated([prior.values, newValues], axis: 2)
    } else {
      viewK = newKeys
      viewV = newValues
    }
    let positions = arange(oldEnd - priorKeep, oldEnd + added, dtype: .int32)
    appendIntoRing(keys: newKeys, values: newValues)
    return (viewK, viewV, positions)
  }

  func update(keys newKeys: MLXArray, values newValues: MLXArray) -> (MLXArray, MLXArray) {
    let result = updateForPass2(keys: newKeys, values: newValues)
    return (result.keys, result.values)
  }

  // MARK: Speculative verify undo journal

  /// Appends `M` speculative verify tokens into the ring while recording a bounded undo journal
  /// of every overwritten pre-verify live slot so `commitVerify` can roll back any partial
  /// acceptance `a in 0...d` with 100% bit exactness even across ring wraps.
  func updateForVerify(
    keys newKeys: MLXArray,
    values newValues: MLXArray
  ) throws -> (keys: MLXArray, values: MLXArray, positions: MLXArray) {
    guard activeUndoJournal == nil else {
      throw CoreFailure(
        code: "invalid_state",
        message: "Glm54HybridLocalWindowCache already has an uncommitted verify undo journal.")
    }
    guard newKeys.ndim == 4, newValues.ndim == 4,
      newKeys.dim(0) == newValues.dim(0),
      newKeys.dim(1) == newValues.dim(1),
      newKeys.dim(2) == newValues.dim(2),
      newKeys.dim(2) > 0
    else {
      throw CoreFailure(
        code: "invalid_input",
        message: "Glm54HybridLocalWindowCache verify update requires non-empty 4D (K, V) tensors with matching batch/head/seq shapes.")
    }
    if let keyRing, let valueRing {
      guard keyRing.dim(0) == newKeys.dim(0), keyRing.dim(1) == newKeys.dim(1),
        keyRing.dim(3) == newKeys.dim(3), valueRing.dim(3) == newValues.dim(3)
      else {
        throw CoreFailure(
          code: "invalid_input",
          message: "Glm54HybridLocalWindowCache verify tensor shape does not match existing ring geometry.")
      }
    }

    let m = newKeys.dim(2)
    let oldEnd = absoluteEnd
    let oldValid = validCount
    let oldCursor = writeCursor

    // Identify only the distinct pre-verify live slots that will be overwritten (`<= min(M, W)`).
    var overwrittenSlots: [Int] = []
    if oldValid > 0 {
      let stepsToInspect = min(m, capacity)
      let oldestSlot = (oldCursor - oldValid + capacity) % capacity
      overwrittenSlots.reserveCapacity(min(stepsToInspect, oldValid))
      for step in 0 ..< stepsToInspect {
        let slot = (oldCursor + step) % capacity
        let chronoIndex = (slot - oldestSlot + capacity) % capacity
        if chronoIndex < oldValid {
          overwrittenSlots.append(slot)
        }
      }
    }

    let savedKeys: MLXArray?
    let savedValues: MLXArray?
    if !overwrittenSlots.isEmpty, let keyRing, let valueRing {
      let slotArray = MLXArray(overwrittenSlots.map(Int32.init))
      savedKeys = ExactLeafSnapshot.independentContiguous(take(keyRing, slotArray, axis: 2))
      savedValues = ExactLeafSnapshot.independentContiguous(take(valueRing, slotArray, axis: 2))
    } else {
      savedKeys = nil
      savedValues = nil
    }

    let overflowKeys: MLXArray? = m > capacity ? ExactLeafSnapshot.independentContiguous(newKeys) : nil
    let overflowValues: MLXArray? = m > capacity ? ExactLeafSnapshot.independentContiguous(newValues) : nil

    // Compute chronological attention view before mutating the ring.
    let priorKeep = min(oldValid, max(0, capacity - 1))
    let viewK: MLXArray
    let viewV: MLXArray
    if priorKeep > 0, let prior = trailingChronological(count: priorKeep) {
      viewK = concatenated([prior.keys, newKeys], axis: 2)
      viewV = concatenated([prior.values, newValues], axis: 2)
    } else {
      viewK = newKeys
      viewV = newValues
    }
    let positions = arange(oldEnd - priorKeep, oldEnd + m, dtype: .int32)

    appendIntoRing(keys: newKeys, values: newValues)

    activeUndoJournal = VerifyUndoJournal(
      priorAbsoluteEnd: oldEnd,
      priorValidCount: oldValid,
      priorWriteCursor: oldCursor,
      verifyTokenCount: m,
      overwrittenSlots: overwrittenSlots,
      savedKeys: savedKeys,
      savedValues: savedValues,
      overflowVerifyKeys: overflowKeys,
      overflowVerifyValues: overflowValues
    )

    return (viewK, viewV, positions)
  }

  /// Commits `keptTokens` (`0 ... journal.verifyTokenCount`) from the active verify step and
  /// restores every rejected overwritten ring slot plus exact `(absoluteEnd, validCount, writeCursor)`.
  func commitVerify(keptTokens: Int) throws {
    guard let journal = activeUndoJournal else {
      throw CoreFailure(
        code: "invalid_state",
        message: "Glm54HybridLocalWindowCache has no active verify undo journal to commit.")
    }
    guard keptTokens >= 0, keptTokens <= journal.verifyTokenCount else {
      throw CoreFailure(
        code: "invalid_input",
        message: "keptTokens \(keptTokens) is outside 0...\(journal.verifyTokenCount).")
    }

    if journal.verifyTokenCount > capacity {
      // Restore full pre-verify ring state, then replay only the kept prefix.
      if journal.priorValidCount == 0 {
        keyRing = nil
        valueRing = nil
      } else if let savedK = journal.savedKeys, let savedV = journal.savedValues {
        for (idx, slot) in journal.overwrittenSlots.enumerated() {
          keyRing![.ellipsis, slot ..< (slot + 1), 0...] = savedK[.ellipsis, idx ..< (idx + 1), 0...]
          valueRing![.ellipsis, slot ..< (slot + 1), 0...] = savedV[.ellipsis, idx ..< (idx + 1), 0...]
        }
      }
      absoluteEnd = journal.priorAbsoluteEnd
      validCount = journal.priorValidCount
      writeCursor = journal.priorWriteCursor
      if keptTokens > 0, let allK = journal.overflowVerifyKeys, let allV = journal.overflowVerifyValues {
        appendIntoRing(
          keys: allK[.ellipsis, 0 ..< keptTokens, 0...],
          values: allV[.ellipsis, 0 ..< keptTokens, 0...]
        )
      }
    } else {
      // Bounded fast path (`M <= capacity`): kept slots are already in place; undo only rejected slots.
      if keptTokens < journal.verifyTokenCount {
        var savedLookup: [Int: Int] = [:]
        savedLookup.reserveCapacity(journal.overwrittenSlots.count)
        for (idx, slot) in journal.overwrittenSlots.enumerated() {
          savedLookup[slot] = idx
        }
        for step in keptTokens ..< journal.verifyTokenCount {
          let slot = (journal.priorWriteCursor + step) % capacity
          if let savedIdx = savedLookup[slot], let savedK = journal.savedKeys, let savedV = journal.savedValues {
            keyRing![.ellipsis, slot ..< (slot + 1), 0...] = savedK[.ellipsis, savedIdx ..< (savedIdx + 1), 0...]
            valueRing![.ellipsis, slot ..< (slot + 1), 0...] = savedV[.ellipsis, savedIdx ..< (savedIdx + 1), 0...]
          } else if let kRing = keyRing, let vRing = valueRing {
            keyRing![.ellipsis, slot ..< (slot + 1), 0...] = MLXArray.zeros(
              [kRing.dim(0), kRing.dim(1), 1, kRing.dim(3)], dtype: kRing.dtype)
            valueRing![.ellipsis, slot ..< (slot + 1), 0...] = MLXArray.zeros(
              [vRing.dim(0), vRing.dim(1), 1, vRing.dim(3)], dtype: vRing.dtype)
          }
        }
      }
      absoluteEnd = journal.priorAbsoluteEnd + keptTokens
      validCount = min(capacity, journal.priorValidCount + keptTokens)
      writeCursor = (journal.priorWriteCursor + keptTokens) % capacity
      if validCount == 0 && journal.priorValidCount == 0 {
        keyRing = nil
        valueRing = nil
      }
    }

    activeUndoJournal = nil
  }

  /// Convenience commit accepting `acceptedDrafts` (`a in 0...d`) with optional leading anchor token.
  func commitVerify(acceptedDrafts: Int, includesAnchor: Bool = false) throws {
    guard acceptedDrafts >= 0 else {
      throw CoreFailure(code: "invalid_input", message: "acceptedDrafts must be >= 0.")
    }
    try commitVerify(keptTokens: acceptedDrafts + (includesAnchor ? 1 : 0))
  }

  @discardableResult
  func trim(_ n: Int) -> Int {
    guard isTrimmable, n > 0 else { return 0 }
    let trimmed = min(n, validCount)
    guard trimmed > 0 else { return 0 }
    if let kRing = keyRing, let vRing = valueRing {
      for step in 1 ... trimmed {
        let slot = (writeCursor - step + capacity) % capacity
        keyRing![.ellipsis, slot ..< (slot + 1), 0...] = MLXArray.zeros(
          [kRing.dim(0), kRing.dim(1), 1, kRing.dim(3)], dtype: kRing.dtype)
        valueRing![.ellipsis, slot ..< (slot + 1), 0...] = MLXArray.zeros(
          [vRing.dim(0), vRing.dim(1), 1, vRing.dim(3)], dtype: vRing.dtype)
      }
    }
    absoluteEnd -= trimmed
    validCount -= trimmed
    writeCursor = (writeCursor - trimmed + capacity) % capacity
    if validCount == 0 {
      keyRing = nil
      valueRing = nil
    }
    return trimmed
  }

  // MARK: Exact Snapshot / Restore & NativePromptCheckpointLeaf Conformance

  var promptCheckpointKind: NativePromptLeafKind { .snapshot }

  func captureWindowSnapshot() -> Snapshot? {
    guard activeUndoJournal == nil else { return nil }
    guard validCount > 0 else {
      return Snapshot(
        capacity: capacity,
        absoluteEnd: absoluteEnd,
        validCount: 0,
        writeCursor: writeCursor,
        keys: nil,
        values: nil
      )
    }
    guard let chrono = chronologicalKeysValuesAndPositions() else { return nil }
    return Snapshot(
      capacity: capacity,
      absoluteEnd: absoluteEnd,
      validCount: validCount,
      writeCursor: writeCursor,
      keys: ExactLeafSnapshot.independentContiguous(chrono.keys),
      values: ExactLeafSnapshot.independentContiguous(chrono.values)
    )
  }

  func restoreWindowSnapshot(_ snapshot: Snapshot) -> Bool {
    guard activeUndoJournal == nil,
      snapshot.capacity == capacity,
      snapshot.absoluteEnd >= 0,
      snapshot.validCount >= 0,
      snapshot.validCount <= capacity,
      snapshot.validCount <= snapshot.absoluteEnd,
      snapshot.writeCursor >= 0,
      snapshot.writeCursor < capacity
    else { return false }

    if snapshot.validCount == 0 {
      guard snapshot.keys == nil, snapshot.values == nil else { return false }
      keyRing = nil
      valueRing = nil
      absoluteEnd = snapshot.absoluteEnd
      validCount = 0
      writeCursor = snapshot.writeCursor
      return true
    }

    guard let k = snapshot.keys, let v = snapshot.values,
      k.ndim == 4, v.ndim == 4,
      k.dim(0) == v.dim(0), k.dim(1) == v.dim(1),
      k.dim(2) == snapshot.validCount, v.dim(2) == snapshot.validCount
    else { return false }

    let detachedK = ExactLeafSnapshot.independentContiguous(k)
    let detachedV = ExactLeafSnapshot.independentContiguous(v)
    keyRing = MLXArray.zeros([detachedK.dim(0), detachedK.dim(1), capacity, detachedK.dim(3)], dtype: detachedK.dtype)
    valueRing = MLXArray.zeros([detachedV.dim(0), detachedV.dim(1), capacity, detachedV.dim(3)], dtype: detachedV.dtype)
    let oldestSlot = (snapshot.writeCursor - snapshot.validCount + capacity) % capacity
    writeContiguousSliceIntoRing(keys: detachedK, values: detachedV, startCursor: oldestSlot)
    absoluteEnd = snapshot.absoluteEnd
    validCount = snapshot.validCount
    writeCursor = snapshot.writeCursor
    return true
  }

  private static func snapshotIdentifier(
    capacity: Int, absoluteEnd: Int, validCount: Int, writeCursor: Int
  ) -> String {
    "\(snapshotIdentifierPrefix):\(capacity):\(absoluteEnd):\(validCount):\(writeCursor)"
  }

  private static func parseSnapshotIdentifier(
    _ identifier: String
  ) -> (capacity: Int, absoluteEnd: Int, validCount: Int, writeCursor: Int)? {
    let parts = identifier.split(separator: ":")
    guard parts.count == 5,
      parts[0] == Substring(snapshotIdentifierPrefix),
      let cap = Int(parts[1]),
      let end = Int(parts[2]),
      let valid = Int(parts[3]),
      let cursor = Int(parts[4])
    else { return nil }
    return (cap, end, valid, cursor)
  }

  func capturePromptSnapshot(at position: Int) -> ExactLeafSnapshot? {
    guard position >= 0, offset == position, let snap = captureWindowSnapshot() else { return nil }
    let rows: [MLXArray] = (snap.keys != nil && snap.values != nil) ? [snap.keys!, snap.values!] : []
    return .naiveWindowed(
      rows: rows,
      identifier: Self.snapshotIdentifier(
        capacity: snap.capacity,
        absoluteEnd: snap.absoluteEnd,
        validCount: snap.validCount,
        writeCursor: snap.writeCursor
      ),
      offset: position
    )
  }

  func prepareRestore(_ snapshot: ExactLeafSnapshot?, at position: Int) -> PreparedLeafRestore? {
    guard activeUndoJournal == nil,
      let snapshot,
      case .naiveWindowed(let rows, let id, let off) = snapshot,
      off == position,
      let meta = Self.parseSnapshotIdentifier(id),
      meta.capacity == capacity,
      meta.absoluteEnd == position,
      meta.absoluteEnd >= 0,
      meta.validCount >= 0,
      meta.validCount <= capacity,
      meta.validCount <= meta.absoluteEnd,
      meta.writeCursor >= 0,
      meta.writeCursor < capacity
    else { return nil }

    if meta.validCount == 0 {
      guard rows.isEmpty else { return nil }
      return PreparedLeafRestore(
        targetPosition: position,
        leaf: self,
        kind: .snapshot,
        apply: { [weak self] in
          guard let self, self.activeUndoJournal == nil else { return false }
          self.keyRing = nil
          self.valueRing = nil
          self.absoluteEnd = meta.absoluteEnd
          self.validCount = 0
          self.writeCursor = meta.writeCursor
          return true
        }
      )
    }

    guard rows.count == 2 else { return nil }
    let k = rows[0]
    let v = rows[1]
    guard k.ndim == 4, v.ndim == 4,
      k.dim(0) == v.dim(0), k.dim(1) == v.dim(1),
      k.dim(2) == meta.validCount, v.dim(2) == meta.validCount
    else { return nil }

    // Phase 1: detach and validate buffers without mutating live ring state.
    let detachedK = ExactLeafSnapshot.independentContiguous(k)
    let detachedV = ExactLeafSnapshot.independentContiguous(v)
    return PreparedLeafRestore(
      targetPosition: position,
      leaf: self,
      kind: .snapshot,
      apply: { [weak self] in
        guard let self, self.activeUndoJournal == nil else { return false }
        self.keyRing = MLXArray.zeros(
          [detachedK.dim(0), detachedK.dim(1), self.capacity, detachedK.dim(3)], dtype: detachedK.dtype)
        self.valueRing = MLXArray.zeros(
          [detachedV.dim(0), detachedV.dim(1), self.capacity, detachedV.dim(3)], dtype: detachedV.dtype)
        let oldestSlot = (meta.writeCursor - meta.validCount + self.capacity) % self.capacity
        self.writeContiguousSliceIntoRing(keys: detachedK, values: detachedV, startCursor: oldestSlot)
        self.absoluteEnd = meta.absoluteEnd
        self.validCount = meta.validCount
        self.writeCursor = meta.writeCursor
        return true
      },
      arraysForEval: { [weak self] in
        guard let self else { return [] }
        return [self.keyRing, self.valueRing].compactMap { $0 }
      }
    )
  }

  func restorePromptSnapshot(_ snapshot: ExactLeafSnapshot, at position: Int) -> Bool {
    guard let prepared = prepareRestore(snapshot, at: position) else { return false }
    return commitRestore(prepared)
  }

  // MARK: Serialization & Copy

  var state: [MLXArray] {
    get {
      guard let chrono = chronologicalKeysValuesAndPositions() else { return [] }
      return [chrono.keys, chrono.values]
    }
    set {
      precondition(activeUndoJournal == nil, "Cannot overwrite Glm54HybridLocalWindowCache state during an active verify")
      if newValue.isEmpty {
        keyRing = nil
        valueRing = nil
        validCount = 0
        writeCursor = 0
        absoluteEnd = 0
        return
      }
      precondition(newValue.count == 2, "Glm54HybridLocalWindowCache state must contain [keys, values]")
      let k = newValue[0], v = newValue[1]
      let len = min(k.dim(2), capacity)
      let start = k.dim(2) - len
      let sliceK = start > 0 ? k[.ellipsis, start..., 0...] : k
      let sliceV = start > 0 ? v[.ellipsis, start..., 0...] : v
      let ok = restoreWindowSnapshot(Snapshot(
        capacity: capacity,
        absoluteEnd: len,
        validCount: len,
        writeCursor: len % capacity,
        keys: sliceK,
        values: sliceV
      ))
      precondition(ok, "Invalid state tensors assigned to Glm54HybridLocalWindowCache")
    }
  }

  var metaState: [String] {
    get {
      [
        Self.snapshotIdentifierPrefix,
        String(capacity),
        String(absoluteEnd),
        String(validCount),
        String(writeCursor),
      ]
    }
    set {
      guard newValue.count == 5,
        newValue[0] == Self.snapshotIdentifierPrefix,
        let cap = Int(newValue[1]), cap == capacity,
        let end = Int(newValue[2]), end >= 0,
        let valid = Int(newValue[3]), (0 ... capacity).contains(valid), valid <= end,
        let cursor = Int(newValue[4]), (0 ..< capacity).contains(cursor)
      else { return }
      if let chrono = chronologicalKeysValuesAndPositions(), chrono.keys.dim(2) == valid {
        _ = restoreWindowSnapshot(Snapshot(
          capacity: capacity,
          absoluteEnd: end,
          validCount: valid,
          writeCursor: cursor,
          keys: chrono.keys,
          values: chrono.values
        ))
      } else if valid == 0 {
        keyRing = nil
        valueRing = nil
        absoluteEnd = end
        validCount = 0
        writeCursor = cursor
      }
    }
  }

  func copy() -> any KVCache {
    let cloned = Glm54HybridLocalWindowCache(capacity: capacity)
    if let snap = captureWindowSnapshot() {
      _ = cloned.restoreWindowSnapshot(snap)
    }
    return cloned
  }

  var debugDescription: String {
    "Glm54HybridLocalWindowCache(capacity=\(capacity), absoluteEnd=\(absoluteEnd), validCount=\(validCount), writeCursor=\(writeCursor), verifyActive=\(activeUndoJournal != nil))"
  }
}

// MARK: - 5. Joint Two-Bank Single-Softmax Sparse Attention

/// Single numerically stable softmax over BOTH Pass-1 sparse-gathered global KV rows and Pass-2
/// local window KV rows.
///
/// Key mathematical invariants:
/// - Computes ONE combined float32 log-sum-exp softmax denominator across `[globalBank, localBank]`,
///   never two separate softmaxes.
/// - Explicitly preserves BOTH `(K_global[t], V_global[t])` and `(K_local[t], V_local[t])` when
///   an absolute token position `t` appears in both banks (distinct Pass-1 vs Pass-2 representations).
/// - Masks causality for query `j` against its exact absolute position `queryStartPosition + j`,
///   never against the already-advanced global history length `globalKeys.dim(2)`.
func glm54JointTwoBankSparseAttention(
  queries: MLXArray,
  globalKeys: MLXArray,
  globalValues: MLXArray,
  globalIndices: MLXArray?,
  localKeys: MLXArray,
  localValues: MLXArray,
  localPositions: MLXArray,
  queryStartPosition: Int,
  scale: Float,
  localWindowSize: Int? = nil,
  queryTileSize: Int? = nil
) throws -> MLXArray {
  guard queries.ndim == 4, globalKeys.ndim == 4, globalValues.ndim == 4,
    localKeys.ndim == 4, localValues.ndim == 4
  else {
    throw CoreFailure(
      code: "invalid_input",
      message: "glm54JointTwoBankSparseAttention requires 4D [B, H, L, D] query/key/value tensors.")
  }
  let b = queries.dim(0), h = queries.dim(1), qLen = queries.dim(2), dk = queries.dim(3)
  let hKV = globalKeys.dim(1), tGlobal = globalKeys.dim(2), dv = globalValues.dim(3)
  let lLocal = localKeys.dim(2)

  guard b > 0, h > 0, qLen > 0, dk > 0, dv > 0, hKV > 0, h % hKV == 0 else {
    throw CoreFailure(
      code: "invalid_input",
      message: "glm54JointTwoBankSparseAttention head/dimension geometry is invalid.")
  }
  guard globalKeys.dim(0) == b, globalKeys.dim(3) == dk,
    globalValues.dim(0) == b, globalValues.dim(1) == hKV, globalValues.dim(2) == tGlobal,
    localKeys.dim(0) == b, localKeys.dim(1) == hKV, localKeys.dim(3) == dk,
    localValues.dim(0) == b, localValues.dim(1) == hKV, localValues.dim(2) == lLocal,
    localValues.dim(3) == dv
  else {
    throw CoreFailure(
      code: "invalid_input",
      message: "glm54JointTwoBankSparseAttention bank tensor shapes are inconsistent.")
  }
  guard queryStartPosition >= 0 else {
    throw CoreFailure(code: "invalid_input", message: "queryStartPosition must be >= 0.")
  }
  if let localWindowSize, localWindowSize < 1 {
    throw CoreFailure(code: "invalid_input", message: "localWindowSize must be >= 1.")
  }

  let normalizedLocalPos: MLXArray
  if lLocal == 0 {
    normalizedLocalPos = MLXArray.zeros([b, 1, 0], dtype: .int32)
  } else if localPositions.ndim == 1, localPositions.dim(0) == lLocal {
    normalizedLocalPos = localPositions.asType(.int32).reshaped(1, 1, lLocal)
  } else if localPositions.ndim == 2, localPositions.dim(0) == b, localPositions.dim(1) == lLocal {
    normalizedLocalPos = localPositions.asType(.int32).reshaped(b, 1, lLocal)
  } else {
    throw CoreFailure(
      code: "invalid_input",
      message: "localPositions shape \(localPositions.shape) must be [\(lLocal)] or [\(b), \(lLocal)].")
  }

  let indices3D: MLXArray?
  if let globalIndices {
    let normalized: MLXArray
    if globalIndices.ndim == 4, globalIndices.dim(1) == 1 {
      normalized = globalIndices.squeezed(axis: 1)
    } else if globalIndices.ndim == 3 {
      normalized = globalIndices
    } else {
      throw CoreFailure(
        code: "invalid_input",
        message: "globalIndices shape \(globalIndices.shape) must be [B, 1, Q, K] or [B, Q, K].")
    }
    guard normalized.dim(0) == b, normalized.dim(1) == qLen else {
      throw CoreFailure(
        code: "invalid_input",
        message: "globalIndices batch/query dims \(normalized.shape) do not match queries [\(b), \(qLen)].")
    }
    indices3D = normalized.asType(.int32)
  } else {
    indices3D = nil
  }

  let g = h / hKV
  let kGlobalWidth = indices3D?.dim(-1) ?? tGlobal
  let defaultTile: Int = {
    let perRow = max(1, b * (hKV * max(1, kGlobalWidth) * (dk + dv) + h * (kGlobalWidth + lLocal)))
    return max(1, min(qLen, NativeGlmDSAAttention.gatherElementBudget / perRow))
  }()
  let tile = max(1, min(qLen, queryTileSize ?? defaultTile))

  let globalK32 = globalKeys.asType(.float32)
  let globalV32 = globalValues.asType(.float32)
  let localK32 = localKeys.asType(.float32)
  let localV32 = localValues.asType(.float32)

  // Prepare flat batch-indexed global buffers only when gathering sparse rows.
  let flatGlobalK: MLXArray?
  let flatGlobalV: MLXArray?
  let batchOffsetsGlobal: MLXArray?
  if indices3D != nil, kGlobalWidth > 0, tGlobal > 0 {
    flatGlobalK = globalK32.transposed(0, 2, 1, 3).reshaped(b * tGlobal, hKV, dk)
    flatGlobalV = globalV32.transposed(0, 2, 1, 3).reshaped(b * tGlobal, hKV, dv)
    batchOffsetsGlobal = (arange(b, dtype: .int32) * MLXArray(Int32(tGlobal))).reshaped(b, 1)
  } else {
    flatGlobalK = nil
    flatGlobalV = nil
    batchOffsetsGlobal = nil
  }

  let negInf = MLXArray(-Float.infinity)
  let zeroF32 = MLXArray(Float(0))
  let oneF32 = MLXArray(Float(1))

  var outputs: [MLXArray] = []
  var start = 0
  while start < qLen {
    let stop = min(start + tile, qLen)
    let rows = stop - start
    let qTile = queries[0..., 0..., start..<stop, 0...].asType(.float32) // [B, H, rows, Dk]
    let qGrouped = qTile
      .reshaped(b, hKV, g, rows, dk)
      .transposed(0, 3, 1, 2, 4)
      .reshaped(b * rows, hKV, g, dk)
    let qPos = (arange(rows, dtype: .int32) + MLXArray(Int32(queryStartPosition + start))).reshaped(1, rows, 1)

    // Bank 1: Pass-1 global scores & mask
    var scoresG: MLXArray?
    var allowedG: MLXArray?
    var gatheredGlobalV: MLXArray?
    if kGlobalWidth > 0 {
      if let idx3D = indices3D {
        let idx = idx3D[0..., start..<stop, 0...] // [B, rows, K]
        if tGlobal > 0, let flatGlobalK, let flatGlobalV, let batchOffsetsGlobal {
          let validG = (idx .>= MLXArray(Int32(0))) .&& (idx .< MLXArray(Int32(tGlobal)))
          let safeG = MLX.where(validG, idx, MLXArray(Int32(0)))
          let flatIdx = (safeG.reshaped(b, rows * kGlobalWidth) + batchOffsetsGlobal).reshaped(-1)
          let kG = take(flatGlobalK, flatIdx, axis: 0)
            .reshaped(b * rows, kGlobalWidth, hKV, dk)
            .transposed(0, 2, 1, 3)
          let vG = take(flatGlobalV, flatIdx, axis: 0)
            .reshaped(b * rows, kGlobalWidth, hKV, dv)
            .transposed(0, 2, 1, 3)
          scoresG = matmul(qGrouped, kG.swappedAxes(-1, -2)) * scale
          allowedG = (validG .&& (idx .<= qPos)).reshaped(b * rows, 1, 1, kGlobalWidth)
          gatheredGlobalV = vG
        } else {
          scoresG = MLXArray.zeros([b * rows, hKV, g, kGlobalWidth], dtype: .float32)
          allowedG = MLXArray.zeros([b * rows, 1, 1, kGlobalWidth], dtype: .bool)
          gatheredGlobalV = MLXArray.zeros([b * rows, hKV, kGlobalWidth, dv], dtype: .float32)
        }
      } else {
        // Dense causal prefix over Pass-1 global bank (short sequence `T_global <= topK`).
        let qDense = qTile.reshaped(b, hKV, g * rows, dk)
        scoresG = (matmul(qDense, globalK32.swappedAxes(-1, -2)) * scale)
          .reshaped(b, hKV, g, rows, tGlobal)
          .transposed(0, 3, 1, 2, 4)
          .reshaped(b * rows, hKV, g, tGlobal)
        let keyPosG = arange(tGlobal, dtype: .int32).reshaped(1, 1, tGlobal)
        let maskG = (keyPosG .<= qPos)
        let broadcastG = b == 1 ? maskG : repeated(maskG, count: b, axis: 0)
        allowedG = broadcastG.reshaped(b * rows, 1, 1, tGlobal)
      }
    }

    // Bank 2: Pass-2 local window scores & mask
    var scoresL: MLXArray?
    var allowedL: MLXArray?
    if lLocal > 0 {
      let qForLocal = qTile.reshaped(b, hKV, g * rows, dk)
      scoresL = (matmul(qForLocal, localK32.swappedAxes(-1, -2)) * scale)
        .reshaped(b, hKV, g, rows, lLocal)
        .transposed(0, 3, 1, 2, 4)
        .reshaped(b * rows, hKV, g, lLocal)
      var maskL = (normalizedLocalPos .>= MLXArray(Int32(0))) .&& (normalizedLocalPos .<= qPos)
      if let w = localWindowSize {
        maskL = maskL .&& (normalizedLocalPos .> (qPos - MLXArray(Int32(w))))
      }
      let broadcastL = (maskL.dim(0) == b) ? maskL : repeated(maskL, count: b, axis: 0)
      allowedL = broadcastL.reshaped(b * rows, 1, 1, lLocal)
    }

    // Single combined float32 log-sum-exp softmax across `[globalBank, localBank]`.
    let scoreParts = [scoresG, scoresL].compactMap { $0 }
    let allowedParts = [allowedG, allowedL].compactMap { $0 }
    guard !scoreParts.isEmpty else {
      outputs.append(MLXArray.zeros([b, h, rows, dv], dtype: queries.dtype))
      start = stop
      continue
    }

    let jointScores = scoreParts.count == 1 ? scoreParts[0] : concatenated(scoreParts, axis: -1)
    let jointAllowed = allowedParts.count == 1 ? allowedParts[0] : concatenated(allowedParts, axis: -1)
    let hasAny = jointAllowed.any(axis: -1, keepDims: true)
    let maskedJoint = MLX.where(jointAllowed, jointScores, negInf)
    let rowMax = maskedJoint.max(axis: -1, keepDims: true)
    let safeMax = MLX.where(hasAny, rowMax, zeroF32)
    let expWeights = MLX.where(jointAllowed, exp(maskedJoint - safeMax), zeroF32)
    let denom = expWeights.sum(axis: -1, keepDims: true)
    let safeDenom = MLX.where(denom .> zeroF32, denom, oneF32)
    let jointProbs = expWeights / safeDenom

    var acc = MLXArray.zeros([b * rows, hKV, g, dv], dtype: .float32)
    if kGlobalWidth > 0 {
      let probsG = jointProbs[.ellipsis, ..<kGlobalWidth]
      if let vG = gatheredGlobalV {
        acc = acc + matmul(probsG, vG)
      } else {
        let probsGDense = probsG
          .reshaped(b, rows, hKV, g, tGlobal)
          .transposed(0, 2, 3, 1, 4)
          .reshaped(b, hKV, g * rows, tGlobal)
        let outG = matmul(probsGDense, globalV32)
          .reshaped(b, hKV, g, rows, dv)
          .transposed(0, 3, 1, 2, 4)
          .reshaped(b * rows, hKV, g, dv)
        acc = acc + outG
      }
    }
    if lLocal > 0 {
      let probsL = jointProbs[.ellipsis, kGlobalWidth...]
      let probsLDense = probsL
        .reshaped(b, rows, hKV, g, lLocal)
        .transposed(0, 2, 3, 1, 4)
        .reshaped(b, hKV, g * rows, lLocal)
      let outL = matmul(probsLDense, localV32)
        .reshaped(b, hKV, g, rows, dv)
        .transposed(0, 3, 1, 2, 4)
        .reshaped(b * rows, hKV, g, dv)
      acc = acc + outL
    }

    let tileOut = acc
      .reshaped(b, rows, h, dv)
      .transposed(0, 2, 1, 3)
      .asType(queries.dtype)
    outputs.append(tileOut)
    start = stop
  }

  return outputs.count == 1 ? outputs[0] : concatenated(outputs, axis: 2)
}

// MARK: - 6. Exact Hybrid KV & Interior Checkpoint Memory Pricing

/// Exact KV memory pricing for GLM-5.4 looped Hybrid-KV caches:
/// - Live KV memory at context length `T`: `M_live(T) = sum_i [ T * g_i + min(T, W_i) * l_i ]`.
/// - Interior prompt checkpoint cost at position `p`: `M_checkpoint(p) = sum_i [ min(p, W_i) * l_i ]`
///   (zero global copy cost because Pass-1 global leaves are `.appendOnly`).
struct Glm54LoopKVMemoryModel: Sendable, Equatable {
  struct LayerPricing: Sendable, Equatable {
    let physicalLayer: Int
    /// Pass-1 global append-only KV bytes per token (`g_i`).
    let globalBytesPerToken: UInt64
    /// Pass-2 local window KV bytes per token (`l_i`); zero outside the loop range.
    let localBytesPerToken: UInt64
    /// Pass-2 local window capacity in tokens (`W_i`); zero outside the loop range.
    let localWindowSize: Int
  }

  let topology: Glm54LoopTopology
  let layers: [LayerPricing]

  init(topology: Glm54LoopTopology, layers: [LayerPricing]) throws {
    guard layers.count == topology.physicalLayers else {
      throw CoreFailure(
        code: "invalid_model",
        message: "Glm54LoopKVMemoryModel expects \(topology.physicalLayers) layer pricing entries, got \(layers.count).")
    }
    self.topology = topology
    self.layers = layers
  }

  /// Exact live KV bytes at context length `T`: `sum_i [ T * g_i + min(T, W_i) * l_i ]`.
  func liveBytes(contextLength T: Int) -> UInt64 {
    liveGlobalBytes(contextLength: T) + liveLocalWindowBytes(contextLength: T)
  }

  /// Pass-1 global append-only bytes at context length `T`: `sum_i (T * g_i)`.
  func liveGlobalBytes(contextLength T: Int) -> UInt64 {
    guard T > 0 else { return 0 }
    let tokens = UInt64(T)
    return layers.reduce(0) { $0 + tokens * $1.globalBytesPerToken }
  }

  /// Pass-2 local window bytes at context length `T`: `sum_i (min(T, W_i) * l_i)`.
  func liveLocalWindowBytes(contextLength T: Int) -> UInt64 {
    guard T > 0 else { return 0 }
    return layers.reduce(0) { sum, layer in
      let localTokens = UInt64(min(T, max(0, layer.localWindowSize)))
      return sum + localTokens * layer.localBytesPerToken
    }
  }

  /// Exact incremental interior prompt checkpoint bytes at prompt position `p`:
  /// `sum_i [ min(p, W_i) * l_i ]` (zero global copy cost).
  func interiorCheckpointBytes(at position: Int) -> UInt64 {
    guard position > 0 else { return 0 }
    return layers.reduce(0) { sum, layer in
      let localTokens = UInt64(min(position, max(0, layer.localWindowSize)))
      return sum + localTokens * layer.localBytesPerToken
    }
  }

  /// Total incremental bytes across a ladder of interior checkpoint positions.
  func totalInteriorCheckpointBytes(at positions: [Int]) -> UInt64 {
    positions.reduce(0) { $0 + interiorCheckpointBytes(at: $1) }
  }

  /// Builds an MLA + DSA pricing model directly from `Glm54LoopTopology`.
  ///
  /// Full-indexer Pass-1 layers bill `(kvLoraRank + qkRopeHeadDim + indexHeadDim) * elementBytes`;
  /// shared-indexer Pass-1 layers bill `(kvLoraRank + qkRopeHeadDim) * elementBytes`.
  /// Pass-2 loop layers bypass the indexer (zero index lane) and default to
  /// `(kvLoraRank + qkRopeHeadDim) * elementBytes` per local pass unless overridden.
  static func mlaDSA(
    topology: Glm54LoopTopology = .glm54Default,
    kvLoraRank: Int,
    qkRopeHeadDim: Int,
    indexHeadDim: Int,
    elementBytes: Int = 2,
    localBytesPerTokenOverride: UInt64? = nil
  ) throws -> Glm54LoopKVMemoryModel {
    guard kvLoraRank > 0, qkRopeHeadDim > 0, indexHeadDim >= 0, elementBytes > 0 else {
      throw CoreFailure(
        code: "invalid_model",
        message: "GLM-5.4 MLA/DSA memory model dimensions must be positive.")
    }
    let sharedGlobal = UInt64(kvLoraRank + qkRopeHeadDim) * UInt64(elementBytes)
    let fullGlobal = UInt64(kvLoraRank + qkRopeHeadDim + indexHeadDim) * UInt64(elementBytes)
    let perPassLocal = localBytesPerTokenOverride ?? sharedGlobal
    let extraPasses = UInt64(max(0, topology.loopPasses - 1))

    let pricing: [LayerPricing] = (0 ..< topology.physicalLayers).map { layer in
      let isFull = topology.pass1Visit(forPhysicalLayer: layer)?.indexerMode == .full
      let inLoop = topology.loopRange.contains(layer) && extraPasses > 0
      return LayerPricing(
        physicalLayer: layer,
        globalBytesPerToken: isFull ? fullGlobal : sharedGlobal,
        localBytesPerToken: inLoop ? (perPassLocal * extraPasses) : 0,
        localWindowSize: inLoop ? topology.localWindowSize : 0
      )
    }
    return try Glm54LoopKVMemoryModel(topology: topology, layers: pricing)
  }
}
