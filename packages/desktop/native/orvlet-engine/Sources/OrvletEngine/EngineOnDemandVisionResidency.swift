// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

// Dynamic On-Demand Vision Encoder Residency (`specs/on-demand-vision-residency.md`):
// - Keeps MLX vision towers and GGUF `mmproj` projectors at 0 resident GPU/unified bytes during text-only turns
// - Loads on first image arrival, pins residency for the active image turn
// - Evicts back to 0 bytes after idle TTL or memory pressure without corrupting active text KV caches
// - Reports residency state and reclaimed-bytes telemetry in `EngineStatus`

enum OnDemandVisionResidencyMode: String, Codable, Sendable, Equatable {
  case alwaysResident
  case onDemand
  case autoTightFit
}

enum OnDemandVisionResidencyState: String, Codable, Sendable, Equatable {
  case unloaded
  case loading
  case resident
  case evicted
}

enum OnDemandVisionBackend: String, Codable, Sendable, Equatable {
  case mlx
  case gguf
}

enum OnDemandVisionEvictionReason: String, Codable, Sendable, Equatable {
  case idleTTL = "idle_ttl"
  case memoryPressureWarning = "memory_pressure_warning"
  case memoryPressureCritical = "memory_pressure_critical"
  case manual = "manual"
}

struct OnDemandVisionResidencyPolicy: Codable, Sendable, Equatable {
  static let defaultIdleEvictSeconds: Double = 60.0
  static let minimumIdleEvictSeconds: Double = 0.05
  static let maximumIdleEvictSeconds: Double = 86_400.0
  static let defaultTightFitHeadroomRatio: Double = 0.25
  static let defaultMinimumHeadroomBytes: UInt64 = 4 * 1024 * 1024 * 1024

  var mode: OnDemandVisionResidencyMode
  var idleEvictSeconds: Double
  var tightFitHeadroomRatio: Double
  var minimumHeadroomBytes: UInt64

  static let defaultPolicy = OnDemandVisionResidencyPolicy(
    mode: .autoTightFit,
    idleEvictSeconds: defaultIdleEvictSeconds,
    tightFitHeadroomRatio: defaultTightFitHeadroomRatio,
    minimumHeadroomBytes: defaultMinimumHeadroomBytes
  )

  init(
    mode: OnDemandVisionResidencyMode = .autoTightFit,
    idleEvictSeconds: Double = defaultIdleEvictSeconds,
    tightFitHeadroomRatio: Double = defaultTightFitHeadroomRatio,
    minimumHeadroomBytes: UInt64 = defaultMinimumHeadroomBytes
  ) {
    self.mode = mode
    self.idleEvictSeconds = idleEvictSeconds
    self.tightFitHeadroomRatio = tightFitHeadroomRatio
    self.minimumHeadroomBytes = minimumHeadroomBytes
  }

  private enum CodingKeys: String, CodingKey {
    case mode, idleEvictSeconds, tightFitHeadroomRatio, minimumHeadroomBytes
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    mode = try c.decodeIfPresent(OnDemandVisionResidencyMode.self, forKey: .mode) ?? .autoTightFit
    idleEvictSeconds = try c.decodeIfPresent(Double.self, forKey: .idleEvictSeconds) ?? Self.defaultIdleEvictSeconds
    tightFitHeadroomRatio = try c.decodeIfPresent(Double.self, forKey: .tightFitHeadroomRatio) ?? Self.defaultTightFitHeadroomRatio
    minimumHeadroomBytes = try c.decodeIfPresent(UInt64.self, forKey: .minimumHeadroomBytes) ?? Self.defaultMinimumHeadroomBytes
  }

