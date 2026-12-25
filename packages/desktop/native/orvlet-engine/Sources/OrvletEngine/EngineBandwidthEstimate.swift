// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreFoundation
import Darwin
import Foundation
import IOKit
import Metal

/// The effective weight-bandwidth estimate (specs/orvlet-engine-effective-bandwidth-v153-row-1110.md
/// and specs/orvlet-engine-published-memory-bandwidths-v153-row-1228.md): active weight bytes per
/// token × measured decode tokens per second, next to the chip's published peak. It reads no
/// memory-traffic counter (no public API exposes one) and is always labelled an estimate.
struct EngineBandwidthEstimate: Codable, Sendable, Equatable {
  struct Peak: Codable, Sendable, Equatable {
    let low: Double
    let high: Double
  }

  /// The interval behind `tokensPerSecond`.
  struct Window: Codable, Sendable, Equatable {
    /// `live-request`: the generating request, from its first output update to this snapshot.
    /// `last-request`: the last finished generation request, from its first to its last token.
    let kind: String
    /// What `decodeTokens` counts: `output-updates` (live; about one per token, GGUF may combine
    /// several) or `tokens` (the finished request's own token count).
    let counts: String
    /// Updates or tokens after the first one.
    let decodeTokens: Int
    let decodeSeconds: Double

    static func live(updates: Int, seconds: Double) -> Self {
      Self(kind: "live-request", counts: "output-updates", decodeTokens: updates, decodeSeconds: seconds)
    }

    static func last(tokens: Int, seconds: Double) -> Self {
      Self(kind: "last-request", counts: "tokens", decodeTokens: tokens, decodeSeconds: seconds)
    }

    /// The rate this window measures, rounded like the request summaries (0.1 per second).
    var rate: Double? {
      guard decodeTokens > 0, decodeSeconds > 0, decodeSeconds.isFinite else { return nil }
      return (Double(decodeTokens) / decodeSeconds * 10).rounded() / 10
    }
  }

  /// One published configuration: a GPU core count, or nil when the figure is not tied to one.
  struct PublishedConfiguration: Sendable, Equatable {
    let gpuCores: Int?
    let gbps: Double
  }

  /// `machdep.cpu.brand_string`, e.g. "Apple M3 Max".
  let chip: String?
  /// `gpu-core-count` of the AGXAccelerator IORegistry entry; nil when unavailable.
  var gpuCores: Int? = nil
  let peakGBps: Peak?
  /// `chip`, `configuration` or `range`; nil when the peak is unknown.
  var peakBasis: String? = nil
  let activeWeightBytes: UInt64?
  /// `dense`, `mixture-of-experts` (not estimated) or `no-model`.
  let basis: String
  let tokensPerSecond: Double?
  /// True while a request generates; false when the figure is the last request's.
  let live: Bool
  let effectiveGBps: Double?
  /// effectiveGBps ÷ published peak, a fraction; a range when the peak is a range.
  var peakShare: Peak? = nil
  var window: Window? = nil
  /// The last controlled reference read measured in this engine process.
  var reference: EngineBandwidthReference.Measurement? = nil
  /// Names of the counter sets the default Metal device exposes (`MTLDevice.counterSets`).
  var gpuCounterSets: [String]? = nil

  /// Apple's published unified-memory bandwidth per chip and configuration (product technical
  /// specifications, checked 2026-10-06). Chips not listed show "peak unknown".
  static let publishedConfigurations: [String: [PublishedConfiguration]] = [
    "Apple M1": [.init(gpuCores: nil, gbps: 68.25)],
    "Apple M1 Pro": [.init(gpuCores: nil, gbps: 200)],
    "Apple M1 Max": [.init(gpuCores: nil, gbps: 400)],
    "Apple M1 Ultra": [.init(gpuCores: nil, gbps: 800)],
    "Apple M2": [.init(gpuCores: nil, gbps: 100)],
    "Apple M2 Pro": [.init(gpuCores: nil, gbps: 200)],
    "Apple M2 Max": [.init(gpuCores: nil, gbps: 400)],
    "Apple M2 Ultra": [.init(gpuCores: nil, gbps: 800)],
    "Apple M3": [.init(gpuCores: nil, gbps: 100)],
    "Apple M3 Pro": [.init(gpuCores: nil, gbps: 150)],
    "Apple M3 Max": [.init(gpuCores: 30, gbps: 300), .init(gpuCores: 40, gbps: 400)],
    "Apple M3 Ultra": [.init(gpuCores: nil, gbps: 819)],
    "Apple M4": [.init(gpuCores: nil, gbps: 120)],
    "Apple M4 Pro": [.init(gpuCores: nil, gbps: 273)],
    "Apple M4 Max": [.init(gpuCores: 32, gbps: 410), .init(gpuCores: 40, gbps: 546)],
    "Apple M5": [.init(gpuCores: nil, gbps: 153)],
    "Apple M5 Pro": [.init(gpuCores: nil, gbps: 307)],
    "Apple M5 Max": [.init(gpuCores: 32, gbps: 460), .init(gpuCores: 40, gbps: 614)],
    "Apple M5 Ultra": [.init(gpuCores: nil, gbps: 1_200)],
    // Two memory configurations; the page does not tie them to anything the engine can verify.
    "Apple M6": [.init(gpuCores: nil, gbps: 153), .init(gpuCores: nil, gbps: 170)],
  ]

