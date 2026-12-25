// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Row 2766 (specs/orvlet-engine-strategy-bandit.md): picks an exact decoding strategy per request
/// from prompt class, length and measured history. Choice never changes output, only speed.
struct NativeStrategyBandit: Sendable {
  static let defaultExplorationWeight = 0.08
  static let defaultSafetyFloorRatio = 0.65
  static let defaultReprobeInterval = 64

  enum PromptClass: String, Codable, Sendable { case code, prose, data }
  enum LengthBucket: String, Codable, Sendable { case upTo1K, upTo4K, upTo8K, over8K }

  struct Context: Hashable, Codable, Sendable {
    var promptClass: PromptClass
    var length: LengthBucket
    var concurrent: Bool

    init(promptClass: PromptClass, length: LengthBucket, concurrent: Bool = false) {
      self.promptClass = promptClass
      self.length = length
      self.concurrent = concurrent
    }

    var key: String {
      concurrent ? "\(promptClass.rawValue)/\(length.rawValue)/batch" : "\(promptClass.rawValue)/\(length.rawValue)"
    }

    private enum CodingKeys: String, CodingKey { case promptClass, length, concurrent }

    init(from decoder: any Decoder) throws {
      let container = try decoder.container(keyedBy: CodingKeys.self)
      promptClass = try container.decode(PromptClass.self, forKey: .promptClass)
      length = try container.decode(LengthBucket.self, forKey: .length)
      concurrent = try container.decodeIfPresent(Bool.self, forKey: .concurrent) ?? false
    }
  }

  struct Stat: Codable, Equatable, Sendable { var count = 0; var mean = 0.0 }

  private(set) var stats: [String: [String: Stat]] = [:]
  private var generator: UInt64
  let explorationWeight: Double
  let safetyFloorRatio: Double
  let reprobeInterval: Int

  init(seed: UInt64 = 0x9E3779B97F4A7C15, explorationWeight: Double = Self.defaultExplorationWeight,
    safetyFloorRatio: Double = Self.defaultSafetyFloorRatio, reprobeInterval: Int = Self.defaultReprobeInterval) {
    generator = seed == 0 ? 1 : seed
    self.explorationWeight = explorationWeight
    self.safetyFloorRatio = max(0, min(1, safetyFloorRatio))
    self.reprobeInterval = max(0, reprobeInterval)
  }

  static func bucket(estimatedTokens: Int) -> LengthBucket {
    switch estimatedTokens {
    case ...1024: .upTo1K
    case ...4096: .upTo4K
    case ...8192: .upTo8K
    default: .over8K
    }
  }

  static func classify(_ text: String) -> PromptClass {
    let sample = text.prefix(8_000)
    guard !sample.isEmpty else { return .prose }
    var code = 0, digits = 0, letters = 0
    for scalar in sample.unicodeScalars {
      switch scalar {
      case "{", "}", ";", "(", ")", "=", "<", ">", "[", "]", "#": code += 1
      case "0"..."9": digits += 1
      case "a"..."z", "A"..."Z": letters += 1
      default: break
      }
    }
    let total = Double(sample.unicodeScalars.count)
    if Double(code) / total > 0.06 || sample.contains("```") || sample.contains("def ") || sample.contains("function ") { return .code }
    if Double(digits) / max(1, Double(digits + letters)) > 0.3 { return .data }
    return .prose
  }

  static func context(for request: LocalInferenceRequest, concurrent: Bool = false) -> Context {
    let text = request.rawPrompt ?? request.messages.map(\.content).joined(separator: "\n")
    return Context(promptClass: classify(text),
      length: bucket(estimatedTokens: NativeMTPGeneration.estimatedPromptTokens(request)),
      concurrent: concurrent)
  }

  /// `available` is in the caller's static-prior order; the first untried strategy is tried first.
  /// Safe exploration excludes measured strategies below `safetyFloorRatio * best` except on periodic
  /// drift re-probes (`totalCount % reprobeInterval == 0`).
  mutating func choose(context: Context, available: [String]) -> String? {
    guard !available.isEmpty else { return nil }
    let known = stats[context.key] ?? [:]
    if let untried = available.first(where: { (known[$0]?.count ?? 0) == 0 }) { return untried }
    let best = available.map { known[$0]?.mean ?? 0 }.max() ?? 1
    let totalCount = available.reduce(0) { $0 + (known[$1]?.count ?? 0) }
    let total = Double(totalCount)
    let allowReprobe = reprobeInterval > 0 && totalCount > 0 && totalCount % reprobeInterval == 0
    let safePool: [String]
    if !allowReprobe, safetyFloorRatio > 0, best > 0 {
      let filtered = available.filter { (known[$0]?.mean ?? 0) >= safetyFloorRatio * best }
      safePool = filtered.isEmpty ? available : filtered
    } else {
      safePool = available
    }
    var scored: [(String, Double)] = safePool.map { name in
      let stat = known[name] ?? Stat()
      let bonus = explorationWeight * (2 * log(max(2, total)) / Double(max(1, stat.count))).squareRoot()
      return (name, stat.mean / max(best, 1e-9) + bonus)
    }
    scored.sort { $0.1 > $1.1 }
    // Seeded tie-break between near-equal leaders keeps runs reproducible.
    let leaders = scored.filter { abs($0.1 - scored[0].1) < 1e-9 }
    return leaders.count > 1 ? leaders[Int(nextRandom() % UInt64(leaders.count))].0 : scored[0].0
  }

  mutating func record(context: Context, strategy: String, tokensPerSecond: Double) {
    guard tokensPerSecond.isFinite, tokensPerSecond > 0 else { return }
    var stat = stats[context.key]?[strategy] ?? Stat()
    stat.count += 1
    stat.mean += (tokensPerSecond - stat.mean) / Double(stat.count)
    stats[context.key, default: [:]][strategy] = stat
  }

  func snapshot() throws -> Data { try JSONEncoder().encode(stats) }

  mutating func restore(_ data: Data) throws {
    stats = try JSONDecoder().decode([String: [String: Stat]].self, from: data)
  }

  private mutating func nextRandom() -> UInt64 {
    generator ^= generator << 13; generator ^= generator >> 7; generator ^= generator << 17
    return generator
  }
}
