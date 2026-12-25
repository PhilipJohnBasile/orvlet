// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLMCommon

// MARK: - Unified Looped Execution Schedule

/// Mutable cache storage class owned by one logical cache slot in a `LoopedExecutionSchedule`
/// (`specs/native-sampling-cache-qualification.md`, "Wave 4B-1 Schedule, Transactional Restore &
/// Hardening Invariants").
enum CacheOwnerKind: Hashable, Sendable {
  /// Unbounded full-history attention KV rewound in O(1) via exact trim (`0` interior checkpoint bytes).
  case appendOnly
  /// Bounded sliding-window attention KV (optional speculative rollback slack beyond `windowSize`).
  case boundedWindow(windowSize: Int, rollbackSlack: Int)
  /// Fixed-size recurrent or short-convolution state carried across token steps.
  case recurrentState(slots: Int, kernelSize: Int)

  static func boundedWindow(windowSize: Int) -> CacheOwnerKind {
    .boundedWindow(windowSize: windowSize, rollbackSlack: 0)
  }

  static func recurrentState(slots: Int) -> CacheOwnerKind {
    .recurrentState(slots: slots, kernelSize: 0)
  }

  var isAppendOnly: Bool {
    if case .appendOnly = self { return true }
    return false
  }

  var isBoundedWindow: Bool {
    if case .boundedWindow = self { return true }
    return false
  }

  var isRecurrentState: Bool {
    if case .recurrentState = self { return true }
    return false
  }

  var promptCheckpointKind: NativePromptLeafKind {
    isAppendOnly ? .appendOnly : .snapshot
  }

  fileprivate var canonicalToken: String {
    switch self {
    case .appendOnly:
      return "appendOnly"
    case .boundedWindow(let windowSize, let rollbackSlack):
      return "bounded(\(windowSize),\(rollbackSlack))"
    case .recurrentState(let slots, let kernelSize):
      return "recurrent(\(slots),\(kernelSize))"
    }
  }
}

/// Immutable descriptor of one active mutable cache owner allocated for a resolved execution schedule.
struct CacheOwnerDescriptor: Hashable, Sendable {
  let ownerIndex: Int
  let physicalLayer: Int
  let passIndex: Int
  let kind: CacheOwnerKind
  let label: String

  init(
    ownerIndex: Int,
    physicalLayer: Int,
    passIndex: Int,
    kind: CacheOwnerKind,
    label: String = ""
  ) {
    self.ownerIndex = ownerIndex
    self.physicalLayer = physicalLayer
    self.passIndex = passIndex
    self.kind = kind
    self.label = label
  }
}

/// Explicit read-only cross-pass cache borrow referencing an existing mutable owner in `owners`
/// without allocating or checkpointing a duplicate mutable owner.
struct CacheReadBinding: Hashable, Sendable {
  let sourceOwnerIndex: Int
  let sourcePassIndex: Int
  let role: String

  init(sourceOwnerIndex: Int, sourcePassIndex: Int, role: String = "cross_pass_kv") {
    self.sourceOwnerIndex = sourceOwnerIndex
    self.sourcePassIndex = sourcePassIndex
    self.role = role
  }
}

struct AdaptiveTransitionMetadata: Hashable, Sendable {
  let transitionId: String
  let parentState: String
  let depth: Int
  let commitBoundary: Int
}

/// One logical layer visit in execution order, distinguishing mutable cache writes from read-only
/// cross-pass borrows.
struct LogicalVisit: Hashable, Sendable {
  enum Phase: String, Hashable, Sendable {
    case prelude
    case recurrentCore
    case coda
  }

  let visitIndex: Int
  let physicalLayer: Int
  let passIndex: Int
  let phase: Phase
  /// Indices into `LoopedExecutionSchedule.owners` mutated during this visit (empty for pure MLP layers).
  let writeOwnerIndices: [Int]
  /// Explicit read-only cross-pass cache borrows consulted during this visit.
  let readBindings: [CacheReadBinding]
  let adaptiveTransition: AdaptiveTransitionMetadata?

