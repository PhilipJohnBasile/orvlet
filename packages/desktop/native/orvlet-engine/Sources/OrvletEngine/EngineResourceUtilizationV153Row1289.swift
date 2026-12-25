// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreFoundation
import Darwin
import Foundation
import IOKit

/// Diagnostic-only telemetry from unprivileged `libIOReport.dylib` channels (Energy Model, GPU Stats,
/// CPU Stats). Advisory only — never used for admission decisions and never alters `neuralEngine`.
struct EngineIOReportDiagnosticTelemetry: Codable, Sendable, Equatable {
  var diagnosticOnly: Bool = true
  var advisoryOnly: Bool = true
  let available: Bool
  let status: String
  var source: String = "libIOReport-unprivileged-diagnostic"
  var gpuEnergyWatts: Double? = nil
  var gpuActivePStatePercent: Double? = nil
  var cpuSuperClusterActivePercent: Double? = nil
  var cpuPerfClusterActivePercent: Double? = nil

  static let unavailable = EngineIOReportDiagnosticTelemetry(
    available: false, status: "unavailable"
  )
}

/// One on-demand hardware utilization sample for the local Engine monitor
/// (specs/engine-resource-utilization-timeline-row1289-v153.md). Every percentage names its counter,
/// confidence and scope; the Neural Engine has no public counter and is always unavailable.
struct EngineResourceUtilization: Codable, Sendable, Equatable {
  let sampledAt: Double
  let cpuPercent: Double?
  let gpuPercent: Double?
  let gpuSource: String
  var cpuSource: String = Self.cpuSourceId
  var cpuWindowSeconds: Double? = nil
  var cpuConfidence: String = "documented-counter"
  var gpuConfidence: String = "best-effort"
  var scope: String = "system"
  var neuralEngine: String = "unavailable"
  var ioReport: EngineIOReportDiagnosticTelemetry? = nil

  static let gpuSourceId = "ioregistry-best-effort"
  static let cpuSourceId = "host-processor-info"
}

struct EngineProcessorCPUState: Equatable, Sendable {
  let user: UInt64
  let system: UInt64
  let idle: UInt64
  let nice: UInt64
}

struct EngineProcessorCPUCounterSampler {
  private var previous: [EngineProcessorCPUState]?

  mutating func sample(_ current: [EngineProcessorCPUState]?) -> Double? {
    guard let current, !current.isEmpty else { return nil }
    defer { previous = current }
    guard let previous, previous.count == current.count else { return nil }

    var busyDelta: UInt64 = 0
    var totalDelta: UInt64 = 0
    for (before, after) in zip(previous, current) {
      let pairs = [(before.user, after.user), (before.system, after.system),
        (before.idle, after.idle), (before.nice, after.nice)]
      for (old, new) in pairs where new < old { return nil }
      let user = after.user - before.user
      let system = after.system - before.system
      let idle = after.idle - before.idle
      let nice = after.nice - before.nice
      busyDelta += user + system + nice
      totalDelta += user + system + idle + nice
    }
    guard totalDelta > 0 else { return nil }
    return ((Double(busyDelta) / Double(totalDelta)) * 1000).rounded() / 10
  }
}

struct IOReportChannelReading: Sendable {
  let group: String
  let subgroup: String
  let channel: String
  let unitLabel: String
  let simpleValue: Int64?
  let states: [(name: String, residency: Int64)]
}

