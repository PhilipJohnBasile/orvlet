// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Rows 2246, 2275, 2277, 2279 (specs/orvlet-engine-runtime-parity.md, "Benchmark quality fields").
struct EngineBenchmarkQualityTests {
  private func run(text rate: Double?, loop: Bool? = nil, trimmed: Double? = nil) -> EngineBenchmark.Run {
    var run = EngineBenchmark.Run(promptTokens: 10, cachedTokens: 0, outputTokens: 100, timeToFirstTokenMs: 10,
      promptTokensPerSecond: nil, generationTokensPerSecond: rate, durationMs: 100)
    run.repetitionLoop = loop
    run.trimmedDecodeTokensPerSecond = trimmed
    run.decodeTokensPerSecond = rate
    return run
  }

  @Test func fourGramRatioFlagsLoopsBelowHalf() {
    #expect(EngineBenchmarkQuality.distinctFourGramRatio("one two three") == nil)
    let looping = String(repeating: "the cat sat down ", count: 20)
    let ratio = EngineBenchmarkQuality.distinctFourGramRatio(looping)
    #expect(ratio != nil && ratio! < 0.1)
    #expect(EngineBenchmarkQuality.isRepetitionLoop(ratio: ratio))
    let varied = (0..<40).map { "w\($0)" }.joined(separator: " ")
    #expect(EngineBenchmarkQuality.distinctFourGramRatio(varied) == 1)
    #expect(!EngineBenchmarkQuality.isRepetitionLoop(ratio: 0.5), "exactly 0.5 is not below the threshold")
    #expect(EngineBenchmarkQuality.isRepetitionLoop(ratio: 0.49))
    #expect(!EngineBenchmarkQuality.isRepetitionLoop(ratio: nil))
  }

  @Test func trimDropsFirst16AndLast4Tokens() {
    // 100 tokens: slow first 16, fast middle at 10 ms each, slow last 4.
    var times: [Double] = (0..<16).map { Double($0) * 100 }
    var t = 1600.0
    for _ in 16..<96 { times.append(t); t += 10 }
    for _ in 0..<4 { t += 500; times.append(t) }
    #expect(times.count == 100)
    let rate = EngineBenchmarkQuality.trimmedDecodeRate(tokenTimesMs: times)
    #expect(rate != nil && abs(rate! - 100) < 0.001, "middle runs at 100 tok/s: \(String(describing: rate))")
    #expect(EngineBenchmarkQuality.trimmedDecodeRate(tokenTimesMs: Array(times.prefix(21))) == nil)
    #expect(EngineBenchmarkQuality.trimmedDecodeRate(tokenTimesMs: Array(repeating: 5, count: 40)) == nil)
  }

  @Test func proportionalTimesSpreadTokensOverDeltas() {
    let times = EngineBenchmarkQuality.proportionalTokenTimes(deltas: [(10, 5), (20, 5)], tokens: 10)
    #expect(times.count == 10 && times.prefix(5).allSatisfy { $0 == 10 } && times.suffix(5).allSatisfy { $0 == 20 })
    #expect(EngineBenchmarkQuality.proportionalTokenTimes(deltas: [], tokens: 10).isEmpty)
  }

  @Test func headlineExcludesLoopRuns() {
    var summary = EngineBenchmark.Summary(medianTimeToFirstTokenMs: 1, medianPromptTokensPerSecond: nil, medianGenerationTokensPerSecond: nil)
    EngineBenchmark.applyHeadline(to: &summary, measured: [
      run(text: 100, loop: false, trimmed: 90), run(text: 900, loop: true, trimmed: 800), run(text: 110, loop: false, trimmed: 100)])
    #expect(summary.headlineDecodeTokensPerSecond == 95 && summary.medianGenerationTokensPerSecond == 105)
    #expect(summary.loopRuns == 1 && summary.headlineNote?.contains("1 of 3") == true)
    var all = summary
    EngineBenchmark.applyHeadline(to: &all, measured: [run(text: 900, loop: true, trimmed: 800)])
    #expect(all.headlineDecodeTokensPerSecond == nil && all.headlineNote?.contains("Every measured run") == true)
  }

