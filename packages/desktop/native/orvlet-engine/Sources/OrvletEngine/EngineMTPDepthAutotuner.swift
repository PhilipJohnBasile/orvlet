// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Bounded candidate selection and measurement aggregation for MTP depth tuning
/// (specs/orvlet-engine-mtp-depth-autotuning-v153-row-1115.md).
///
/// The caller owns model loading, the host turn gate, restoring the original load profile, and
/// saving the winning value through the settings owner. This type owns no model or settings state.
enum EngineMTPDepthAutotuner {
  static let supportedDepthRange = 1...3

  struct Settings: Codable, Sendable, Equatable {
    var promptTokens = 128
    var maxTokens = 128
    var runs = 3
    /// GGUF only: also measure depths whose verification may differ from ordinary decoding by kernel
    /// rounding (`NativeGGUFSelfSpeculation.exactMTPDepths`). Absent or false sweeps only exact depths.
    var includeInexactDepths: Bool? = nil

    func validated() throws -> Self {
      guard (32...2_048).contains(promptTokens) else { throw invalid("promptTokens must be from 32 to 2048.") }
      guard (16...512).contains(maxTokens) else { throw invalid("maxTokens must be from 16 to 512.") }
      guard (2...8).contains(runs) else { throw invalid("runs must be from 2 to 8.") }
      return self
    }
  }

  /// The Engine power policy and macOS conditions at one instant (row 1115). Orvlet does not set
  /// fans, power mode or cooling policy; it records what applied so a result can be judged.
  struct Conditions: Codable, Sendable, Equatable {
    /// Orvlet's Engine power mode: performance, balanced or quiet.
    let powerMode: String
    /// The decode duty cycle that mode resolved to (1 is unthrottled).
    let dutyCycle: Double
    /// 0 nominal, 1 fair, 2 serious, 3 critical.
    let thermalState: UInt32
    let lowPowerMode: Bool
    /// ac, battery or unknown.
    let powerSource: String

    static func current() -> Self {
      let power = EnginePower.shared.status
      let observed = EnginePowerConditions.read()
      return Self(powerMode: power.mode.rawValue, dutyCycle: power.dutyCycle, thermalState: observed.thermalState,
        lowPowerMode: observed.lowPowerMode, powerSource: observed.powerSource.rawValue)
    }
  }

  /// Conditions immediately before and after one measured generation.
  struct SampleConditions: Codable, Sendable, Equatable {
    let start: Conditions
    let end: Conditions
  }

  /// The sweep's conditions. A non-empty `recommendationWithheld` means the measurement ran under
  /// throttling, serious thermal pressure or a power change, so its winner must not be applied.
  struct ConditionSummary: Codable, Sendable, Equatable {
    let start: Conditions
    let end: Conditions
    let worstThermalState: UInt32
    let minimumDutyCycle: Double
    let lowPowerModeObserved: Bool
    let powerSources: [String]
    let powerModes: [String]
    /// Sorted reasons: `thermal-serious`, `thermal-critical`, `throttled`, `power-changed`.
    let recommendationWithheld: [String]

    init(_ readings: [Conditions]) {
      start = readings[0]
      end = readings[readings.count - 1]
      worstThermalState = readings.map(\.thermalState).max() ?? 0
      minimumDutyCycle = readings.map(\.dutyCycle).min() ?? 1
      lowPowerModeObserved = readings.contains(where: \.lowPowerMode)
      powerSources = Array(Set(readings.map(\.powerSource))).sorted()
      powerModes = Array(Set(readings.map(\.powerMode))).sorted()
      var reasons = Set<String>()
      if worstThermalState == 2 { reasons.insert("thermal-serious") }
      if worstThermalState >= 3 { reasons.insert("thermal-critical") }
      if minimumDutyCycle < 1 { reasons.insert("throttled") }
      if powerSources.count > 1 || powerModes.count > 1 || Set(readings.map(\.lowPowerMode)).count > 1 {
        reasons.insert("power-changed")
      }
      recommendationWithheld = reasons.sorted()
    }
  }

  struct Sample: Codable, Sendable, Equatable {
    let outputTokens: Int
    let generationTokensPerSecond: Double
    let durationMs: Double
    var promptTokens: Int? = nil
    var verification: NativeSpeculativeVerification? = nil
    /// Whether this sample's output was byte-identical to the baseline's output in the same trial
    /// (row 505). Set by `run` from the in-memory digests; nil when no digest was measured.
    var matchesBaseline: Bool? = nil
    /// SHA-256 of the generated text, kept in memory for the comparison and never encoded.
    var outputDigest: String? = nil
    /// Set by `run` around each measurement (row 1115).
    var conditions: SampleConditions? = nil