/// Evaluates normalized delta channel readings into purely diagnostic telemetry.
func summarizeIOReportDeltaChannels(_ readings: [IOReportChannelReading], elapsedSeconds: Double) -> EngineIOReportDiagnosticTelemetry {
  guard elapsedSeconds > 0, elapsedSeconds.isFinite, !readings.isEmpty else { return .unavailable }
  var gpuJoules = 0.0
  var hasGpuEnergy = false
  var gpuActiveTicks: Int64 = 0
  var gpuTotalTicks: Int64 = 0
  var superPercents: [Double] = []
  var perfPercents: [Double] = []

  for item in readings {
    if item.group == "Energy Model", item.channel.localizedCaseInsensitiveContains("GPU Energy"), let raw = item.simpleValue, raw >= 0 {
      let scale: Double
      switch item.unitLabel.trimmingCharacters(in: .whitespacesAndNewlines) {
      case "nJ": scale = 1e-9
      case "uJ": scale = 1e-6
      case "mJ": scale = 1e-3
      default: scale = 1.0
      }
      gpuJoules += Double(raw) * scale
      hasGpuEnergy = true
    } else if item.group == "GPU Stats", item.channel == "GPUPH" || item.subgroup.contains("Performance States") {
      for state in item.states where state.residency >= 0 {
        gpuTotalTicks += state.residency
        let upper = state.name.uppercased()
        if upper != "OFF", upper != "IDLE", upper != "DOWN" { gpuActiveTicks += state.residency }
      }
    } else if item.group == "CPU Stats", !item.states.isEmpty {
      let total = item.states.reduce(Int64(0)) { $0 + max(0, $1.residency) }
      guard total > 0 else { continue }
      let active = item.states.reduce(Int64(0)) { sum, st in
        let upper = st.name.uppercased()
        let isIdle = upper == "IDLE" || upper == "DOWN" || upper == "OFF"
        return isIdle ? sum : sum + max(0, st.residency)
      }
      let pct = (Double(active) / Double(total)) * 100.0
      let nameUpper = item.channel.uppercased()
      if nameUpper.hasPrefix("PCPU") || nameUpper.hasPrefix("SCPU") {
        superPercents.append(pct)
      } else if nameUpper.hasPrefix("MCPU") || nameUpper.hasPrefix("ECPU") {
        perfPercents.append(pct)
      }
    }
  }
  let round1 = { (v: Double) in (v * 10).rounded() / 10 }
  let watts = hasGpuEnergy ? ((gpuJoules / elapsedSeconds) * 1000).rounded() / 1000 : nil
  let gpuActive = gpuTotalTicks > 0 ? round1((Double(gpuActiveTicks) / Double(gpuTotalTicks)) * 100.0) : nil
  let superAvg = superPercents.isEmpty ? nil : round1(superPercents.reduce(0, +) / Double(superPercents.count))
  let perfAvg = perfPercents.isEmpty ? nil : round1(perfPercents.reduce(0, +) / Double(perfPercents.count))
  return EngineIOReportDiagnosticTelemetry(
    available: true, status: "measured", gpuEnergyWatts: watts, gpuActivePStatePercent: gpuActive,
    cpuSuperClusterActivePercent: superAvg, cpuPerfClusterActivePercent: perfAvg)
}

/// Optional unprivileged `libIOReport.dylib` sampler. Never throws and never blocks generation.
final class EngineIOReportDiagnosticSampler: @unchecked Sendable {
  private typealias CopyChannelsFn = @convention(c) (CFString?, CFString?, UInt64, UInt64, UInt64) -> Unmanaged<CFMutableDictionary>?
  private typealias MergeChannelsFn = @convention(c) (CFMutableDictionary?, CFMutableDictionary?, CFTypeRef?) -> Void
  private typealias CreateSubFn = @convention(c) (UnsafeRawPointer?, CFMutableDictionary?, UnsafeMutablePointer<Unmanaged<CFMutableDictionary>?>?, UInt64, CFTypeRef?) -> UnsafeMutableRawPointer?
  private typealias CreateSamplesFn = @convention(c) (UnsafeMutableRawPointer?, CFMutableDictionary?, CFTypeRef?) -> Unmanaged<CFDictionary>?
  private typealias CreateDeltaFn = @convention(c) (CFDictionary?, CFDictionary?, CFTypeRef?) -> Unmanaged<CFDictionary>?
  private typealias IterateFn = @convention(c) (CFDictionary?, @convention(block) (CFDictionary) -> Int32) -> Int32
  private typealias GetStrFn = @convention(c) (CFDictionary) -> Unmanaged<CFString>?
  private typealias GetIntFn = @convention(c) (CFDictionary) -> Int32
  private typealias GetSimpleFn = @convention(c) (CFDictionary, Int32) -> Int64
  private typealias GetStateNameFn = @convention(c) (CFDictionary, Int32) -> Unmanaged<CFString>?
  private typealias GetStateResFn = @convention(c) (CFDictionary, Int32) -> Int64

