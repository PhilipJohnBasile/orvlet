// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Metal

/// Anything that reports the engine's status (the model host; a fixture in tests).
protocol EngineStatusProviding: Sendable {
  func status() async -> EngineStatus
}

extension EngineModelHost: EngineStatusProviding {}

/// This Mac's memory as the Engine page shows it. Every field is a measurement; nil when macOS did
/// not answer.
struct EngineSystemMemory: Codable, Sendable, Equatable {
  let physicalBytes: UInt64
  /// Free, inactive, purgeable and speculative pages: what macOS can hand out without swapping.
  let availableBytes: UInt64?
  let swapUsedBytes: UInt64?
  /// `kern.memorystatus_level`: percent of memory macOS considers free.
  let memoryStatusLevel: Int?
  /// Metal memory this process has allocated (`MTLDevice.currentAllocatedSize`).
  let metalAllocatedBytes: UInt64?
  /// Metal's recommended working set for this GPU.
  let metalRecommendedWorkingSetBytes: UInt64?

  /// Created once; `MTLDevice` is thread-safe for these reads.
  static let device: MTLDevice? = MTLCreateSystemDefaultDevice()

  static func read() -> Self {
    Self(
      physicalBytes: ProcessInfo.processInfo.physicalMemory,
      availableBytes: EngineGovernor.systemReclaimableBytes(),
      swapUsedBytes: swapUsed(), memoryStatusLevel: sysctlInt("kern.memorystatus_level"),
      metalAllocatedBytes: device.map { UInt64($0.currentAllocatedSize) },
      metalRecommendedWorkingSetBytes: device.map(\.recommendedMaxWorkingSetSize))
  }

  static func swapUsed() -> UInt64? {
    var usage = xsw_usage()
    var size = MemoryLayout<xsw_usage>.size
    guard sysctlbyname("vm.swapusage", &usage, &size, nil, 0) == 0 else { return nil }
    return usage.xsu_used
  }

  static func sysctlInt(_ name: String) -> Int? {
    var value: Int32 = 0
    var size = MemoryLayout<Int32>.size
    guard sysctlbyname(name, &value, &size, nil, 0) == 0 else { return nil }
    return Int(value)
  }
}

/// A monitor route's answer, written by the server (LocalModelServer.swift).
enum EngineMonitorReply {
  case json([String: Any])
  case text(String)
}

/// The engine monitor (specs/orvlet-engine.md, "Engine monitor"): request metrics, the structured
/// log, the monitor routes of the loopback API and the control channel's `monitor`. Local only.
final class EngineMonitor: @unchecked Sendable {
  let metrics: EngineMetrics
  let log: EngineLog
  private let systemMemory: @Sendable () -> EngineSystemMemory
  private let sampleResourceUtilization: @Sendable () -> EngineResourceUtilization
  private let lock = NSLock()
  private var previous: EngineStatus?
  private var statusProviderSet: (any EngineStatusProviding)?

  init(
    log: EngineLog,
    systemMemory: @escaping @Sendable () -> EngineSystemMemory = EngineSystemMemory.read,
    resourceUtilization: @escaping @Sendable () -> EngineResourceUtilization = {
      EngineResourceUtilizationSampler.shared.sample()
    },
    onActivity: @escaping @Sendable (EngineActivity) -> Void = { _ in }
  ) {
    self.log = log
    self.systemMemory = systemMemory
    sampleResourceUtilization = resourceUtilization
    metrics = EngineMetrics(onActivity: onActivity)
  }

  /// The status source, set once the model host exists (it is created after the monitor).
  func attach(_ provider: any EngineStatusProviding) {
    lock.withLock { statusProviderSet = provider }
  }

  private func status() async -> EngineStatus? {
    guard let provider = lock.withLock({ statusProviderSet }) else { return nil }
    return await provider.status()
  }

  // MARK: Requests

  /// Records a finished loopback request in the metrics and the log.
  func record(_ record: LocalAPIRequestRecord) {
    guard let summary = metrics.record(record) else { return }
    var fields: [String: EngineLogValue] = [
      "id": .string(summary.id), "method": .string(summary.method), "route": .string(summary.route),
      "outcome": .string(summary.outcome), "durationMs": .double(summary.durationMilliseconds),
    ]
    if let model = summary.model { fields["model"] = .string(model) }
    if let status = summary.status { fields["status"] = .int(status) }
    if let code = summary.errorCode { fields["errorCode"] = .string(code) }
    if record.outcome == .failed || record.errorCode == NativeChatInput.rejectedCode || record.errorCode == "chat_template_error" {
      if let errorType = record.errorType, !errorType.isEmpty { fields["errorType"] = .string(errorType) }
      if let errorMessage = record.errorMessage, !errorMessage.isEmpty { fields["errorMessage"] = .string(errorMessage) }
    }
    if let value = summary.promptTokens { fields["promptTokens"] = .int(value) }
    if let value = summary.cachedPromptTokens { fields["cachedPromptTokens"] = .int(value) }
    if let value = summary.outputTokens { fields["outputTokens"] = .int(value) }
    if let value = summary.contextShifts { fields["contextShifts"] = .int(value) }
    if let value = summary.discardedTokens { fields["discardedTokens"] = .int(value) }
    if let value = summary.truncatedPromptTokens { fields["truncatedPromptTokens"] = .int(value) }
    if let value = summary.queueMilliseconds { fields["queueMs"] = .double(value) }
    if let value = summary.timeToFirstTokenMilliseconds { fields["ttftMs"] = .double(value) }
    if let value = summary.generationTokensPerSecond { fields["tokensPerSecond"] = .double(value) }
    let level = summary.outcome == "failed" ? "error" : summary.outcome == "rejected" ? "warn" : "info"
    log.write(level, "request", fields)
  }

