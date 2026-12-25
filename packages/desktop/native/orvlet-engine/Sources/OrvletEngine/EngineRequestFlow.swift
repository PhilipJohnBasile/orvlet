// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLLM

/// The model stages the engine measured inside forward passes of one served request
/// (specs/orvlet-engine-request-flow-row-1591.md). Pure data; every time is a clock reading.
struct EngineStageProfile: Codable, Sendable, Equatable {
  struct StageTime: Codable, Sendable, Equatable {
    let stage: String
    /// Summed wall time of this stage's boundaries in the pass.
    let ms: Double
    /// Stage boundaries summed (one per layer for per-layer stages).
    let boundaries: Int
  }

  /// One stage boundary of the measured decode pass, so the waterfall can show the step itself.
  struct LayerSpan: Codable, Sendable, Equatable {
    let stage: String
    let layer: Int?
    let startMs: Double
    let durationMs: Double
  }

  struct Pass: Codable, Sendable, Equatable {
    let index: Int
    /// `prompt` (before the prompt boundary, including the pass that samples the first token) or
    /// `decode` (the first pass after it).
    let phase: String
    let tokens: Int
    let cacheOffset: Int?
    let startMs: Double
    let durationMs: Double
    let stages: [StageTime]
    /// Boundaries in order; kept for the decode pass only.
    let spans: [LayerSpan]?
  }

  let architecture: String
  let layers: Int
  let method: String
  var passes: [Pass]
  /// Prompt passes beyond the cap that ran unmeasured.
  var unmeasuredPromptPasses: Int = 0

  static let method = "Each stage boundary evaluates the stage's output (MLX eval) and reads the clock; the time is the wall time of that stage's GPU work with every earlier stage complete."
  static let promptPassCap = 64
}

/// One served request as a measured flow (specs/orvlet-engine-request-flow-row-1591.md). Derived
/// from the finished request record only; a value that was not measured is absent and named in
/// `notReported` with its reason.
struct EngineRequestFlow: Codable, Sendable, Equatable {
  struct Tokens: Codable, Sendable, Equatable {
    var prompt: Int?
    var cachedPrompt: Int?
    var generated: Int?
    var outputUpdates: Int
  }

  struct Metrics: Codable, Sendable, Equatable {
    var timeToFirstTokenMs: Double?
    var decodeTokensPerSecond: Double?
    var storageBytesRead: UInt64?
    var storagePageIns: UInt64?
  }

  struct Span: Codable, Sendable, Equatable {
    let id: String
    let parent: String?
    /// `request`, `pass` or `stage`.
    let kind: String
    let name: String
    let startMs: Double
    let durationMs: Double
    var tokens: Int? = nil
    var cacheOffset: Int? = nil
  }

  struct ExpertCache: Codable, Sendable, Equatable {
    let hits: UInt64
    let misses: UInt64
    let readBytes: UInt64
    let evictions: UInt64
  }

  struct Stages: Codable, Sendable, Equatable {
    var architecture: String?
    var layers: Int?
    var method: String?
    var passes: [EngineStageProfile.Pass]
    var unmeasuredPromptPasses: Int?
    /// Why stages (or part of them) were not measured.
    var unavailable: String?
    var expertCache: ExpertCache?
    var expertCacheUnavailable: String?
  }

  var object = "orvlet.request_flow"
  let requestId: String
  /// Seconds since 1970 when the request arrived.
  let time: Double
  let route: String
  let model: String?
  let outcome: String
  let status: Int?
  let durationMs: Double
  let tokens: Tokens
  let metrics: Metrics
  /// Another admitted request ran in the engine during this request's admission-to-end window.
  let overlapped: Bool
  let spans: [Span]
  let stages: Stages?
  let notReported: [String: String]

  static func rounded(_ value: Double) -> Double { (value * 1000).rounded() / 1000 }