  init(
    visitIndex: Int,
    physicalLayer: Int,
    passIndex: Int,
    phase: Phase,
    writeOwnerIndices: [Int],
    readBindings: [CacheReadBinding] = [],
    adaptiveTransition: AdaptiveTransitionMetadata? = nil
  ) {
    self.visitIndex = visitIndex
    self.physicalLayer = physicalLayer
    self.passIndex = passIndex
    self.phase = phase
    self.writeOwnerIndices = writeOwnerIndices
    self.adaptiveTransition = adaptiveTransition
    self.readBindings = readBindings
  }
}

/// Deterministic identity fingerprint of a resolved `LoopedExecutionSchedule`, suitable for binding
/// into prompt-reuse keys and validating warm/cold cache compatibility.
struct ScheduleFingerprint: Hashable, Sendable, CustomStringConvertible {
  let modelFamily: String
  let activePasses: Int
  let maxPasses: Int
  let ownerCount: Int
  let visitCount: Int
  let topologyDigest: String

  var keyComponent: String {
    "\(modelFamily):p\(activePasses)/\(maxPasses):o\(ownerCount):v\(visitCount):\(topologyDigest)"
  }

  var description: String { keyComponent }
}

/// Immutable, validated execution schedule resolving a looped (or non-looped) model's active pass
/// depth into concrete logical visits, active mutable cache owners, explicit read-only cross-pass
/// borrows, and a deterministic `ScheduleFingerprint`.
struct LoopedExecutionSchedule: Hashable, Sendable {
  let modelFamily: String
  let activePasses: Int
  let maxPasses: Int
  let visits: [LogicalVisit]
  let owners: [CacheOwnerDescriptor]
  let loopCD: NativeLoopCDConfig?
  let fingerprint: ScheduleFingerprint

  var activeOwnerCount: Int { owners.count }
  var appendOnlyOwners: [CacheOwnerDescriptor] { owners.filter { $0.kind.isAppendOnly } }
  var boundedWindowOwners: [CacheOwnerDescriptor] { owners.filter { $0.kind.isBoundedWindow } }
  var recurrentStateOwners: [CacheOwnerDescriptor] { owners.filter { $0.kind.isRecurrentState } }
  var readBindings: [CacheReadBinding] { visits.flatMap(\.readBindings) }

  init(
    modelFamily: String,
    activePasses: Int,
    maxPasses: Int,
    visits: [LogicalVisit],
    owners: [CacheOwnerDescriptor],
    loopCD: NativeLoopCDConfig? = nil
  ) throws {
    guard !modelFamily.isEmpty, activePasses >= 1, maxPasses >= activePasses else {
      throw CoreFailure(
        code: "invalid_input",
        message: "LoopedExecutionSchedule requires non-empty modelFamily and 1 <= activePasses <= maxPasses.")
    }
    for (idx, owner) in owners.enumerated() {
      guard owner.ownerIndex == idx, owner.physicalLayer >= 0, owner.passIndex >= 0 else {
        throw CoreFailure(
          code: "invalid_input",
          message: "LoopedExecutionSchedule owners must carry contiguous indices 0..<\(owners.count).")
      }
    }
    let ownerRange = 0 ..< owners.count
    for (idx, visit) in visits.enumerated() {
      guard visit.visitIndex == idx, visit.physicalLayer >= 0, visit.passIndex >= 0 else {
        throw CoreFailure(
          code: "invalid_input",
          message: "LoopedExecutionSchedule visits must carry contiguous indices 0..<\(visits.count).")
      }
      let writeSet = Set(visit.writeOwnerIndices)
      guard writeSet.count == visit.writeOwnerIndices.count,
        visit.writeOwnerIndices.allSatisfy({ ownerRange.contains($0) })
      else {
        throw CoreFailure(
          code: "invalid_input",
          message: "LoopedExecutionSchedule visit \(idx) references an invalid or duplicate write owner.")
      }
      for binding in visit.readBindings {
        guard ownerRange.contains(binding.sourceOwnerIndex),
          !writeSet.contains(binding.sourceOwnerIndex)
        else {
          throw CoreFailure(
            code: "invalid_input",
            message: "LoopedExecutionSchedule visit \(idx) carries an invalid or self-aliasing read binding.")
        }
      }
    }

    if loopCD?.loopcd == true, activePasses < 2 {
      throw CoreFailure(code: "invalid_input", message: "LoopCD requires two active passes.")
    }
    self.loopCD = loopCD
    self.modelFamily = modelFamily
    self.activePasses = activePasses
    self.maxPasses = maxPasses
    self.visits = visits
    self.owners = owners
    self.fingerprint = Self.computeFingerprint(
      modelFamily: modelFamily,
      activePasses: activePasses,
      maxPasses: maxPasses,
      visits: visits,
      owners: owners, loopCD: loopCD)
    try validateProducerBeforeConsumer()
  }

