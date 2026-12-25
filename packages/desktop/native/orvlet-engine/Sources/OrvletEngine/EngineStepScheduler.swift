// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Per-model lane scheduler and step-granular GPU arbiter (specs/orvlet-engine.md).
// Replaces the single global turn lock so a resident reasoner and pinned FIM sidecar can hold
// active turns in one process and interleave step-by-step, while loads/unloads on the control
// lane remain strictly exclusive and prefills serialize across the shared UMA bus.

import Foundation

/// Multi-lane turn scheduler wrapping `EngineTurnGate` per resident model plus an exclusive
/// process-wide control lane for model loads, unloads, and single-model compatibility turns.
struct EngineStepScheduler {
  static let controlLaneID = "__control__"

  private var controlGate = EngineTurnGate()
  private var lanes: [String: EngineTurnGate] = [:]
  private var nextGlobalWaiterID: UInt64 = 0
  private var waiterLaneIndex: [UInt64: (lane: String, gateID: UInt64)] = [:]

  var agingSeconds: Double {
    get { controlGate.agingSeconds }
    set {
      controlGate.agingSeconds = newValue
      for key in lanes.keys { lanes[key]?.agingSeconds = newValue }
    }
  }

  var sharedCapacity: Int {
    get { controlGate.sharedCapacity }
    set { controlGate.sharedCapacity = newValue }
  }

  var exclusive: Bool { controlGate.exclusive }

  var isIdle: Bool {
    controlGate.isIdle && lanes.values.allSatisfy(\.isIdle)
  }

  var hasWaiters: Bool {
    controlGate.hasWaiters || lanes.values.contains(where: \.hasWaiters)
  }

  var waiterCount: Int {
    controlGate.waiters.count + lanes.values.reduce(0) { $0 + $1.waiters.count }
  }

  var waitingBackground: Int {
    controlGate.waitingBackground + lanes.values.reduce(0) { $0 + $1.waitingBackground }
  }

  var activeModelLaneCount: Int {
    lanes.values.filter { !$0.isIdle }.count
  }

  func sharedCapacity(forLane lane: String) -> Int {
    if lane == Self.controlLaneID { return controlGate.sharedCapacity }
    return lanes[lane]?.sharedCapacity ?? 1
  }

  mutating func setSharedCapacity(_ capacity: Int, forLane lane: String) {
    if lane == Self.controlLaneID {
      controlGate.sharedCapacity = capacity
      return
    }
    ensureLane(lane)
    lanes[lane]?.sharedCapacity = capacity
  }

  mutating func removeLane(_ lane: String) {
    guard lane != Self.controlLaneID, lanes[lane]?.isIdle == true, lanes[lane]?.hasWaiters == false else { return }
    lanes.removeValue(forKey: lane)
  }

  private mutating func ensureLane(_ lane: String) {
    if lanes[lane] == nil {
      var gate = EngineTurnGate()
      gate.agingSeconds = controlGate.agingSeconds
      lanes[lane] = gate
    }
  }

  private var anyModelLaneActive: Bool {
    lanes.values.contains { !$0.isIdle }
  }

  /// Control turns cannot enter while any model lane is active; model lanes cannot enter while a
  /// control turn is active or waiting (so exclusive loads/unloads never starve).
  mutating func tryEnter(
    lane: String = EngineStepScheduler.controlLaneID,
    shared wantsShared: Bool,
    caller: String? = nil,
    priority: EngineRequestPriority = .interactive
  ) -> Bool {
    if lane == Self.controlLaneID {
      guard !anyModelLaneActive else { return false }
      return controlGate.tryEnter(shared: wantsShared, caller: caller, priority: priority)
    }
    guard controlGate.isIdle, !controlGate.hasWaiters else { return false }
    ensureLane(lane)
    return lanes[lane]!.tryEnter(shared: wantsShared, caller: caller, priority: priority)
  }

  @discardableResult
  mutating func enqueue(
    lane: String = EngineStepScheduler.controlLaneID,
    priority: EngineRequestPriority,
    shared wantsShared: Bool,
    caller: String? = nil,
    now: ContinuousClock.Instant,
    continuation: CheckedContinuation<Void, Never>
  ) -> UInt64 {
    nextGlobalWaiterID += 1
    let globalID = nextGlobalWaiterID
    let gateID: UInt64
    if lane == Self.controlLaneID {
      gateID = controlGate.enqueue(
        priority: priority, shared: wantsShared, caller: caller, now: now, continuation: continuation)
    } else {
      ensureLane(lane)
      gateID = lanes[lane]!.enqueue(
        priority: priority, shared: wantsShared, caller: caller, now: now, continuation: continuation)
    }
    waiterLaneIndex[globalID] = (lane: lane, gateID: gateID)
    return globalID
  }

