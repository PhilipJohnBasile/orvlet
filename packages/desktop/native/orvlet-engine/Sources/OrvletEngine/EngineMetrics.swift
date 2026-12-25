// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Timing marks for one loopback API request (specs/orvlet-engine.md, "Engine monitor").
///
/// The server creates one per connection and binds it as a task-local value while it serves the
/// request, so the model host can mark when the request's turn came, when each output chunk arrived
/// and when generation ended, without any request content passing through it.
final class EngineRequestMeter: @unchecked Sendable {
  @TaskLocal static var current: EngineRequestMeter?

  /// Milliseconds from the request's arrival. Metadata only.
  struct Timings: Codable, Sendable, Equatable {
    /// The request's turn came and its model was loaded.
    var admittedMilliseconds: Double?
    var firstTokenMilliseconds: Double?
    var lastTokenMilliseconds: Double?
    /// The prompt was processed (prefill finished), when the backend reports it.
    var promptDoneMilliseconds: Double?
    /// Output chunks seen (about one per token; the exact count is the completion's).
    var chunks = 0
  }

  /// What the measured request flow needs beyond the timings (specs/orvlet-engine-request-flow-row-1591.md).
  /// Metadata only: process counters, the overlap flag and the measured model stages.
  struct FlowInputs: Codable, Sendable, Equatable {
    /// The engine process's storage counters at admission and when generation ended.
    var storageAtAdmission: EngineProcessIO.Counters?
    var storageAtEnd: EngineProcessIO.Counters?
    /// The routed-expert cache counters at admission and at the end (row 1269), when the loaded
    /// model streams its experts.
    var expertCacheAtAdmission: NativeJANGHExpertStore.Statistics?
    var expertCacheAtEnd: NativeJANGHExpertStore.Statistics?
    /// Another admitted request ran in this engine at some moment between admission and the end.
    var overlapped = false
    /// Generation ended (completed, failed or cancelled), on the request clock.
    var endedMilliseconds: Double?
    /// Row 2452: the model's GPU power cap for this request, and the mean GPU power sampled between
    /// the first and last decoded token.
    var gpuPowerLimitWatts: Int? = nil
    var gpuPower: EngineGPUPowerSample? = nil
    /// The request asked for (or consumed an armed) model-stage measurement.
    var stageProfileRequested = false
    var stageProfile: EngineStageProfile?
    /// Why the model stages were not measured, when they were requested.
    var stageProfileUnavailable: String?
  }

  /// The request record's id when the server creates the meter, so a GPU trace of this request
  /// matches its row in Recent requests (specs/orvlet-engine-power-and-diagnostics.md).
  let id: UUID
  private let lock = NSLock()
  private let start: ContinuousClock.Instant
  private var timings = Timings()
  private var flow = FlowInputs()
  private var model: String?
  private var expertStatistics: (@Sendable () -> NativeJANGHExpertStore.Statistics?)?
  private weak var observer: EngineMetrics?

  init(id: UUID = UUID(), start: ContinuousClock.Instant = .now, observer: EngineMetrics? = nil) {
    self.id = id
    self.start = start
    self.observer = observer
  }

  private func elapsed() -> Double {
    let value = start.duration(to: .now).components
    return Double(value.seconds) * 1000 + Double(value.attoseconds) / 1e15
  }

  var snapshot: Timings { lock.withLock { timings } }
  var modelID: String? { lock.withLock { model } }
  var flowInputs: FlowInputs { lock.withLock { flow } }

  /// Milliseconds from the request's arrival to `instant` on this meter's clock.
  func milliseconds(at instant: ContinuousClock.Instant) -> Double {
    let value = start.duration(to: instant).components
    return Double(value.seconds) * 1000 + Double(value.attoseconds) / 1e15
  }

  /// The client asked for this request's model stages to be measured (`X-Orvlet-Stage-Profile: 1`).
  func requestStageProfile() { lock.withLock { flow.stageProfileRequested = true } }

  /// Whether a stage measurement was asked for or consumed; set once.
  var stageProfileRequested: Bool { lock.withLock { flow.stageProfileRequested } }

  func stageProfile(_ profile: EngineStageProfile?, unavailable: String?) {
    lock.withLock {
      flow.stageProfileRequested = true
      if let profile { flow.stageProfile = profile }
      if let unavailable, flow.stageProfileUnavailable == nil { flow.stageProfileUnavailable = unavailable }
    }
  }

