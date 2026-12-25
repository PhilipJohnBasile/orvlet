// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// Per-request task locals that must survive the shared ModelContainer driver task.
struct MLXDecodeBatchTaskLocals: Sendable {
  let requestMeter: EngineRequestMeter?
  let reasoningControl: EngineReasoningControl?
  let prefillChunk: Int?
  let callerScope: String?
  let forwardLatch: NativeForwardFailureLatch?

  init(
    requestMeter: EngineRequestMeter?,
    reasoningControl: EngineReasoningControl?,
    prefillChunk: Int?,
    callerScope: String?,
    forwardLatch: NativeForwardFailureLatch? = NativeForwardFailureLatch.current
  ) {
    self.requestMeter = requestMeter
    self.reasoningControl = reasoningControl
    self.prefillChunk = prefillChunk
    self.callerScope = callerScope
    self.forwardLatch = forwardLatch
  }

  func withValues<T: Sendable>(_ operation: @Sendable () async throws -> T) async rethrows -> T {
    try await EngineRequestMeter.$current.withValue(requestMeter) {
      try await EngineReasoningControl.$current.withValue(reasoningControl) {
        try await EnginePrefillChunk.$current.withValue(prefillChunk) {
          try await EngineCallerScope.$current.withValue(callerScope) {
            try await NativeForwardFailureLatch.$current.withValue(forwardLatch) {
              try await operation()
            }
          }
        }
      }
    }
  }
}

