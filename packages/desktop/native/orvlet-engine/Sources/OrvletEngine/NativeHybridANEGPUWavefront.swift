// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreML
import CoreVideo
import Dispatch
import Foundation
import IOSurface
import Metal
import MLX

// MARK: - Zero-Copy IOSurface Activation Bridge (100% Public CoreVideo / CoreML / Metal APIs)

/// Zero-copy shared activation buffer backed by an `IOSurface`-owned `CVPixelBuffer`, simultaneously
/// exposed as a Core ML `MLMultiArray` and a Metal `MTLBuffer` with zero host copies.
///
/// Uses strictly public `CoreVideo`, `IOSurface`, `CoreML`, and `Metal` APIs — never SIP-off,
/// never root, never private `AppleNeuralEngine` frameworks.
final class IOSurfaceActivationBuffer: @unchecked Sendable {
  let rows: Int
  let columns: Int
  let bytesPerRow: Int
  let pixelBuffer: CVPixelBuffer
  let surface: IOSurfaceRef
  let allocSize: Int

  /// Allocates a 16-bit float (`kCVPixelFormatType_OneComponent16Half`) `IOSurface`-backed
  /// `CVPixelBuffer` compatible with both `MLMultiArray(pixelBuffer:shape:)` and `MTLBuffer(bytesNoCopy:)`.
  init(rows: Int, columns: Int) throws {
    guard rows > 0, columns > 0 else {
      throw CoreFailure(code: "invalid_input", message: "IOSurfaceActivationBuffer needs positive rows and columns.")
    }
    // Round width up to a 32-element (64-byte) boundary when needed? Keep exact columns; CoreVideo aligns bytesPerRow.
    let attributes: [CFString: Any] = [
      kCVPixelBufferIOSurfacePropertiesKey: [:] as [CFString: Any],
      kCVPixelBufferMetalCompatibilityKey: true,
      kCVPixelBufferBytesPerRowAlignmentKey: 64,
    ]
    var created: CVPixelBuffer?
    let status = CVPixelBufferCreate(
      kCFAllocatorDefault,
      columns,
      rows,
      kCVPixelFormatType_OneComponent16Half,
      attributes as CFDictionary,
      &created)
    guard status == kCVReturnSuccess, let buffer = created,
      let rawSurface = CVPixelBufferGetIOSurface(buffer)?.takeUnretainedValue()
    else {
      throw CoreFailure(code: "internal_error", message: "Could not allocate IOSurface-backed CVPixelBuffer (status \(status)).")
    }
    self.rows = rows
    self.columns = columns
    self.pixelBuffer = buffer
    self.surface = rawSurface
    self.bytesPerRow = CVPixelBufferGetBytesPerRow(buffer)
    self.allocSize = IOSurfaceGetAllocSize(rawSurface)
  }

  /// Base address of the underlying `IOSurface` (page-aligned on Apple Silicon).
  var baseAddress: UnsafeMutableRawPointer {
    IOSurfaceGetBaseAddress(surface)
  }

  /// Creates a zero-copy `MLMultiArray` backed directly by this `CVPixelBuffer` (`shape: [1, rows, columns]`).
  func makeMLMultiArray() -> MLMultiArray {
    MLMultiArray(pixelBuffer: pixelBuffer, shape: [1, NSNumber(value: rows), NSNumber(value: columns)])
  }

  /// Creates a zero-copy `MTLBuffer` aliasing the exact physical `IOSurface` pages (`storageModeShared`).
  /// Callers keep `self` alive while the Metal buffer is in use.
  func makeMetalBuffer(device: any MTLDevice) throws -> any MTLBuffer {
    let pageSize = Int(getpagesize())
    let alignedLength = max(pageSize, (allocSize / pageSize) * pageSize)
    guard let mtlBuffer = device.makeBuffer(
      bytesNoCopy: baseAddress,
      length: alignedLength,
      options: .storageModeShared,
      deallocator: nil)
    else {
      throw CoreFailure(code: "internal_error", message: "Could not bind zero-copy MTLBuffer to IOSurface activation buffer.")
    }
    return mtlBuffer
  }