  func validateProducerBeforeConsumer() throws {
    var producerPass: [Int: Int] = [:]
    for visit in visits {
      if let transition = visit.adaptiveTransition {
        guard !transition.transitionId.isEmpty, !transition.parentState.isEmpty,
          transition.depth >= 0, transition.commitBoundary >= 0 else {
          throw CoreFailure(code: "invalid_input", message: "Invalid adaptive transition metadata.")
        }
      }
      for binding in visit.readBindings {
        guard producerPass[binding.sourceOwnerIndex] == binding.sourcePassIndex,
          owners[binding.sourceOwnerIndex].passIndex == binding.sourcePassIndex else {
          throw CoreFailure(code: "invalid_input", message: "Cache borrow requires a preceding writer in the declared pass.")
        }
      }
      for owner in visit.writeOwnerIndices { producerPass[owner] = visit.passIndex }
    }
  }

  func validateCacheCount(_ count: Int) -> Bool {
    count == owners.count
  }

  func validateCache(_ cache: [KVCache]) throws {
    guard cache.count == owners.count else {
      throw CoreFailure(
        code: "provider_failure",
        message: "\(modelFamily) cache count \(cache.count) does not match resolved \(activePasses)-pass schedule (\(owners.count) active owners).")
    }
  }

  private static func computeFingerprint(
    modelFamily: String,
    activePasses: Int,
    maxPasses: Int,
    visits: [LogicalVisit],
    owners: [CacheOwnerDescriptor],
    loopCD: NativeLoopCDConfig?
  ) -> ScheduleFingerprint {
    var hasher = SHA256()
    func feed(_ text: String) {
      hasher.update(data: Data(text.utf8))
      hasher.update(data: Data([0]))
    }
    feed("v1")
    feed(modelFamily)
    if let loopCD, loopCD.loopcd {
      feed("loopcd-v1:\(loopCD.maxStrength.bitPattern)")
    }
    feed("passes=\(activePasses)/\(maxPasses)")
    feed("owners=\(owners.count)")
    for owner in owners {
      feed("O:\(owner.ownerIndex):\(owner.physicalLayer):\(owner.passIndex):\(owner.kind.canonicalToken):\(owner.label)")
    }
    feed("visits=\(visits.count)")
    for visit in visits {
      if let t = visit.adaptiveTransition {
        feed("transition:\(t.transitionId.utf8.count):\(t.transitionId):\(t.parentState.utf8.count):\(t.parentState):\(t.depth):\(t.commitBoundary)")
      }
      let writes = visit.writeOwnerIndices.map(String.init).joined(separator: ",")
      let reads = visit.readBindings
        .map { "\($0.sourceOwnerIndex)@\($0.sourcePassIndex):\($0.role)" }
        .joined(separator: ",")
      feed("V:\(visit.visitIndex):\(visit.physicalLayer):\(visit.passIndex):\(visit.phase.rawValue):w[\(writes)]:r[\(reads)]")
    }
    let digest = hasher.finalize().prefix(8).map { String(format: "%02x", $0) }.joined()
    return ScheduleFingerprint(
      modelFamily: modelFamily,
      activePasses: activePasses,
      maxPasses: maxPasses,
      ownerCount: owners.count,
      visitCount: visits.count,
      topologyDigest: digest)
  }

