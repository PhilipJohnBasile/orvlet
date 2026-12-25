// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Dispatch
import Foundation
import Metal

/// Power-aware GPU clock keep-alive for long-context split decode
/// (`specs/hybrid-ane-gpu-acceleration.md`).
///
/// Owns an isolated secondary `MTLCommandQueue` (`keepAliveQueue`) running a lightweight
/// 1-simdgroup compute kernel (`orvlet_gpu_clock_keepalive_v1`) only during long-context split
/// decode above `splitThresholdTokens` (default 65,200). Automatically disarms after `holdMs`
/// (default 60 ms) for 0 W idle power, and is strictly governed by `EnginePowerPolicy`.
final class NativeGPUClockKeepAlive: @unchecked Sendable {
  static let shared = NativeGPUClockKeepAlive()

  static let defaultSplitThresholdTokens = 65_200
  static let defaultHoldMs = 60
  static let holdMsRange = 5...5_000

  struct PolicyDecision: Equatable, Sendable {
    let allowed: Bool
    let suppressedReason: String?
  }

  struct TelemetrySnapshot: Codable, Equatable, Sendable {
    let active: Bool
    let enabled: Bool
    let holdMs: Int
    let splitThresholdTokens: Int
    let dispatchCount: Int
    let suppressedReason: String?
  }

  private static let kernelSource = """
    #include <metal_stdlib>
    using namespace metal;
    kernel void orvlet_gpu_clock_keepalive_v1(
      device uint* sink [[buffer(0)]],
      constant uint& iterations [[buffer(1)]],
      uint tid [[thread_position_in_grid]]
    ) {
      uint acc = tid ^ 0x9E3779B9u;
      for (uint i = 0; i < iterations; i++) {
        acc = (acc * 1664525u + 1013904223u) ^ (acc >> 13);
      }
      if (tid == 0) { sink[0] = acc; }
    }
    """

  private let lock = NSLock()
  private let queue = DispatchQueue(label: "com.orvlet.engine.gpu.keepalive", qos: .userInteractive)
  private let device: (any MTLDevice)?
  private let keepAliveQueue: (any MTLCommandQueue)?
  private let pipeline: (any MTLComputePipelineState)?
  private let sinkBuffer: (any MTLBuffer)?

  private var enabled: Bool
  private var holdMs: Int
  private var splitThresholdTokens: Int
  private var active = false
  private var dispatchCount = 0
  private var inFlight = false
  private var lastContextTokens = 0
  private var lastSuppressedReason: String?
  private var deadline = DispatchTime(uptimeNanoseconds: 0)
  private var timer: DispatchSourceTimer?
  private let powerModeProvider: @Sendable () -> EnginePowerMode
  private let powerConditionsProvider: @Sendable () -> EnginePowerConditions

  init(
    device: (any MTLDevice)? = MTLCreateSystemDefaultDevice(),
    enabled: Bool = true,
    holdMs: Int? = nil,
    splitThresholdTokens: Int = defaultSplitThresholdTokens,
    environment: [String: String] = ProcessInfo.processInfo.environment,
    powerModeProvider: @escaping @Sendable () -> EnginePowerMode = { EnginePower.shared.status.mode },
    powerConditionsProvider: @escaping @Sendable () -> EnginePowerConditions = { EnginePower.shared.status.conditions }
  ) {
    self.device = device
    self.enabled = enabled
    self.holdMs = Self.resolvedHoldMs(explicit: holdMs, environment: environment)
    self.splitThresholdTokens = max(1, splitThresholdTokens)
    self.powerModeProvider = powerModeProvider
    self.powerConditionsProvider = powerConditionsProvider

    if let device, let commandQueue = device.makeCommandQueue() {
      commandQueue.label = "com.orvlet.engine.gpu.clock-keepalive"
      self.keepAliveQueue = commandQueue
      if let library = try? device.makeLibrary(source: Self.kernelSource, options: nil),
        let function = library.makeFunction(name: "orvlet_gpu_clock_keepalive_v1"),
        let state = try? device.makeComputePipelineState(function: function) {
        self.pipeline = state
        self.sinkBuffer = device.makeBuffer(length: MemoryLayout<UInt32>.size, options: .storageModeShared)
      } else {
        self.pipeline = nil
        self.sinkBuffer = nil
      }
    } else {
      self.keepAliveQueue = nil
      self.pipeline = nil
      self.sinkBuffer = nil
    }
  }