  /// Scoped locked CPU access for deterministic inspection/tests while maintaining IOSurface coherency.
  func withLockedFloat16<T>(_ body: (UnsafeMutablePointer<Float16>, Int) throws -> T) rethrows -> T {
    CVPixelBufferLockBaseAddress(pixelBuffer, [])
    defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, []) }
    let ptr = CVPixelBufferGetBaseAddress(pixelBuffer)!.assumingMemoryBound(to: Float16.self)
    let strideElems = bytesPerRow / MemoryLayout<Float16>.size
    return try body(ptr, strideElems)
  }
}

// MARK: - Wavefront Dependency Schedule & Serialized ANE + Concurrent GPU Executor

/// Configuration for layer-type wavefront pipelining across prompt blocks.
struct HybridWavefrontConfig: Codable, Equatable, Sendable {
  var layers: Int
  var promptTokens: Int
  /// Block length in tokens (64 or 128).
  var blockSize: Int = 64
  /// Coalesce 1 or 2 adjacent blocks per ANE/GPU dispatch when beneficial.
  var coalesceBlocks: Int = 1

  var validatedBlockSize: Int { blockSize >= 128 ? 128 : 64 }
  var validatedCoalesce: Int { coalesceBlocks >= 2 ? 2 : 1 }
}

/// Deterministic prompt block partition for wavefront pipelining.
struct HybridWavefrontSchedule: Equatable, Sendable {
  let layers: Int
  let promptTokens: Int
  let effectiveBlockTokens: Int
  let blockRanges: [Range<Int>]

  static func build(_ config: HybridWavefrontConfig) -> HybridWavefrontSchedule {
    let layers = max(1, config.layers)
    let tokens = max(1, config.promptTokens)
    let baseBlock = config.validatedBlockSize
    let coalesce = config.validatedCoalesce
    let effective = (coalesce == 2 && tokens >= baseBlock * 2) ? (baseBlock * 2) : baseBlock
    var ranges: [Range<Int>] = []
    var start = 0
    while start < tokens {
      let end = min(tokens, start + effective)
      ranges.append(start..<end)
      start = end
    }
    return HybridWavefrontSchedule(
      layers: layers, promptTokens: tokens, effectiveBlockTokens: effective, blockRanges: ranges)
  }
}

/// Auditable execution trace event emitted by `HybridANEGPUWavefrontExecutor`.
struct HybridWavefrontEvent: Codable, Equatable, Sendable {
  enum Lane: String, Codable, Sendable {
    case gpuMixer
    case aneFFN
  }
  let layer: Int
  let block: Int
  let lane: Lane
  let startNs: UInt64
  let endNs: UInt64
}

/// Result & invariants summary from one wavefront execution run.
struct HybridWavefrontRunResult: Codable, Equatable, Sendable {
  let layers: Int
  let blocks: Int
  let promptTokens: Int
  let elapsedSeconds: Double
  let tokensPerSecond: Double
  let maxObservedANEConcurrency: Int
  let overlappedSteps: Int
  let dependencyOrderValid: Bool
  let events: [HybridWavefrontEvent]
}

/// Layer-type wavefront executor:
/// - Metal GPU runs Attention / DeltaNet mixers `(layer L, block k)` as soon as GPU finished
///   `(L, k - 1)` AND ANE finished `(L - 1, k)`.
/// - Core ML ANE runs FFN `(layer L, block k)` strictly serialized (`maxConcurrency == 1` on a
///   dedicated serial `DispatchQueue`, never issuing concurrent calls to one Core ML model)
///   while GPU concurrently advances to `(L, k + 1)` or the next ready layer/block.
final class HybridANEGPUWavefrontExecutor: @unchecked Sendable {
  /// Dedicated strictly-serialized ANE dispatch queue (max concurrency = 1).
  private let aneSerialQueue = DispatchQueue(label: "com.orvlet.engine.hybrid.ane.serial", qos: .userInitiated)
  /// Dedicated GPU mixer lane running concurrently with `aneSerialQueue`.
  private let gpuMixerQueue = DispatchQueue(label: "com.orvlet.engine.hybrid.gpu.mixer", qos: .userInitiated)

