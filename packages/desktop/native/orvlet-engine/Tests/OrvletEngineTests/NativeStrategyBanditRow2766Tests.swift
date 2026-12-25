// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2766 (specs/orvlet-engine-strategy-bandit.md).
struct NativeStrategyBanditRow2766Tests {
  typealias Bandit = NativeStrategyBandit
  private static let strategies = ["plain", "mtp", "dflash", "promptLookup"]

  /// Ground-truth tokens/s per (class, strategy); no strategy wins everywhere.
  private static func rate(_ context: Bandit.Context, _ strategy: String) -> Double {
    let longPenalty = context.length == .over8K && strategy != "plain" ? 0.7 : 1.0
    let base: [String: Double]
    switch context.promptClass {
    case .code: base = ["plain": 30, "mtp": 45, "dflash": 40, "promptLookup": 55]
    case .prose: base = ["plain": 30, "mtp": 38, "dflash": 50, "promptLookup": 28]
    case .data: base = ["plain": 30, "mtp": 52, "dflash": 33, "promptLookup": 29]
    }
    return base[strategy]! * longPenalty
  }

  private static let workload: [Bandit.Context] = (0..<600).map { i in
    let classes: [Bandit.PromptClass] = [.code, .prose, .data]
    let lengths: [Bandit.LengthBucket] = [.upTo1K, .upTo4K, .over8K]
    return Bandit.Context(promptClass: classes[i % 3], length: lengths[(i / 3) % 3])
  }

  @Test func banditBeatsTheBestFixedStrategyOnAMixedWorkload() {
    var best = 0.0
    for fixed in Self.strategies {
      best = max(best, Self.workload.reduce(0) { $0 + Self.rate($1, fixed) })
    }
    var bandit = Bandit()
    var total = 0.0
    for context in Self.workload {
      let pick = bandit.choose(context: context, available: Self.strategies)!
      let reward = Self.rate(context, pick)
      bandit.record(context: context, strategy: pick, tokensPerSecond: reward)
      total += reward
    }
    #expect(total > best, "bandit \(total) vs best fixed \(best)")
  }

  @Test func decisionsAreReproducibleForTheSameSeedAndHistory() {
    func run() -> [String] {
      var bandit = Bandit(seed: 42)
      return Self.workload.prefix(80).map { context in
        let pick = bandit.choose(context: context, available: Self.strategies)!
        bandit.record(context: context, strategy: pick, tokensPerSecond: Self.rate(context, pick))
        return pick
      }
    }
    #expect(run() == run())
  }

  @Test func snapshotRoundTripsAndOnlyAvailableStrategiesAreChosen() throws {
    var bandit = Bandit()
    let context = Bandit.Context(promptClass: .code, length: .upTo1K)
    bandit.record(context: context, strategy: "mtp", tokensPerSecond: 40)
    var restored = Bandit()
    try restored.restore(bandit.snapshot())
    #expect(restored.stats == bandit.stats)
    #expect(restored.choose(context: context, available: ["plain"]) == "plain")
    #expect(restored.choose(context: context, available: []) == nil)
  }

  @Test func classifierSeparatesCodeProseAndData() {
    #expect(Bandit.classify("def f(x):\n    return {1: [x]}") == .code)
    #expect(Bandit.classify("Please write a calm essay about rivers and trade.") == .prose)
    #expect(Bandit.classify("4821 9931 2203 7712 8890 1123 4567 0098") == .data)
  }

  @Test func safeExplorationSuppressesDominatedArmsUntilPeriodicReprobe() {
    var bandit = Bandit(seed: 7, explorationWeight: 0.25, safetyFloorRatio: 0.65, reprobeInterval: 16)
    let context = Bandit.Context(promptClass: .prose, length: .over8K)
    let arms = ["plain", "mtp"]
    // Initial pulls explore both untried arms in caller-prior order.
    #expect(bandit.choose(context: context, available: arms) == "plain")
    bandit.record(context: context, strategy: "plain", tokensPerSecond: 100)
    #expect(bandit.choose(context: context, available: arms) == "mtp")
    bandit.record(context: context, strategy: "mtp", tokensPerSecond: 58)

    // Between totalCount = 2 and 15, mtp (58 < 65) is below the safety floor and is never picked.
    for _ in 2..<16 {
      let pick = bandit.choose(context: context, available: arms)
      #expect(pick == "plain")
      bandit.record(context: context, strategy: "plain", tokensPerSecond: 100)
    }

    // At totalCount == 16 (multiple of reprobeInterval), the safety filter opens for a drift re-probe;
    // with count=1 vs count=15 and explorationWeight=0.25, mtp's UCB bonus lets it re-probe once.
    #expect(bandit.choose(context: context, available: arms) == "mtp")
  }

  @Test func concurrentContextKeyAndBackwardCompatibleDecoding() throws {
    let solo = Bandit.Context(promptClass: .code, length: .upTo1K)
    let shared = Bandit.Context(promptClass: .code, length: .upTo1K, concurrent: true)
    #expect(solo.key == "code/upTo1K")
    #expect(shared.key == "code/upTo1K/batch")
    let legacyJSON = Data(#"{"promptClass":"code","length":"upTo4K"}"#.utf8)
    let decoded = try JSONDecoder().decode(Bandit.Context.self, from: legacyJSON)
    #expect(decoded == Bandit.Context(promptClass: .code, length: .upTo4K, concurrent: false))

    let rawRequest = LocalInferenceRequest(
      messages: [],
      tools: [],
      toolChoice: .auto,
      parallelTools: true,
      rawPrompt: "def compute(items):\n    return sum(items)\n" + String(repeating: "x", count: 5_000)
    )
    #expect(Bandit.context(for: rawRequest, concurrent: true) == Bandit.Context(promptClass: .code, length: .upTo4K, concurrent: true))
  }
}
