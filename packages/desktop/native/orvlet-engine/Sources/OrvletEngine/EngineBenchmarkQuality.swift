// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Pure benchmark rules: stream-end trim, repetition-loop flag, drafter report and bandwidth against
/// the measured ceiling (specs/orvlet-engine-runtime-parity.md, "Benchmark quality fields").
enum EngineBenchmarkQuality {
  static let leadTrim = 16
  static let tailTrim = 4
  static let loopThreshold = 0.5

  /// Distinct four-word windows over all four-word windows of the lowercased answer; nil under four words.
  static func distinctFourGramRatio(_ text: String) -> Double? {
    let words = text.lowercased().split(whereSeparator: { $0.isWhitespace })
    guard words.count >= 4 else { return nil }
    var seen = Set<[Substring]>()
    for start in 0...(words.count - 4) { seen.insert(Array(words[start..<(start + 4)])) }
    return Double(seen.count) / Double(words.count - 3)
  }

  static func isRepetitionLoop(ratio: Double?) -> Bool { ratio.map { $0 < loopThreshold } ?? false }

  /// Rate over the middle of a stream. `tokenTimesMs[i]` is when token i arrived. Nil when the middle is
  /// shorter than one interval or its span is not positive.
  static func trimmedDecodeRate(tokenTimesMs: [Double], lead: Int = leadTrim, tail: Int = tailTrim) -> Double? {
    let count = tokenTimesMs.count
    guard count >= lead + tail + 2 else { return nil }
    let last = count - tail - 1
    let span = tokenTimesMs[last] - tokenTimesMs[lead]
    guard span > 0, span.isFinite else { return nil }
    return Double(last - lead) / (span / 1000)
  }

  /// Token arrival times from text deltas when the route marks no raw tokens: each delta carries the
  /// tokens its share of the answer characters implies.
  static func proportionalTokenTimes(deltas: [(timeMs: Double, characters: Int)], tokens: Int) -> [Double] {
    let total = deltas.reduce(0) { $0 + $1.characters }
    guard tokens > 0, total > 0 else { return [] }
    var times: [Double] = [], running = 0
    for delta in deltas {
      running += delta.characters
      let upTo = Int((Double(tokens) * Double(running) / Double(total)).rounded())
      while times.count < min(upTo, tokens) { times.append(delta.timeMs) }
    }
    while times.count < tokens, let last = deltas.last { times.append(last.timeMs) }
    return times
  }

  struct Drafter: Codable, Sendable, Equatable {
    var used: String?
    var proposedTokens: Int
    var acceptedTokens: Int
    var acceptanceRate: Double?
    var cycles: Int?
    var cyclesBasis: String?
    var acceptedTokensPerCycle: Double?
    var acceptedDraftTokensPerSecond: Double?
    var discoverable: [String]
    var unusedWarning: String?
  }

  /// Same-format chat models of the target's family under half its size.
  static func discoverableDrafters(target: EngineCatalogEntry, catalog: [EngineCatalogEntry]) -> [String] {
    func family(_ id: String) -> String {
      var name = id.split(separator: "/").last.map(String.init) ?? id
      if let range = name.range(of: "--", options: .backwards) { name = String(name[range.upperBound...]) }
      return name.split(separator: "-").first.map { String($0).lowercased() } ?? name.lowercased()
    }
    var seen = Set<String>()
    return catalog.filter {
      $0.id != target.id && $0.kind == "chat" && $0.format == target.format && family($0.id) == family(target.id)
        && $0.sizeBytes > 0 && $0.sizeBytes * 2 <= target.sizeBytes
    }.filter { seen.insert("\($0.sizeBytes)").inserted }.map(\.id).sorted()
  }

  static func drafterReport(runs: [EngineBenchmark.Run], draftTokens: Int?, discoverable: [String]) -> Drafter {
    let used = runs.compactMap(\.drafter).first
    let proposed = runs.compactMap(\.draftProposedTokens).reduce(0, +)
    let accepted = runs.compactMap(\.draftAcceptedTokens).reduce(0, +)
    var report = Drafter(used: used, proposedTokens: proposed, acceptedTokens: accepted,
      acceptanceRate: proposed > 0 ? Double(accepted) / Double(proposed) : nil, discoverable: discoverable)
    let exactCycles = runs.compactMap(\.draftCycles).reduce(0, +)
    if exactCycles > 0 {
      report.cycles = exactCycles
      report.cyclesBasis = "reported_rounds"
    } else if let draftTokens, draftTokens > 0, proposed > 0 {
      report.cycles = runs.compactMap(\.draftProposedTokens).reduce(0) { $0 + ($1 + draftTokens - 1) / draftTokens }
      report.cyclesBasis = "estimated_ceil_proposed_over_draftTokens"
    }
    if let cycles = report.cycles, cycles > 0 { report.acceptedTokensPerCycle = Double(accepted) / Double(cycles) }
    let windowMs = runs.filter { $0.draftAcceptedTokens != nil }.compactMap(\.textWindowMs).reduce(0, +)
    if accepted > 0, windowMs > 0 { report.acceptedDraftTokensPerSecond = Double(accepted) / (windowMs / 1000) }
    let draftModelUsed = used?.hasPrefix("draft-model:") == true
    if !draftModelUsed, !discoverable.isEmpty {
      report.unusedWarning = "A drafter was discoverable on this Mac (\(discoverable.joined(separator: ", "))) but no draft model decoded; pass --draft to measure speculative decoding."
    }
    return report
  }