  // MARK: Status changes (load, unload, memory pressure)

  /// Logs what changed between two status reports. Called with every `status` event.
  func observe(_ status: EngineStatus) {
    let before = lock.withLock { () -> EngineStatus? in
      defer { previous = status }
      return previous
    }
    if let loading = status.loadingModel, loading != before?.loadingModel {
      log.info("model.loading", ["model": .string(loading)])
    }
    if let model = status.model, model.id != before?.model?.id || model.loadedAt != before?.model?.loadedAt {
      var fields: [String: EngineLogValue] = [
        "model": .string(model.id), "format": .string(model.format), "contextTokens": .int(model.contextTokens),
        "weightsBytes": .int(Int(clamping: model.weightsBytes)), "loadSeconds": .double((model.loadSeconds * 100).rounded() / 100),
      ]
      if let bits = model.kvBits { fields["kvBits"] = .int(bits) }
      log.info("model.loaded", fields)
    } else if status.model == nil, let old = before?.model {
      log.info("model.unloaded", ["model": .string(old.id)])
    }
    if status.loadingModel == nil, before?.loadingModel != nil, status.model == nil || status.model?.id != before?.loadingModel,
      let error = status.lastError {
      log.error("model.load_failed", ["model": .string(before?.loadingModel ?? ""), "message": .string(error)])
    }
    if status.conditions.memoryPressure != (before?.conditions.memoryPressure ?? 0) {
      let names = ["normal", "warning", "critical"]
      let level = Int(min(2, status.conditions.memoryPressure))
      log.write(level == 0 ? "info" : level == 1 ? "warn" : "error", "memory.pressure", ["level": .string(names[level])])
    }
  }

  // MARK: Snapshots

  struct Snapshot: Encodable, Sendable {
    let status: EngineStatus?
    let metrics: EngineMetricsSnapshot
    let system: EngineSystemMemory
    let logs: [EngineLogEntry]
    let logFile: String?
    /// Kept prompt caches and the loaded model's parsers (specs/orvlet-engine-cache-and-reasoning.md).
    var cache: PromptCacheStats? = nil
    var parsers: EngineParsers? = nil
    /// Power mode and weight-bandwidth estimate (specs/orvlet-engine-power-and-diagnostics.md).
    var power: EnginePowerStatus? = nil
    var bandwidth: EngineBandwidthEstimate? = nil
    /// On-demand CPU and best-effort GPU sample for the active-generation timeline.
    var resourceUtilization: EngineResourceUtilization? = nil
    /// Metal GPU capture state (row 1346): availability, armed/capturing, and the last outcome.
    var gpuCapture: EngineGPUCapture.Status? = nil
    /// Model-stage measurement state (row 1591): armed for the next request, or measuring one.
    var requestFlow: EngineStageProfiler.Status? = nil
  }

  /// The control channel's `monitor`: status, metrics, system memory and the log tail.
  func snapshot(logLimit: Int = 200) async -> Snapshot {
    let metricsSnapshot = metrics.snapshot()
    let utilization = metricsSnapshot.live.generating ? sampleResourceUtilization() : nil
    var snapshot = Snapshot(
      status: await status(), metrics: metricsSnapshot, system: systemMemory(),
      logs: log.recent(limit: logLimit), logFile: log.fileURL?.path)
    snapshot.resourceUtilization = utilization
    if let cacheControl = lock.withLock({ statusProviderSet }) as? any EngineCacheControlling {
      snapshot.cache = await cacheControl.promptCacheStats()
      snapshot.parsers = await cacheControl.parsers()
    }
    snapshot.power = EnginePower.shared.status
    snapshot.bandwidth = await bandwidth(snapshot.metrics)
    snapshot.gpuCapture = EngineGPUCapture.shared.status(modelFormat: snapshot.status?.model?.format)
    snapshot.requestFlow = EngineStageProfiler.shared.status
    return snapshot
  }