  @Test func drafterReportNamesDrafterAndWarnsWhenUnused() {
    var a = run(text: 100), b = run(text: 100)
    for r in [0, 1] {
      var x = r == 0 ? a : b
      x.drafter = "draft-model:org/small"; x.draftProposedTokens = 40; x.draftAcceptedTokens = 30; x.textWindowMs = 500
      if r == 0 { a = x } else { b = x }
    }
    let used = EngineBenchmarkQuality.drafterReport(runs: [a, b], draftTokens: 4, discoverable: ["org/small"])
    #expect(used.used == "draft-model:org/small" && used.acceptedTokens == 60 && used.proposedTokens == 80)
    #expect(used.cycles == 20 && used.acceptedTokensPerCycle == 3 && used.acceptedDraftTokensPerSecond == 60)
    #expect(used.unusedWarning == nil)
    let plain = EngineBenchmarkQuality.drafterReport(runs: [run(text: 100)], draftTokens: nil, discoverable: ["org/small"])
    #expect(plain.used == nil && plain.unusedWarning?.contains("org/small") == true)
    let none = EngineBenchmarkQuality.drafterReport(runs: [run(text: 100)], draftTokens: nil, discoverable: [])
    #expect(none.unusedWarning == nil)
  }

  @Test func discoverableDraftersAreSameFamilyAndSmaller() {
    func entry(_ id: String, _ size: Int64, format: String = "mlx") -> EngineCatalogEntry {
      EngineCatalogEntry(id: id, name: id, source: "huggingface", format: format, path: "/x", sizeBytes: size)
    }
    let target = entry("mlx-community/Qwen3-1.7B-4bit", 1_000)
    let found = EngineBenchmarkQuality.discoverableDrafters(target: target, catalog: [
      target, entry("mlx-community/Qwen3-0.6B-4bit", 400), entry("mlx-community/Qwen3-8B-4bit", 5_000),
      entry("mlx-community/Qwen3.5-0.8B", 300), entry("x/Qwen3-0.6B-GGUF", 400, format: "gguf"), entry("mlx-community/Qwen3-1.2B", 600)])
    #expect(found == ["mlx-community/Qwen3-0.6B-4bit"])
    let folder = entry("orvlet/mlx-community--Qwen3-1.7B-4bit", 1_000)
    #expect(EngineBenchmarkQuality.discoverableDrafters(target: folder, catalog: [
      folder, entry("orvlet/mlx-community--Qwen3-0.6B-4bit", 400), entry("orvlet/mlx-community--Llama-Guard-3-1B", 300)])
      == ["orvlet/mlx-community--Qwen3-0.6B-4bit"], "the org folder prefix is not the family")
  }

  @Test func bandwidthReportFlagsAboveCeiling() throws {
    let normal = try #require(EngineBenchmarkQuality.bandwidthReport(weightsBytes: 1_000_000_000, tokensPerSecond: 100, ceilingGBps: 200))
    #expect(normal.achievedGBps == 100 && normal.percentOfCeiling == 50 && !normal.exceedsCeiling)
    let over = try #require(EngineBenchmarkQuality.bandwidthReport(weightsBytes: 1_000_000_000, tokensPerSecond: 300, ceilingGBps: 200))
    #expect(over.percentOfCeiling == 150 && over.exceedsCeiling && over.note.contains("Above 100%"))
    #expect(EngineBenchmarkQuality.bandwidthReport(weightsBytes: 1, tokensPerSecond: nil, ceilingGBps: 200) == nil)
    #expect(EngineBenchmarkQuality.bandwidthReport(weightsBytes: 1, tokensPerSecond: 5, ceilingGBps: nil) == nil)
  }

  @Test func bandwidthMeasurementIsPositiveAndPlausible() throws {
    let result = try #require(EngineMemoryBandwidth.measure(bufferBytes: 64 << 20, passes: 2))
    #expect(result.sustainedReadGBps > 1 && result.sustainedReadGBps < 5_000 && result.threads >= 1)
    let gpu = try #require(EngineMemoryBandwidth.measureGPU(bufferBytes: 256 << 20, passes: 3))
    #expect(gpu.sustainedReadGBps > 1 && gpu.sustainedReadGBps < 5_000 && gpu.method.contains("Metal"))
    #expect(EngineMemoryBandwidth.gbps(bytes: 1_000_000_000, seconds: 0.5) == 2)
    #expect(EngineMemoryBandwidth.gbps(bytes: 1, seconds: 0) == nil)
  }
}
