// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Per-request stage marks for separated benchmark timing (specs/orvlet-engine-runtime-parity.md,
/// "Benchmark stages"; ledger row 1541). One collector per measured request; the benchmark binds it
/// and the generation path writes marks at its own boundaries. A mark is observed at its own clock
/// reading, never derived from an end-to-end interval: end-to-end time to first text is never called
/// pure prefill. Missing marks stay missing (with a reason), clocks that measure exactly zero keep
/// the zero, and impossible clocks are reported invalid instead of being silently dropped or zeroed.
final class NativeStageClocks: @unchecked Sendable, Equatable {
  static func == (lhs: NativeStageClocks, rhs: NativeStageClocks) -> Bool { lhs === rhs }

  /// The instants one request observed. Nil means the boundary was not observed.
  struct Marks: Sendable, Equatable {
    var requestStart: ContinuousClock.Instant?
    var prepared: ContinuousClock.Instant?
    var prefillDone: ContinuousClock.Instant?
    var rawFirstToken: ContinuousClock.Instant?
    var lastRawToken: ContinuousClock.Instant?
    var firstText: ContinuousClock.Instant?
    var producerJoined: ContinuousClock.Instant?
    var finished: ContinuousClock.Instant?
    var rawTokensObserved = 0
    /// Each raw token's own instant (capped), for the benchmark's stream-end trim.
    var rawTokenInstants: [ContinuousClock.Instant] = []
    var producerFaultFired = false
    /// Step-0 waterfall counters: GPU sync count, host transfer bytes, synthetic sleep ns, swap delta.
    var gpuSyncCount: Int = 0
    var gpuToCpuCopyBytes: UInt64 = 0
    var sleepNs: UInt64 = 0
    var swapDeltaBytes: Int64? = nil
  }

  /// Compile-time build configuration reported directly by the engine binary so debug/test builds
  /// cannot impersonate release builds in optimization receipts.
  public static var currentBuildConfiguration: String {
    #if DEBUG
    return "debug"
    #else
    return "release"
    #endif
  }

  public static var currentDebugAssertionsEnabled: Bool {
    #if DEBUG
    return true
    #else
    return false
    #endif
  }

  private let lock = NSLock()
  private var marks = Marks()
  private var refused: [String: String] = [:]

  private func set(_ keyPath: WritableKeyPath<Marks, ContinuousClock.Instant?>, _ instant: ContinuousClock.Instant) {
    lock.withLock { if marks[keyPath: keyPath] == nil { marks[keyPath: keyPath] = instant } }
  }

  func requestStarted(_ instant: ContinuousClock.Instant = .now) { set(\.requestStart, instant) }
  func prepared(_ instant: ContinuousClock.Instant = .now) { set(\.prepared, instant) }
  func prefillDone(_ instant: ContinuousClock.Instant = .now) { set(\.prefillDone, instant) }
  func firstText(_ instant: ContinuousClock.Instant = .now) { set(\.firstText, instant) }
  func producerJoined(_ instant: ContinuousClock.Instant = .now) { set(\.producerJoined, instant) }
  func finished(_ instant: ContinuousClock.Instant = .now) { set(\.finished, instant) }

  /// One raw sampled token left the sampler (before detokenization).
  func rawToken(_ instant: ContinuousClock.Instant = .now) {
    lock.withLock {
      if marks.rawFirstToken == nil { marks.rawFirstToken = instant }
      marks.lastRawToken = instant
      marks.rawTokensObserved += 1
      if marks.rawTokenInstants.count < 16_384 { marks.rawTokenInstants.append(instant) }
    }
  }

  /// A stage this path cannot observe, with the reason it cannot.
  func refuse(_ stage: String, _ reason: String) {
    lock.withLock { if refused[stage] == nil { refused[stage] = reason } }
  }

  /// The pump's declared injected fault fired (bench instrumentation only).
  func faultProducer() {
    lock.withLock { marks.producerFaultFired = true }
  }