  deinit {
    stop()
  }

  /// Resolves hold duration from explicit override or `ORVLET_ENGINE_GPU_KEEPALIVE_HOLD_MS`.
  static func resolvedHoldMs(explicit: Int?, environment: [String: String] = ProcessInfo.processInfo.environment) -> Int {
    let raw = explicit ?? environment["ORVLET_ENGINE_GPU_KEEPALIVE_HOLD_MS"].flatMap(Int.init) ?? defaultHoldMs
    return min(max(raw, holdMsRange.lowerBound), holdMsRange.upperBound)
  }

  /// Pure policy evaluation governed strictly by `EnginePowerMode`, `EnginePowerConditions`,
  /// split-decode threshold, and user enabled toggle.
  static func evaluatePolicy(
    enabled: Bool,
    contextTokens: Int,
    splitThresholdTokens: Int = defaultSplitThresholdTokens,
    mode: EnginePowerMode,
    conditions: EnginePowerConditions
  ) -> PolicyDecision {
    if !enabled {
      return PolicyDecision(allowed: false, suppressedReason: "disabled")
    }
    if contextTokens < splitThresholdTokens {
      return PolicyDecision(allowed: false, suppressedReason: "below-split-threshold")
    }
    if mode == .quiet {
      return PolicyDecision(allowed: false, suppressedReason: "power-mode-quiet")
    }
    if conditions.lowPowerMode {
      return PolicyDecision(allowed: false, suppressedReason: "low-power-mode")
    }
    if conditions.powerSource == .battery && mode != .performance {
      return PolicyDecision(allowed: false, suppressedReason: "on-battery")
    }
    if conditions.thermalState >= 1 && mode != .performance {
      return PolicyDecision(allowed: false, suppressedReason: "thermal-pressure")
    }
    return PolicyDecision(allowed: true, suppressedReason: nil)
  }

  /// Live runtime toggle without restarting the engine.
  func setEnabled(_ value: Bool) {
    var timerToCancel: DispatchSourceTimer?
    lock.withLock {
      enabled = value
      if !value {
        active = false
        lastSuppressedReason = "disabled"
        timerToCancel = timer
        timer = nil
      }
    }
    timerToCancel?.cancel()
  }

  /// Updates hold duration live (clamped to `holdMsRange`).
  func setHoldMs(_ value: Int) {
    lock.withLock {
      holdMs = min(max(value, Self.holdMsRange.lowerBound), Self.holdMsRange.upperBound)
    }
  }

  /// True when this instance owns a ready isolated secondary `MTLCommandQueue` and compute pipeline.
  var isMetalReady: Bool {
    keepAliveQueue != nil && pipeline != nil && sinkBuffer != nil
  }

  /// Signals active long-context split decode work at `contextTokens`. Evaluates `EnginePowerPolicy`;
  /// when allowed, arms the secondary command queue for `holdMs` and dispatches one 1-simdgroup
  /// micro-work kernel. Auto-sleeps after `holdMs` with zero idle overhead.
  @discardableResult
  func pulse(
    contextTokens: Int,
    mode: EnginePowerMode? = nil,
    conditions: EnginePowerConditions? = nil
  ) -> PolicyDecision {
    let resolvedMode = mode ?? powerModeProvider()
    let resolvedConditions = conditions ?? powerConditionsProvider()

    var shouldDispatch = false
    var timerToCancel: DispatchSourceTimer?
    var needTimer = false
    var resolvedHold = Self.defaultHoldMs

    let decision: PolicyDecision = lock.withLock {
      lastContextTokens = contextTokens
      resolvedHold = holdMs
      let result = Self.evaluatePolicy(
        enabled: enabled,
        contextTokens: contextTokens,
        splitThresholdTokens: splitThresholdTokens,
        mode: resolvedMode,
        conditions: resolvedConditions)
      if !result.allowed {
        active = false
        lastSuppressedReason = result.suppressedReason
        timerToCancel = timer
        timer = nil
        return result
      }
      active = true
      lastSuppressedReason = nil
      deadline = .now() + .milliseconds(resolvedHold)
      if !inFlight {
        inFlight = true
        shouldDispatch = true
      }
      if timer == nil { needTimer = true }
      return result
    }

    timerToCancel?.cancel()
    if shouldDispatch {
      dispatchMicroWork()
    }
    if needTimer {
      startAutoSleepTimer(holdMs: resolvedHold)
    }
    return decision
  }

