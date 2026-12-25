// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2172 (specs/orvlet-engine-runtime-parity.md, "Context-window benchmark pairs"): a `--pairs`
/// benchmark at a chosen context reports, from three repetitions, the uncached time to first token
/// beside the cached follow-up's, a new-token input rate over the follow-ups that counts only the
/// tokens each run actually prefetched, and the cached-token counts from usage; a rate whose counts
/// or stage clock are missing is reported unavailable with its reason, never estimated. The
/// synthetic cases run anywhere; the real-weight case needs `ORVLET_ENGINE_TEST_MODEL_HOME`.
@Suite(.serialized) struct EngineBenchmarkContextWindowRow2172Tests {
  init() { MetalLibraryAnchor.register }

  private func run(followUp: Bool, ttft: Double, rate: Double? = nil, cached: Int = 0) -> EngineBenchmark.Run {
    var run = EngineBenchmark.Run(promptTokens: 1024, cachedTokens: cached, outputTokens: 16,
      timeToFirstTokenMs: ttft, promptTokensPerSecond: rate, generationTokensPerSecond: 10, durationMs: ttft + 50)
    run.followUp = followUp
    return run
  }

  @Test func threeRepetitionsGiveTheColdAndCachedFirstTokenPairs() {
    let runs = [
      run(followUp: false, ttft: 900, rate: 1100), run(followUp: true, ttft: 120, rate: 900, cached: 1000),
      run(followUp: false, ttft: 700, rate: 1300), run(followUp: true, ttft: 160, rate: 800, cached: 1020),
      run(followUp: false, ttft: 800, rate: 1200), run(followUp: true, ttft: 140, rate: 850, cached: 1010),
    ]
    let summary = EngineBenchmark.contextWindowSummary(runs: runs, contextTokens: 65_536)
    #expect(summary.contextTokens == 65_536 && summary.repetitions == 3)
    #expect(summary.uncachedTimeToFirstTokenMs == 800, "median of 900/700/800")
    #expect(summary.cachedFollowUpTimeToFirstTokenMs == 140, "median of 120/160/140")
    // The input rate is the follow-ups' pure-prefill rate over their uncached tokens only.
    #expect(summary.newTokenInputTokensPerSecond == 850, "median of 900/800/850")
    #expect(summary.cachedTokensFromUsage == [1000, 1020, 1010], "the counts exactly as usage reported them")
    #expect(summary.unavailable.isEmpty)
  }

  @Test func aRateWithoutCountsIsUnavailableWithItsReason() {
    // Follow-ups whose pure-prefill stage was never observed: the rate is null, not estimated.
    let noPrefill = EngineBenchmark.contextWindowSummary(
      runs: [run(followUp: false, ttft: 800, rate: 1200), run(followUp: true, ttft: 140, rate: nil, cached: 1000)],
      contextTokens: 65_536)
    #expect(noPrefill.newTokenInputTokensPerSecond == nil)
    #expect(noPrefill.unavailable.contains { $0.hasPrefix("newTokenInputTokensPerSecond:") })
    #expect(noPrefill.uncachedTimeToFirstTokenMs == 800 && noPrefill.cachedTokensFromUsage == [1000])

    // Follow-ups that reused nothing: their counts show no reuse, so no rate may lean on them.
    let noReuse = EngineBenchmark.contextWindowSummary(
      runs: [run(followUp: false, ttft: 800, rate: 1200), run(followUp: true, ttft: 700, rate: 1200, cached: 0)],
      contextTokens: 65_536)
    #expect(noReuse.cachedTokensFromUsage == [0])
    #expect(noReuse.unavailable.contains { $0.contains("no reuse") })

    // A run with no follow-up at all declares both follow-up numbers unavailable, never zero.
    let coldOnly = EngineBenchmark.contextWindowSummary(runs: [run(followUp: false, ttft: 800, rate: 1200)], contextTokens: 40_960)
    #expect(coldOnly.cachedFollowUpTimeToFirstTokenMs == nil && coldOnly.newTokenInputTokensPerSecond == nil)
    #expect(coldOnly.unavailable.contains { $0.hasPrefix("cachedFollowUpTimeToFirstTokenMs:") })
    #expect(coldOnly.unavailable.contains { $0.hasPrefix("newTokenInputTokensPerSecond:") })
    #expect(coldOnly.repetitions == 1 && coldOnly.uncachedTimeToFirstTokenMs == 800)

    // No runs at all: everything unavailable, the block still present with its context.
    let empty = EngineBenchmark.contextWindowSummary(runs: [], contextTokens: 131_072)
    #expect(empty.contextTokens == 131_072 && empty.repetitions == 0 && empty.cachedTokensFromUsage.isEmpty)
    #expect(empty.unavailable.count >= 3)
  }

  @Test func partialFollowUpCoverageNamesTheRunsThatDidObservePrefill() {
    let runs = [
      run(followUp: false, ttft: 800, rate: 1200),
      run(followUp: true, ttft: 140, rate: 900, cached: 1000),
      run(followUp: true, ttft: 150, rate: nil, cached: 1000),
    ]
    let summary = EngineBenchmark.contextWindowSummary(runs: runs, contextTokens: 65_536)
    #expect(summary.newTokenInputTokensPerSecond == 900)
    #expect(summary.unavailable.contains { $0.contains("1 of 2 follow-up runs observed no pure-prefill stage") })
  }