  /// Runs a full wavefront over `schedule`, invoking `gpuMixer(layer, block, range)` on the GPU lane
  /// and `aneFFN(layer, block, range)` on the strictly-serialized ANE lane.
  func execute(
    schedule: HybridWavefrontSchedule,
    gpuMixer: @escaping @Sendable (_ layer: Int, _ block: Int, _ tokenRange: Range<Int>) throws -> Void,
    aneFFN: @escaping @Sendable (_ layer: Int, _ block: Int, _ tokenRange: Range<Int>) throws -> Void
  ) throws -> HybridWavefrontRunResult {
    let L = schedule.layers
    let B = schedule.blockRanges.count
    let gpuDone = (0..<L).map { _ in (0..<B).map { _ in DispatchSemaphore(value: 0) } }
    let aneDone = (0..<L).map { _ in (0..<B).map { _ in DispatchSemaphore(value: 0) } }

    final class RunState: @unchecked Sendable {
      let lock = NSLock()
      var events: [HybridWavefrontEvent] = []
      var activeANE = 0
      var maxANE = 0
      var activeGPU = 0
      var overlapped = 0
      var firstError: (any Error)?
      init(capacity: Int) { events.reserveCapacity(capacity) }
    }
    let state = RunState(capacity: L * B * 2)

    let runStart = DispatchTime.now().uptimeNanoseconds
    let group = DispatchGroup()

    // GPU Mixer lane: (L, k) waits for ANE(L - 1, k) and runs sequentially across k, L.
    group.enter()
    gpuMixerQueue.async {
      defer { group.leave() }
      for layer in 0..<L {
        for block in 0..<B {
          if layer > 0 {
            aneDone[layer - 1][block].wait()
          }
          if state.lock.withLock({ state.firstError != nil }) {
            gpuDone[layer][block].signal()
            continue
          }
          let range = schedule.blockRanges[block]
          let t0 = DispatchTime.now().uptimeNanoseconds
          state.lock.withLock {
            state.activeGPU += 1
            if state.activeANE > 0 { state.overlapped += 1 }
          }
          do {
            try gpuMixer(layer, block, range)
          } catch {
            state.lock.withLock { if state.firstError == nil { state.firstError = error } }
          }
          let t1 = DispatchTime.now().uptimeNanoseconds
          state.lock.withLock {
            state.activeGPU -= 1
            state.events.append(HybridWavefrontEvent(
              layer: layer, block: block, lane: .gpuMixer,
              startNs: t0 - runStart, endNs: t1 - runStart))
          }
          gpuDone[layer][block].signal()
        }
      }
    }

    // Serialized ANE FFN lane: (L, k) waits for GPU(L, k) and runs with max concurrency = 1.
    group.enter()
    aneSerialQueue.async {
      defer { group.leave() }
      for layer in 0..<L {
        for block in 0..<B {
          gpuDone[layer][block].wait()
          if state.lock.withLock({ state.firstError != nil }) {
            aneDone[layer][block].signal()
            continue
          }
          let range = schedule.blockRanges[block]
          let t0 = DispatchTime.now().uptimeNanoseconds
          state.lock.withLock {
            state.activeANE += 1
            if state.activeANE > state.maxANE { state.maxANE = state.activeANE }
            if state.activeGPU > 0 { state.overlapped += 1 }
          }
          do {
            try aneFFN(layer, block, range)
          } catch {
            state.lock.withLock { if state.firstError == nil { state.firstError = error } }
          }
          let t1 = DispatchTime.now().uptimeNanoseconds
          state.lock.withLock {
            state.activeANE -= 1
            state.events.append(HybridWavefrontEvent(
              layer: layer, block: block, lane: .aneFFN,
              startNs: t0 - runStart, endNs: t1 - runStart))
          }
          aneDone[layer][block].signal()
        }
      }
    }

    group.wait()
    if let error = state.lock.withLock({ state.firstError }) {
      throw error
    }
    let totalNs = max(1, DispatchTime.now().uptimeNanoseconds - runStart)
    let elapsedSeconds = Double(totalNs) / 1_000_000_000.0
    let (recordedEvents, maxANE, overlapped) = state.lock.withLock {
      (state.events, state.maxANE, state.overlapped)
    }
    let validOrder = Self.verifyDependencies(events: recordedEvents, layers: L, blocks: B)

    return HybridWavefrontRunResult(
      layers: L,
      blocks: B,
      promptTokens: schedule.promptTokens,
      elapsedSeconds: elapsedSeconds,
      tokensPerSecond: Double(schedule.promptTokens) / elapsedSeconds,
      maxObservedANEConcurrency: maxANE,
      overlappedSteps: overlapped,
      dependencyOrderValid: validOrder,
      events: recordedEvents)
  }