  /// The routed-expert cache counters of the loaded model, read at admission and at the end.
  func observeExpertCache(_ read: @escaping @Sendable () -> NativeJANGHExpertStore.Statistics?) {
    let first = read()
    lock.withLock {
      expertStatistics = read
      if flow.expertCacheAtAdmission == nil { flow.expertCacheAtAdmission = first }
    }
  }

  fileprivate func markOverlapped() { lock.withLock { flow.overlapped = true } }

  /// The request's turn came and `model` is loaded; generation starts now. `gguf` says the model
  /// runs on llama.cpp, so an armed GPU capture is refused before it starts (row 1346).
  func admitted(model: String, gguf: Bool = false) {
    let storage = EngineProcessIO.current()
    lock.withLock {
      if timings.admittedMilliseconds == nil {
        timings.admittedMilliseconds = elapsed()
        flow.storageAtAdmission = storage
      }
      self.model = model
    }
    observer?.meterStarted(self, gguf: gguf)
  }

  /// Prompt processing finished; generation of the answer starts.
  func promptDone() {
    lock.withLock { if timings.promptDoneMilliseconds == nil { timings.promptDoneMilliseconds = elapsed() } }
  }

  /// Row 2452: records the cap this request ran under and its sampled GPU power.
  func gpuPower(_ sample: EngineGPUPowerSample?, limitWatts: Int?) {
    lock.withLock {
      flow.gpuPowerLimitWatts = limitWatts
      if let sample { flow.gpuPower = sample }
    }
  }

  /// One output chunk arrived.
  func token() {
    lock.withLock {
      let now = elapsed()
      if timings.firstTokenMilliseconds == nil { timings.firstTokenMilliseconds = now }
      timings.lastTokenMilliseconds = now
      timings.chunks += 1
    }
    observer?.meterProgressed(self)
  }

  /// Generation ended (completed, failed or cancelled).
  func finished() {
    let storage = EngineProcessIO.current()
    let read = lock.withLock { expertStatistics }
    let experts = read?()
    lock.withLock {
      if flow.endedMilliseconds == nil {
        flow.endedMilliseconds = elapsed()
        flow.storageAtEnd = storage
        flow.expertCacheAtEnd = experts
      }
    }
    observer?.meterFinished(self)
  }

  /// Output chunks per second since the first one, while generating.
  func liveRate() -> Double? {
    lock.withLock {
      guard let first = timings.firstTokenMilliseconds, timings.chunks > 1 else { return nil }
      let seconds = (elapsed() - first) / 1000
      return seconds > 0 ? Double(timings.chunks - 1) / seconds : nil
    }
  }

  /// The interval behind `liveRate`: output updates after the first and the seconds since it.
  func liveWindow() -> EngineBandwidthEstimate.Window? {
    lock.withLock {
      guard let first = timings.firstTokenMilliseconds, timings.chunks > 1 else { return nil }
      let seconds = ((elapsed() - first) / 1000 * 1000).rounded() / 1000
      guard seconds > 0, seconds.isFinite else { return nil }
      return .live(updates: timings.chunks - 1, seconds: seconds)
    }
  }
}

/// What the menu bar extra and the Engine page show while a request generates.
struct EngineActivity: Codable, Sendable, Equatable {
  let generating: Bool
  let model: String?
  let tokensPerSecond: Double?
  let outputTokens: Int
}

/// One request in the monitor's ring buffer. Metadata only: never prompt or response text, tool
/// names or arguments, headers or keys.
struct EngineRequestSummary: Codable, Sendable, Equatable {
  let id: String
  /// Seconds since 1970.
  let time: Double
  let method: String
  let route: String
  let model: String?
  let status: Int?
  let outcome: String
  let errorCode: String?
  let promptTokens: Int?
  let cachedPromptTokens: Int?
  let outputTokens: Int?
  /// GGUF context shift, when it happened (specs/orvlet-engine-context-shift.md).
  var contextShifts: Int? = nil
  var discardedTokens: Int? = nil
  var truncatedPromptTokens: Int? = nil
  let queueMilliseconds: Double?
  let timeToFirstTokenMilliseconds: Double?
  let prefillTokensPerSecond: Double?
  let generationTokensPerSecond: Double?
  let durationMilliseconds: Double
  let audioSeconds: Double?
  /// The engine holds this request's measured flow (`GET /orvlet/requests/{id}/flow`, row 1591).
  var flow: Bool? = nil
  /// Whether this request was served under batch-invariant MLX mode (row 1691).
  var batchInvariant: Bool? = nil
  /// Row 2452: the model's GPU power cap, the mean sampled GPU power, and the energy that power
  /// spent per generated token over the decode interval.
  var gpuPowerLimitWatts: Int? = nil
  var gpuPowerWatts: Double? = nil
  var energyPerTokenMillijoules: Double? = nil