  /// Resolves a `NativeDoryModelConfiguration` at an active loop count `P` into ONLY the active
  /// KV cache owners (`A_i + P * A_r + A_o`) so reduced-depth turns leave zero idle slots at offset 0.
  static func dory(configuration: NativeDoryModelConfiguration, loops requestedLoops: Int) -> LoopedExecutionSchedule {
    let activeLoops = min(max(1, requestedLoops), configuration.maximumLoops)
    var owners: [CacheOwnerDescriptor] = []
    var inputOwnerByPhysical: [Int: Int] = [:]
    var recurrentOwnerByPhysicalAndPass: [Int: [Int]] = [:]
    var outputOwnerByPhysical: [Int: Int] = [:]

    func ownerKind(for physical: Int) -> CacheOwnerKind {
      configuration.layerTypes[physical] == NativeDoryModelConfiguration.sliding
        ? .boundedWindow(windowSize: configuration.slidingWindow, rollbackSlack: 0)
        : .appendOnly
    }

    var nextOwner = 0
    for physical in 0 ..< configuration.inputLayers
      where configuration.layerTypes[physical] != NativeDoryModelConfiguration.mlp
    {
      let kind = ownerKind(for: physical)
      owners.append(CacheOwnerDescriptor(
        ownerIndex: nextOwner, physicalLayer: physical, passIndex: 0, kind: kind, label: "input"))
      inputOwnerByPhysical[physical] = nextOwner
      nextOwner += 1
    }

    let recurrentRange = configuration.inputLayers ..< (configuration.inputLayers + configuration.recurrentLayers)
    for physical in recurrentRange where configuration.layerTypes[physical] != NativeDoryModelConfiguration.mlp {
      let kind = ownerKind(for: physical)
      var perPass: [Int] = []
      perPass.reserveCapacity(activeLoops)
      for pass in 0 ..< activeLoops {
        owners.append(CacheOwnerDescriptor(
          ownerIndex: nextOwner, physicalLayer: physical, passIndex: pass, kind: kind, label: "recurrent"))
        perPass.append(nextOwner)
        nextOwner += 1
      }
      recurrentOwnerByPhysicalAndPass[physical] = perPass
    }

    let outputStart = configuration.inputLayers + configuration.recurrentLayers
    for physical in outputStart ..< configuration.layers
      where configuration.layerTypes[physical] != NativeDoryModelConfiguration.mlp
    {
      let kind = ownerKind(for: physical)
      owners.append(CacheOwnerDescriptor(
        ownerIndex: nextOwner, physicalLayer: physical, passIndex: 0, kind: kind, label: "output"))
      outputOwnerByPhysical[physical] = nextOwner
      nextOwner += 1
    }

    var visits: [LogicalVisit] = []
    visits.reserveCapacity(
      configuration.inputLayers + activeLoops * configuration.recurrentLayers + configuration.outputLayers)
    var visitIdx = 0
    for physical in 0 ..< configuration.inputLayers {
      let writes = inputOwnerByPhysical[physical].map { [$0] } ?? []
      visits.append(LogicalVisit(
        visitIndex: visitIdx, physicalLayer: physical, passIndex: 0, phase: .prelude,
        writeOwnerIndices: writes))
      visitIdx += 1
    }
    for pass in 0 ..< activeLoops {
      for physical in recurrentRange {
        let writes = recurrentOwnerByPhysicalAndPass[physical].map { [$0[pass]] } ?? []
        visits.append(LogicalVisit(
          visitIndex: visitIdx, physicalLayer: physical, passIndex: pass, phase: .recurrentCore,
          writeOwnerIndices: writes))
        visitIdx += 1
      }
    }
    for physical in outputStart ..< configuration.layers {
      let writes = outputOwnerByPhysical[physical].map { [$0] } ?? []
      visits.append(LogicalVisit(
        visitIndex: visitIdx, physicalLayer: physical, passIndex: 0, phase: .coda,
        writeOwnerIndices: writes))
      visitIdx += 1
    }

    do {
      return try LoopedExecutionSchedule(
        modelFamily: NativeDoryModelConfiguration.modelType,
        activePasses: activeLoops,
        maxPasses: configuration.maximumLoops,
        visits: visits,
        owners: owners)
    } catch {
      preconditionFailure("NativeDoryModelConfiguration produced invalid LoopedExecutionSchedule: \(error)")
    }
  }