  /// Verifies all causal wavefront invariants on the recorded event trace:
  /// 1. `GPU(L, k)` starts after `GPU(L, k-1)` and `ANE(L-1, k)`.
  /// 2. `ANE(L, k)` starts after `GPU(L, k)`.
  /// 3. No two ANE events overlap in time (strictly serialized ANE queue).
  static func verifyDependencies(events: [HybridWavefrontEvent], layers: Int, blocks: Int) -> Bool {
    struct Key: Hashable { let layer: Int; let block: Int; let lane: HybridWavefrontEvent.Lane }
    var map: [Key: HybridWavefrontEvent] = [:]
    for ev in events { map[Key(layer: ev.layer, block: ev.block, lane: ev.lane)] = ev }
    guard map.count == layers * blocks * 2 else { return false }

    for l in 0..<layers {
      for k in 0..<blocks {
        guard let g = map[Key(layer: l, block: k, lane: .gpuMixer)],
          let a = map[Key(layer: l, block: k, lane: .aneFFN)]
        else { return false }
        if a.startNs < g.endNs { return false }
        if k > 0 {
          guard let gPrev = map[Key(layer: l, block: k - 1, lane: .gpuMixer)], g.startNs >= gPrev.endNs else {
            return false
          }
        }
        if l > 0 {
          guard let aPrev = map[Key(layer: l - 1, block: k, lane: .aneFFN)], g.startNs >= aPrev.endNs else {
            return false
          }
        }
      }
    }
    let aneEvents = events.filter { $0.lane == .aneFFN }.sorted { $0.startNs < $1.startNs }
    for idx in 1..<aneEvents.count {
      if aneEvents[idx].startNs < aneEvents[idx - 1].endNs { return false }
    }
    return true
  }

  /// Executes one SPLIT+GPU long-context decode step: ANE runs non-attention FFN on the serial queue
  /// while Metal GPU runs `NativeHybridFP8Attention.gqaHybridAttention` over the live KV cache,
  /// pulsing `NativeGPUClockKeepAlive` under `EnginePowerPolicy`.
  func executeSplitDecodeStep(
    contextTokens: Int,
    queries: MLXArray,
    preparedKV: NativeHybridFP8Attention.PreparedHybridKV,
    scale: Float,
    keepAlive: NativeGPUClockKeepAlive = .shared,
    powerMode: EnginePowerMode? = nil,
    powerConditions: EnginePowerConditions? = nil,
    aneSegment: @escaping @Sendable () throws -> Void
  ) throws -> (attention: NativeHybridFP8Attention.GQAAttentionResult?, keepAliveDecision: NativeGPUClockKeepAlive.PolicyDecision) {
    let decision = keepAlive.pulse(contextTokens: contextTokens, mode: powerMode, conditions: powerConditions)
    final class ErrorBox: @unchecked Sendable {
      let lock = NSLock()
      var error: (any Error)?
    }
    let aneError = ErrorBox()
    let group = DispatchGroup()
    group.enter()
    aneSerialQueue.async {
      defer { group.leave() }
      do { try aneSegment() } catch { aneError.lock.withLock { aneError.error = error } }
    }
    let attn = NativeHybridFP8Attention.gqaHybridAttention(
      queries: queries,
      kCodes: preparedKV.kCodes, kScales: preparedKV.kScales, kBiases: preparedKV.kBiases,
      vFP8: preparedKV.vFP8,
      scale: scale,
      groupSize: preparedKV.groupSize,
      causal: false)
    if let out = attn?.output { eval(out) }
    group.wait()
    if let err = aneError.lock.withLock({ aneError.error }) { throw err }
    return (attn, decision)
  }
}