  /// A request that generated text (chat), as opposed to a listing, embedding or speech request.
  var generated: Bool { outputTokens != nil }

  init(_ record: LocalAPIRequestRecord) {
    id = record.id.uuidString.lowercased()
    time = record.timestamp.timeIntervalSince1970
    method = record.method
    route = record.route
    model = record.model
    status = record.status
    outcome = record.outcome.rawValue
    errorCode = record.errorCode
    promptTokens = record.promptTokens
    cachedPromptTokens = record.cachedPromptTokens
    outputTokens = record.outputTokens
    contextShifts = record.contextShifts
    discardedTokens = record.discardedTokens
    truncatedPromptTokens = record.truncatedPromptTokens
    batchInvariant = record.batchInvariant
    durationMilliseconds = Self.rounded(record.durationMilliseconds) ?? 0
    audioSeconds = record.audioSeconds
    let timings = record.timings
    queueMilliseconds = Self.rounded(timings?.admittedMilliseconds)
    timeToFirstTokenMilliseconds = Self.rounded(timings?.firstTokenMilliseconds ?? record.firstTextMilliseconds)
    if let admitted = timings?.admittedMilliseconds, let first = timings?.firstTokenMilliseconds, first > admitted,
      let prompt = record.promptTokens {
      let fresh = max(0, prompt - (record.cachedPromptTokens ?? 0))
      prefillTokensPerSecond = fresh > 0 ? Self.rounded(Double(fresh) / ((first - admitted) / 1000)) : nil
    } else { prefillTokensPerSecond = nil }
    if let first = timings?.firstTokenMilliseconds, let last = timings?.lastTokenMilliseconds, last > first,
      let output = record.outputTokens, output > 1 {
      generationTokensPerSecond = Self.rounded(Double(output - 1) / ((last - first) / 1000))
    } else { generationTokensPerSecond = nil }
    // Row 2452: milliwatts × milliseconds is microjoules, so the mean power over the decode
    // interval divided by 1,000 and over its tokens is millijoules per token.
    gpuPowerLimitWatts = record.flow?.gpuPowerLimitWatts
    if let sample = record.flow?.gpuPower, sample.sampleCount > 0 {
      gpuPowerWatts = Self.rounded(Double(sample.averageMilliwatts) / 1_000)
      if let first = timings?.firstTokenMilliseconds, let last = timings?.lastTokenMilliseconds, last > first,
        let output = record.outputTokens, output > 0 {
        energyPerTokenMillijoules = Self.rounded(
          Double(sample.averageMilliwatts) * (last - first) / Double(output) / 1_000)
      }
    }
  }

  static func rounded(_ value: Double?) -> Double? {
    guard let value, value.isFinite else { return nil }
    return (value * 10).rounded() / 10
  }
}

/// Counters since the engine started.
struct EngineMetricsTotals: Codable, Sendable, Equatable {
  var requests = 0
  var completed = 0
  var rejected = 0
  var failed = 0
  var cancelled = 0
  var generationRequests = 0
  var promptTokens = 0
  var cachedPromptTokens = 0
  var outputTokens = 0
  /// Generation requests that reused a cached prompt prefix.
  var promptCacheHits = 0
  /// Cached ÷ prompt tokens over all generation requests (0 when there were none).
  var promptCacheReuseRatio = 0.0
}

