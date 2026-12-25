// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The dedicated pinned FIM sidecar slot (row 3360, specs/orvlet-engine.md, "FIM sidecar slot").
///
/// A lightweight FIM model (Wisp-2.1 0.5B/1.5B, about 1.2–4 GB) may stay resident next to the
/// primary coding agent when dynamic headroom allows:
/// `agent weights + agent KV + fimSidecar + Metal overhead <= 80% of recommendedMaxWorkingSetSize`.
/// The agent always has precedence: under `.warning` or `.critical` memory pressure the sidecar is
/// evicted before any agent KV, and on Macs below 24 GB the engine serves one slot only and says so.
/// FIM prefill runs in chunks of at most 512 tokens so the agent's decode can preempt between chunks.
enum EngineFIMSidecarSlot {
  /// Admission ceiling: 80% of Metal's recommended working set.
  static let headroomNumerator: UInt64 = 4
  static let headroomDenominator: UInt64 = 5
  /// Below this much physical memory the engine never co-locates a sidecar.
  static let minimumCoResidentPhysicalBytes: UInt64 = 24 << 30
  /// Cooperative preemption bound for FIM prefill chunks (tokens).
  static let maxPrefillChunk = 512
  static let prefillChunkGranularity = 32

  /// What a co-resident admission needs to know, all in bytes.
  struct Request: Equatable, Sendable {
    var agentWeightsBytes: UInt64
    var agentKVBytes: UInt64
    var sidecarBytes: UInt64
    var metalOverheadBytes: UInt64 = 0
    var prefillChunk: Int? = nil
  }

  enum Mode: String, Codable, Sendable, Equatable {
    /// Agent and sidecar are both resident.
    case coResident = "co-resident"
    /// The Mac or the current headroom allows only the agent; FIM shares the agent's slot.
    case singleSlot = "single-slot"
    /// Memory pressure evicted (or refused) the sidecar; the agent keeps its KV.
    case evicted
  }

  /// The admission result, reported in `status` so the menu bar can disclose single-slot serving.
  struct Decision: Codable, Equatable, Sendable {
    let mode: Mode
    let ceilingBytes: UInt64
    let requiredBytes: UInt64
    let prefillChunk: Int
    let disclosure: String?
    var admitted: Bool { mode == .coResident }
  }

  /// Snapshot reported on `EngineStatus.fimSidecar` for the dedicated pinned FIM sidecar slot.
  struct Status: Codable, Equatable, Sendable {
    let modelId: String?
    let mode: Mode
    let ceilingBytes: UInt64
    let requiredBytes: UInt64
    let prefillChunk: Int
    let residentBytes: UInt64
    let disclosure: String?
    var admitted: Bool { mode == .coResident }
  }

  /// The co-resident ceiling for a budget: 80% of the recommended working set, or of the usable
  /// budget when Metal does not report one.
  static func ceilingBytes(for budget: NativeMemoryBudget) -> UInt64 {
    let workingSet = budget.recommendedGPUBytes > 0 ? budget.recommendedGPUBytes : budget.usableBytes
    return workingSet / headroomDenominator * headroomNumerator
      + (workingSet % headroomDenominator) * headroomNumerator / headroomDenominator
  }

  /// The FIM prefill chunk: never above 512 tokens, a multiple of 32, at least 32.
  static func preemptionChunk(requested: Int?) -> Int {
    let wanted = min(requested ?? maxPrefillChunk, maxPrefillChunk)
    return max(prefillChunkGranularity, wanted / prefillChunkGranularity * prefillChunkGranularity)
  }