  static let chipName: String? = {
    var size = 0
    guard sysctlbyname("machdep.cpu.brand_string", nil, &size, nil, 0) == 0, size > 0 else { return nil }
    var buffer = [CChar](repeating: 0, count: size)
    guard sysctlbyname("machdep.cpu.brand_string", &buffer, &size, nil, 0) == 0 else { return nil }
    let name = String(decoding: buffer.prefix(while: { $0 != 0 }).map { UInt8(bitPattern: $0) }, as: UTF8.self)
    return name.isEmpty ? nil : name.trimmingCharacters(in: .whitespaces)
  }()

  /// The GPU core count the AGX driver publishes (`gpu-core-count`; a public IOKit read of an
  /// undocumented property). Read once.
  static let gpuCoreCount: Int? = {
    guard let matching = IOServiceMatching("AGXAccelerator") else { return nil }
    var iterator: io_iterator_t = 0
    guard IOServiceGetMatchingServices(kIOMainPortDefault, matching, &iterator) == KERN_SUCCESS else { return nil }
    defer { IOObjectRelease(iterator) }
    while true {
      let service = IOIteratorNext(iterator)
      guard service != 0 else { return nil }
      defer { IOObjectRelease(service) }
      let value = IORegistryEntryCreateCFProperty(service, "gpu-core-count" as CFString, kCFAllocatorDefault, 0)?
        .takeRetainedValue()
      if let cores = gpuCores(from: value) { return cores }
    }
  }()