  /// Real weights: the same `--pairs` measurement the CLI runs, at chosen context windows,
  /// proving the block carries live counts and rates. Qwen3.5-0.8B declares a 256K window, so the
  /// first leg runs at a genuine 64K context; Llama-3.2-3B's 128K window takes the second leg;
  /// Qwen3-0.6B at 32K is the small fallback that proves real reuse counts. All load with a
  /// 256-token prefill chunk: reuse needs chunk-aligned schedules, and a chunk at or above the
  /// prompt length makes every prompt one chunk with no partial hit possible
  /// (specs/orvlet-engine-runtime-parity.md, "Reuse needs chunk-aligned schedules").
  @Test func thePairsBenchmarkReportsTheContextWindowBlockOnRealWeights() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return
    }
    var options = EngineOptions()
    options.home = home
    options.modelsDirectory = FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".orvlet/models").path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    var ran = false
    var provedReuse = false
    // `true` marks a model already proven to keep a reusable prompt here (Qwen3-0.6B): that leg
    // must show live reuse. The other legs accept either outcome but must report it honestly.
    for (match, context, requiresReuse) in [("Qwen3.5-0.8B", 65_536, false), ("Llama-3.2-3B-Instruct", 131_072, false),
      ("Qwen3-0.6B-4bit", 32_768, true)] {
      guard let model = await host.models(refresh: true).first(where: { $0.kind == "chat" && $0.id.contains(match) })?.id else {
        print("skipped: no chat model matching \(match) in the test home"); continue
      }
      ran = true
      _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(context), prefillChunk: 256))
      var settings = EngineBenchmark.Settings()
      settings.pairs = true
      settings.runs = 3
      settings.promptTokens = 2048
      settings.maxTokens = 16
      settings.workload = "row2172-context-\(context)"
      let receipt = try await EngineBenchmark.run(host: host, model: model, settings: settings)
      guard let block = receipt.contextWindow else {
        Issue.record("the --pairs receipt at \(context) tokens carries no contextWindow block"); continue
      }
      #expect(block.contextTokens == receipt.model.contextTokens,
        "the block names the window the runs really used (\(block.contextTokens) vs \(receipt.model.contextTokens))")
      #expect(block.repetitions == 3)
      #expect(block.uncachedTimeToFirstTokenMs != nil && block.cachedFollowUpTimeToFirstTokenMs != nil)
      #expect(block.cachedTokensFromUsage.count == 3,
        "three cached-token counts from usage, one per repetition: \(block.cachedTokensFromUsage)")
      // The engine keeps a reusable prompt for the Qwen models, so a leg from a model proven to
      // keep one must show real reuse and the rate over its new tokens. Every other leg accepts
      // either outcome, but a model that keeps nothing (here Llama-3.2-3B keeps no reusable
      // boundary on this engine path) must be reported by the block as counts showing no reuse
      // with the rate unavailable - never a made-up rate over zero counts.
      if requiresReuse {
        #expect(block.cachedTokensFromUsage.allSatisfy { $0 > 0 },
          "the follow-ups reused the kept prefix (\(block.cachedTokensFromUsage))")
        #expect(block.newTokenInputTokensPerSecond != nil,
          "every follow-up observed pure prefill: \(block.unavailable)")
      }
      if block.cachedTokensFromUsage.allSatisfy({ $0 > 0 }) {
        provedReuse = true
        #expect(block.newTokenInputTokensPerSecond != nil,
          "live reuse carries a new-token input rate: \(block.unavailable)")
      } else if block.cachedTokensFromUsage.allSatisfy({ $0 == 0 }) {
        #expect(block.unavailable.contains { $0.contains("no reuse") },
          "zero counts from usage are declared, never turned into a rate: \(block.unavailable)")
      }
      for (index, run) in receipt.runs.enumerated() {
        print("[row 2172] \(model) run \(index): policy \(run.cachePolicy ?? "?"), residency \(run.residency ?? "?"), "
          + "prompt \(run.promptTokens), cached \(run.cachedTokens), mismatch \(run.cachePolicyMismatch == true), "
          + "prefill \(run.stages?.prefillMs.map { String(Int($0)) } ?? "unobserved") ms")
      }
      print("[row 2172] \(model) at \(block.contextTokens) tokens: uncached first token "
        + "\(block.uncachedTimeToFirstTokenMs.map { String(Int($0)) } ?? "unavailable") ms, cached follow-up "
        + "\(block.cachedFollowUpTimeToFirstTokenMs.map { String(Int($0)) } ?? "unavailable") ms, new-token input "
        + "\(block.newTokenInputTokensPerSecond.map { String(Int($0)) } ?? "unavailable") tok/s, cached counts "
        + "\(block.cachedTokensFromUsage), unavailable \(block.unavailable)")
    }
    if !ran { print("skipped: no model") }
    // The row's whole point on real weights: at least one chosen context showed live cached
    // counts and a new-token input rate beside the uncached first token.
    if ran { #expect(provedReuse, "no leg showed prompt reuse; the context-window pairs were never proven with live counts") }
    await host.shutdown()
  }
}