// MARK: - Paired DRAM-Contention Admission Gate

/// Auditable A/B measurement comparing paired (ANE FFN + GPU Mixer) vs pure-GPU throughput on this Mac.
struct HybridANEGPUContentionMeasurement: Codable, Equatable, Sendable {
  let chipName: String
  let chipFamily: String
  let promptTokens: Int
  let layers: Int
  let blockSize: Int
  let gpuOnlyTokensPerSecond: Double
  let pairedTokensPerSecond: Double
  let speedupRatio: Double
  let minSpeedupRatio: Double
  let admitted: Bool
  let synthetic: Bool
  let reason: String
  let measuredAt: Double

  init(
    chipName: String, chipFamily: String, promptTokens: Int, layers: Int, blockSize: Int,
    gpuOnlyTokensPerSecond: Double, pairedTokensPerSecond: Double, speedupRatio: Double,
    minSpeedupRatio: Double, admitted: Bool, synthetic: Bool = false, reason: String, measuredAt: Double
  ) {
    self.chipName = chipName; self.chipFamily = chipFamily; self.promptTokens = promptTokens
    self.layers = layers; self.blockSize = blockSize
    self.gpuOnlyTokensPerSecond = gpuOnlyTokensPerSecond
    self.pairedTokensPerSecond = pairedTokensPerSecond
    self.speedupRatio = speedupRatio; self.minSpeedupRatio = minSpeedupRatio
    self.admitted = admitted; self.synthetic = synthetic; self.reason = reason
    self.measuredAt = measuredAt
  }
}

/// Addresses the DRAM contention finding from row 2158: hybrid ANE + GPU execution is admitted
/// only when a real (non-synthetic) paired end-to-end measurement beats pure-GPU baseline by at
/// least `minSpeedupRatio` (default `1.10`, i.e., >= +10% real win).
enum HybridANEGPUContentionGate {
  static let defaultMinSpeedupRatio: Double = 1.10

  static func evaluate(
    chip: ChipProfile = .current,
    promptTokens: Int,
    layers: Int,
    blockSize: Int,
    gpuOnlyTokensPerSecond: Double,
    pairedTokensPerSecond: Double,
    minSpeedupRatio: Double = defaultMinSpeedupRatio,
    synthetic: Bool = false,
    measuredAt: Double = Date().timeIntervalSince1970
  ) -> HybridANEGPUContentionMeasurement {
    let safeGpu = max(gpuOnlyTokensPerSecond, 0.0)
    let safePaired = max(pairedTokensPerSecond, 0.0)
    let ratio = safeGpu > 0 ? (safePaired / safeGpu) : 0.0

    guard !synthetic else {
      return HybridANEGPUContentionMeasurement(
        chipName: chip.name, chipFamily: chip.familyCode, promptTokens: promptTokens, layers: layers,
        blockSize: blockSize, gpuOnlyTokensPerSecond: safeGpu, pairedTokensPerSecond: safePaired,
        speedupRatio: ratio, minSpeedupRatio: minSpeedupRatio, admitted: false, synthetic: true,
        reason: "rejected: synthetic schedule check cannot admit hybrid ANE+GPU execution; run a real paired model benchmark",
        measuredAt: measuredAt)
    }

    guard chip.supportsHybridANEGPU else {
      return HybridANEGPUContentionMeasurement(
        chipName: chip.name, chipFamily: chip.familyCode, promptTokens: promptTokens, layers: layers,
        blockSize: blockSize, gpuOnlyTokensPerSecond: safeGpu, pairedTokensPerSecond: safePaired,
        speedupRatio: ratio, minSpeedupRatio: minSpeedupRatio, admitted: false, synthetic: false,
        reason: "rejected: \(chip.name.isEmpty ? "unknown chip" : chip.name) does not qualify for hybrid ANE+GPU",
        measuredAt: measuredAt)
    }

    guard safeGpu > 0, safePaired > 0 else {
      return HybridANEGPUContentionMeasurement(
        chipName: chip.name, chipFamily: chip.familyCode, promptTokens: promptTokens, layers: layers,
        blockSize: blockSize, gpuOnlyTokensPerSecond: safeGpu, pairedTokensPerSecond: safePaired,
        speedupRatio: 0, minSpeedupRatio: minSpeedupRatio, admitted: false, synthetic: false,
        reason: "rejected: invalid zero throughput measurement",
        measuredAt: measuredAt)
    }

    let admitted = ratio >= minSpeedupRatio
    let pct = String(format: "%.2fx", ratio)
    let minPct = String(format: "%.2fx", minSpeedupRatio)
    let reason = admitted
      ? "admitted: paired ANE+GPU achieved \(pct) (>= \(minPct) threshold)"
      : "rejected: DRAM contention held paired ANE+GPU to \(pct) (< \(minPct) threshold); falling back to pure GPU"
    return HybridANEGPUContentionMeasurement(
      chipName: chip.name, chipFamily: chip.familyCode, promptTokens: promptTokens, layers: layers,
      blockSize: blockSize, gpuOnlyTokensPerSecond: safeGpu, pairedTokensPerSecond: safePaired,
      speedupRatio: ratio, minSpeedupRatio: minSpeedupRatio, admitted: admitted, synthetic: false,
      reason: reason, measuredAt: measuredAt)
  }
}