  /// Resolves an `InklingConfiguration` (fixed-pass or varloop) into its logical visits and active
  /// per-visit `CacheList(kv, conv)` owner descriptors (two leaf owners per visit: KV + 4-stream sconv).
  static func inkling(
    configuration: InklingConfiguration,
    overridePasses: Int? = nil,
    rollbackSlack: Int = 32
  ) -> LoopedExecutionSchedule {
    let resolvedPasses: Int
    let maxPasses: Int
    if let loop = configuration.loopConfig {
      resolvedPasses = max(1, (loop.isVarloop ? overridePasses : nil) ?? loop.numPasses)
      maxPasses = max(loop.numPasses, resolvedPasses)
    } else {
      resolvedPasses = 1
      maxPasses = 1
    }
    var owners: [CacheOwnerDescriptor] = []
    var visits: [LogicalVisit] = []
    let visitLayers = configuration.layerVisitIndices(overridePasses: overridePasses)
    owners.reserveCapacity(visitLayers.count * 2)
    visits.reserveCapacity(visitLayers.count)

    var visitIdx = 0
    var ownerIdx = 0

    func appendVisit(physical: Int, pass: Int, phase: LogicalVisit.Phase) {
      let kvKind: CacheOwnerKind = configuration.localLayerIDs.contains(physical)
        ? .boundedWindow(windowSize: configuration.slidingWindowSize, rollbackSlack: max(0, rollbackSlack))
        : .appendOnly
      let convKind: CacheOwnerKind = .recurrentState(
        slots: Inkling2ConvStreamCache.streamCount,
        kernelSize: configuration.sconvKernelSize)
      let kvOwner = ownerIdx
      let convOwner = ownerIdx + 1
      owners.append(CacheOwnerDescriptor(
        ownerIndex: kvOwner, physicalLayer: physical, passIndex: pass, kind: kvKind, label: "kv"))
      owners.append(CacheOwnerDescriptor(
        ownerIndex: convOwner, physicalLayer: physical, passIndex: pass, kind: convKind, label: "conv"))
      visits.append(LogicalVisit(
        visitIndex: visitIdx, physicalLayer: physical, passIndex: pass, phase: phase,
        writeOwnerIndices: [kvOwner, convOwner]))
      ownerIdx += 2
      visitIdx += 1
    }

    if let loop = configuration.loopConfig {
      for physical in 0 ..< loop.coreStart {
        appendVisit(physical: physical, pass: 0, phase: .prelude)
      }
      for pass in 0 ..< resolvedPasses {
        for physical in loop.coreStart ..< loop.coreEnd {
          appendVisit(physical: physical, pass: pass, phase: .recurrentCore)
        }
      }
      for physical in loop.coreEnd ..< configuration.hiddenLayers {
        appendVisit(physical: physical, pass: 0, phase: .coda)
      }
    } else {
      for physical in 0 ..< configuration.hiddenLayers {
        appendVisit(physical: physical, pass: 0, phase: .prelude)
      }
    }

    do {
      return try LoopedExecutionSchedule(
        modelFamily: configuration.modelType,
        activePasses: resolvedPasses,
        maxPasses: maxPasses,
        visits: visits,
        owners: owners)
    } catch {
      preconditionFailure("InklingConfiguration produced invalid LoopedExecutionSchedule: \(error)")
    }
  }
}