  func recordGPUSync(count: Int = 1) {
    guard count > 0 else { return }
    lock.withLock { marks.gpuSyncCount += count }
  }

  func recordGPUToCPUCopy(bytes: UInt64) {
    guard bytes > 0 else { return }
    lock.withLock { marks.gpuToCpuCopyBytes &+= bytes }
  }

  func recordSleep(nanoseconds: UInt64) {
    guard nanoseconds > 0 else { return }
    lock.withLock { marks.sleepNs &+= nanoseconds }
  }

  func recordSwapDelta(bytes: Int64) {
    lock.withLock { marks.swapDeltaBytes = bytes }
  }

  var producerFault: Bool { lock.withLock { marks.producerFaultFired } }

  var snapshot: Marks { lock.withLock { marks } }

  func derive() -> LocalGenerationStageTimings {
    LocalGenerationStageTimings.derive(snapshot, refused: lock.withLock { refused })
  }
}

/// The stage clocks of one measured request, in milliseconds from their own boundaries
/// (specs/orvlet-engine-runtime-parity.md, "Benchmark stages"). Pure data.
public struct LocalGenerationStageTimings: Codable, Sendable, Equatable {
  /// Request accepted to prompt tokens prepared (tokenize/template done). Never includes prefill.
  public var prepareMs: Double?
  /// Pure prompt processing: prepared to prompt processing complete. Never end-to-end TTFT.
  public var prefillMs: Double?
  /// Prompt processing complete to the first raw sampled token (before detokenization).
  public var rawFirstTokenMs: Double?
  /// Raw first token to raw last token: steady decode only.
  public var decodeMs: Double?
  /// Raw tokens after the first that `decodeMs` covers.
  public var decodeTokens: Int?
  /// Raw last token to the producer task joined (GPU work synchronized).
  public var producerJoinMs: Double?
  /// End to end: request accepted to the first visible text delta. Labeled end-to-end, never prefill.
  public var endToEndFirstTextMs: Double?
  /// Request accepted to the measured request completing (after the producer join).
  public var totalMs: Double?
  /// Raw sampled tokens the collector saw.
  public var rawTokensObserved: Int
  /// Stages whose clock readings were exactly 0.000 ms; the zero is kept, not dropped.
  public var zeroClockStages: [String]
  /// Stages whose clock readings were impossible (negative or non-finite); excluded from rates.
  public var invalidClockStages: [String]
  /// Stage → why this path did not observe it (missing boundary, too few tokens, backend limits).
  public var unobservedStages: [String: String]
  /// Compile-time build provenance (`"release"` or `"debug"`).
  public var buildConfiguration: String?
  /// Total GPU synchronizations recorded during this request.
  public var gpuSyncCount: Int?
  /// Total GPU->CPU bytes copied during speculative verification rounds.
  public var gpuToCpuCopyBytes: UInt64?
  /// Synthetic sleep nanoseconds observed inside measured spans (must be 0 for valid receipts).
  public var sleepNs: UInt64?
  /// Observed `vm.swapusage` delta in bytes across the request.
  public var swapDeltaBytes: Int64?

  public init(prepareMs: Double? = nil, prefillMs: Double? = nil, rawFirstTokenMs: Double? = nil,
    decodeMs: Double? = nil, decodeTokens: Int? = nil, producerJoinMs: Double? = nil,
    endToEndFirstTextMs: Double? = nil, totalMs: Double? = nil, rawTokensObserved: Int = 0,
    zeroClockStages: [String] = [], invalidClockStages: [String] = [], unobservedStages: [String: String] = [:],
    buildConfiguration: String? = nil,
    gpuSyncCount: Int? = nil, gpuToCpuCopyBytes: UInt64? = nil,
    sleepNs: UInt64? = nil, swapDeltaBytes: Int64? = nil) {
    self.prepareMs = prepareMs; self.prefillMs = prefillMs; self.rawFirstTokenMs = rawFirstTokenMs
    self.decodeMs = decodeMs; self.decodeTokens = decodeTokens; self.producerJoinMs = producerJoinMs
    self.endToEndFirstTextMs = endToEndFirstTextMs; self.totalMs = totalMs
    self.rawTokensObserved = rawTokensObserved; self.zeroClockStages = zeroClockStages
    self.invalidClockStages = invalidClockStages; self.unobservedStages = unobservedStages
    self.buildConfiguration = buildConfiguration
    self.gpuSyncCount = gpuSyncCount
    self.gpuToCpuCopyBytes = gpuToCpuCopyBytes
    self.sleepNs = sleepNs
    self.swapDeltaBytes = swapDeltaBytes
  }