// MARK: - Single Runtime Owner for Hybrid ANE + GPU Acceleration

/// Single owner of the engine's live Hybrid ANE + GPU preferences, contention-gate outcome,
/// FP8 Value Island byte savings, and split-decode keep-alive telemetry.
final class NativeHybridANEGPUAccelerator: @unchecked Sendable {
  static let shared = NativeHybridANEGPUAccelerator()

  enum Mode: String, Codable, Equatable, Sendable {
    case auto
    case off
  }

  struct Preferences: Codable, Equatable, Sendable {
    var mode: Mode = .auto
    var fp8ValueIsland: Bool = true
    var qkScratchpadCoalescing: Bool = true
    var splitDecodeGpuKeepAlive: Bool = true

    init(
      mode: Mode = .auto,
      fp8ValueIsland: Bool = true,
      qkScratchpadCoalescing: Bool = true,
      splitDecodeGpuKeepAlive: Bool = true
    ) {
      self.mode = mode
      self.fp8ValueIsland = fp8ValueIsland
      self.qkScratchpadCoalescing = qkScratchpadCoalescing
      self.splitDecodeGpuKeepAlive = splitDecodeGpuKeepAlive
    }

    init(from decoder: any Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      self.mode = (try? c.decodeIfPresent(Mode.self, forKey: .mode)) ?? .auto
      self.fp8ValueIsland = (try? c.decodeIfPresent(Bool.self, forKey: .fp8ValueIsland)) ?? true
      self.qkScratchpadCoalescing = (try? c.decodeIfPresent(Bool.self, forKey: .qkScratchpadCoalescing)) ?? true
      self.splitDecodeGpuKeepAlive = (try? c.decodeIfPresent(Bool.self, forKey: .splitDecodeGpuKeepAlive)) ?? true
    }
  }

  struct Status: Codable, Equatable, Sendable {
    let chipFamily: String
    let hasNativeFP8TensorOps: Bool
    let aneAvailable: Bool
    let mode: String
    let fp8ValueIsland: Bool
    let qkScratchpadCoalescing: Bool
    let splitDecodeGpuKeepAlive: Bool
    let active: Bool
    let fp8VBytesSaved: UInt64
    let gqaReadReduction: Double
    let keepAliveActive: Bool
    let keepAliveSuppressedReason: String?
    let pairedSpeedupRatio: Double?
    let contentionGateReason: String?
  }

  private let lock = NSLock()
  private var preferences = Preferences()
  private var latestContention: HybridANEGPUContentionMeasurement?
  private var totalFP8VBytesSaved: UInt64 = 0
  private var latestGQAReadReduction: Double = 1.0
  private let keepAlive: NativeGPUClockKeepAlive

  init(keepAlive: NativeGPUClockKeepAlive = .shared) {
    self.keepAlive = keepAlive
  }

  var currentPreferences: Preferences {
    lock.withLock { preferences }
  }

  func configure(_ next: Preferences) {
    lock.withLock { preferences = next }
    keepAlive.setEnabled(next.splitDecodeGpuKeepAlive)
  }

