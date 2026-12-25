// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation

/// Tiered macOS memory-pressure level observed by `NativeResourceMonitor` and dispatched to
/// warm KV pool releasers (`specs/orvlet-engine-context-shift.md`).
enum EngineMemoryPressureLevel: UInt32, Sendable, Equatable {
  case normal = 0
  case warning = 1
  case critical = 2

  init(rawLevel: UInt32) {
    if rawLevel >= 2 { self = .critical }
    else if rawLevel == 1 { self = .warning }
    else { self = .normal }
  }
}

/// The engine's single memory admission authority (specs/orvlet-engine.md, "Memory budget").
///
/// Every model load, turn and cache reservation asks this governor first. It replaces the Rust
/// resource governor the original engine sources called through `reserveModelMemory` and
/// `memoryStatus`; only that seam is kept.
///
/// - The budget is `NativeMemoryBudget.current()`: physical memory less at least 4 GiB (one eighth
///   on larger Macs), and never more than Metal's recommended working set.
/// - A reservation is admitted only when it fits both what this engine has not reserved yet and
///   what macOS can hand out now without swapping (free, inactive, purgeable and speculative
///   pages). The second check is what keeps two Orvlet instances, or other apps, from being
///   promised the same memory.
/// - Host bytes (`NativeMemoryEstimate.hostBytes`, such as GGUF layers kept on the CPU) count
///   against physical memory less headroom but not against Metal's working set
///   (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md).
/// - While macOS reports critical memory pressure nothing new is admitted.
/// - Reservations end when their lease is released (deinit), after the owner has dropped its
///   tensors.
final class EngineGovernor: @unchecked Sendable {
  let budget: NativeMemoryBudget
  private let lock = NSLock()
  private var reservations: [UUID: UInt64] = [:]
  private var hostReservations: [UUID: UInt64] = [:]
  private var configuredWiredLimitBytes: UInt64?
  private var conditions = NativeSystemConditions(thermalState: 0, lowPowerMode: false)
  private let systemAvailable: @Sendable () -> UInt64?
  private let swapUsedProvider: (@Sendable () -> UInt64?)?
  private var baselineSwapUsedBytes: UInt64?
  private let swapTripwireThresholdBytes: UInt64
  private var monitor: NativeResourceMonitor?
  /// Compiled graphs are released under memory pressure (specs/orvlet-engine-compiled-graph-cache-row-1111.md).
  private let graphCache: EngineCompiledGraphCache

  init(
    budget: NativeMemoryBudget = .current(), observeSystem: Bool = true,
    systemAvailable: @escaping @Sendable () -> UInt64? = { EngineGovernor.systemReclaimableBytes() },
    graphCache: EngineCompiledGraphCache = .shared,
    swapUsedProvider: (@Sendable () -> UInt64?)? = nil,
    swapTripwireThresholdBytes: UInt64 = 16 << 20
  ) {
    self.budget = budget
    self.systemAvailable = systemAvailable
    self.graphCache = graphCache
    self.swapTripwireThresholdBytes = swapTripwireThresholdBytes
    let defaultSwapProvider: (@Sendable () -> UInt64?)? = observeSystem ? { @Sendable in EngineSystemMemory.swapUsed() } : nil
    let activeSwapProvider = swapUsedProvider ?? defaultSwapProvider
    self.swapUsedProvider = activeSwapProvider
    self.baselineSwapUsedBytes = activeSwapProvider?()
    if observeSystem {
      monitor = NativeResourceMonitor { [weak self] observed in self?.record(observed) }
    }
  }

  /// Checks macOS `vm.swapusage` growth against startup baseline (specs/orvlet-engine.md, "Memory budget").
  /// Returns swap growth bytes above baseline when the tripwire fires; triggers leading pressure eviction
  /// (FIM sidecar first, then warm prefix caches) before refusing new reservations.
  @discardableResult
  func checkSwapTripwire() -> UInt64 {
    guard let provider = swapUsedProvider, let current = provider() else { return 0 }
    let growth: UInt64 = lock.withLock {
      guard let baseline = baselineSwapUsedBytes else {
        baselineSwapUsedBytes = current
        return 0
      }
      if current < baseline {
        baselineSwapUsedBytes = current
        return 0
      }
      let delta = current - baseline
      return delta > swapTripwireThresholdBytes ? delta : 0
    }
    if growth > 0 {
      let currentConditions = systemConditions
      if currentConditions.memoryPressure < 2 {
        record(NativeSystemConditions(
          memoryPressure: 2,
          thermalState: currentConditions.thermalState,
          lowPowerMode: currentConditions.lowPowerMode))
      }
    }
    return growth
  }