  /// The flow of a request that reached a model turn (it was admitted), or nil.
  static func make(_ record: LocalAPIRequestRecord) -> EngineRequestFlow? {
    guard let timings = record.timings, let admitted = timings.admittedMilliseconds else { return nil }
    let inputs = record.flow ?? EngineRequestMeter.FlowInputs()
    var notReported: [String: String] = [:]
    var spans: [Span] = []
    let end = record.durationMilliseconds
    func span(_ id: String, _ name: String, _ from: Double, _ to: Double) {
      guard from.isFinite, to.isFinite, to >= from else {
        notReported["span.\(id)"] = "its clock readings are out of order"
        return
      }
      spans.append(Span(id: id, parent: "request", kind: "request", name: name, startMs: rounded(from),
        durationMs: rounded(to - from)))
    }
    spans.append(Span(id: "request", parent: nil, kind: "request", name: "Request", startMs: 0, durationMs: rounded(end)))
    span("queue", "Queue and model admission", 0, admitted)
    let first = timings.firstTokenMilliseconds, last = timings.lastTokenMilliseconds
    let generationEnd = inputs.endedMilliseconds ?? end
    if let prompt = timings.promptDoneMilliseconds, prompt >= admitted {
      span("promptProcessing", "Prompt processing", admitted, prompt)
      if let first, first >= prompt { span("firstToken", "First token", prompt, first) }
    } else if let first {
      span("promptToFirstToken", "Prompt processing to first token", admitted, first)
      notReported["span.promptProcessing"] = "this backend reports no end-of-prompt boundary"
    } else {
      span("generation", "Generation", admitted, generationEnd)
    }
    if let first, let last, last >= first {
      if timings.chunks > 1 { span("decode", "Decode", first, last) }
      span("finish", "Finish and response", last, end)
    } else {
      notReported["timeToFirstTokenMs"] = "no output was generated"
    }

    var metrics = Metrics()
    if let first { metrics.timeToFirstTokenMs = rounded(first) }
    else if record.firstTextMilliseconds == nil { notReported["timeToFirstTokenMs"] = "no output was generated" }
    let summary = EngineRequestSummary(record)
    if let rate = summary.generationTokensPerSecond { metrics.decodeTokensPerSecond = rate }
    else { notReported["decodeTokensPerSecond"] = "fewer than two generated tokens or no decode interval" }
    if let before = inputs.storageAtAdmission, let after = inputs.storageAtEnd,
      after.diskReadBytes >= before.diskReadBytes, after.pageIns >= before.pageIns {
      metrics.storageBytesRead = after.diskReadBytes - before.diskReadBytes
      metrics.storagePageIns = after.pageIns - before.pageIns
    } else {
      notReported["storageBytesRead"] = "the kernel did not report this process's storage counters"
    }

    var stages: Stages?
    if inputs.stageProfileRequested || inputs.stageProfile != nil {
      var value = Stages(passes: [])
      if let profile = inputs.stageProfile {
        value.architecture = profile.architecture
        value.layers = profile.layers
        value.method = profile.method
        value.passes = profile.passes
        value.unmeasuredPromptPasses = profile.unmeasuredPromptPasses > 0 ? profile.unmeasuredPromptPasses : nil
        for pass in profile.passes {
          let id = "pass\(pass.index)"
          spans.append(Span(id: id, parent: "request", kind: "pass",
            name: pass.phase == "decode" ? "Measured decode pass" : "Measured prompt pass \(pass.index + 1)",
            startMs: pass.startMs, durationMs: pass.durationMs, tokens: pass.tokens, cacheOffset: pass.cacheOffset))
          for (offset, stage) in (pass.spans ?? []).enumerated() {
            spans.append(Span(id: "\(id).s\(offset)", parent: id, kind: "stage",
              name: stage.layer.map { "\(stage.stage) · layer \($0)" } ?? stage.stage, startMs: stage.startMs,
              durationMs: stage.durationMs))
          }
        }
        if !profile.passes.contains(where: { $0.phase == "decode" }), inputs.stageProfileUnavailable == nil {
          value.unavailable = (timings.chunks > 1)
            ? "no decode pass reached the model's stage code (a fused or speculative decode path ran it)"
            : "the request ended before a decode pass"
        }
      }
      if let reason = inputs.stageProfileUnavailable { value.unavailable = reason }
      if let before = inputs.expertCacheAtAdmission, let after = inputs.expertCacheAtEnd,
        after.hits >= before.hits, after.misses >= before.misses, after.readBytes >= before.readBytes,
        after.evictions >= before.evictions {
        value.expertCache = ExpertCache(hits: after.hits - before.hits, misses: after.misses - before.misses,
          readBytes: after.readBytes - before.readBytes, evictions: after.evictions - before.evictions)
      } else if value.passes.contains(where: { $0.stages.contains { $0.stage == "router" } }) {
        value.expertCacheUnavailable = "the loaded model's experts are resident; this runtime path has no expert cache"
      } else if inputs.stageProfile != nil {
        value.expertCacheUnavailable = "this model has no routed experts, so it has no expert cache"
      } else {
        value.expertCacheUnavailable = "the loaded model reports no routed-expert cache"
      }
      stages = value
    } else {
      notReported["stages"] = "model stages were not measured for this request (arm Measure model stages first)"
    }

    return EngineRequestFlow(
      requestId: record.id.uuidString.lowercased(), time: record.timestamp.timeIntervalSince1970, route: record.route,
      model: record.model, outcome: record.outcome.rawValue, status: record.status, durationMs: rounded(end),
      tokens: Tokens(prompt: record.promptTokens, cachedPrompt: record.cachedPromptTokens, generated: record.outputTokens,
        outputUpdates: timings.chunks),
      metrics: metrics, overlapped: inputs.overlapped, spans: spans, stages: stages, notReported: notReported)
  }
}