  func validated() throws -> Self {
    guard idleEvictSeconds.isFinite,
      (Self.minimumIdleEvictSeconds...Self.maximumIdleEvictSeconds).contains(idleEvictSeconds) else {
      throw CoreFailure(
        code: "invalid_input",
        message: "visionResidencyPolicy.idleEvictSeconds must be from \(Self.minimumIdleEvictSeconds) to \(Self.maximumIdleEvictSeconds) seconds."
      )
    }
    guard tightFitHeadroomRatio.isFinite, (0.0...0.95).contains(tightFitHeadroomRatio) else {
      throw CoreFailure(
        code: "invalid_input",
        message: "visionResidencyPolicy.tightFitHeadroomRatio must be from 0.0 to 0.95."
      )
    }
    return self
  }

  /// Decides whether a multimodal model with `visionWeightsBytes` should keep its vision encoder
  /// unloaded until image arrival and evict it when idle or under memory pressure.
  func shouldUseOnDemand(
    totalModelBytes: UInt64,
    visionWeightsBytes: UInt64,
    budgetBytes: UInt64,
    availableBytes: UInt64? = nil
  ) -> Bool {
    guard visionWeightsBytes > 0 else { return false }
    switch mode {
    case .alwaysResident:
      return false
    case .onDemand:
      return true
    case .autoTightFit:
      if budgetBytes == 0 || totalModelBytes >= budgetBytes { return true }
      let remaining = budgetBytes - totalModelBytes
      let ratioFloor = UInt64((Double(budgetBytes) * tightFitHeadroomRatio).rounded(.up))
      if remaining < max(minimumHeadroomBytes, ratioFloor) { return true }
      if let availableBytes {
        let (needed, overflow) = totalModelBytes.addingReportingOverflow(minimumHeadroomBytes)
        if overflow || needed > availableBytes { return true }
      }
      return false
    }
  }
}

struct OnDemandVisionResidencyTelemetry: Codable, Sendable, Equatable {
  let policy: OnDemandVisionResidencyMode
  let effectiveOnDemand: Bool
  let backend: OnDemandVisionBackend
  let state: OnDemandVisionResidencyState
  let idleEvictSeconds: Double
  let visionWeightsBytes: UInt64
  let residentBytes: UInt64
  let peakResidentBytes: UInt64
  let reclaimedBytes: UInt64
  let loadCount: Int
  let evictionCount: Int
  let lastUsedAt: Double?
  let lastReloadLatencyMs: Double?
  let lastEvictionReason: OnDemandVisionEvictionReason?
}

/// Type-erased reporting and memory-pressure hook owned by `NativeMLXEngine`.
protocol OnDemandVisionResidencyManaging: AnyObject, Sendable {
  var effectiveOnDemand: Bool { get }
  var telemetry: OnDemandVisionResidencyTelemetry { get }
  @discardableResult
  func evictForMemoryPressure(level: EngineMemoryPressureLevel) -> (evicted: Bool, reclaimedBytes: UInt64, deferred: Bool)
  @discardableResult
  func evictIfIdle(reason: OnDemandVisionEvictionReason) -> UInt64
  func shutdown()
}

/// Owns the residency lifecycle of one multimodal model's vision encoder (MLX vision container or
/// GGUF `mmproj` projector). Thread-safe via `NSLock`; never touches active text KV caches.
final class EngineOnDemandVisionResidencyController<Resource: Sendable>: OnDemandVisionResidencyManaging, @unchecked Sendable {
  let policy: OnDemandVisionResidencyPolicy
  let effectiveOnDemand: Bool
  let backend: OnDemandVisionBackend
  let visionWeightsBytes: UInt64

  private let mount: @Sendable () async throws -> Resource
  private let unmount: @Sendable (Resource) -> Void
  private let clock: @Sendable () -> Double
  private let phaseSwap: NativeJustFitPhaseSwapController?

  private let lock = NSLock()
  private var state: OnDemandVisionResidencyState
  private var resource: Resource?
  private var activeImageTurns = 0
  private var residentBytes: UInt64
  private var peakResidentBytes: UInt64
  private var reclaimedBytes: UInt64 = 0
  private var loadCount: Int
  private var evictionCount = 0
  private var lastUsedAt: Double?
  private var lastReloadLatencyMs: Double?
  private var lastEvictionReason: OnDemandVisionEvictionReason?
  private var deferredEvictionReason: OnDemandVisionEvictionReason?
  private var idleGeneration: UInt64 = 0
  private var idleTask: Task<Void, Never>?