  func recordContentionMeasurement(_ measurement: HybridANEGPUContentionMeasurement) {
    lock.withLock { latestContention = measurement }
  }

  func recordFP8AttentionStats(vBytesSaved: UInt64, gqaReadReduction: Double) {
    lock.withLock {
      totalFP8VBytesSaved &+= vBytesSaved
      latestGQAReadReduction = max(1.0, gqaReadReduction)
    }
  }

  func resetTelemetryForTesting() {
    lock.withLock {
      preferences = Preferences()
      latestContention = nil
      totalFP8VBytesSaved = 0
      latestGQAReadReduction = 1.0
    }
    keepAlive.setEnabled(true)
    keepAlive.stop()
  }

  func status(
    chip: ChipProfile = .current,
    powerStatus: EnginePowerStatus = EnginePower.shared.status
  ) -> Status {
    let ka = keepAlive.telemetry(mode: powerStatus.mode, conditions: powerStatus.conditions)
    return lock.withLock {
      let aneAvailable = chip.supportsHybridANEGPU
      let gateAdmitted = latestContention?.admitted ?? false
      let hybridActive = preferences.mode == .auto && aneAvailable && gateAdmitted
      return Status(
        chipFamily: chip.familyCode,
        hasNativeFP8TensorOps: chip.hasNativeFP8TensorOps,
        aneAvailable: aneAvailable,
        mode: preferences.mode.rawValue,
        fp8ValueIsland: preferences.fp8ValueIsland,
        qkScratchpadCoalescing: preferences.qkScratchpadCoalescing,
        splitDecodeGpuKeepAlive: preferences.splitDecodeGpuKeepAlive,
        active: hybridActive,
        fp8VBytesSaved: totalFP8VBytesSaved,
        gqaReadReduction: latestGQAReadReduction,
        keepAliveActive: ka.active,
        keepAliveSuppressedReason: ka.suppressedReason,
        pairedSpeedupRatio: latestContention?.speedupRatio,
        contentionGateReason: latestContention?.reason)
    }
  }
}

// MARK: - CLI Benchmark Subcommand (`orvlet-engine hybrid-ane-bench`)

/// `orvlet-engine hybrid-ane-bench`: reproducible synthetic A/B benchmark for the Hybrid ANE + GPU
/// wavefront scheduler, FP8 Value Island GQA attention, 16 KB Q·K scratchpad bit-exactness, and
/// paired contention gate. Uses small synthetic tensors only (safe on any Apple Silicon Mac).
enum EngineHybridANEBenchCommand {
  static let usage = """
    usage: orvlet-engine hybrid-ane-bench [--layers N] [--blocks N] [--block-size 64|128]
                                          [--head-dim 64|128|256] [--repeats N]
    """

  struct Receipt: Codable, Sendable {
    let object: String
    let chip: String
    let chipFamily: String
    let hasNativeFP8TensorOps: Bool
    let supportsHybridANEGPU: Bool
    let fp8VBytesSaved: Int
    let gqaReadReductionFactor: Double
    let qkScratchpadMaxAbsDiff: Float
    let wavefrontOverlappedSteps: Int
    let wavefrontMaxANEConcurrency: Int
    let wavefrontDependencyOrderValid: Bool
    let contention: HybridANEGPUContentionMeasurement
    let keepAliveMetalReady: Bool
  }