  /// Row 2539: RAM prefix-cache holders register a releaser; a warning or critical memory-pressure
  /// event calls each and the totals appear in the engine status. Growth stays inside spare memory
  /// because every retained entry holds a lease that admission checks against `systemAvailable`.
  struct PromptCachePressureRelease: Equatable, Sendable {
    var releases = 0
    var lastReleasedBytes: UInt64 = 0
    var totalReleasedBytes: UInt64 = 0
    var lastLevel: UInt32 = 0
    var lastAt: Date? = nil
  }
  private var pressureReleasers: [UUID: @Sendable (EngineMemoryPressureLevel) -> UInt64] = [:]
  /// Row 3360: releasers that run before every other one (the pinned FIM sidecar). Under a warning,
  /// when they free memory, the agent's caches are left alone; under critical pressure all run.
  private var leadingPressureReleasers: [UUID: @Sendable (EngineMemoryPressureLevel) -> UInt64] = [:]
  private var pressureObservers: [UUID: @Sendable (EngineMemoryPressureLevel) -> Void] = [:]
  private var pressureRelease = PromptCachePressureRelease()
  var promptCachePressureRelease: PromptCachePressureRelease { lock.withLock { pressureRelease } }

  @discardableResult
  func addPressureReleaser(_ release: @escaping @Sendable () -> UInt64) -> UUID {
    addPressureReleaser { _ in release() }
  }

  @discardableResult
  func addPressureReleaser(_ release: @escaping @Sendable (EngineMemoryPressureLevel) -> UInt64) -> UUID {
    let id = UUID()
    lock.withLock { pressureReleasers[id] = release }
    return id
  }

  /// Registers a releaser that runs before every ordinary releaser (specs/orvlet-engine.md, "FIM sidecar slot").
  @discardableResult
  func addLeadingPressureReleaser(_ release: @escaping @Sendable (EngineMemoryPressureLevel) -> UInt64) -> UUID {
    let id = UUID()
    lock.withLock { leadingPressureReleasers[id] = release }
    return id
  }
  func removePressureReleaser(_ id: UUID) {
    lock.withLock { pressureReleasers[id] = nil; leadingPressureReleasers[id] = nil }
  }

  @discardableResult
  func addPressureObserver(_ observer: @escaping @Sendable (EngineMemoryPressureLevel) -> Void) -> UUID {
    let id = UUID()
    lock.withLock { pressureObservers[id] = observer }
    return id
  }
  func removePressureObserver(_ id: UUID) { lock.withLock { pressureObservers[id] = nil } }

  /// Records bytes released asynchronously by an actor-owned cache holder (such as GGUF warm slots
  /// or kept contexts) during a memory-pressure event.
  func recordAsyncPressureRelease(bytes: UInt64, level: EngineMemoryPressureLevel, countRelease: Bool) {
    guard level != .normal, bytes > 0 else { return }
    lock.withLock {
      if countRelease || pressureRelease.releases == 0 {
        pressureRelease.releases += 1
        pressureRelease.lastReleasedBytes = bytes
      } else {
        pressureRelease.lastReleasedBytes += bytes
      }
      pressureRelease.totalReleasedBytes += bytes
      pressureRelease.lastLevel = level.rawValue
      pressureRelease.lastAt = Date()
    }
  }

  func record(_ observed: NativeSystemConditions) {
    let level = EngineMemoryPressureLevel(rawLevel: observed.memoryPressure)
    typealias Releaser = @Sendable (EngineMemoryPressureLevel) -> UInt64
    let (leading, releasers, observers) = lock.withLock {
      () -> ([Releaser], [Releaser], [@Sendable (EngineMemoryPressureLevel) -> Void]) in
      conditions = observed
      guard level != .normal else { return ([], [], []) }
      return (Array(leadingPressureReleasers.values), Array(pressureReleasers.values), Array(pressureObservers.values))
    }
    graphCache.recordPressure(observed.memoryPressure)
    guard level != .normal else { return }
    // Row 3360: the pinned FIM sidecar always goes first (before primary agent KV and async
    // host cache observers). Under a warning that leading releasers satisfy, the agent's caches
    // stay completely untouched.
    let freedFirst = leading.reduce(UInt64(0)) { $0 + $1(level) }
    let warningSatisfiedByLeading = level == .warning && freedFirst > 0
    let freed: UInt64
    if warningSatisfiedByLeading {
      freed = freedFirst
    } else {
      freed = releasers.reduce(freedFirst) { $0 + $1(level) }
      for observer in observers { observer(level) }
    }
    guard !leading.isEmpty || !releasers.isEmpty else { return }
    lock.withLock {
      pressureRelease.releases += 1
      pressureRelease.lastReleasedBytes = freed
      pressureRelease.totalReleasedBytes += freed
      pressureRelease.lastLevel = observed.memoryPressure
      pressureRelease.lastAt = Date()
    }
  }