  mutating func cancelWaiter(_ id: UInt64, now: ContinuousClock.Instant) -> (
    removed: CheckedContinuation<Void, Never>?, resumed: [CheckedContinuation<Void, Never>]
  ) {
    guard let entry = waiterLaneIndex.removeValue(forKey: id) else { return (nil, []) }
    let removed: CheckedContinuation<Void, Never>?
    var resumed: [CheckedContinuation<Void, Never>] = []
    if entry.lane == Self.controlLaneID {
      let result = controlGate.cancelWaiter(entry.gateID, now: now)
      removed = result.removed
      resumed.append(contentsOf: result.resumed)
    } else if lanes[entry.lane] != nil {
      let result = lanes[entry.lane]!.cancelWaiter(entry.gateID, now: now)
      removed = result.removed
      resumed.append(contentsOf: result.resumed)
    } else {
      removed = nil
    }
    resumed.append(contentsOf: admitCrossLane(now: now))
    return (removed, resumed)
  }

  mutating func leave(
    lane: String = EngineStepScheduler.controlLaneID,
    shared wasShared: Bool,
    caller: String? = nil,
    priority: EngineRequestPriority = .interactive,
    now: ContinuousClock.Instant
  ) -> [CheckedContinuation<Void, Never>] {
    var resumed: [CheckedContinuation<Void, Never>] = []
    if lane == Self.controlLaneID {
      resumed.append(contentsOf: controlGate.leave(shared: wasShared, caller: caller, priority: priority, now: now))
    } else if lanes[lane] != nil {
      if controlGate.hasWaiters {
        // Drain this model lane without admitting more waiters until the waiting control turn runs.
        resumed.append(contentsOf: drainWithoutReAdmit(lane: lane, shared: wasShared, caller: caller, priority: priority))
      } else {
        resumed.append(contentsOf: lanes[lane]!.leave(shared: wasShared, caller: caller, priority: priority, now: now))
      }
    }
    resumed.append(contentsOf: admitCrossLane(now: now))
    return resumed
  }

  mutating func admit(now: ContinuousClock.Instant) -> [CheckedContinuation<Void, Never>] {
    var resumed: [CheckedContinuation<Void, Never>] = []
    if !anyModelLaneActive {
      resumed.append(contentsOf: controlGate.admit(now: now))
    }
    resumed.append(contentsOf: admitCrossLane(now: now))
    return resumed
  }

  private mutating func drainWithoutReAdmit(
    lane: String, shared wasShared: Bool, caller: String?, priority: EngineRequestPriority
  ) -> [CheckedContinuation<Void, Never>] {
    guard var gate = lanes[lane] else { return [] }
    gate.leaveWithoutAdmit(shared: wasShared, caller: caller, priority: priority)
    lanes[lane] = gate
    return []
  }

  private mutating func admitCrossLane(now: ContinuousClock.Instant) -> [CheckedContinuation<Void, Never>] {
    var resumed: [CheckedContinuation<Void, Never>] = []
    if !anyModelLaneActive, controlGate.hasWaiters {
      resumed.append(contentsOf: controlGate.admit(now: now))
    }
    if controlGate.isIdle, !controlGate.hasWaiters {
      for key in lanes.keys.sorted() {
        if let laneResumed = lanes[key]?.admit(now: now), !laneResumed.isEmpty {
          resumed.append(contentsOf: laneResumed)
        }
      }
    }
    return resumed
  }
}