  /// Decides whether the sidecar may be resident next to the agent. Pure.
  static func admit(_ request: Request, budget: NativeMemoryBudget, pressure: EngineMemoryPressureLevel) -> Decision {
    let ceiling = ceilingBytes(for: budget)
    let chunk = preemptionChunk(requested: request.prefillChunk)
    let parts = [request.agentWeightsBytes, request.agentKVBytes, request.sidecarBytes, request.metalOverheadBytes]
    var required: UInt64 = 0
    var overflow = false
    for part in parts {
      let sum = required.addingReportingOverflow(part)
      required = sum.partialValue
      overflow = overflow || sum.overflow
    }
    if overflow { required = .max }
    func decision(_ mode: Mode, _ disclosure: String?) -> Decision {
      Decision(mode: mode, ceilingBytes: ceiling, requiredBytes: required, prefillChunk: chunk, disclosure: disclosure)
    }
    if pressure != .normal {
      return decision(.evicted,
        "FIM sidecar paused: macOS reports \(pressure == .critical ? "critical" : "elevated") memory pressure, so the coding agent keeps its memory.")
    }
    if budget.physicalBytes < minimumCoResidentPhysicalBytes {
      let gb = budget.physicalBytes >> 30
      return decision(.singleSlot,
        "Single-slot serving: this \(gb) GB Mac keeps one model resident, so FIM completions share the coding agent's slot.")
    }
    guard required <= ceiling else {
      return decision(.singleSlot,
        "Single-slot serving: the coding agent, its context and the FIM sidecar need more than 80% of the GPU working set.")
    }
    return decision(.coResident, nil)
  }

  /// What memory pressure releases, in order. The sidecar always goes first; agent KV is touched only
  /// under critical pressure, and only after the sidecar.
  enum EvictionTarget: String, Equatable, Sendable {
    case fimSidecar
    case agentKV
  }

  static func evictionOrder(for pressure: EngineMemoryPressureLevel) -> [EvictionTarget] {
    switch pressure {
    case .normal: return []
    case .warning: return [.fimSidecar]
    case .critical: return [.fimSidecar, .agentKV]
    }
  }
}

/// The resident sidecar's lease and its pressure hook. One per engine; the governor calls `evict`
/// before every other pressure releaser.
final class EngineFIMSidecarResidency: @unchecked Sendable {
  private let lock = NSLock()
  private var lease: NativeMemoryLease?
  private var boundBytes: UInt64 = 0
  private var modelID: String?
  private var last: EngineFIMSidecarSlot.Decision?
  private var releaserID: UUID?
  private weak var governor: EngineGovernor?
  private let onEvict: @Sendable () -> Void
  private var onEvictModel: (@Sendable (String?) -> Void)?

  init(governor: EngineGovernor, onEvict: @escaping @Sendable () -> Void = {}) {
    self.governor = governor
    self.onEvict = onEvict
    releaserID = governor.addLeadingPressureReleaser { [weak self] _ in self?.evict() ?? 0 }
  }

  deinit {
    if let releaserID { governor?.removePressureReleaser(releaserID) }
  }

  func setOnEvictModel(_ handler: (@Sendable (String?) -> Void)?) {
    lock.withLock { onEvictModel = handler }
  }

  var isResident: Bool { lock.withLock { lease != nil || boundBytes > 0 } }
  var residentModelID: String? { lock.withLock { (lease != nil || boundBytes > 0) ? modelID : nil } }
  var residentBytes: UInt64 { lock.withLock { lease?.bytes ?? boundBytes } }
  var decision: EngineFIMSidecarSlot.Decision? { lock.withLock { last } }

  var status: EngineFIMSidecarSlot.Status? {
    lock.withLock {
      guard let last else { return nil }
      let bytes = lease?.bytes ?? boundBytes
      let activeID = (lease != nil || boundBytes > 0) ? modelID : nil
      return EngineFIMSidecarSlot.Status(
        modelId: activeID,
        mode: last.mode,
        ceilingBytes: last.ceilingBytes,
        requiredBytes: last.requiredBytes,
        prefillChunk: last.prefillChunk,
        residentBytes: bytes,
        disclosure: last.disclosure
      )
    }
  }