  var reservedBytes: UInt64 { lock.withLock { reservations.values.reduce(0, +) } }
  /// Reserved memory outside Metal's working set.
  var reservedHostBytes: UInt64 { lock.withLock { hostReservations.values.reduce(0, +) } }
  /// Physical memory less headroom: the ceiling for Metal-side plus host reservations.
  var hostBudgetBytes: UInt64 { budget.physicalBytes - budget.headroomBytes }
  var wiredBudgetBytes: UInt64 {
    lock.withLock { min(budget.usableBytes, configuredWiredLimitBytes ?? budget.usableBytes) }
  }
  var systemConditions: NativeSystemConditions { lock.withLock { conditions } }

  /// Update only future admission. Existing resident and turn leases remain valid until released.
  func configureWiredLimit(bytes: UInt64?) {
    lock.withLock { configuredWiredLimitBytes = bytes }
  }

  /// Model-memory reservations held right now: one per running stream or loaded model.
  func activeReservationCount() -> Int { lock.withLock { reservations.count } }

  /// The budget and what is free in it now. Never nil; kept optional for the callers' shape.
  func memoryStatus() -> (budgetBytes: UInt64, availableBytes: UInt64)? {
    let snapshot = lock.withLock {
      (budget: min(budget.usableBytes, configuredWiredLimitBytes ?? budget.usableBytes),
        reserved: reservations.values.reduce(0, +))
    }
    let unreserved = snapshot.budget > snapshot.reserved ? snapshot.budget - snapshot.reserved : 0
    let system = systemAvailable() ?? unreserved
    return (snapshot.budget, min(unreserved, system))
  }

  func reserveModelMemory(
    _ estimate: NativeMemoryEstimate, job: String, advice: String? = nil
  ) throws -> NativeMemoryLease {
    let requested = try estimate.total()
    let host = estimate.hostBytes ?? 0
    let (combined, combinedOverflow) = requested.addingReportingOverflow(host)
    guard !combinedOverflow else { throw CoreFailure(code: "invalid_input", message: "Model memory estimate overflows.") }
    let swapGrowth = checkSwapTripwire()
    if swapGrowth > 0 {
      let mib = swapGrowth / (1 << 20)
      throw CoreFailure(
        code: "resource_pressure",
        message: "macOS swap grew by \(mib) MiB (vm.swapusage tripwire), so the Orvlet Engine evicted optional sidecars and is not starting new work until memory pressure clears.")
    }
    let id = UUID()
    let refusal: CoreFailure? = lock.withLock {
      if conditions.memoryPressure >= 2 {
        return CoreFailure(
          code: "resource_pressure",
          message: "macOS reports critical memory pressure, so the Orvlet Engine is not starting new work. Close other apps or unload a model, then retry.")
      }
      let effectiveBudget = min(budget.usableBytes, configuredWiredLimitBytes ?? budget.usableBytes)
      let reserved = reservations.values.reduce(0, +)
      let unreserved = effectiveBudget > reserved ? effectiveBudget - reserved : 0
      let system = systemAvailable()
      let available = min(unreserved, system ?? unreserved)
      guard requested <= available else {
        return CoreFailure(
          code: "resource_pressure",
          message: NativeMemoryShortfall.message(
            requestedBytes: requested, availableBytes: available, budgetBytes: effectiveBudget,
            advice: advice))
      }
      // Metal-side and host memory share the same RAM: together they must fit physical memory less
      // headroom, less everything reserved, and what macOS can hand out now. Without host
      // reservations this is implied by the check above, so Metal-only admission is unchanged.
      let hostBudget = hostBudgetBytes
      let all = reserved + hostReservations.values.reduce(0, +)
      let hostUnreserved = hostBudget > all ? hostBudget - all : 0
      let hostAvailable = min(hostUnreserved, system ?? hostUnreserved)
      guard combined <= hostAvailable else {
        return CoreFailure(
          code: "resource_pressure",
          message: NativeMemoryShortfall.message(
            requestedBytes: combined, availableBytes: hostAvailable, budgetBytes: hostBudget,
            advice: advice))
      }
      if host > 0 { hostReservations[id] = host }
      reservations[id] = requested
      return nil
    }
    if let refusal { throw refusal }
    return NativeMemoryLease(id: id, bytes: requested, hostBytes: host, governor: self)
  }