  private struct LibraryAPI {
    let handle: UnsafeMutableRawPointer
    let copyChannels: CopyChannelsFn
    let mergeChannels: MergeChannelsFn
    let createSub: CreateSubFn
    let createSamples: CreateSamplesFn
    let createDelta: CreateDeltaFn
    let iterate: IterateFn
    let getGroup: GetStrFn
    let getSubGroup: GetStrFn
    let getChannelName: GetStrFn
    let getUnitLabel: GetStrFn
    let getFormat: GetIntFn
    let getSimple: GetSimpleFn
    let getStateCount: GetIntFn
    let getStateName: GetStateNameFn
    let getStateRes: GetStateResFn
  }

  private let api: LibraryAPI?
  private var subscription: AnyObject?
  private var subbedChannels: CFMutableDictionary?
  private var previousSample: CFDictionary?
  private var previousTimestamp: Double?

  init(libraryPath: String = "/usr/lib/libIOReport.dylib") {
    #if DEBUG
    guard let handle = dlopen(libraryPath, RTLD_LAZY) else { api = nil; return }
    func sym<T>(_ name: String) -> T? { dlsym(handle, name).map { unsafeBitCast($0, to: T.self) } }
    guard let copyChannels: CopyChannelsFn = sym("IOReportCopyChannelsInGroup"),
      let mergeChannels: MergeChannelsFn = sym("IOReportMergeChannels"),
      let createSub: CreateSubFn = sym("IOReportCreateSubscription"),
      let createSamples: CreateSamplesFn = sym("IOReportCreateSamples"),
      let createDelta: CreateDeltaFn = sym("IOReportCreateSamplesDelta"),
      let iterate: IterateFn = sym("IOReportIterate"),
      let getGroup: GetStrFn = sym("IOReportChannelGetGroup"),
      let getSubGroup: GetStrFn = sym("IOReportChannelGetSubGroup"),
      let getChannelName: GetStrFn = sym("IOReportChannelGetChannelName"),
      let getUnitLabel: GetStrFn = sym("IOReportChannelGetUnitLabel"),
      let getFormat: GetIntFn = sym("IOReportChannelGetFormat"),
      let getSimple: GetSimpleFn = sym("IOReportSimpleGetIntegerValue"),
      let getStateCount: GetIntFn = sym("IOReportStateGetCount"),
      let getStateName: GetStateNameFn = sym("IOReportStateGetNameForIndex"),
      let getStateRes: GetStateResFn = sym("IOReportStateGetResidency") else {
      dlclose(handle); api = nil; return
    }
    api = LibraryAPI(handle: handle, copyChannels: copyChannels, mergeChannels: mergeChannels,
      createSub: createSub, createSamples: createSamples, createDelta: createDelta, iterate: iterate,
      getGroup: getGroup, getSubGroup: getSubGroup, getChannelName: getChannelName, getUnitLabel: getUnitLabel,
      getFormat: getFormat, getSimple: getSimple, getStateCount: getStateCount,
      getStateName: getStateName, getStateRes: getStateRes)
    setupSubscription()
    #else
    // Shipped release builds stay 100% public Apple APIs and never dlopen libIOReport.dylib.
    _ = libraryPath
    api = nil
    #endif
  }