  /// Admits and reserves the sidecar, or records why it stays single-slot. Never displaces the agent.
  @discardableResult
  func admit(
    _ request: EngineFIMSidecarSlot.Request,
    modelID: String? = nil,
    job: String = "fimSidecar"
  ) throws -> EngineFIMSidecarSlot.Decision {
    guard let governor else { throw CoreFailure(code: "engine_unavailable", message: "The engine governor is gone.") }
    let decision = governor.fimSidecarDecision(request)
    // Release any earlier sidecar first so a re-admission never counts it twice.
    lock.withLock {
      lease = nil
      boundBytes = 0
      self.modelID = nil
    }
    var reserved: NativeMemoryLease?
    if decision.admitted {
      do {
        reserved = try governor.reserveModelMemory(
          .init(weightsBytes: request.sidecarBytes), job: job,
          advice: "The FIM sidecar is optional; FIM completions fall back to the coding agent's slot.")
      } catch {
        let pressure = EngineMemoryPressureLevel(rawLevel: governor.systemConditions.memoryPressure)
        let fallbackMode: EngineFIMSidecarSlot.Mode = pressure == .normal ? .singleSlot : .evicted
        lock.withLock {
          last = EngineFIMSidecarSlot.Decision(
            mode: fallbackMode,
            ceilingBytes: decision.ceilingBytes,
            requiredBytes: decision.requiredBytes,
            prefillChunk: decision.prefillChunk,
            disclosure: (error as? CoreFailure)?.message ?? error.localizedDescription
          )
        }
        throw error
      }
    }
    lock.withLock {
      lease = reserved
      boundBytes = 0
      self.modelID = decision.admitted ? modelID : nil
      last = decision
    }
    return decision
  }

  /// Binds a real resident `EngineModelSlot` whose own `NativeMLXEngine` already holds its memory
  /// lease on `EngineGovernor`, avoiding double-reservation while keeping leading pressure eviction active.
  func bindSlot(modelID: String, residentBytes: UInt64, decision: EngineFIMSidecarSlot.Decision) {
    lock.withLock {
      lease = nil
      self.modelID = modelID
      self.boundBytes = residentBytes
      self.last = decision
    }
  }

  /// Records a non-admitted decision (such as single-slot disclosure) without touching the primary agent.
  func recordDecision(_ decision: EngineFIMSidecarSlot.Decision) {
    lock.withLock {
      lease = nil
      boundBytes = 0
      modelID = nil
      last = decision
    }
  }

  /// Clean explicit unload (not memory pressure): drops any lease and clears all sidecar state.
  @discardableResult
  func unload() -> (modelID: String?, releasedBytes: UInt64) {
    lock.withLock {
      let released = lease?.bytes ?? boundBytes
      let removedID = modelID
      lease = nil
      boundBytes = 0
      modelID = nil
      last = nil
      return (removedID, released)
    }
  }

  /// Drops the sidecar's lease under memory pressure; returns the bytes released (zero when nothing was resident).
  @discardableResult
  func evict() -> UInt64 {
    let result: (released: UInt64, evictedID: String?, modelHandler: (@Sendable (String?) -> Void)?) = lock.withLock {
      let released = lease?.bytes ?? boundBytes
      guard released > 0 else { return (0, nil, nil) }
      let evictedID = modelID
      self.lease = nil
      self.boundBytes = 0
      self.modelID = nil
      if let last {
        self.last = EngineFIMSidecarSlot.Decision(
          mode: .evicted, ceilingBytes: last.ceilingBytes, requiredBytes: last.requiredBytes,
          prefillChunk: last.prefillChunk,
          disclosure: "FIM sidecar evicted under memory pressure; the coding agent kept its context.")
      }
      return (released, evictedID, onEvictModel)
    }
    if result.released > 0 {
      onEvict()
      result.modelHandler?(result.evictedID)
    }
    return result.released
  }
}

extension EngineGovernor {
  /// The sidecar admission against this governor's budget and the current memory pressure.
  func fimSidecarDecision(_ request: EngineFIMSidecarSlot.Request) -> EngineFIMSidecarSlot.Decision {
    EngineFIMSidecarSlot.admit(
      request, budget: budget, pressure: EngineMemoryPressureLevel(rawLevel: systemConditions.memoryPressure))
  }
}