// MARK: - Stage measurement

/// Why a loaded engine cannot measure model stages, or the identity of the model object to
/// measure (never the model itself).
enum EngineStageProbeTarget: Sendable {
  case model(ObjectIdentifier, architecture: String, layers: Int, decodeNote: String?)
  case unavailable(String)
}

/// Arms and runs the opt-in model-stage measurement of one request at a time
/// (specs/orvlet-engine-request-flow-row-1591.md).
final class EngineStageProfiler: @unchecked Sendable {
  static let shared = EngineStageProfiler()

  struct Status: Codable, Sendable, Equatable {
    let armed: Bool
    let measuring: Bool
  }

  private let lock = NSLock()
  private var armed = false
  private var measuring: UUID?

  var status: Status { lock.withLock { Status(armed: armed, measuring: measuring != nil) } }

  /// Arms the next admitted chat request.
  func arm() { lock.withLock { armed = true } }

  /// Disarms an armed measurement that no request has taken yet. Returns whether one was armed.
  @discardableResult
  func cancel() -> Bool { lock.withLock { defer { armed = false }; return armed } }

  /// Starts measuring `meter`'s request when it asked for it or an armed measurement is waiting.
  /// Called right after admission; returns the running session, or nil.
  func begin(meter: EngineRequestMeter?, engine: NativeMLXEngine) async -> EngineStageProfileSession? {
    guard let meter else { return nil }
    let requested = meter.stageProfileRequested || lock.withLock { () -> Bool in
      defer { armed = false }
      return armed
    }
    guard requested else { return nil }
    meter.requestStageProfile()
    if let read = await engine.expertCacheReader() { meter.observeExpertCache(read) }
    let claimed = lock.withLock { () -> Bool in
      guard measuring == nil else { return false }
      measuring = meter.id
      return true
    }
    guard claimed else {
      meter.stageProfile(nil, unavailable: "another request's model stages were being measured")
      return nil
    }
    switch await engine.stageProbeTarget() {
    case .unavailable(let reason):
      release(meter.id)
      meter.stageProfile(nil, unavailable: reason)
      return nil
    case .model(let target, let architecture, let layers, let note):
      let session = EngineStageProfileSession(meter: meter, target: target, architecture: architecture,
        layers: layers, note: note) { [weak self] id in self?.release(id) }
      return session
    }
  }

  fileprivate func release(_ id: UUID) {
    lock.withLock { if measuring == id { measuring = nil } }
  }
}

/// One request's stage measurement: arms the patched model's probe for the loaded model object,
/// classifies each pass by the request's prompt boundary, and hands the profile to the meter at
/// the end. Passes: every prompt pass (at most 64 measured) and the first decode pass.
final class EngineStageProfileSession: @unchecked Sendable {
  private let lock = NSLock()
  private let meter: EngineRequestMeter
  private let architecture: String
  private let layers: Int
  private let note: String?
  private let onEnd: @Sendable (UUID) -> Void
  private var probe: OrvletForwardStageProbe?
  private var passes: [EngineStageProfile.Pass] = []
  private var pendingPhase: String?
  private var decodeTaken = false
  private var promptMeasured = 0
  private var unmeasuredPrompt = 0
  private var ended = false

