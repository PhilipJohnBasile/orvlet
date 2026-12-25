// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Candidate layer maps, aggregation and the recommendation rule for measured GGUF CPU/Metal
/// placement (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md, "Recommend a layer map").
///
/// The Engine owns loading each candidate, the measurements and restoring the original placement.
/// Samples, conditions and the median reuse the MTP depth tuner's types (row 1115), so both tuners
/// report and withhold recommendations alike.
enum EngineGGUFTopologyTuner {
  struct Settings: Codable, Sendable, Equatable {
    var promptTokens = 128
    var maxTokens = 64
    var runs = 3
    /// The most Metal weight bytes a recommended map may use; nil is the Engine's Metal budget.
    var metalBudgetBytes: UInt64? = nil

    func validated() throws -> Self {
      guard (32...2_048).contains(promptTokens) else { throw invalid("promptTokens must be from 32 to 2048.") }
      guard (16...512).contains(maxTokens) else { throw invalid("maxTokens must be from 16 to 512.") }
      guard (3...8).contains(runs) else { throw invalid("runs must be from 3 to 8.") }
      if let metalBudgetBytes, metalBudgetBytes == 0 { throw invalid("metalBudgetBytes must be positive.") }
      return self
    }

    /// The measurement settings the shared GGUF generation measure takes.
    var measurement: EngineMTPDepthAutotuner.Settings {
      EngineMTPDepthAutotuner.Settings(promptTokens: promptTokens, maxTokens: maxTokens, runs: runs)
    }
  }

  typealias Sample = EngineMTPDepthAutotuner.Sample

  struct Candidate: Codable, Sendable, Equatable {
    /// Empty is the default all-Metal placement, the reference for output comparison.
    let cpuLayerRanges: [GGUFLayerRange]
    var cpuLayers = 0
    /// llama.cpp's weight buffers after this candidate loaded.
    var hostWeightBytes: UInt64 = 0
    var metalWeightBytes: UInt64 = 0
    /// Its Metal weight bytes are within the budget.
    var fits = false
    var samples: [Sample] = []
    var medianGenerationTokensPerSecond: Double = 0
    /// Every sample's output matched the default placement's output for the same prompt.
    var outputMatchesBaseline: Bool? = nil
    /// Why this candidate was not measured (for example, the memory governor refused its load).
    var refused: String? = nil

    var eligible: Bool { refused == nil && fits && outputMatchesBaseline != false && !samples.isEmpty }
  }

  struct Receipt: Codable, Sendable, Equatable {
    var object = "orvlet.gguf-topology-tune"
    let version: String
    let createdAt: String
    let machine: EngineMTPDepthAutotuner.Receipt.Machine
    let model: String
    let settings: Settings
    let layerCount: Int
    /// The budget the candidates were checked against.
    let metalBudgetBytes: UInt64
    let candidates: [Candidate]
    /// The fastest eligible map (empty: the default placement); nil when no candidate qualified.
    let recommended: [GGUFLayerRange]?
    var receiptPath: String? = nil
    var alias: String? = nil
    var loadedAt: Double? = nil
    /// The binding an applied map carries: this Mac and the model's content identity.
    var device: String? = nil
    var modelIdentity: String? = nil
    var conditions: EngineMTPDepthAutotuner.ConditionSummary? = nil