  /// A positive whole GPU core count, or nil for anything else (booleans included).
  static func gpuCores(from value: Any?) -> Int? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    let double = number.doubleValue
    guard double.isFinite, double == double.rounded(), (1...4096).contains(double) else { return nil }
    return Int(double)
  }

  /// The counter sets of the default Metal device. Apple silicon GPUs expose only `timestamp`.
  static let metalCounterSets: [String]? = {
    guard let device = EngineSystemMemory.device else { return nil }
    return (device.counterSets ?? []).map(\.name).sorted()
  }()

  /// The chip's whole published range, whatever its configuration.
  static func peak(for chip: String?) -> Peak? {
    guard let chip, let configurations = publishedConfigurations[chip], !configurations.isEmpty else { return nil }
    let values = configurations.map(\.gbps)
    return Peak(low: values.min()!, high: values.max()!)
  }

  /// The published peak for this chip and GPU core count, and how it was chosen.
  static func peak(for chip: String?, gpuCores: Int?) -> (peak: Peak, basis: String)? {
    guard let chip, let configurations = publishedConfigurations[chip], !configurations.isEmpty,
      let range = peak(for: chip) else { return nil }
    if configurations.count == 1 { return (range, "chip") }
    if configurations.allSatisfy({ $0.gpuCores != nil }), let gpuCores,
      let match = configurations.first(where: { $0.gpuCores == gpuCores }) {
      return (Peak(low: match.gbps, high: match.gbps), "configuration")
    }
    return (range, "range")
  }

  /// effective ÷ peak as a fraction (a range for a range peak), rounded to 0.001.
  static func share(effective: Double?, peak: Peak?) -> Peak? {
    guard let effective, let peak, peak.low > 0, peak.high > 0, effective.isFinite, effective >= 0 else { return nil }
    let low = (effective / peak.high * 1000).rounded() / 1000
    let high = (effective / peak.low * 1000).rounded() / 1000
    return Peak(low: low, high: high)
  }

  /// `model`: the loaded model's weight bytes and whether it is a mixture of experts. `gpuCores`
  /// narrows a multi-configuration chip; the monitor passes this Mac's `gpuCoreCount`.
  static func make(chip: String? = chipName, gpuCores: Int? = nil,
    model: (weightsBytes: UInt64, mixtureOfExperts: Bool)?, liveRate: Double?, lastRate: Double?,
    liveWindow: Window? = nil, lastWindow: Window? = nil,
    reference: EngineBandwidthReference.Measurement? = nil, counterSets: [String]? = nil) -> Self {
    let live = liveRate != nil
    let rate = liveRate ?? lastRate
    let window = live ? liveWindow : (lastRate != nil ? lastWindow : nil)
    let published = peak(for: chip, gpuCores: gpuCores)
    guard let model else {
      return Self(chip: chip, gpuCores: gpuCores, peakGBps: published?.peak, peakBasis: published?.basis,
        activeWeightBytes: nil, basis: "no-model", tokensPerSecond: rate, live: live, effectiveGBps: nil,
        window: window, reference: reference, gpuCounterSets: counterSets)
    }
    if model.mixtureOfExperts {
      return Self(chip: chip, gpuCores: gpuCores, peakGBps: published?.peak, peakBasis: published?.basis,
        activeWeightBytes: nil, basis: "mixture-of-experts", tokensPerSecond: rate, live: live, effectiveGBps: nil,
        window: window, reference: reference, gpuCounterSets: counterSets)
    }
    let effective = rate.map { (Double(model.weightsBytes) * $0 / 1e9 * 10).rounded() / 10 }
    return Self(chip: chip, gpuCores: gpuCores, peakGBps: published?.peak, peakBasis: published?.basis,
      activeWeightBytes: model.weightsBytes, basis: "dense", tokensPerSecond: rate, live: live,
      effectiveGBps: effective, peakShare: share(effective: effective, peak: published?.peak),
      window: window, reference: reference, gpuCounterSets: counterSets)
  }

  /// Whether a model's own metadata says it routes tokens to experts.
  static func isMixtureOfExperts(_ model: LocalMLXModel) -> Bool {
    if let gguf = model.gguf {
      guard let url = gguf.artifactURLs.first, let artifacts = try? GGUFArtifactSet.inspect(url) else { return false }
      return artifacts.numbers[gguf.architecture + ".expert_count", default: 0] > 1
    }
    guard let data = try? Data(contentsOf: model.directory.appendingPathComponent("config.json")),
      let config = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
    let text = config["text_config"] as? [String: Any] ?? [:]
    for key in ["num_experts", "num_local_experts", "n_routed_experts", "moe_num_experts", "num_experts_per_tok"] {
      for source in [config, text] {
        if let count = (source[key] as? NSNumber)?.intValue, count > 1 || (key == "num_experts_per_tok" && count > 0) {
          return true
        }
      }
    }
    return false
  }
}

/// A status source that can also describe the loaded model for the bandwidth estimate. `id` is the
/// catalog id requests are admitted with, so a rate is only paired with the model that produced it.
protocol EngineBandwidthSource: Sendable {
  func bandwidthModel() async -> (id: String, weightsBytes: UInt64, mixtureOfExperts: Bool)?
}

extension EngineModelHost: EngineBandwidthSource {
  func bandwidthModel() async -> (id: String, weightsBytes: UInt64, mixtureOfExperts: Bool)? {
    guard let slot = loaded else { return nil }
    let selectedEngine = slot.engine
    guard let resident = await selectedEngine.residentModel(),
      slots[slot.entry.id]?.identity == slot.identity,
      slots[slot.entry.id]?.engine === selectedEngine else { return nil }
    return (slot.entry.id, resident.weightsBytes, EngineMixtureCache.shared.value(resident))
  }
}

/// The last model's mixture-of-experts answer (it reads metadata from disk once per model).
final class EngineMixtureCache: @unchecked Sendable {
  static let shared = EngineMixtureCache()
  private let lock = NSLock()
  private var entry: (identity: String, value: Bool)?

  func value(_ model: LocalMLXModel) -> Bool {
    if let entry = lock.withLock({ entry }), entry.identity == model.identity { return entry.value }
    let value = EngineBandwidthEstimate.isMixtureOfExperts(model)
    lock.withLock { entry = (model.identity, value) }
    return value
  }
}