  init(
    policy: OnDemandVisionResidencyPolicy,
    effectiveOnDemand: Bool,
    backend: OnDemandVisionBackend,
    visionWeightsBytes: UInt64,
    initialResource: Resource? = nil,
    governor: EngineGovernor? = nil,
    clock: @escaping @Sendable () -> Double = { Date().timeIntervalSince1970 },
    mount: @escaping @Sendable () async throws -> Resource,
    unmount: @escaping @Sendable (Resource) -> Void
  ) {
    self.policy = policy
    self.effectiveOnDemand = effectiveOnDemand
    self.backend = backend
    self.visionWeightsBytes = visionWeightsBytes
    self.clock = clock
    self.phaseSwap = (governor != nil && visionWeightsBytes > 0)
      ? NativeJustFitPhaseSwapController(visionTowerBytes: visionWeightsBytes, governor: governor!)
      : nil
    self.mount = mount
    self.unmount = unmount
    if let initialResource {
      self.resource = initialResource
      self.state = .resident
      self.residentBytes = visionWeightsBytes
      self.peakResidentBytes = visionWeightsBytes
      self.loadCount = 1
      self.lastUsedAt = clock()
    } else {
      self.resource = nil
      self.state = .unloaded
      self.residentBytes = 0
      self.peakResidentBytes = 0
      self.loadCount = 0
      self.lastUsedAt = nil
    }
  }

  deinit {
    let task = lock.withLock { () -> Task<Void, Never>? in
      let current = idleTask
      idleTask = nil
      return current
    }
    task?.cancel()
  }

  var telemetry: OnDemandVisionResidencyTelemetry {
    lock.withLock {
      OnDemandVisionResidencyTelemetry(
        policy: policy.mode,
        effectiveOnDemand: effectiveOnDemand,
        backend: backend,
        state: state,
        idleEvictSeconds: policy.idleEvictSeconds,
        visionWeightsBytes: visionWeightsBytes,
        residentBytes: residentBytes,
        peakResidentBytes: peakResidentBytes,
        reclaimedBytes: reclaimedBytes,
        loadCount: loadCount,
        evictionCount: evictionCount,
        lastUsedAt: lastUsedAt,
        lastReloadLatencyMs: lastReloadLatencyMs,
        lastEvictionReason: lastEvictionReason
      )
    }
  }

  /// Pins residency for an incoming image turn, loading the vision encoder on demand if unloaded or evicted.
  /// Callers must pair every successful return with `endImageTurn()`.
  func beginImageTurn() async throws -> Resource {
    let check: (existing: Resource?, previousState: OnDemandVisionResidencyState) = lock.withLock {
      idleTask?.cancel()
      idleTask = nil
      idleGeneration &+= 1
      activeImageTurns += 1
      if state == .resident, let existing = resource {
        lastUsedAt = clock()
        return (existing, .resident)
      }
      let prior = state
      state = .loading
      return (nil, prior)
    }
    if let existing = check.existing {
      return existing
    }

    let started = ContinuousClock.now
    do {
      if let phaseSwap, phaseSwap.phase == .idle {
        try phaseSwap.beginVisionPrefill(hasImages: true)
      }
      let loaded = try await mount()
      let duration = started.duration(to: .now).components
      let latencyMs = (Double(duration.seconds) + Double(duration.attoseconds) / 1e18) * 1000.0
      lock.withLock {
        resource = loaded
        state = .resident
        residentBytes = visionWeightsBytes
        peakResidentBytes = max(peakResidentBytes, visionWeightsBytes)
        loadCount += 1
        lastReloadLatencyMs = latencyMs
        lastUsedAt = clock()
      }
      return loaded
    } catch {
      phaseSwap?.endTurn()
      lock.withLock {
        activeImageTurns = max(0, activeImageTurns - 1)
        if resource == nil {
          state = check.previousState == .loading ? .unloaded : check.previousState
          residentBytes = 0
        }
      }
      throw error
    }
  }