/// The monitor's view of recent work, as `GET /orvlet/metrics` and `monitor` report it.
struct EngineMetricsSnapshot: Codable, Sendable, Equatable {
  let startedAt: Double
  let uptimeSeconds: Double
  let totals: EngineMetricsTotals
  let live: EngineActivity
  /// The last generation request's rate and time to first token, and medians over the buffer.
  let lastGenerationTokensPerSecond: Double?
  let medianGenerationTokensPerSecond: Double?
  let lastTimeToFirstTokenMilliseconds: Double?
  let medianTimeToFirstTokenMilliseconds: Double?
  /// Oldest first.
  let recent: [EngineRequestSummary]
}

/// The engine's local, in-memory request metrics: a ring buffer of recent requests and totals since
/// start. Nothing here is uploaded or written anywhere but the engine log (EngineLog.swift).
final class EngineMetrics: @unchecked Sendable {
  static let capacity = 256
  /// Routes the monitor serves; reading metrics is not itself a request worth recording.
  static let monitorRoutes: Set<String> = ["/v1/models/status", "/orvlet/metrics", "/metrics", "/orvlet/logs"]

  private let lock = NSLock()
  private let started = Date()
  private var buffer: [EngineRequestSummary] = []
  private var next = 0
  private var totals = EngineMetricsTotals()
  private var active: EngineRequestMeter?
  private var lastActivity: (at: ContinuousClock.Instant, generating: Bool)?
  /// The decode interval of the last recorded generation request and the model it ran (nil when it
  /// had no rate), so an estimate never multiplies one model's weights by another model's rate.
  private var lastDecoded: (window: EngineBandwidthEstimate.Window, model: String?)?
  /// The model each admitted request ran, by request id, until its record arrives.
  private var requestModels: [UUID: String] = [:]
  /// Admitted requests whose generation has not ended, so a flow can say its process counters
  /// overlapped another request (specs/orvlet-engine-request-flow-row-1591.md).
  private var inFlight: [UUID: EngineRequestMeter] = [:]
  /// The measured flows of the most recent requests, newest last.
  private var flows: [EngineRequestFlow] = []
  static let flowCapacity = 32
  private let onActivity: @Sendable (EngineActivity) -> Void
  private let minimumActivityInterval: Duration

  init(minimumActivityInterval: Duration = .seconds(1), onActivity: @escaping @Sendable (EngineActivity) -> Void = { _ in }) {
    self.onActivity = onActivity
    self.minimumActivityInterval = minimumActivityInterval
  }

  /// `id`: the request record's id, so the meter and the record name the same request.
  func makeMeter(id: UUID = UUID()) -> EngineRequestMeter { EngineRequestMeter(id: id, observer: self) }

  /// The generating request's decode interval, or nil when none generates.
  func liveDecodeWindow() -> EngineBandwidthEstimate.Window? {
    let meter = lock.withLock { active }
    return meter?.liveWindow()
  }

  /// The last recorded generation request's decode interval (first to last token) and its model.
  func lastDecode() -> (window: EngineBandwidthEstimate.Window, model: String?)? { lock.withLock { lastDecoded } }

  func lastDecodeWindow() -> EngineBandwidthEstimate.Window? { lastDecode()?.window }

  static func decodeWindow(_ record: LocalAPIRequestRecord) -> EngineBandwidthEstimate.Window? {
    guard let first = record.timings?.firstTokenMilliseconds, let last = record.timings?.lastTokenMilliseconds,
      last > first, let output = record.outputTokens, output > 1 else { return nil }
    let seconds = ((last - first) / 1000 * 1000).rounded() / 1000
    guard seconds > 0, seconds.isFinite else { return nil }
    return .last(tokens: output - 1, seconds: seconds)
  }