  // MARK: Routes

  /// The route name a path belongs to, or nil when it is not a monitor route.
  static func route(for path: String) -> String? {
    let trimmed = path.count > 1 && path.hasSuffix("/") ? String(path.dropLast()) : path
    return EngineMetrics.monitorRoutes.contains(trimmed) ? trimmed : nil
  }

  /// The flow route's label (`GET /orvlet/requests/{id}/flow`, row 1591) when `path` is one.
  static let flowRouteLabel = "/orvlet/requests/{id}/flow"

  static func flowRoute(for path: String) -> String? { flowRequestID(path) == nil ? nil : flowRouteLabel }

  /// The request id of a flow route path: a UUID between `/orvlet/requests/` and `/flow`.
  static func flowRequestID(_ path: String) -> String? {
    let trimmed = path.count > 1 && path.hasSuffix("/") ? String(path.dropLast()) : path
    let prefix = "/orvlet/requests/", suffix = "/flow"
    guard trimmed.hasPrefix(prefix), trimmed.hasSuffix(suffix), trimmed.count > prefix.count + suffix.count else { return nil }
    let id = String(trimmed.dropFirst(prefix.count).dropLast(suffix.count))
    return UUID(uuidString: id) == nil ? nil : id.lowercased()
  }

  /// The flow of a recent request, or 404 when the engine no longer holds it. Never loads a model.
  func flowReply(path: String) -> (status: Int, body: [String: Any]) {
    guard let id = Self.flowRequestID(path), let flow = metrics.flow(id: id), let object = Self.json(flow) else {
      return (404, ["error": ["code": "not_found", "message": "The engine holds no measured flow for that request."]])
    }
    return (200, object)
  }

  /// Answers a monitor route. Never loads a model and never waits for a turn.
  func reply(route: String) async -> EngineMonitorReply {
    switch route {
    case "/v1/models/status":
      let status = await status()
      var object = Self.json(status) ?? [:]
      object["object"] = "orvlet.model_status"
      if var memory = object["memory"] as? [String: Any] {
        memory["metalAllocatedBytes"] = systemMemory().metalAllocatedBytes.map { $0 as Any } ?? NSNull()
        object["memory"] = memory
      }
      return .json(object)
    case "/orvlet/metrics":
      var object = Self.json(metrics.snapshot()) ?? [:]
      object["object"] = "orvlet.metrics"
      object["system"] = Self.json(systemMemory()) ?? [:]
      if let status = await status() {
        object["memory"] = Self.json(status.memory) ?? [:]
        object["model"] = status.model.flatMap { Self.json($0) } ?? NSNull()
        object["state"] = status.state
      }
      object["power"] = Self.json(EnginePower.shared.status) ?? NSNull()
      object["bandwidth"] = Self.json(await bandwidth(metrics.snapshot())) ?? NSNull()
      return .json(object)
    case "/metrics":
      return .text(EnginePrometheus.render(metrics.snapshot(), status: await status(), system: systemMemory()))
    default:
      let entries = log.recent().compactMap { Self.json($0) }
      return .json(["object": "list", "data": entries])
    }
  }

  /// The effective weight-bandwidth estimate for the live rate, or the last request's, with the
  /// window behind the rate (specs/orvlet-engine-effective-bandwidth-v153-row-1110.md).
  func bandwidth(_ metrics: EngineMetricsSnapshot) async -> EngineBandwidthEstimate {
    let source = lock.withLock { statusProviderSet } as? any EngineBandwidthSource
    let loaded = await source?.bandwidthModel()
    // A rate counts only for the model that produced it: another model's rate is a missing input.
    let liveOnLoaded = metrics.live.generating && loaded != nil && metrics.live.model == loaded?.id
    // The rate is taken from the same reading as its window, so the two always agree.
    let liveWindow = liveOnLoaded ? self.metrics.liveDecodeWindow() : nil
    let liveRate = liveOnLoaded ? (liveWindow?.rate ?? metrics.live.tokensPerSecond) : nil
    let last = self.metrics.lastDecode()
    let lastWindow = loaded != nil && last?.model == loaded?.id ? last?.window : nil
    return EngineBandwidthEstimate.make(chip: EngineBandwidthEstimate.chipName, gpuCores: EngineBandwidthEstimate.gpuCoreCount,
      model: loaded.map { ($0.weightsBytes, $0.mixtureOfExperts) }, liveRate: liveRate, lastRate: lastWindow?.rate,
      liveWindow: liveRate == nil ? nil : liveWindow, lastWindow: lastWindow,
      reference: EngineBandwidthReferenceStore.shared.last, counterSets: EngineBandwidthEstimate.metalCounterSets)
  }

  static func json<T: Encodable>(_ value: T) -> [String: Any]? {
    guard let data = try? JSONEncoder().encode(value) else { return nil }
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
  }
}