// MARK: - Transactional Prompt Leaf & Speculative Verify Transaction Contracts

/// Explicit rollback horizon declared by a `TransactionalPromptLeaf` for speculative verification.
enum LeafRollbackHorizon: Equatable, Sendable {
  /// Append-only KV cache: can rewind any speculative suffix up to its current `offset`.
  case unbounded
  /// Bounded window with explicit rollback slack: can rewind at most `maxRejectedTokens` tokens
  /// without evicting active window entries.
  case bounded(maxRejectedTokens: Int)
  /// Recurrent/convolution state backed by a stashed `(lagTokens + blockLength)` verify window.
  case stashedWindow(lagTokens: Int)
  /// Leaf cannot participate in speculative verify rollback.
  case unsupported

  func canCommit(rejectedTokens: Int) -> Bool {
    guard rejectedTokens >= 0 else { return false }
    switch self {
    case .unbounded: return true
    case .bounded(let maxRejected): return rejectedTokens <= maxRejected
    case .stashedWindow: return true
    case .unsupported: return false
    }
  }
}

/// Non-mutating Phase-1 restoration payload returned by `TransactionalPromptLeaf.prepareRestore`.
/// All geometry, metadata, and buffer detachment checks succeed before any leaf is mutated.
struct PreparedLeafRestore {
  let targetPosition: Int
  let leaf: any TransactionalPromptLeaf
  let kind: NativePromptLeafKind
  private let applyCommit: () -> Bool
  private let collectArrays: () -> [MLXArray]

  init(
    targetPosition: Int,
    leaf: any TransactionalPromptLeaf,
    kind: NativePromptLeafKind,
    apply: @escaping () -> Bool,
    arraysForEval: @escaping () -> [MLXArray] = { [] }
  ) {
    self.targetPosition = targetPosition
    self.leaf = leaf
    self.kind = kind
    self.applyCommit = apply
    self.collectArrays = arraysForEval
  }

  @discardableResult
  func apply() -> Bool {
    applyCommit()
  }

  func arraysForEval() -> [MLXArray] {
    collectArrays()
  }
}

/// Prepared commit or abort disposition returned by `LeafVerifyTransaction`.
struct PreparedVerifyDisposition {
  let leaf: any TransactionalPromptLeaf
  let targetOffset: Int
  private let applyDisposition: () -> Bool

  init(leaf: any TransactionalPromptLeaf, targetOffset: Int, apply: @escaping () -> Bool) {
    self.leaf = leaf
    self.targetOffset = targetOffset
    self.applyDisposition = apply
  }

  @discardableResult
  func commit() -> Bool {
    applyDisposition()
  }
}

/// Two-phase speculative verification transaction on a single `TransactionalPromptLeaf`.
/// Supports validated partial acceptance (`prepareKeep(count:)`) and clean full rollback
/// (`prepareAbort()`) back to `preVerifyOffset`.
protocol LeafVerifyTransaction: AnyObject {
  var leaf: any TransactionalPromptLeaf { get }
  var preVerifyOffset: Int { get }
  var blockLength: Int { get }
  var rollbackHorizon: LeafRollbackHorizon { get }
  var isFinalized: Bool { get }
  /// Validates keeping `count` tokens (`1...blockLength`) from the verify block without mutating.
  func prepareKeep(count: Int) -> PreparedVerifyDisposition?
  /// Validates aborting the entire verify block back to `preVerifyOffset` without mutating.
  func prepareAbort() -> PreparedVerifyDisposition?
}