    enum CodingKeys: String, CodingKey {
      case outputTokens, generationTokensPerSecond, durationMs, promptTokens, verification, matchesBaseline, conditions
    }

    func validated() throws -> Self {
      guard outputTokens > 1, generationTokensPerSecond.isFinite, generationTokensPerSecond > 0,
        durationMs.isFinite, durationMs > 0 else {
        throw invalid("Every tuning sample must contain a measured generation rate.")
      }
      return self
    }
  }

  struct Candidate: Codable, Sendable, Equatable {
    /// `nil` is the ordinary target-only baseline.
    let depth: Int?
    let samples: [Sample]
    let medianGenerationTokensPerSecond: Double
    /// True when every sample matched the baseline's output; false when any differed; nil when no
    /// sample carried a digest. The baseline is the reference and is always true when measured.
    var outputMatchesBaseline: Bool? = nil

    enum CodingKeys: String, CodingKey { case depth, samples, medianGenerationTokensPerSecond, outputMatchesBaseline }
    func encode(to encoder: any Encoder) throws {
      var values = encoder.container(keyedBy: CodingKeys.self)
      try values.encode(depth, forKey: .depth)
      try values.encode(samples, forKey: .samples)
      try values.encode(medianGenerationTokensPerSecond, forKey: .medianGenerationTokensPerSecond)
      try values.encodeIfPresent(outputMatchesBaseline, forKey: .outputMatchesBaseline)
    }

    /// A candidate may win unless one of its outputs differed from ordinary decoding.
    var eligible: Bool { outputMatchesBaseline != false }
  }

  struct Receipt: Codable, Sendable, Equatable {
    struct Machine: Codable, Sendable, Equatable {
      let chip: String
      let memoryBytes: UInt64
      let osVersion: String
    }

    var object = "orvlet.mtp-depth-autotune"
    let version: String
    let createdAt: String
    let machine: Machine
    let model: String
    let settings: Settings
    let candidates: [Candidate]
    /// `nil` means that ordinary target-only decoding was fastest.
    let bestDepth: Int?
    var receiptPath: String? = nil
    var alias: String? = nil
    var loadedAt: Double? = nil
    /// The binding a saved winner carries (row 505): this Mac's fingerprint, the measured model's
    /// content identity and its format (mlx or gguf).
    var device: String? = nil
    var modelIdentity: String? = nil
    var format: String? = nil
    /// Power policy, thermal and power-source conditions across the sweep (row 1115).
    var conditions: ConditionSummary? = nil
    /// The measurement order: for each trial, the candidate depths in run order (0 is plain decoding).
    var trialOrder: [[Int]]? = nil

    enum CodingKeys: String, CodingKey {
      case object, version, createdAt, machine, model, settings, candidates, bestDepth, receiptPath, alias, loadedAt
      case device, modelIdentity, format, conditions, trialOrder
    }
    func encode(to encoder: any Encoder) throws {
      var values = encoder.container(keyedBy: CodingKeys.self)
      try values.encode(object, forKey: .object)
      try values.encode(version, forKey: .version)
      try values.encode(createdAt, forKey: .createdAt)
      try values.encode(machine, forKey: .machine)
      try values.encode(model, forKey: .model)
      try values.encode(settings, forKey: .settings)
      try values.encode(candidates, forKey: .candidates)
      try values.encode(bestDepth, forKey: .bestDepth)
      try values.encodeIfPresent(receiptPath, forKey: .receiptPath)
      try values.encodeIfPresent(alias, forKey: .alias)
      try values.encodeIfPresent(loadedAt, forKey: .loadedAt)
      try values.encodeIfPresent(device, forKey: .device)
      try values.encodeIfPresent(modelIdentity, forKey: .modelIdentity)
      try values.encodeIfPresent(format, forKey: .format)
      try values.encodeIfPresent(conditions, forKey: .conditions)
      try values.encodeIfPresent(trialOrder, forKey: .trialOrder)
    }
  }

  typealias Measure = @Sendable (_ depth: Int?, _ trial: Int, _ settings: Settings) async throws -> Sample