  /// Records a finished request. Monitor routes are not recorded. Returns what was recorded.
  @discardableResult
  func record(_ record: LocalAPIRequestRecord) -> EngineRequestSummary? {
    guard !Self.monitorRoutes.contains(record.route), record.route != EngineMonitor.flowRouteLabel,
      !EngineCacheAPI.readRoutes.contains(record.route) else { return nil }
    let flow = EngineRequestFlow.make(record)
    var summary = EngineRequestSummary(record)
    summary.flow = flow == nil ? nil : true
    lock.withLock {
      if let flow {
        flows.append(flow)
        if flows.count > Self.flowCapacity { flows.removeFirst(flows.count - Self.flowCapacity) }
      }
      if buffer.count < Self.capacity { buffer.append(summary) } else { buffer[next] = summary }
      next = (next + 1) % Self.capacity
      totals.requests += 1
      switch record.outcome {
      case .completed: totals.completed += 1
      case .rejected: totals.rejected += 1
      case .failed: totals.failed += 1
      case .cancelled: totals.cancelled += 1
      }
      let model = requestModels.removeValue(forKey: record.id)
      if summary.generated {
        lastDecoded = summary.generationTokensPerSecond == nil ? nil : Self.decodeWindow(record).map { ($0, model) }
        totals.generationRequests += 1
        totals.promptTokens += summary.promptTokens ?? 0
        totals.cachedPromptTokens += summary.cachedPromptTokens ?? 0
        totals.outputTokens += summary.outputTokens ?? 0
        if (summary.cachedPromptTokens ?? 0) > 0 { totals.promptCacheHits += 1 }
        totals.promptCacheReuseRatio = totals.promptTokens > 0
          ? (Double(totals.cachedPromptTokens) / Double(totals.promptTokens) * 1000).rounded() / 1000 : 0
      }
    }
    return summary
  }

  /// The measured flow of a recent request (lowercase or uppercase id), or nil when the engine no
  /// longer holds it.
  func flow(id: String) -> EngineRequestFlow? {
    let wanted = id.lowercased()
    return lock.withLock { flows.last { $0.requestId == wanted } }
  }

  /// Recent requests, oldest first.
  func recent() -> [EngineRequestSummary] {
    lock.withLock {
      buffer.count < Self.capacity ? buffer : Array(buffer[next...] + buffer[..<next])
    }
  }

  func live() -> EngineActivity {
    let meter = lock.withLock { active }
    guard let meter else { return EngineActivity(generating: false, model: nil, tokensPerSecond: nil, outputTokens: 0) }
    return EngineActivity(generating: true, model: meter.modelID, tokensPerSecond: meter.liveRate().flatMap { EngineRequestSummary.rounded($0) },
      outputTokens: meter.snapshot.chunks)
  }

  func snapshot() -> EngineMetricsSnapshot {
    let recent = recent()
    let totals = lock.withLock { self.totals }
    let generated = recent.filter(\.generated)
    let rates = generated.compactMap(\.generationTokensPerSecond)
    let firsts = generated.compactMap(\.timeToFirstTokenMilliseconds)
    return EngineMetricsSnapshot(
      startedAt: started.timeIntervalSince1970, uptimeSeconds: (Date().timeIntervalSince(started) * 10).rounded() / 10,
      totals: totals, live: live(),
      lastGenerationTokensPerSecond: generated.last?.generationTokensPerSecond,
      medianGenerationTokensPerSecond: Self.median(rates),
      lastTimeToFirstTokenMilliseconds: generated.last?.timeToFirstTokenMilliseconds,
      medianTimeToFirstTokenMilliseconds: Self.median(firsts), recent: recent)
  }

  static func median(_ values: [Double]) -> Double? {
    guard !values.isEmpty else { return nil }
    let sorted = values.sorted()
    let middle = sorted.count / 2
    return sorted.count % 2 == 1 ? sorted[middle] : EngineRequestSummary.rounded((sorted[middle - 1] + sorted[middle]) / 2)
  }

  // MARK: Live activity (menu bar extra)

  fileprivate func meterStarted(_ meter: EngineRequestMeter, gguf: Bool = false) {
    let model = meter.modelID
    let overlapping: [EngineRequestMeter] = lock.withLock {
      if inFlight.count >= 64, let stale = inFlight.keys.first { inFlight.removeValue(forKey: stale) }
      inFlight[meter.id] = meter
      return inFlight.count > 1 ? Array(inFlight.values) : []
    }
    for other in overlapping { other.markOverlapped() }
    lock.withLock {
      active = meter
      if let model {
        // Bounded: a request that is never recorded cannot grow this.
        if requestModels.count >= 64, let stale = requestModels.keys.first { requestModels.removeValue(forKey: stale) }
        requestModels[meter.id] = model
      }
    }
    // The meter lives as long as its request's record; the capture watchdog ends a capture whose
    // request is gone without reporting its end.
    EngineGPUCapture.shared.requestStarted(meter.id, gguf: gguf, alive: { [weak meter] in meter != nil })
  }

