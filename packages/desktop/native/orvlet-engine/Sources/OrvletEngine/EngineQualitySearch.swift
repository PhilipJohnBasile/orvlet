import Foundation
import MLX

/// Quality-aware search for the tuner (specs/engine-model-tuning.md, "Quality suite"): measures the baseline's noise,
/// tries one quality knob at a time, combines the best few, confirms the result with repeats, and picks a profile per
/// goal. A speed win never costs more than the tolerance beyond noise; a quality win counts only beyond noise.
enum EngineQualityGate {
  /// The spread of the baseline's pass rate across repeats, never less than one task.
  static func noiseBand(_ runs: [EngineQualityScore]) -> Double {
    noiseBand(rates: runs.map(\.rate), total: runs.first?.total ?? 0)
  }

  static func noiseBand(rates: [Double], total: Int) -> Double {
    guard total > 0 else { return 0 }
    return max((rates.max() ?? 0) - (rates.min() ?? 0), 1.0 / Double(total))
  }

  static func mean(_ runs: [EngineQualityScore]) -> Double { runs.isEmpty ? 0 : runs.map(\.rate).reduce(0, +) / Double(runs.count) }

  /// True when the candidate's pass rate is not lower than the baseline's by more than the noise and the user's tolerance.
  static func accepts(candidate: Double, baseline: Double, noise: Double, tolerance: Double = 0) -> Bool {
    candidate >= baseline - noise - tolerance - 1e-9
  }

  /// True when the candidate is better than the baseline by more than the noise.
  static func beatsNoise(candidate: Double, baseline: Double, noise: Double) -> Bool { candidate > baseline + noise + 1e-9 }
}

enum EngineQualitySearch {
  struct Capabilities: Sendable, Equatable {
    /// The model accepts `thinking: false`.
    var canDisableThinking = false
    var supportsThinkingBudget = false
  }

  /// One-knob variants of the baseline (the model card's defaults), only knobs this model supports.
  static func candidates(_ capabilities: Capabilities, baseline: EngineQualityConfig = EngineQualityConfig()) -> [EngineQualityConfig] {
    var out: [EngineQualityConfig] = []
    func add(_ change: (inout EngineQualityConfig) -> Void) { var c = baseline; change(&c); if c != baseline { out.append(c) } }
    for t in [0.0, 0.2, 0.6] { add { $0.temperature = t } }
    add { $0.topP = 0.9 }
    add { $0.topK = 20 }
    add { $0.minP = 0.05 }
    add { $0.repetitionPenalty = 1.05 }
    add { $0.presencePenalty = 0.3 }
    add { $0.profile = .compact }
    if capabilities.canDisableThinking { add { $0.thinking = false } }
    if capabilities.supportsThinkingBudget { for b in [512, 2048] { add { $0.thinkingBudget = b } } }
    return out
  }

  /// True when at least one request generation knob differs from `baseline` (not only the suite prompt profile).
  static func changesGenerationKnob(_ config: EngineQualityConfig, from baseline: EngineQualityConfig) -> Bool {
    var normalized = config
    normalized.profile = baseline.profile
    return normalized != baseline
  }

  /// The two configs merged relative to `baseline` when no field was changed by both to different values.
  static func merged(_ a: EngineQualityConfig, _ b: EngineQualityConfig, baseline: EngineQualityConfig = EngineQualityConfig()) -> EngineQualityConfig? {
    var out = a
    func take<T: Equatable>(_ x: inout T?, _ y: T?, _ base: T?) -> Bool {
      guard y != base else { return true }
      if x != base, x != y { return false }
      x = y
      return true
    }
    guard take(&out.temperature, b.temperature, baseline.temperature),
      take(&out.topP, b.topP, baseline.topP),
      take(&out.topK, b.topK, baseline.topK),
      take(&out.minP, b.minP, baseline.minP),
      take(&out.repetitionPenalty, b.repetitionPenalty, baseline.repetitionPenalty),
      take(&out.presencePenalty, b.presencePenalty, baseline.presencePenalty),
      take(&out.thinking, b.thinking, baseline.thinking),
      take(&out.thinkingBudget, b.thinkingBudget, baseline.thinkingBudget) else { return nil }
    if b.profile != baseline.profile {
      if out.profile != baseline.profile, out.profile != b.profile { return nil }
      out.profile = b.profile
    }
    return out
  }