  static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: message)
  }

  /// Always includes the no-MTP baseline and accepts only depths independently validated by the
  /// loaded target's MTP capability. Duplicate declarations are rejected instead of hidden.
  static func candidates(supportedDepths: [Int]) throws -> [Int?] {
    guard !supportedDepths.isEmpty else {
      throw CoreFailure(code: "unavailable_capability", message: "The loaded model has no supported MTP depth to tune.")
    }
    guard supportedDepths.allSatisfy(supportedDepthRange.contains), Set(supportedDepths).count == supportedDepths.count else {
      throw invalid("The engine reported an invalid or repeated MTP depth.")
    }
    return [nil] + supportedDepths.sorted().map { Optional($0) }
  }

  static func median(_ values: [Double]) -> Double? {
    guard !values.isEmpty else { return nil }
    let sorted = values.sorted()
    return sorted.count % 2 == 1
      ? sorted[sorted.count / 2]
      : (sorted[sorted.count / 2 - 1] + sorted[sorted.count / 2]) / 2
  }

  /// Rotates candidate order by trial to reduce fixed-order bias. The measurement closure must use
  /// the same prompt for each candidate in a trial, isolate candidate cache partitions, warm up
  /// before its first returned sample, and restore the original Engine profile on every exit path.
  static func run(
    model: String,
    supportedDepths: [Int],
    settings rawSettings: Settings = Settings(),
    machine: Receipt.Machine,
    version: String,
    observe: @Sendable () -> Conditions = Conditions.current,
    measure: Measure
  ) async throws -> Receipt {
    guard !model.isEmpty, model.utf8.count <= 2048 else { throw invalid("model must name the loaded target.") }
    let settings = try rawSettings.validated()
    let depths = try candidates(supportedDepths: supportedDepths)
    var samples = depths.map { _ in [Sample]() }
    var readings: [Conditions] = []
    var order: [[Int]] = []

    for trial in 0..<settings.runs {
      var trialOrder: [Int] = []
      for offset in depths.indices {
        try Task.checkCancellation()
        let index = (trial + offset) % depths.count
        trialOrder.append(depths[index] ?? 0)
        let start = observe()
        var sample = try await measure(depths[index], trial, settings).validated()
        let end = observe()
        sample.conditions = SampleConditions(start: start, end: end)
        readings += [start, end]
        samples[index].append(sample)
      }
      order.append(trialOrder)
    }

    // Correctness (row 505): within a trial every candidate used the same prompt, so its output is
    // compared with the baseline's output of that trial. Only the digests are compared; no text is kept.
    let baseline = samples[0]
    for index in samples.indices {
      for trial in samples[index].indices {
        guard let digest = samples[index][trial].outputDigest, let reference = baseline[trial].outputDigest else { continue }
        samples[index][trial].matchesBaseline = digest == reference
        samples[index][trial].outputDigest = nil
      }
    }
    for trial in samples[0].indices { samples[0][trial].outputDigest = nil }
    let candidates = zip(depths, samples).map { pair in
      let (depth, measurements) = pair
      let matches = measurements.map(\.matchesBaseline)
      return Candidate(depth: depth, samples: measurements,
        medianGenerationTokensPerSecond: median(measurements.map(\.generationTokensPerSecond)) ?? 0,
        outputMatchesBaseline: matches.contains(nil) ? nil : !matches.contains(false))
    }
    // Candidate order is deterministic and starts with ordinary decoding. Keeping the first value
    // on an exact tie therefore prefers less speculative work. A depth whose output differed from
    // ordinary decoding is reported but never recommended.
    let best = candidates.filter(\.eligible).max { lhs, rhs in
      if lhs.medianGenerationTokensPerSecond == rhs.medianGenerationTokensPerSecond {
        return (lhs.depth ?? 0) > (rhs.depth ?? 0)
      }
      return lhs.medianGenerationTokensPerSecond < rhs.medianGenerationTokensPerSecond
    }
    let formatter = ISO8601DateFormatter()
    var receipt = Receipt(version: version, createdAt: formatter.string(from: Date()), machine: machine,
      model: model, settings: settings, candidates: candidates, bestDepth: best?.depth)
    receipt.conditions = ConditionSummary(readings)
    receipt.trialOrder = order
    return receipt
  }

  /// Stores a local summary receipt with private file permissions, alongside normal Engine
  /// benchmarks. Prompts and generated output are never part of the receipt.
  static func save(_ receipt: Receipt, stateDirectory: String) throws -> URL {
    let folder = URL(fileURLWithPath: stateDirectory, isDirectory: true).appendingPathComponent("benchmarks", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let stamp = receipt.createdAt.replacingOccurrences(of: ":", with: "")
    let model = String(receipt.model.map { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "." ? $0 : "_" }.prefix(96))
    let url = folder.appendingPathComponent("\(stamp)-mtp-depth-\(model).json")
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    guard FileManager.default.createFile(atPath: url.path, contents: try encoder.encode(receipt),
      attributes: [.posixPermissions: 0o600]) else {
      throw CoreFailure(code: "provider_failure", message: "The MTP tuning receipt could not be written.")
    }
    return url
  }
}