  private func setupSubscription() {
    guard let api else { return }
    let groups = ["Energy Model", "GPU Stats", "CPU Stats"]
    var merged: CFMutableDictionary?
    for group in groups {
      guard let ch = api.copyChannels(group as CFString, nil, 0, 0, 0)?.takeRetainedValue() else { continue }
      if let dst = merged { api.mergeChannels(dst, ch, nil) } else { merged = ch }
    }
    guard let channels = merged,
      let list = (channels as NSDictionary)["IOReportChannels"] as? NSArray, list.count > 0 else { return }
    var outSubbed: Unmanaged<CFMutableDictionary>?
    guard let rawSub = api.createSub(nil, channels, &outSubbed, 0, nil) else { return }
    subscription = Unmanaged<AnyObject>.fromOpaque(rawSub).takeRetainedValue()
    subbedChannels = outSubbed?.takeRetainedValue()
  }

  func sample(at timestamp: Double) -> EngineIOReportDiagnosticTelemetry {
    guard let api, let sub = subscription, let subbed = subbedChannels else { return .unavailable }
    let subPtr = Unmanaged.passUnretained(sub).toOpaque()
    guard let current = api.createSamples(subPtr, subbed, nil)?.takeRetainedValue() else { return .unavailable }
    defer { previousSample = current; previousTimestamp = timestamp }
    guard let prev = previousSample, let prevAt = previousTimestamp else {
      return EngineIOReportDiagnosticTelemetry(available: true, status: "warming-up")
    }
    let dt = timestamp - prevAt
    guard dt > 0, let delta = api.createDelta(prev, current, nil)?.takeRetainedValue() else {
      return EngineIOReportDiagnosticTelemetry(available: true, status: "warming-up")
    }
    nonisolated(unsafe) var readings: [IOReportChannelReading] = []
    _ = api.iterate(delta) { sample in
      let grp = (api.getGroup(sample)?.takeUnretainedValue() as String?) ?? ""
      let subGrp = (api.getSubGroup(sample)?.takeUnretainedValue() as String?) ?? ""
      let chName = (api.getChannelName(sample)?.takeUnretainedValue() as String?) ?? ""
      let unit = (api.getUnitLabel(sample)?.takeUnretainedValue() as String?) ?? ""
      let format = api.getFormat(sample)
      var simple: Int64?
      var states: [(String, Int64)] = []
      if format == 1 {
        simple = api.getSimple(sample, 0)
      } else if format == 2 {
        let count = Int(api.getStateCount(sample))
        if count > 0 {
          for i in 0..<Int32(count) {
            let stName = (api.getStateName(sample, i)?.takeUnretainedValue() as String?) ?? ""
            states.append((stName, api.getStateRes(sample, i)))
          }
        }
      }
      readings.append(IOReportChannelReading(group: grp, subgroup: subGrp, channel: chName,
        unitLabel: unit, simpleValue: simple, states: states))
      return 0
    }
    return summarizeIOReportDeltaChannels(readings, elapsedSeconds: dt)
  }
}

/// Reads only when the Engine monitor is requested. No background sampling or process is started.
final class EngineResourceUtilizationSampler: @unchecked Sendable {
  static let shared = EngineResourceUtilizationSampler()

  private let lock = NSLock()
  private var cpuCounters = EngineProcessorCPUCounterSampler()
  private var lastCPUReadAt: Double?
  private let readCPU: @Sendable () -> [EngineProcessorCPUState]?
  private let readGPU: @Sendable () -> Double?
  private let readIOReport: @Sendable (Double) -> EngineIOReportDiagnosticTelemetry?
  private let now: @Sendable () -> Double

  init() {
    let ioReporter = EngineIOReportDiagnosticSampler()
    readCPU = Self.readCPUCounters
    readGPU = Self.readGPUPercent
    readIOReport = { ioReporter.sample(at: $0) }
    now = { Date().timeIntervalSince1970 }
  }