  /// Disarms immediately and cancels any pending timer.
  func stop() {
    let timerToCancel: DispatchSourceTimer? = lock.withLock {
      active = false
      let t = timer
      timer = nil
      return t
    }
    timerToCancel?.cancel()
  }

  /// Thread-safe telemetry snapshot for `EngineStatus` and tests.
  func telemetry(
    mode: EnginePowerMode? = nil,
    conditions: EnginePowerConditions? = nil
  ) -> TelemetrySnapshot {
    let resolvedMode = mode ?? powerModeProvider()
    let resolvedConditions = conditions ?? powerConditionsProvider()
    return lock.withLock {
      let reason: String?
      if active {
        reason = nil
      } else if let recorded = lastSuppressedReason {
        reason = recorded
      } else {
        reason = Self.evaluatePolicy(
          enabled: enabled,
          contextTokens: lastContextTokens,
          splitThresholdTokens: splitThresholdTokens,
          mode: resolvedMode,
          conditions: resolvedConditions).suppressedReason
      }
      return TelemetrySnapshot(
        active: active,
        enabled: enabled,
        holdMs: holdMs,
        splitThresholdTokens: splitThresholdTokens,
        dispatchCount: dispatchCount,
        suppressedReason: reason)
    }
  }

  private func startAutoSleepTimer(holdMs: Int) {
    let intervalMs = max(5, min(15, holdMs / 3))
    let source = DispatchSource.makeTimerSource(queue: queue)
    source.schedule(deadline: .now() + .milliseconds(intervalMs), repeating: .milliseconds(intervalMs), leeway: .milliseconds(2))
    source.setEventHandler { [weak self] in
      self?.onTimerTick()
    }
    let installed: Bool = lock.withLock {
      guard active, timer == nil else { return false }
      timer = source
      return true
    }
    if installed {
      source.resume()
    } else {
      source.cancel()
    }
  }

  private func onTimerTick() {
    let resolvedMode = powerModeProvider()
    let resolvedConditions = powerConditionsProvider()
    var timerToCancel: DispatchSourceTimer?
    var shouldDispatch = false

    lock.withLock {
      guard active else {
        timerToCancel = timer
        timer = nil
        return
      }
      if DispatchTime.now() >= deadline {
        active = false
        timerToCancel = timer
        timer = nil
        return
      }
      let policy = Self.evaluatePolicy(
        enabled: enabled,
        contextTokens: lastContextTokens,
        splitThresholdTokens: splitThresholdTokens,
        mode: resolvedMode,
        conditions: resolvedConditions)
      if !policy.allowed {
        active = false
        lastSuppressedReason = policy.suppressedReason
        timerToCancel = timer
        timer = nil
        return
      }
      if !inFlight {
        inFlight = true
        shouldDispatch = true
      }
    }

    timerToCancel?.cancel()
    if shouldDispatch {
      dispatchMicroWork()
    }
  }

  private func dispatchMicroWork() {
    guard let keepAliveQueue, let pipeline, let sinkBuffer,
      let commandBuffer = keepAliveQueue.makeCommandBuffer(),
      let encoder = commandBuffer.makeComputeCommandEncoder()
    else {
      lock.withLock { inFlight = false }
      return
    }
    commandBuffer.label = "orvlet.gpu.keepalive"
    var iterations: UInt32 = 256
    encoder.setComputePipelineState(pipeline)
    encoder.setBuffer(sinkBuffer, offset: 0, index: 0)
    encoder.setBytes(&iterations, length: MemoryLayout<UInt32>.size, index: 1)
    let simdWidth = min(32, pipeline.threadExecutionWidth)
    encoder.dispatchThreads(MTLSize(width: simdWidth, height: 1, depth: 1),
      threadsPerThreadgroup: MTLSize(width: simdWidth, height: 1, depth: 1))
    encoder.endEncoding()
    commandBuffer.addCompletedHandler { [weak self] _ in
      self?.lock.withLock { self?.inFlight = false }
    }
    lock.withLock { dispatchCount += 1 }
    commandBuffer.commit()
  }
}