  // MARK: - JustFit PhaseSwap / KVExec bounded-workspace budget (AX-8)

  /// The bounded unified-memory workspace a `KVExec` prefill may touch at once. Never more than
  /// `requested`, the unspent budget, and what macOS can hand out now without swapping. The planner
  /// uses this to compute an exact chunk size and a bounded scratch so a 128K–262K context executes
  /// without OOM or worst-case peak allocation (specs/justfit-phaseswap-kvexec.md).
  func kvExecWorkspaceCeiling(requested: UInt64) -> UInt64 {
    let snapshot = lock.withLock {
      (budget: min(budget.usableBytes, configuredWiredLimitBytes ?? budget.usableBytes),
        reserved: reservations.values.reduce(0, +))
    }
    let unreserved = snapshot.budget > snapshot.reserved ? snapshot.budget - snapshot.reserved : 0
    let system = systemAvailable() ?? unreserved
    return min(requested, min(unreserved, system))
  }

  /// Reserves vision-tower residency for a multimodal turn. The `PhaseSwap` controller releases the
  /// lease once image embeddings are projected, so long text decode runs with the vision tower out of
  /// the working set (specs/justfit-phaseswap-kvexec.md).
  func reserveVisionTower(bytes: UInt64, job: String) throws -> NativeMemoryLease {
    try reserveModelMemory(
      .init(weightsBytes: bytes), job: job,
      advice: "The vision tower is resident only while images are being projected; PhaseSwap releases it for text decode.")
  }

  fileprivate func release(_ id: UUID) {
    lock.withLock { _ = reservations.removeValue(forKey: id); _ = hostReservations.removeValue(forKey: id) }
  }

  /// Memory macOS can give a new allocation without swapping, from `host_statistics64`.
  static func systemReclaimableBytes() -> UInt64? { systemPageBytes()?.reclaimable }

  /// Reclaimable bytes (as above), unallocated (free + speculative) bytes and wired bytes.
  static func systemPageBytes() -> (reclaimable: UInt64, free: UInt64, wired: UInt64)? {
    var statistics = vm_statistics64()
    var count = mach_msg_type_number_t(
      MemoryLayout<vm_statistics64_data_t>.size / MemoryLayout<integer_t>.size)
    let result = withUnsafeMutablePointer(to: &statistics) {
      $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
        host_statistics64(mach_host_self(), HOST_VM_INFO64, $0, &count)
      }
    }
    guard result == KERN_SUCCESS else { return nil }
    var pageSize: vm_size_t = 0
    guard host_page_size(mach_host_self(), &pageSize) == KERN_SUCCESS else { return nil }
    let reclaimable = UnifiedMemoryPages.reclaimableBytes(
      free: UInt64(statistics.free_count), inactive: UInt64(statistics.inactive_count),
      purgeable: UInt64(statistics.purgeable_count), speculative: UInt64(statistics.speculative_count),
      fileBacked: UInt64(statistics.external_page_count), pageSize: UInt64(pageSize))
    let free = (UInt64(statistics.free_count) + UInt64(statistics.speculative_count))
      .multipliedReportingOverflow(by: UInt64(pageSize))
    let wired = UInt64(statistics.wire_count).multipliedReportingOverflow(by: UInt64(pageSize))
    return (reclaimable, free.overflow ? .max : free.partialValue, wired.overflow ? .max : wired.partialValue)
  }
}

/// A reservation with the governor. It ends when the last reference goes away, which callers
/// arrange to happen only after the memory it covered has been released.
final class NativeMemoryLease: @unchecked Sendable {
  private let id: UUID
  private let governor: EngineGovernor
  /// Immutable admission amount, for truthful retained-cache statistics.
  let bytes: UInt64
  /// Host-side admission amount (outside Metal's working set).
  let hostBytes: UInt64
  fileprivate init(id: UUID, bytes: UInt64, hostBytes: UInt64 = 0, governor: EngineGovernor) {
    self.id = id; self.bytes = bytes; self.hostBytes = hostBytes; self.governor = governor
  }
  deinit { governor.release(id) }
}