  struct Entry: Codable, Equatable, Sendable {
    var config: EngineQualityConfig
    var rates: [Double]
    var seconds: Double
    var outputTokens: Int
    /// Peak MLX memory (bytes) during this candidate's runs (row 2927 scores memory as well as speed).
    var peakMemoryBytes: Int64 = 0
    var rejected: Bool = false
    var rate: Double { rates.isEmpty ? 0 : rates.reduce(0, +) / Double(rates.count) }
  }

  struct Report: Codable, Equatable, Sendable {
    var baseline: Entry
    /// The settings the baseline was measured with: the model card's recommended defaults when the checkpoint
    /// publishes them, else the engine's own defaults (row 2927's comparison target).
    var baselineConfig: EngineQualityConfig = EngineQualityConfig()
    var noiseBand: Double
    var tolerance: Double
    var entries: [Entry]
    var combined: Entry?
    var timedOut: Bool = false
    /// Candidates the model or engine refused outright (every request failed); never scored or chosen.
    var rejected: [String] = []

    private var all: [Entry] { entries + (combined.map { [$0] } ?? []) }

    /// The profile for a goal. Quality wins count only beyond noise; speed wins only when quality stays within noise
    /// and tolerance of the baseline. Falls back to the model's defaults.
    func choice(goal: EngineModelTuner.Goal) -> Entry {
      let accepted = all.filter { EngineQualityGate.accepts(candidate: $0.rate, baseline: baseline.rate, noise: noiseBand, tolerance: tolerance) }
      switch goal {
      case .bestQuality:
        let better = all.filter { EngineQualityGate.beatsNoise(candidate: $0.rate, baseline: baseline.rate, noise: noiseBand) }
        return better.max { $0.rate < $1.rate } ?? baseline
      case .balanced:
        // Fewer generated tokens with at least the baseline's quality (within noise), else the quality choice.
        let faster = accepted.filter { $0.outputTokens < baseline.outputTokens }.max { $0.rate - Double($0.outputTokens) * 1e-9 < $1.rate - Double($1.outputTokens) * 1e-9 }
        return faster ?? choice(goal: .bestQuality)
      case .fastest, .longestContext:
        // Wall time alone is noisy (a sampling knob does not change speed); a real win also generates fewer tokens.
        let quicker = accepted.filter { $0.seconds < baseline.seconds * 0.97 && Double($0.outputTokens) <= Double(baseline.outputTokens) * 0.97 }
        return quicker.min { $0.seconds < $1.seconds } ?? baseline
      }
    }
  }