  /// Releases the active image-turn pin, applying any deferred memory-pressure eviction immediately
  /// or arming the idle TTL timer.
  func endImageTurn() {
    if let phaseSwap, phaseSwap.phase == .visionPrefill {
      try? phaseSwap.completeVisionProjection()
    }
    phaseSwap?.endTurn()
    let action: (evictResource: Resource?, scheduleGeneration: UInt64?) = lock.withLock {
      activeImageTurns = max(0, activeImageTurns - 1)
      lastUsedAt = clock()
      guard activeImageTurns == 0 else { return (nil, nil) }
      if let deferred = deferredEvictionReason {
        deferredEvictionReason = nil
        if effectiveOnDemand, state == .resident, let old = resource {
          idleTask?.cancel()
          idleTask = nil
          idleGeneration &+= 1
          resource = nil
          state = .evicted
          residentBytes = 0
          evictionCount += 1
          reclaimedBytes &+= visionWeightsBytes
          lastEvictionReason = deferred
          return (old, nil)
        }
        return (nil, nil)
      }
      guard effectiveOnDemand, state == .resident else { return (nil, nil) }
      idleTask?.cancel()
      idleGeneration &+= 1
      return (nil, idleGeneration)
    }

    if let old = action.evictResource {
      unmount(old)
      return
    }
    if let expectedGeneration = action.scheduleGeneration {
      scheduleIdleEviction(expectedGeneration: expectedGeneration)
    }
  }

  private func scheduleIdleEviction(expectedGeneration: UInt64) {
    let delaySeconds = max(OnDemandVisionResidencyPolicy.minimumIdleEvictSeconds, policy.idleEvictSeconds)
    let task = Task(priority: .utility) { [weak self] in
      let nanoseconds = UInt64((delaySeconds * 1_000_000_000.0).rounded())
      try? await Task.sleep(nanoseconds: nanoseconds)
      guard !Task.isCancelled, let self else { return }
      _ = self.evictIfIdle(expectedGeneration: expectedGeneration, reason: .idleTTL)
    }
    lock.withLock {
      if idleGeneration == expectedGeneration && activeImageTurns == 0 && state == .resident {
        idleTask = task
      } else {
        task.cancel()
      }
    }
  }

  @discardableResult
  func evictIfIdle(reason: OnDemandVisionEvictionReason = .idleTTL) -> UInt64 {
    evictIfIdle(expectedGeneration: nil, reason: reason)
  }

  @discardableResult
  private func evictIfIdle(expectedGeneration: UInt64?, reason: OnDemandVisionEvictionReason) -> UInt64 {
    let dropped: (resource: Resource, bytes: UInt64)? = lock.withLock {
      guard effectiveOnDemand else { return nil }
      if let expectedGeneration, idleGeneration != expectedGeneration { return nil }
      guard activeImageTurns == 0, state == .resident, let old = resource else { return nil }
      idleTask?.cancel()
      idleTask = nil
      idleGeneration &+= 1
      resource = nil
      state = .evicted
      let freed = residentBytes
      residentBytes = 0
      evictionCount += 1
      reclaimedBytes &+= freed
      lastEvictionReason = reason
      return (old, freed)
    }
    guard let dropped else { return 0 }
    unmount(dropped.resource)
    return dropped.bytes
  }