    enum CodingKeys: String, CodingKey {
      case object, version, createdAt, machine, model, settings, layerCount, metalBudgetBytes, candidates, recommended
      case receiptPath, alias, loadedAt, device, modelIdentity, conditions
    }
    /// `recommended` is always written; `null` means no candidate qualified (absent would be ambiguous).
    func encode(to encoder: any Encoder) throws {
      var values = encoder.container(keyedBy: CodingKeys.self)
      try values.encode(object, forKey: .object)
      try values.encode(version, forKey: .version)
      try values.encode(createdAt, forKey: .createdAt)
      try values.encode(machine, forKey: .machine)
      try values.encode(model, forKey: .model)
      try values.encode(settings, forKey: .settings)
      try values.encode(layerCount, forKey: .layerCount)
      try values.encode(metalBudgetBytes, forKey: .metalBudgetBytes)
      try values.encode(candidates, forKey: .candidates)
      try values.encode(recommended, forKey: .recommended)
      try values.encodeIfPresent(receiptPath, forKey: .receiptPath)
      try values.encodeIfPresent(alias, forKey: .alias)
      try values.encodeIfPresent(loadedAt, forKey: .loadedAt)
      try values.encodeIfPresent(device, forKey: .device)
      try values.encodeIfPresent(modelIdentity, forKey: .modelIdentity)
      try values.encodeIfPresent(conditions, forKey: .conditions)
    }
  }

  static func invalid(_ message: String) -> CoreFailure { CoreFailure(code: "invalid_input", message: message) }

  /// The default placement, then the first eighth, quarter and half of the decoder layers on CPU
  /// buffers (llama.cpp keeps the later layers and the output layer on Metal, like partial offload).
  static func candidateMaps(layerCount: Int) -> [[GGUFLayerRange]] {
    guard layerCount > 1 else { return [[]] }
    var counts: [Int] = []
    for divisor in [8, 4, 2] {
      let count = min(layerCount - 1, max(1, layerCount / divisor))
      if !counts.contains(count) { counts.append(count) }
    }
    return [[]] + counts.map { [GGUFLayerRange(start: 0, end: $0)] }
  }

  /// Fills in each candidate's median and correctness against the reference (index 0) and picks the
  /// fastest eligible map. Ties prefer fewer CPU layers. Digests are cleared; text is never kept.
  static func summarize(_ input: [Candidate]) -> (candidates: [Candidate], recommended: [GGUFLayerRange]?) {
    var candidates = input
    let reference = candidates.first?.samples.map(\.outputDigest) ?? []
    for index in candidates.indices {
      for trial in candidates[index].samples.indices {
        if trial < reference.count, let digest = candidates[index].samples[trial].outputDigest, let expected = reference[trial] {
          candidates[index].samples[trial].matchesBaseline = digest == expected
        }
      }
      let matches = candidates[index].samples.map(\.matchesBaseline)
      candidates[index].outputMatchesBaseline = matches.isEmpty || matches.contains(nil) ? nil : !matches.contains(false)
      candidates[index].medianGenerationTokensPerSecond =
        EngineMTPDepthAutotuner.median(candidates[index].samples.map(\.generationTokensPerSecond)) ?? 0
    }
    for index in candidates.indices {
      for trial in candidates[index].samples.indices { candidates[index].samples[trial].outputDigest = nil }
    }
    let best = candidates.filter(\.eligible).max { lhs, rhs in
      if lhs.medianGenerationTokensPerSecond == rhs.medianGenerationTokensPerSecond { return lhs.cpuLayers > rhs.cpuLayers }
      return lhs.medianGenerationTokensPerSecond < rhs.medianGenerationTokensPerSecond
    }
    return (candidates, best?.cpuLayerRanges)
  }

  /// Stores the receipt beside other Engine benchmarks with private permissions; no prompt or output text.
  static func save(_ receipt: Receipt, stateDirectory: String) throws -> URL {
    let folder = URL(fileURLWithPath: stateDirectory, isDirectory: true).appendingPathComponent("benchmarks", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let stamp = receipt.createdAt.replacingOccurrences(of: ":", with: "")
    let model = String(receipt.model.map { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "." ? $0 : "_" }.prefix(96))
    let url = folder.appendingPathComponent("\(stamp)-gguf-topology-\(model).json")
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    guard FileManager.default.createFile(atPath: url.path, contents: try encoder.encode(receipt),
      attributes: [.posixPermissions: 0o600]) else {
      throw CoreFailure(code: "provider_failure", message: "The layer map tuning receipt could not be written.")
    }
    return url
  }
}