  /// Staged search under a time budget: baseline repeats, one-knob sweep, merge of the best three, confirmation repeats.
  /// The baseline is the model card's recommended defaults (row 2927); an empty config measures the engine's defaults.
  static func run(model: String, responder: any LocalModelResponding, tasks: [EngineQualityTask], capabilities: Capabilities,
    repeats: Int = 3, tolerance: Double = 0, budgetSeconds: Double? = nil, maxTokensScale: Int = 1,
    baseline baselineConfig: EngineQualityConfig = EngineQualityConfig(),
    progress: (@Sendable (String) -> Void)? = nil) async -> Report {
    let started = ContinuousClock.now
    func elapsed() -> Double { let d = ContinuousClock.now - started; return Double(d.components.seconds) + Double(d.components.attoseconds) / 1e18 }
    func measure(_ config: EngineQualityConfig, runs: Int) async -> Entry {
      var scores: [EngineQualityScore] = []
      MLX.Memory.peakMemory = 0
      for _ in 0..<max(1, runs) { scores.append(await EngineQualitySuite.run(model: model, responder: responder, config: config, tasks: tasks, maxTokensScale: maxTokensScale)) }
      return Entry(config: config, rates: scores.map(\.rate), seconds: scores.map(\.seconds).reduce(0, +) / Double(scores.count),
        outputTokens: scores.map(\.outputTokens).reduce(0, +) / scores.count, peakMemoryBytes: Int64(MLX.Memory.peakMemory),
        rejected: scores.contains { $0.rejected })
    }
    progress?("baseline")
    let baseline = await measure(baselineConfig, runs: repeats)
    let noise = EngineQualityGate.noiseBand(rates: baseline.rates, total: tasks.count)
    var report = Report(baseline: baseline, baselineConfig: baselineConfig, noiseBand: noise, tolerance: tolerance, entries: [])
    for config in candidates(capabilities, baseline: baselineConfig) {
      if let budgetSeconds, elapsed() > budgetSeconds { report.timedOut = true; break }
      progress?(config.label)
      let entry = await measure(config, runs: 1)
      if entry.rejected { report.rejected.append(config.label) } else { report.entries.append(entry) }
    }
    let baseSpeed = baseline.seconds > 0 ? Double(baseline.outputTokens) / baseline.seconds : 0
    func speed(_ entry: Entry) -> Double { entry.seconds > 0 ? Double(entry.outputTokens) / entry.seconds : 0 }
    func speedAtEqualOrBetterQuality(_ entry: Entry) -> Bool {
      entry.rate + 1e-9 >= baseline.rate && speed(entry) >= baseSpeed * 1.03
    }
    let top = report.entries.filter { entry in
      guard changesGenerationKnob(entry.config, from: baselineConfig),
        EngineQualityGate.accepts(candidate: entry.rate, baseline: baseline.rate, noise: noise, tolerance: tolerance) else { return false }
      return EngineQualityGate.beatsNoise(candidate: entry.rate, baseline: baseline.rate, noise: noise) || speedAtEqualOrBetterQuality(entry)
    }.sorted { ($0.rate - baseline.rate, speed($0)) > ($1.rate - baseline.rate, speed($1)) }
    var combined: EngineQualityConfig?
    var mergedCount = 0
    for entry in top where mergedCount < 3 {
      if let existing = combined {
        if let next = merged(existing, entry.config, baseline: baselineConfig) {
          combined = next
          mergedCount += 1
        }
      } else {
        combined = entry.config
        mergedCount = 1
      }
    }
    if let combined, mergedCount >= 1, !(budgetSeconds.map { elapsed() > $0 } ?? false) {
      func withinMemory(_ entry: Entry) -> Bool {
        baseline.peakMemoryBytes <= 0 || Double(entry.peakMemoryBytes) <= Double(baseline.peakMemoryBytes) * 1.10
      }
      func winsPreset(_ entry: Entry) -> Bool {
        guard EngineQualityGate.accepts(candidate: entry.rate, baseline: baseline.rate, noise: noise, tolerance: tolerance),
          withinMemory(entry) else { return false }
        return EngineQualityGate.beatsNoise(candidate: entry.rate, baseline: baseline.rate, noise: noise) || speedAtEqualOrBetterQuality(entry)
      }
      func presetRank(_ entry: Entry) -> (Int, Double, Double) {
        let accepted = EngineQualityGate.accepts(candidate: entry.rate, baseline: baseline.rate, noise: noise, tolerance: tolerance) && withinMemory(entry)
        let tier = !accepted ? 0 : (EngineQualityGate.beatsNoise(candidate: entry.rate, baseline: baseline.rate, noise: noise) ? 3 : (speedAtEqualOrBetterQuality(entry) ? 2 : 1))
        return (tier, entry.rate, speed(entry))
      }
      progress?("confirm: \(combined.label)")
      var chosen = await measure(combined, runs: repeats)
      if mergedCount > 1, let singleBest = top.first, !(budgetSeconds.map { elapsed() > $0 } ?? false) {
        let singleBeatNoise = EngineQualityGate.beatsNoise(candidate: singleBest.rate, baseline: baseline.rate, noise: noise)
        let mergedBeatNoise = EngineQualityGate.beatsNoise(candidate: chosen.rate, baseline: baseline.rate, noise: noise)
        if !winsPreset(chosen) || (singleBeatNoise && !mergedBeatNoise) {
          progress?("confirm: \(singleBest.config.label)")
          let confirmedSingle = await measure(singleBest.config, runs: repeats)
          if presetRank(confirmedSingle) > presetRank(chosen) {
            chosen = confirmedSingle
          }
        }
      }
      report.combined = chosen
    }
    return report
  }
}