  @discardableResult
  func evictForMemoryPressure(level: EngineMemoryPressureLevel) -> (evicted: Bool, reclaimedBytes: UInt64, deferred: Bool) {
    guard level != .normal, effectiveOnDemand else { return (false, 0, false) }
    let reason: OnDemandVisionEvictionReason = level == .critical
      ? .memoryPressureCritical : .memoryPressureWarning

    let outcome: (resource: Resource?, freed: UInt64, deferred: Bool) = lock.withLock {
      if activeImageTurns > 0 || state == .loading {
        deferredEvictionReason = reason
        return (nil, 0, true)
      }
      guard state == .resident, let old = resource else {
        return (nil, 0, false)
      }
      idleTask?.cancel()
      idleTask = nil
      idleGeneration &+= 1
      resource = nil
      state = .evicted
      let freed = residentBytes
      residentBytes = 0
      evictionCount += 1
      reclaimedBytes &+= freed
      lastEvictionReason = reason
      return (old, freed, false)
    }

    if let old = outcome.resource {
      unmount(old)
      return (true, outcome.freed, false)
    }
    return (false, 0, outcome.deferred)
  }

  func shutdown() {
    let dropped: Resource? = lock.withLock {
      idleTask?.cancel()
      idleTask = nil
      idleGeneration &+= 1
      activeImageTurns = 0
      deferredEvictionReason = nil
      residentBytes = 0
      let old = resource
      resource = nil
      if old != nil {
        state = .evicted
      }
      return old
    }
    if let dropped {
      unmount(dropped)
    }
  }
}

// MARK: - Backend Builders (MLX Vision & GGUF mmproj Parity)

enum EngineOnDemandVisionResidency {
  /// Returns the byte length of a GGUF `mmproj*.gguf` projector file on disk.
  static func projectorFileBytes(at url: URL) -> UInt64 {
    let resolved = url.resolvingSymlinksInPath()
    guard let attrs = try? FileManager.default.attributesOfItem(atPath: resolved.path),
      let size = attrs[.size] as? NSNumber else { return 0 }
    return size.uint64Value
  }

  /// Creates an MLX on-demand vision controller that mounts the multimodal `ModelContainer` on first
  /// image arrival and drops it back to 0 resident GPU/unified bytes on idle TTL or memory pressure
  /// without disturbing the primary text container or active `NativePromptReuse` KV caches.
  static func makeMLXController(
    selected: LocalMLXModel,
    policy: OnDemandVisionResidencyPolicy,
    effectiveOnDemand: Bool,
    initialContainer: ModelContainer? = nil,
    mountVision: @escaping @Sendable () async throws -> ModelContainer
  ) -> EngineOnDemandVisionResidencyController<ModelContainer> {
    EngineOnDemandVisionResidencyController<ModelContainer>(
      policy: policy,
      effectiveOnDemand: effectiveOnDemand,
      backend: .mlx,
      visionWeightsBytes: selected.visionWeightsBytes,
      initialResource: initialContainer,
      mount: mountVision,
      unmount: { _ in
        Stream.gpu.synchronize()
        Memory.clearCache()
      }
    )
  }

  /// Creates a GGUF `mmproj` on-demand vision controller with attach/detach parity.
  /// Detaching releases llama.cpp's `mtmd_context` via `lab_gguf_model_detach_vision` without
  /// modifying `kept`, `kept_epoch`, or `warm_slots` text KV caches.
  static func makeGGUFController(
    model: NativeGGUFModel,
    projector: URL,
    useGPU: Bool,
    threads: Int?,
    policy: OnDemandVisionResidencyPolicy,
    effectiveOnDemand: Bool,
    initiallyAttached: Bool
  ) -> EngineOnDemandVisionResidencyController<URL> {
    let bytes = projectorFileBytes(at: projector)
    return EngineOnDemandVisionResidencyController<URL>(
      policy: policy,
      effectiveOnDemand: effectiveOnDemand,
      backend: .gguf,
      visionWeightsBytes: bytes,
      initialResource: initiallyAttached ? projector : nil,
      mount: {
        try model.attachVision(projector: projector, useGPU: useGPU, threads: threads)
        return projector
      },
      unmount: { _ in
        model.detachVision()
      }
    )
  }
}