  init(
    readCPU: @escaping @Sendable () -> [EngineProcessorCPUState]?,
    readGPU: @escaping @Sendable () -> Double?,
    now: @escaping @Sendable () -> Double,
    readIOReport: (@Sendable (Double) -> EngineIOReportDiagnosticTelemetry?)? = nil
  ) {
    self.readCPU = readCPU
    self.readGPU = readGPU
    self.now = now
    self.readIOReport = readIOReport ?? { _ in nil }
  }

  func sample() -> EngineResourceUtilization {
    lock.withLock {
      let counters = readCPU()
      let cpu = cpuCounters.sample(counters)
      let gpu = readGPU()
      let sampledAt = now()
      var window: Double?
      if let counters, !counters.isEmpty {
        if cpu != nil, let previous = lastCPUReadAt {
          let seconds = ((sampledAt - previous) * 1000).rounded() / 1000
          if seconds > 0, seconds.isFinite { window = seconds }
        }
        lastCPUReadAt = sampledAt
      }
      let ioReport = readIOReport(sampledAt)
      return EngineResourceUtilization(
        sampledAt: sampledAt, cpuPercent: cpu, gpuPercent: gpu,
        gpuSource: EngineResourceUtilization.gpuSourceId, cpuWindowSeconds: window, ioReport: ioReport)
    }
  }

  static func gpuPercent(from value: Any?) -> Double? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    let percent = number.doubleValue
    guard percent.isFinite, (0...100).contains(percent) else { return nil }
    return (percent * 10).rounded() / 10
  }

  static func gpuPercent(inPerformanceStatistics value: Any?) -> Double? {
    guard let statistics = value as? [String: Any] else { return nil }
    return gpuPercent(from: statistics["Device Utilization %"])
  }

  private static func readCPUCounters() -> [EngineProcessorCPUState]? {
    var processorCount: natural_t = 0
    var info: processor_info_array_t?
    var infoCount: mach_msg_type_number_t = 0
    guard host_processor_info(mach_host_self(), PROCESSOR_CPU_LOAD_INFO, &processorCount, &info, &infoCount) == KERN_SUCCESS,
      let info else { return nil }
    defer {
      let byteCount = vm_size_t(infoCount) * vm_size_t(MemoryLayout<integer_t>.stride)
      _ = vm_deallocate(mach_task_self_, vm_address_t(UInt(bitPattern: info)), byteCount)
    }
    let ticksPerCore = Int(CPU_STATE_MAX)
    guard processorCount > 0, ticksPerCore >= 4, Int(infoCount) >= Int(processorCount) * ticksPerCore else { return nil }
    return (0..<Int(processorCount)).map { core in
      let offset = core * ticksPerCore
      let v = (0..<4).map { UInt64(UInt32(bitPattern: info[offset + $0])) }
      return EngineProcessorCPUState(user: v[Int(CPU_STATE_USER)], system: v[Int(CPU_STATE_SYSTEM)],
        idle: v[Int(CPU_STATE_IDLE)], nice: v[Int(CPU_STATE_NICE)])
    }
  }

  private static func readGPUPercent() -> Double? {
    guard let matching = IOServiceMatching("AGXAccelerator") else { return nil }
    var iterator: io_iterator_t = 0
    guard IOServiceGetMatchingServices(kIOMainPortDefault, matching, &iterator) == KERN_SUCCESS else { return nil }
    defer { IOObjectRelease(iterator) }
    while true {
      let service = IOIteratorNext(iterator)
      guard service != 0 else { return nil }
      defer { IOObjectRelease(service) }
      guard let property = IORegistryEntryCreateCFProperty(service, "PerformanceStatistics" as CFString,
        kCFAllocatorDefault, 0)?.takeRetainedValue(),
        let percent = gpuPercent(inPerformanceStatistics: property) else { continue }
      return percent
    }
  }
}