  /// Derives the stage clocks from one request's marks. A stage is a value only when both of its
  /// boundaries were observed and the interval is finite and not negative; an exactly zero interval
  /// keeps its zero; anything else is listed instead of being invented. Pure.
  static func derive(_ marks: NativeStageClocks.Marks, refused: [String: String] = [:]) -> LocalGenerationStageTimings {
    var result = LocalGenerationStageTimings(
      rawTokensObserved: marks.rawTokensObserved,
      unobservedStages: refused,
      buildConfiguration: NativeStageClocks.currentBuildConfiguration,
      gpuSyncCount: marks.gpuSyncCount > 0 ? marks.gpuSyncCount : nil,
      gpuToCpuCopyBytes: marks.gpuToCpuCopyBytes > 0 ? marks.gpuToCpuCopyBytes : nil,
      sleepNs: marks.sleepNs,
      swapDeltaBytes: marks.swapDeltaBytes
    )

    /// Classify one interval: a kept value (zero allowed), an invalid clock, or an unobserved stage.
    func stage(_ name: String, _ from: ContinuousClock.Instant?, _ to: ContinuousClock.Instant?,
      missing: String, assign: (Double) -> Void) {
      guard let from else {
        if result.unobservedStages[name] == nil { result.unobservedStages[name] = missing }
        return
      }
      guard let to else {
        if result.unobservedStages[name] == nil { result.unobservedStages[name] = missing }
        return
      }
      let value = from.duration(to: to).components
      let ms = Double(value.seconds) * 1000 + Double(value.attoseconds) / 1e15
      guard ms.isFinite, ms >= 0 else {
        result.invalidClockStages.append(name)
        return
      }
      if ms == 0 { result.zeroClockStages.append(name) }
      assign(ms)
    }

    stage("prepare", marks.requestStart, marks.prepared, missing: "request_start_or_prepared_not_observed") { result.prepareMs = $0 }
    stage("prefill", marks.prepared, marks.prefillDone, missing: "prepared_or_prefill_done_not_observed") { result.prefillMs = $0 }
    stage("rawFirstToken", marks.prefillDone, marks.rawFirstToken, missing: "prefill_done_or_raw_first_token_not_observed") { result.rawFirstTokenMs = $0 }
    stage("firstText", marks.requestStart, marks.firstText, missing: "first_text_not_observed") { result.endToEndFirstTextMs = $0 }
    stage("total", marks.requestStart, marks.finished, missing: "finished_not_observed") { result.totalMs = $0 }

    // Decode covers the raw tokens after the first; one or zero raw tokens is an empty decode.
    if marks.rawTokensObserved >= 2 {
      stage("decode", marks.rawFirstToken, marks.lastRawToken, missing: "raw_token_boundaries_not_observed") { result.decodeMs = $0 }
      if result.decodeMs != nil { result.decodeTokens = marks.rawTokensObserved - 1 }
    } else {
      result.decodeTokens = 0
      if result.unobservedStages["decode"] == nil {
        result.unobservedStages["decode"] = marks.rawTokensObserved == 0 ? "no_raw_token_was_produced" : "one_raw_token_has_no_decode_interval"
      }
    }

    // The producer join runs from the last raw token (or from prefill when nothing was produced).
    let joinFrom = marks.lastRawToken ?? marks.prefillDone
    stage("producerJoin", joinFrom, marks.producerJoined, missing: "producer_join_not_observed") { result.producerJoinMs = $0 }
    return result
  }
}