  struct Bandwidth: Codable, Sendable, Equatable {
    let bytesPerToken: UInt64
    let basis: String
    let tokensPerSecond: Double
    let achievedGBps: Double
    let ceilingGBps: Double
    let percentOfCeiling: Double
    let exceedsCeiling: Bool
    let note: String
  }

  static func bandwidthReport(weightsBytes: UInt64, tokensPerSecond: Double?, ceilingGBps: Double?) -> Bandwidth? {
    guard let tokensPerSecond, tokensPerSecond > 0, let ceilingGBps, ceilingGBps > 0, weightsBytes > 0 else { return nil }
    let achieved = Double(weightsBytes) * tokensPerSecond / 1e9
    let percent = achieved / ceilingGBps * 100
    let exceeds = percent > 100
    return Bandwidth(bytesPerToken: weightsBytes, basis: "loaded weights bytes read once per decoded token (upper bound for MoE and speculation)",
      tokensPerSecond: tokensPerSecond, achievedGBps: achieved, ceilingGBps: ceilingGBps, percentOfCeiling: percent, exceedsCeiling: exceeds,
      note: exceeds ? "Above 100% of the measured DRAM read ceiling: cache reuse or speculation (several tokens per weight read) explains it; this is not a bandwidth measurement."
        : "Achieved bytes per second is the weights bytes times the headline decode rate, against a measured sustained read of this Mac.")
  }
}

extension EngineBenchmark {
  /// Rows 2246/2275/2277: trim, loop flag and drafter counters of one measured request.
  static func applyQuality(to run: inout Run, completion: LocalChatCompletion, stages: NativeStageClocks,
    started: ContinuousClock.Instant, deltas: [(timeMs: Double, characters: Int)], window: Double?) {
    let instants = stages.snapshot.rawTokenInstants
    let rawTimes = instants.map { milliseconds(started, $0) }
    if rawTimes.count >= completion.outputTokens, rawTimes.count > 0 {
      run.trimmedDecodeTokensPerSecond = EngineBenchmarkQuality.trimmedDecodeRate(tokenTimesMs: rawTimes)
      run.trimBasis = "raw_token_marks"
    } else {
      let proportional = EngineBenchmarkQuality.proportionalTokenTimes(deltas: deltas, tokens: completion.outputTokens)
      run.trimmedDecodeTokensPerSecond = EngineBenchmarkQuality.trimmedDecodeRate(tokenTimesMs: proportional)
      run.trimBasis = "text_proportional"
    }
    let ratio = EngineBenchmarkQuality.distinctFourGramRatio(completion.text)
    run.distinctFourGramRatio = ratio
    run.repetitionLoop = EngineBenchmarkQuality.isRepetitionLoop(ratio: ratio)
    run.textWindowMs = window
    if let usage = completion.draftUsage {
      run.drafter = "draft-model:\(usage.modelID)"
      run.draftAcceptedTokens = usage.acceptedTokens
      run.draftProposedTokens = usage.acceptedTokens + usage.rejectedTokens
    } else if let lookup = completion.promptLookupUsage {
      run.drafter = "prompt-lookup"
      run.draftAcceptedTokens = lookup.acceptedTokens
      run.draftProposedTokens = lookup.proposedTokens
      run.draftCycles = lookup.rounds
    } else if let spec = completion.selfSpeculationUsage, !spec.fellBack {
      run.drafter = "self-speculation:\(spec.method)"
      run.draftAcceptedTokens = spec.acceptedTokens
      run.draftProposedTokens = spec.proposedTokens
      run.draftCycles = spec.rounds
    }
  }

  /// Headline medians exclude repetition-loop runs; the loop runs stay in `runs` as raw samples.
  static func applyHeadline(to summary: inout Summary, measured: [Run]) {
    let kept = measured.filter { $0.repetitionLoop != true }
    let loops = measured.count - kept.count
    summary.loopRuns = loops
    summary.medianGenerationTokensPerSecond = median(kept.compactMap(\.generationTokensPerSecond))
    summary.medianDecodeTokensPerSecond = median(kept.compactMap(\.decodeTokensPerSecond))
    summary.headlineDecodeTokensPerSecond = median(kept.compactMap(\.trimmedDecodeTokensPerSecond))
    if loops > 0 {
      summary.headlineNote = kept.isEmpty
        ? "Every measured run was a repetition loop (distinct 4-gram ratio below 0.5); no headline rate is reported."
        : "\(loops) of \(measured.count) runs were repetition loops and are excluded from the headline rates."
    } else if summary.headlineDecodeTokensPerSecond == nil {
      summary.headlineNote = "No run produced enough tokens (at least 22) for the trimmed rate."
    }
  }
}