/// Step-granular GPU admission arbiter shared across co-resident model lanes.
/// Prefill chunks serialize across the UMA bus; decode and FIM sidecar chunks (`<= 512` tokens)
/// yield at step boundaries so interactive FIM requests interleave between consecutive reasoner
/// prefill chunks and decode steps instead of waiting for an entire multi-second agent turn.
actor EngineGPUStepArbiter {
  enum StepKind: String, Sendable, Equatable {
    case prefill
    case decode
    case fimChunk
  }

  /// Summary of a cooperative `<= 512`-token prefill pass executed on this arbiter.
  struct CooperativePrefillReceipt: Sendable, Equatable {
    let totalTokens: Int
    let maxChunkTokens: Int
    let chunks: [Range<Int>]
    let preemptions: Int
  }

  private struct Waiter {
    let id: UInt64
    let lane: String
    let kind: StepKind
    let priority: EngineRequestPriority
    let continuation: CheckedContinuation<Void, any Error>
  }

  private var activeLane: String?
  private var activeKind: StepKind?
  private var waiters: [Waiter] = []
  private var nextID: UInt64 = 0
  private(set) var executedSteps: [(lane: String, kind: StepKind)] = []
  private(set) var preemptionCount: Int = 0
  private let pendingInteractiveFIM = LockedBox(false)
  private let activeFIM = LockedBox(false)

  var isBusy: Bool { activeLane != nil }
  var pendingCount: Int { waiters.count }
  var hasPendingInteractiveFIM: Bool { waiters.contains { $0.kind == .fimChunk } }
  nonisolated var hasPendingInteractiveFIMSync: Bool { pendingInteractiveFIM.value }
  nonisolated var isFIMActiveSync: Bool { activeFIM.value }

  /// Partitions `totalTokens` into cooperative prefill chunk ranges never exceeding 512 tokens
  /// (`EngineFIMSidecarSlot.preemptionChunk`).
  static func cooperativePrefillChunks(totalTokens: Int, requestedChunk: Int? = nil) -> [Range<Int>] {
    guard totalTokens > 0 else { return [] }
    let step = EngineFIMSidecarSlot.preemptionChunk(requested: requestedChunk)
    var ranges: [Range<Int>] = []
    var start = 0
    while start < totalTokens {
      let end = min(totalTokens, start + step)
      ranges.append(start..<end)
      start = end
    }
    return ranges
  }

  private func refreshSyncFlags() {
    pendingInteractiveFIM.value = waiters.contains { $0.kind == .fimChunk }
    activeFIM.value = activeKind == .fimChunk
  }

  func acquireStep(
    lane: String,
    kind: StepKind,
    priority: EngineRequestPriority = .interactive
  ) async throws {
    if Task.isCancelled { throw CancellationError() }
    if activeLane == nil {
      activeLane = lane
      activeKind = kind
      executedSteps.append((lane: lane, kind: kind))
      refreshSyncFlags()
      return
    }
    nextID += 1
    let id = nextID
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
        if Task.isCancelled {
          continuation.resume(throwing: CancellationError())
          return
        }
        waiters.append(Waiter(id: id, lane: lane, kind: kind, priority: priority, continuation: continuation))
        refreshSyncFlags()
      }
    } onCancel: {
      Task { await self.cancelWaiter(id) }
    }
  }

  func releaseStep() {
    activeLane = nil
    activeKind = nil
    admitNext()
    refreshSyncFlags()
  }

  func withStep<T: Sendable>(
    lane: String,
    kind: StepKind,
    priority: EngineRequestPriority = .interactive,
    _ body: @Sendable () async throws -> T
  ) async throws -> T {
    try await acquireStep(lane: lane, kind: kind, priority: priority)
    defer { releaseStep() }
    return try await body()
  }

  /// Cooperative preemption boundary: if `lane` currently holds the GPU step and an interactive
  /// `.fimChunk` waiter has arrived, releases the step so FIM runs immediately and then re-acquires
  /// the step for `lane`. Returns `true` when preemption occurred.
  @discardableResult
  func yieldIfFIMWaiting(
    lane: String,
    kind: StepKind = .prefill,
    priority: EngineRequestPriority = .interactive
  ) async throws -> Bool {
    guard activeLane == lane, hasPendingInteractiveFIM else { return false }
    preemptionCount += 1
    releaseStep()
    try await acquireStep(lane: lane, kind: kind, priority: priority)
    return true
  }

  /// Executes a primary prefill in cooperative `<= 512`-token chunks, yielding cleanly at every
  /// chunk boundary whenever an interactive FIM sidecar request arrives on the arbiter.
  func withCooperativePrefill(
    lane: String,
    totalTokens: Int,
    requestedChunk: Int? = nil,
    priority: EngineRequestPriority = .interactive,
    chunkBody: @Sendable (Range<Int>) async throws -> Void
  ) async throws -> CooperativePrefillReceipt {
    let chunks = Self.cooperativePrefillChunks(totalTokens: totalTokens, requestedChunk: requestedChunk)
    let maxChunk = EngineFIMSidecarSlot.preemptionChunk(requested: requestedChunk)
    guard !chunks.isEmpty else {
      return CooperativePrefillReceipt(totalTokens: 0, maxChunkTokens: maxChunk, chunks: [], preemptions: 0)
    }
    var preemptions = 0
    try await acquireStep(lane: lane, kind: .prefill, priority: priority)
    var holdingStep = true
    defer { if holdingStep { releaseStep() } }
    for (index, range) in chunks.enumerated() {
      try Task.checkCancellation()
      try await chunkBody(range)
      if index + 1 < chunks.count, hasPendingInteractiveFIM {
        preemptions += 1
        preemptionCount += 1
        holdingStep = false
        releaseStep()
        try await acquireStep(lane: lane, kind: .prefill, priority: priority)
        holdingStep = true
      }
    }
    return CooperativePrefillReceipt(
      totalTokens: totalTokens,
      maxChunkTokens: maxChunk,
      chunks: chunks,
      preemptions: preemptions
    )
  }

  private func cancelWaiter(_ id: UInt64) {
    guard let idx = waiters.firstIndex(where: { $0.id == id }) else { return }
    let waiter = waiters.remove(at: idx)
    refreshSyncFlags()
    waiter.continuation.resume(throwing: CancellationError())
  }

  private func admitNext() {
    guard activeLane == nil, !waiters.isEmpty else { return }
    // Interactive FIM chunks preempt background work and primary prefill/decode at cooperative boundaries.
    let bestIndex = waiters.indices.min { lhs, rhs in
      let a = waiters[lhs], b = waiters[rhs]
      if a.priority != b.priority { return a.priority < b.priority }
      let aIsFIM = a.kind == .fimChunk
      let bIsFIM = b.kind == .fimChunk
      if aIsFIM != bIsFIM { return aIsFIM }
      return a.id < b.id
    }!
    let next = waiters.remove(at: bestIndex)
    activeLane = next.lane
    activeKind = next.kind
    executedSteps.append((lane: next.lane, kind: next.kind))
    refreshSyncFlags()
    next.continuation.resume()
  }
}