  fileprivate func meterProgressed(_ meter: EngineRequestMeter) {
    let due: Bool = lock.withLock {
      guard active === meter else { return false }
      let now = ContinuousClock.now
      if let last = lastActivity, last.generating, last.at.duration(to: now) < minimumActivityInterval { return false }
      lastActivity = (now, true)
      return true
    }
    if due { onActivity(live()) }
  }

  fileprivate func meterFinished(_ meter: EngineRequestMeter) {
    EngineGPUCapture.shared.requestFinished(meter.id)
    lock.withLock { _ = inFlight.removeValue(forKey: meter.id) }
    let ended: Bool = lock.withLock {
      guard active === meter else { return false }
      active = nil
      let reported = lastActivity?.generating == true
      lastActivity = (.now, false)
      return reported
    }
    if ended {
      onActivity(EngineActivity(generating: false, model: meter.modelID, tokensPerSecond: nil, outputTokens: meter.snapshot.chunks))
    }
  }
}

// MARK: - Prometheus text format

enum EnginePrometheus {
  /// The metrics in the Prometheus text exposition format (version 0.0.4). Labels carry only the
  /// outcome; model names never become labels.
  static func render(_ snapshot: EngineMetricsSnapshot, status: EngineStatus?, system: EngineSystemMemory?) -> String {
    var lines: [String] = []
    func metric(_ name: String, _ type: String, _ help: String, _ samples: [(labels: String, value: Double)]) {
      lines.append("# HELP orvlet_engine_\(name) \(help)")
      lines.append("# TYPE orvlet_engine_\(name) \(type)")
      for sample in samples { lines.append("orvlet_engine_\(name)\(sample.labels) \(format(sample.value))") }
    }
    let totals = snapshot.totals
    metric("uptime_seconds", "gauge", "Seconds since the engine started.", [("", snapshot.uptimeSeconds)])
    metric("requests_total", "counter", "Loopback API requests by outcome.", [
      ("{outcome=\"completed\"}", Double(totals.completed)), ("{outcome=\"rejected\"}", Double(totals.rejected)),
      ("{outcome=\"failed\"}", Double(totals.failed)), ("{outcome=\"cancelled\"}", Double(totals.cancelled)),
    ])
    metric("generation_requests_total", "counter", "Requests that generated text.", [("", Double(totals.generationRequests))])
    metric("prompt_tokens_total", "counter", "Prompt tokens of generation requests.", [("", Double(totals.promptTokens))])
    metric("prompt_tokens_cached_total", "counter", "Prompt tokens served from the prompt cache.", [("", Double(totals.cachedPromptTokens))])
    metric("output_tokens_total", "counter", "Generated tokens.", [("", Double(totals.outputTokens))])
    metric("prompt_cache_hits_total", "counter", "Generation requests that reused a cached prompt prefix.", [("", Double(totals.promptCacheHits))])
    metric("generating", "gauge", "1 while a request generates.", [("", snapshot.live.generating ? 1 : 0)])
    if let rate = snapshot.lastGenerationTokensPerSecond {
      metric("last_generation_tokens_per_second", "gauge", "Generation rate of the last request.", [("", rate)])
    }
    if let ttft = snapshot.lastTimeToFirstTokenMilliseconds {
      metric("last_time_to_first_token_seconds", "gauge", "Time to first token of the last request.", [("", ttft / 1000)])
    }
    if let status {
      metric("model_loaded", "gauge", "1 while a chat model is loaded.", [("", status.model == nil ? 0 : 1)])
      metric("model_weights_bytes", "gauge", "Weights of the loaded model.", [("", Double(status.model?.weightsBytes ?? 0))])
      metric("kv_cache_bytes", "gauge", "Key/value cache of the loaded model (estimate).", [("", Double(status.memory.kvCacheBytes ?? 0))])
      metric("mlx_active_bytes", "gauge", "MLX active memory.", [("", Double(status.memory.mlxActiveBytes))])
      metric("mlx_cache_bytes", "gauge", "MLX buffer cache.", [("", Double(status.memory.mlxCacheBytes))])
      metric("mlx_peak_bytes", "gauge", "MLX peak memory.", [("", Double(status.memory.mlxPeakBytes))])
      if let footprint = status.memory.processFootprintBytes {
        metric("process_footprint_bytes", "gauge", "The engine's physical footprint.", [("", Double(footprint))])
      }
      metric("memory_reserved_bytes", "gauge", "Memory the engine's governor has reserved.", [("", Double(status.memory.reservedBytes))])
      metric("memory_budget_bytes", "gauge", "The engine's memory budget.", [("", Double(status.memory.budgetBytes))])
      metric("requests_waiting", "gauge", "Requests waiting for their turn.", [("", Double(status.requestsWaiting))])
      metric("memory_pressure", "gauge", "macOS memory pressure: 0 normal, 1 warning, 2 critical.", [("", Double(status.conditions.memoryPressure))])
    }
    if let system {
      metric("system_memory_bytes", "gauge", "Physical memory.", [("", Double(system.physicalBytes))])
      if let available = system.availableBytes {
        metric("system_memory_available_bytes", "gauge", "Memory macOS can hand out without swapping.", [("", Double(available))])
      }
      if let swap = system.swapUsedBytes { metric("system_swap_used_bytes", "gauge", "Swap in use.", [("", Double(swap))]) }
      if let metal = system.metalAllocatedBytes {
        metric("metal_allocated_bytes", "gauge", "Metal memory allocated by the engine.", [("", Double(metal))])
      }
    }
    return lines.joined(separator: "\n") + "\n"
  }