  init(meter: EngineRequestMeter, target: ObjectIdentifier, architecture: String, layers: Int, note: String?,
    onEnd: @escaping @Sendable (UUID) -> Void) {
    self.meter = meter
    self.architecture = architecture
    self.layers = layers
    self.note = note
    self.onEnd = onEnd
    let probe = OrvletForwardStageProbe(target: target, admit: { [weak self] tokens in
      self?.admit(tokens: tokens) ?? false
    }, deliver: { [weak self] pass in
      self?.deliver(pass)
    })
    self.probe = probe
    OrvletForwardStageProbe.arm(probe)
  }

  private func admit(tokens: Int) -> Bool {
    let promptDone = meter.snapshot.promptDoneMilliseconds != nil
    return lock.withLock {
      guard !ended, pendingPhase == nil else { return false }
      if !promptDone {
        guard promptMeasured < EngineStageProfile.promptPassCap else { unmeasuredPrompt += 1; return false }
        promptMeasured += 1
        pendingPhase = "prompt"
        return true
      }
      guard !decodeTaken else { return false }
      decodeTaken = true
      pendingPhase = "decode"
      return true
    }
  }

  private func deliver(_ pass: OrvletForwardStageProbe.Pass) {
    let start = meter.milliseconds(at: pass.start)
    let duration = Self.ms(pass.start.duration(to: pass.end))
    var totals: [String: (ms: Double, count: Int)] = [:]
    var order: [String] = []
    var spans: [EngineStageProfile.LayerSpan] = []
    for boundary in pass.boundaries {
      let name = boundary.stage.rawValue
      let elapsed = Self.ms(boundary.elapsed)
      if totals[name] == nil { order.append(name) }
      totals[name, default: (0, 0)].ms += elapsed
      totals[name, default: (0, 0)].count += 1
      let end = meter.milliseconds(at: boundary.end)
      spans.append(.init(stage: name, layer: boundary.layer, startMs: EngineRequestFlow.rounded(end - elapsed),
        durationMs: EngineRequestFlow.rounded(elapsed)))
    }
    let disarm: OrvletForwardStageProbe? = lock.withLock {
      let phase = pendingPhase ?? "prompt"
      pendingPhase = nil
      let stages = order.map { EngineStageProfile.StageTime(stage: $0, ms: EngineRequestFlow.rounded(totals[$0]!.ms), boundaries: totals[$0]!.count) }
      passes.append(.init(index: passes.count, phase: phase, tokens: pass.tokens, cacheOffset: pass.cacheOffset,
        startMs: EngineRequestFlow.rounded(start), durationMs: EngineRequestFlow.rounded(duration), stages: stages,
        spans: phase == "decode" ? spans : nil))
      return phase == "decode" ? probe : nil
    }
    // The first decode pass is the last one measured: the rest of decode runs unsynchronized.
    if let disarm { OrvletForwardStageProbe.disarm(disarm) }
  }

  /// Generation ended: disarm and hand the profile to the meter.
  func end() {
    let (probe, profile): (OrvletForwardStageProbe?, EngineStageProfile?) = lock.withLock {
      guard !ended else { return (nil, nil) }
      ended = true
      defer { self.probe = nil }
      var profile = EngineStageProfile(architecture: architecture, layers: layers, method: EngineStageProfile.method,
        passes: passes)
      profile.unmeasuredPromptPasses = unmeasuredPrompt
      return (self.probe, profile)
    }
    if let probe { OrvletForwardStageProbe.disarm(probe) }
    guard let profile else { return }
    let decodeMissing = !profile.passes.contains { $0.phase == "decode" }
    meter.stageProfile(profile, unavailable: decodeMissing ? note : nil)
    onEnd(meter.id)
  }

  static func ms(_ duration: Duration) -> Double {
    let value = duration.components
    return Double(value.seconds) * 1000 + Double(value.attoseconds) / 1e15
  }
}