/// Runs admitted MLX requests within one ModelContainer lease. Each request still owns its own
/// generation task; the temporary model view joins only simultaneous decode forwards.
actor MLXDecodeBatchDriver {
  typealias Operation = @Sendable (ModelContext) async throws -> LocalChatCompletion

  private struct Job: Sendable {
    let id: UUID
    let locals: MLXDecodeBatchTaskLocals
    let activePeerCount: Int?
    let operation: Operation
  }

  private final class ContextBox: @unchecked Sendable {
    let value: ModelContext
    init(_ value: ModelContext) { self.value = value }
  }

  private var pending: [Job] = []
  private var continuations: [UUID: CheckedContinuation<LocalChatCompletion, Error>] = [:]
  private var active: [UUID: Task<Void, Never>] = [:]
  private var wake: CheckedContinuation<Void, Never>?
  private var wakeID: UUID?
  private var wakeTask: Task<Void, Never>?
  private(set) var coalescingSleepCount = 0
  private(set) var cancelledWakeTimerCount = 0
  private var worker: Task<Void, Never>?
  private var workerContainer: ModelContainer?
  private var workerSlots = 1
  private let metricsStore = MLXDecodeBatchMetricsStore()
  private let activity = MLXDecodeBatchActivity()
  private var drainWaiters: [CheckedContinuation<Void, Never>] = []
  /// The power policy's decode slot limit (row 1217), read before every admission; nil is no limit.
  private let slotLimit: @Sendable () -> Int?
  private let expectedPeers: (@Sendable () -> Int)?
  private let launchCoalescingOverride: UInt64?

  /// Batch-invariant results (row 1691, specs/orvlet-engine-deepinfer-rows-1691-1694.md).
  let batchInvariant: Bool

  var hasActiveWakeTimer: Bool { wakeTask != nil }

  init(
    slotLimit: @escaping @Sendable () -> Int? = { EnginePower.shared.decodeSlotLimit },
    batchInvariant: Bool = false,
    expectedPeers: (@Sendable () -> Int)? = nil,
    coalescingNanoseconds: UInt64? = nil
  ) {
    self.slotLimit = slotLimit
    self.batchInvariant = batchInvariant
    self.expectedPeers = expectedPeers
    self.launchCoalescingOverride = coalescingNanoseconds
  }

  /// How many more requests may start decoding: the loaded slots, capped by the power policy, less
  /// those running. Running requests are never stopped for a lower limit; it holds back new ones.
  static func admissible(slots: Int, limit: Int?, active: Int, pending: Int) -> Int {
    let cap = limit.map { min(slots, max(1, $0)) } ?? slots
    return min(max(0, cap - active), pending)
  }

  func submit(
    container: ModelContainer, maximumRows: Int, locals: MLXDecodeBatchTaskLocals,
    activePeerCount: Int? = nil,
    operation: @escaping Operation
  ) async throws -> LocalChatCompletion {
    try Task.checkCancellation()
    let id = UUID()
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        guard !Task.isCancelled else { continuation.resume(throwing: CancellationError()); return }
        let rows = min(max(maximumRows, 1), 8)
        if let workerContainer, workerContainer !== container || workerSlots != rows {
          continuation.resume(throwing: CoreFailure(code: "busy_service", message: "The loaded MLX batch profile changed while requests were waiting."))
          return
        }
        continuations[id] = continuation
        pending.append(Job(id: id, locals: locals, activePeerCount: activePeerCount, operation: operation))
        wakeDriver()
        if worker == nil {
          workerContainer = container
          workerSlots = rows
          worker = Task { await run(container: container, maximumRows: workerSlots) }
        }
      }
    } onCancel: {
      Task { await self.cancel(id) }
    }
  }

  func status(slots: Int, sharedPromptTokens: Int = 0, sharesPrefixes: Bool = false) -> EngineBatchingStatus {
    let live = metricsStore.snapshot
    return EngineBatchingStatus(slots: max(1, slots), running: active.count, waiting: pending.count,
      peak: live.peakRows, steps: live.steps,
      sharedSteps: live.sharedSteps, sharedPromptTokens: sharedPromptTokens, sharesPrefixes: sharesPrefixes,
      decodeRows: live.decodeRows, exclusiveForwards: live.exclusiveForwards,
      sharedVerifySteps: live.sharedVerifySteps, verifyRows: live.verifyRows,
      peakVerifyRows: live.peakVerifyRows)
  }

  func waitUntilDrained() async {
    if worker != nil || !active.isEmpty || !pending.isEmpty {
      await withCheckedContinuation { drainWaiters.append($0) }
    }
  }

  private func run(container: ModelContainer, maximumRows: Int) async {
    do {
      let metricsStore = self.metricsStore
      let batchInvariant = self.batchInvariant
      let activity = self.activity
      _ = try await container.perform { [weak self] original in
        let model = MLXDecodeBatchModel(original.model, maximumRows: maximumRows, metricsStore: metricsStore,
          batchInvariant: batchInvariant, activity: activity)
        let context = ModelContext(configuration: original.configuration, model: model,
          processor: original.processor, tokenizer: original.tokenizer)
        let box = ContextBox(context)
        var launched = false

        while !Task.isCancelled {
          let jobs = await self?.takeJobs(maximum: maximumRows, launched: launched) ?? []
          if !jobs.isEmpty {
            launched = true
            for job in jobs { await self?.start(job, context: box) }
          } else if !(await self?.hasPendingOrActiveJobs() ?? false) {
            break
          }
        }
        return model.metrics
      }
    } catch {
      await failPending(error)
    }
    if let task = wakeTask {
      wakeTask = nil
      cancelledWakeTimerCount += 1
      task.cancel()
    }
    let nextContainer = workerContainer
    worker = nil
    workerContainer = nil
    if !pending.isEmpty, let nextContainer {
      workerContainer = nextContainer
      worker = Task { await run(container: nextContainer, maximumRows: workerSlots) }
    } else {
      let waiters = drainWaiters
      drainWaiters.removeAll()
      for waiter in waiters { waiter.resume() }
    }
  }

  private func shouldCoalescePartialBatch() -> Bool {
    guard pending.count == 1 else { return true }
    if let explicitPeerCount = pending[0].activePeerCount {
      return explicitPeerCount > 1
    }
    if let expectedPeers {
      return expectedPeers() > 1
    }
    if let launchCoalescingOverride {
      return launchCoalescingOverride > 0
    }
    return false
  }

  private func sleepUntilWoken(nanoseconds: UInt64, isCoalescing: Bool) async {
    guard nanoseconds > 0 else { return }
    if isCoalescing {
      coalescingSleepCount += 1
    }
    if let stale = wakeTask {
      wakeTask = nil
      cancelledWakeTimerCount += 1
      stale.cancel()
    }
    let token = UUID()
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      wakeID = token
      wake = continuation
      wakeTask = Task { [weak self] in
        do {
          try await Task.sleep(nanoseconds: nanoseconds)
        } catch {
          return
        }
        guard !Task.isCancelled else { return }
        await self?.timeoutWake(token)
      }
    }
  }

  private func takeJobs(maximum slots: Int, launched: Bool) async -> [Job] {
    if pending.isEmpty && active.isEmpty {
      return []
    }
    let coalescingNanoseconds: UInt64 =
      !launched
      ? (launchCoalescingOverride ?? 10_000_000)
      : (!active.isEmpty ? (launchCoalescingOverride ?? 8_000_000) : 0)
    let maximum = slotLimit().map { min(slots, max(1, $0)) } ?? slots
    if pending.isEmpty || active.count >= maximum {
      guard coalescingNanoseconds > 0 else { return [] }
      await sleepUntilWoken(nanoseconds: coalescingNanoseconds, isCoalescing: false)
    } else if pending.count < maximum, coalescingNanoseconds > 0, shouldCoalescePartialBatch() {
      await sleepUntilWoken(nanoseconds: coalescingNanoseconds, isCoalescing: true)
    }
    let count = Self.admissible(slots: slots, limit: slotLimit(), active: active.count, pending: pending.count)
    guard count > 0 else { return [] }
    let result = Array(pending.prefix(count))
    pending.removeFirst(count)
    return result
  }

  private func start(_ job: Job, context: ContextBox) {
    let operation = job.operation
    let locals = job.locals
    let id = job.id
    activity.begin(id)
    let task = Task {
      let result: Result<LocalChatCompletion, Error>
      do {
        result = .success(try await MLXDecodeBatchActivity.$currentJobID.withValue(id) {
          try await locals.withValues { try await operation(context.value) }
        })
      } catch { result = .failure(error) }
      await finish(id, result: result)
    }
    active[id] = task
  }

  private func cancel(_ id: UUID) {
    if let index = pending.firstIndex(where: { $0.id == id }) {
      pending.remove(at: index)
      continuations.removeValue(forKey: id)?.resume(throwing: CancellationError())
      wakeDriver()
    } else {
      active[id]?.cancel()
    }
  }

  private func finish(_ id: UUID, result: Result<LocalChatCompletion, Error>) {
    if active.removeValue(forKey: id) != nil { activity.end(id) }
    guard let continuation = continuations.removeValue(forKey: id) else { return }
    continuation.resume(with: result)
    wakeDriver()
  }

  private func hasActiveJobs() -> Bool { !active.isEmpty }
  func hasPendingOrActiveJobs() -> Bool { !pending.isEmpty || !active.isEmpty }

  private func wakeDriver() {
    if let task = wakeTask {
      wakeTask = nil
      cancelledWakeTimerCount += 1
      task.cancel()
    }
    guard let continuation = wake else { return }
    wake = nil
    wakeID = nil
    continuation.resume()
  }

  private func timeoutWake(_ token: UUID) {
    guard wakeID == token else { return }
    wakeID = nil
    wakeTask = nil
    let continuation = wake
    wake = nil
    continuation?.resume()
  }

  private func failPending(_ error: Error) async {
    let queued = pending.map { $0.id }
    pending.removeAll()
    for id in queued { continuations.removeValue(forKey: id)?.resume(throwing: error) }
    let running = Array(active.values)
    for task in running { task.cancel() }
    // A row keeps its memory/turn lease until its generation operation actually unwinds.
    for task in running { await task.value }
    wakeDriver()
  }
}