/// Transactional checkpoint & speculative-verify contract implemented by concrete cache leaves.
protocol TransactionalPromptLeaf: NativePromptCheckpointLeaf {
  /// Explicit rollback horizon declared for speculative verification.
  var verifyRollbackHorizon: LeafRollbackHorizon { get }
  /// Phase 1 of two-phase atomic restore: validates inputs and detaches snapshot tensors WITHOUT
  /// mutating `self`. Pass `nil` for `.appendOnly` leaves.
  func prepareRestore(_ snapshot: ExactLeafSnapshot?, at position: Int) -> PreparedLeafRestore?
  /// Phase 2 of two-phase atomic restore: commits a `PreparedLeafRestore` bound to `self`.
  @discardableResult
  func commitRestore(_ prepared: PreparedLeafRestore) -> Bool
  /// Begins a speculative verification transaction covering `blockLength` tokens.
  func beginVerifyTransaction(blockLength: Int) -> (any LeafVerifyTransaction)?
}

extension TransactionalPromptLeaf {
  var verifyRollbackHorizon: LeafRollbackHorizon {
    promptCheckpointKind == .appendOnly ? .unbounded : .unsupported
  }

  func prepareRestore(_ snapshot: ExactLeafSnapshot?, at position: Int) -> PreparedLeafRestore? {
    guard promptCheckpointKind == .appendOnly, snapshot == nil, position >= 0, offset >= position else {
      return nil
    }
    let drop = offset - position
    if drop > 0 {
      guard isTrimmable else { return nil }
    }
    return PreparedLeafRestore(
      targetPosition: position,
      leaf: self,
      kind: .appendOnly,
      apply: { [weak self] in
        guard let self else { return false }
        return self.exactTrimToPromptPosition(position)
      })
  }

  @discardableResult
  func commitRestore(_ prepared: PreparedLeafRestore) -> Bool {
    guard prepared.leaf === self else { return false }
    return prepared.apply()
  }

  func beginVerifyTransaction(blockLength: Int) -> (any LeafVerifyTransaction)? {
    guard promptCheckpointKind == .appendOnly, blockLength >= 1 else { return nil }
    return AppendOnlyLeafVerifyTransaction(leaf: self, blockLength: blockLength)
  }
}

/// Standard speculative verify transaction for `.appendOnly` leaves (`KVCacheSimple`,
/// `NativeGlm5NextIndexedCache`, etc.).
final class AppendOnlyLeafVerifyTransaction: LeafVerifyTransaction {
  let leaf: any TransactionalPromptLeaf
  let preVerifyOffset: Int
  let blockLength: Int
  let rollbackHorizon: LeafRollbackHorizon = .unbounded
  private(set) var isFinalized: Bool = false

  init(leaf: any TransactionalPromptLeaf, blockLength: Int) {
    self.leaf = leaf
    self.preVerifyOffset = leaf.offset
    self.blockLength = blockLength
  }

  func prepareKeep(count: Int) -> PreparedVerifyDisposition? {
    guard !isFinalized, count >= 1, count <= blockLength else { return nil }
    let expectedCurrent = preVerifyOffset + blockLength
    guard leaf.offset == expectedCurrent else { return nil }
    let rejected = blockLength - count
    if rejected > 0 {
      guard leaf.isTrimmable else { return nil }
    }
    let targetOffset = preVerifyOffset + count
    return PreparedVerifyDisposition(leaf: leaf, targetOffset: targetOffset) { [weak self] in
      guard let self, !self.isFinalized else { return false }
      let ok = self.leaf.exactTrimToPromptPosition(targetOffset)
      if ok { self.isFinalized = true }
      return ok
    }
  }

  func prepareAbort() -> PreparedVerifyDisposition? {
    guard !isFinalized, leaf.offset >= preVerifyOffset else { return nil }
    let written = leaf.offset - preVerifyOffset
    if written > 0 {
      guard leaf.isTrimmable else { return nil }
    }
    let targetOffset = preVerifyOffset
    return PreparedVerifyDisposition(leaf: leaf, targetOffset: targetOffset) { [weak self] in
      guard let self, !self.isFinalized else { return false }
      let ok = self.leaf.exactTrimToPromptPosition(targetOffset)
      if ok { self.isFinalized = true }
      return ok
    }
  }
}