  static func run(_ arguments: [String], write: (String) -> Void) -> Int32 {
    var layers = 4
    var blocks = 4
    var blockSize = 64
    var headDim = 128
    var repeats = 8
    var idx = 0
    while idx < arguments.count {
      let flag = arguments[idx]
      guard idx + 1 < arguments.count, let val = Int(arguments[idx + 1]), val > 0 else {
        write(usage)
        return 2
      }
      switch flag {
      case "--layers": layers = min(val, 32)
      case "--blocks": blocks = min(val, 32)
      case "--block-size": blockSize = (val >= 128 ? 128 : 64)
      case "--head-dim": headDim = [64, 128, 256].contains(val) ? val : 128
      case "--repeats": repeats = min(max(val, 1), 16)
      default:
        write(usage)
        return 2
      }
      idx += 2
    }

    let promptTokens = blocks * blockSize
    let kvHeads = 2
    let queryHeads = kvHeads * repeats
    let q = MLXRandom.normal([1, queryHeads, 4, headDim], dtype: .float16) * 0.25
    let k = MLXRandom.normal([1, kvHeads, promptTokens, headDim], dtype: .float16) * 0.25
    let v = MLXRandom.normal([1, kvHeads, promptTokens, headDim], dtype: .float16) * 0.25
    eval(q, k, v)

    guard let prepared = NativeHybridFP8Attention.prepInt8KVAndFP8V(keys: k, values: v, groupSize: 32),
      let qQuant = NativeHybridFP8Attention.quantizeInt8(q, groupSize: 32),
      let attn = NativeHybridFP8Attention.gqaHybridAttention(
        queries: q,
        kCodes: prepared.kCodes, kScales: prepared.kScales, kBiases: prepared.kBiases,
        vFP8: prepared.vFP8,
        scale: 1.0 / sqrt(Float(headDim)),
        groupSize: 32,
        causal: true,
        recordTelemetry: false),
      let qkCoalesced = NativeHybridFP8Attention.qkInt8ThreadgroupCoalesced(
        queries: qQuant,
        keys: .init(codes: prepared.kCodes, scales: prepared.kScales, biases: prepared.kBiases, groupSize: 32),
        scale: 1.0 / sqrt(Float(headDim))),
      let qkDirect = NativeHybridFP8Attention.qkInt8DirectReference(
        queries: qQuant,
        keys: .init(codes: prepared.kCodes, scales: prepared.kScales, biases: prepared.kBiases, groupSize: 32),
        scale: 1.0 / sqrt(Float(headDim)))
    else {
      write("orvlet-engine hybrid-ane-bench: kernel execution unavailable on this device.")
      return 1
    }
    eval(attn.output, qkCoalesced, qkDirect)
    let maxDiff = MLX.max(MLX.abs(qkCoalesced - qkDirect)).item(Float.self)

    // Deterministic DAG and ANE-serialization check only (zero usleep). Because no real model
    // paired GPU+ANE DRAM workload ran here, the contention gate stays synthetic and unadmitted.
    let schedule = HybridWavefrontSchedule.build(
      HybridWavefrontConfig(layers: layers, promptTokens: promptTokens, blockSize: blockSize))
    let executor = HybridANEGPUWavefrontExecutor()

    let wfResult: HybridWavefrontRunResult
    do {
      wfResult = try executor.execute(
        schedule: schedule,
        gpuMixer: { _, _, _ in },
        aneFFN: { _, _, _ in })
    } catch {
      write("orvlet-engine hybrid-ane-bench: wavefront failed: \(error)")
      return 1
    }

    let chip = ChipProfile.current
    let contention = HybridANEGPUContentionGate.evaluate(
      chip: chip,
      promptTokens: promptTokens,
      layers: layers,
      blockSize: blockSize,
      gpuOnlyTokensPerSecond: 0,
      pairedTokensPerSecond: 0,
      synthetic: true)

    let receipt = Receipt(
      object: "orvlet.hybrid-ane-bench.receipt",
      chip: chip.name,
      chipFamily: chip.familyCode,
      hasNativeFP8TensorOps: chip.hasNativeFP8TensorOps,
      supportsHybridANEGPU: chip.supportsHybridANEGPU,
      fp8VBytesSaved: prepared.vBytesSaved,
      gqaReadReductionFactor: attn.gqaReadReductionFactor,
      qkScratchpadMaxAbsDiff: maxDiff,
      wavefrontOverlappedSteps: wfResult.overlappedSteps,
      wavefrontMaxANEConcurrency: wfResult.maxObservedANEConcurrency,
      wavefrontDependencyOrderValid: wfResult.dependencyOrderValid,
      contention: contention,
      keepAliveMetalReady: NativeGPUClockKeepAlive.shared.isMetalReady)
    if let data = try? JSONEncoder().encode(receipt), let text = String(data: data, encoding: .utf8) {
      write(text)
      return 0
    }
    return 1
  }
}