  static func format(_ value: Double) -> String {
    value == value.rounded() && abs(value) < 1e15 ? String(Int64(value)) : String(value)
  }
}

extension EngineRequestMeter.Timings {
  /// llama.cpp's `timings` object for a completed request (specs/orvlet-engine-runtime-parity.md,
  /// "Server timings"), or nil when it produced no output. Durations only.
  func llamaTimings(promptTokens: Int, cachedTokens: Int, outputTokens: Int) -> [String: Any]? {
    guard let admitted = admittedMilliseconds, let first = firstTokenMilliseconds, let last = lastTokenMilliseconds,
      outputTokens > 0 else { return nil }
    // Prompt time ends when prefill finished (or, when the backend did not say, at the first output);
    // generation time runs from there to the last output, as llama.cpp counts them.
    let promptEnd = min(max(promptDoneMilliseconds ?? first, admitted), last)
    let promptN = max(0, promptTokens - cachedTokens)
    let promptMs = max(0, promptEnd - admitted), predictedMs = max(0, last - promptEnd)
    var timings: [String: Any] = ["cache_n": cachedTokens, "prompt_n": promptN, "prompt_ms": promptMs,
      "predicted_n": outputTokens, "predicted_ms": predictedMs]
    // Rates as llama.cpp computes them: n / ms and ms / n.
    if promptN > 0 {
      timings["prompt_per_token_ms"] = promptMs / Double(promptN)
      if promptMs > 0 { timings["prompt_per_second"] = Double(promptN) * 1000 / promptMs }
    }
    timings["predicted_per_token_ms"] = predictedMs / Double(outputTokens)
    if predictedMs > 0 { timings["predicted_per_second"] = Double(outputTokens) * 1000 / predictedMs }
    return timings
  }
}

extension EngineRequestMeter {
  /// This request's `timings`, from what the meter saw and the completion's counts.
  func llamaTimings(_ completion: LocalChatCompletion) -> [String: Any]? {
    guard var timings = snapshot.llamaTimings(promptTokens: completion.promptTokens, cachedTokens: completion.cachedPromptTokens,
      outputTokens: completion.outputTokens) else { return nil }
    // Context shift (specs/orvlet-engine-context-shift.md).
    if let shift = completion.contextShift {
      timings["context_shifts"] = shift.shifts
      timings["n_discarded"] = shift.discarded
      timings["truncated"] = shift.truncated > 0
      timings["n_truncated"] = shift.truncated
    }
    // Speculation, as llama.cpp's server names it: proposed and accepted candidates.
    if let speculation = completion.selfSpeculationUsage, speculation.method != "none" {
      timings["draft_n"] = speculation.proposedTokens
      timings["draft_n_accepted"] = speculation.acceptedTokens
    } else if let draft = completion.draftUsage {
      timings["draft_n"] = draft.acceptedTokens + draft.rejectedTokens
      timings["draft_n_accepted"] = draft.acceptedTokens
    } else if let lookup = completion.promptLookupUsage {
      timings["draft_n"] = lookup.proposedTokens
      timings["draft_n_accepted"] = lookup.acceptedTokens
    }
    return timings
  }
}
