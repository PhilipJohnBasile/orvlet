// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Row 2436: DSpark's per-round verification width from measured acceptance.
///
/// The bundle's confidence head predicts each proposal position's survival, and the package's
/// throughput profile says what a verify step of each batch size costs. This policy corrects the
/// predicted conditionals by the acceptance this request has actually shown (decayed counts over a
/// prior) and picks the width that maximises expected accepted tokens per second. A width of zero
/// means a plain round: the policy only skips drafting when no drafted width is expected to beat
/// ordinary decoding on the measured step-rate profile. The confidence head and the block size stay
/// the starting point; only the number of verified proposals changes, never which tokens are
/// accepted, so output is exactly the fixed-width loop's output.
struct NativeDSparkAdaptiveDepth: Sendable, Equatable {
  /// The bundle's proposal count; a round never verifies more.
  let maximum: Int

  static let decay = 0.95
  static let priorWeight = 3.0
  /// Rounds that verify the bundle's confident prefix so the draft pass has a measured cost.
  static let warmupRounds = 2
  static let throughputAlpha = 0.25
  /// Per-position conditional acceptance used until this request's own rounds outweigh it.
  static let prior: [Double] = [0.70, 0.60, 0.50, 0.42, 0.36, 0.30, 0.25, 0.20]
  /// After this many consecutive plain rounds the policy probes one proposal again.
  static let probeInterval = 8

  private var attempts: [Double]
  private var successes: [Double]
  private var idleRounds = 0
  private var rounds = 0
  /// EWMA of the measured draft pass (backbone block plus head), in seconds.
  private var draftSeconds = 0.0
  private var draftObservations = 0
  /// Measured end-to-end round rate (tokens per second) at each scheduled width.
  private var throughput: [Int: Double] = [:]

  init(maximum: Int) {
    precondition(maximum >= 1)
    self.maximum = maximum
    attempts = Array(repeating: 0, count: maximum)
    successes = attempts
  }

  private static func guess(_ position: Int) -> Double {
    position < prior.count ? prior[position] : (prior.last ?? 0.2)
  }

  /// This request's conditional acceptance at `position`, shrunk toward the prior.
  func acceptance(_ position: Int) -> Double {
    (successes[position] + Self.priorWeight * Self.guess(position)) / (attempts[position] + Self.priorWeight)
  }

  /// How far measured acceptance is from the prior; 1 leaves the confidence head unchanged.
  func correction(_ position: Int) -> Double {
    Swift.min(2, Swift.max(0.25, acceptance(position) / Self.guess(position)))
  }

  /// Predicted conditional survival from the confidence head's cumulative values.
  static func conditionals(_ survival: [Float]) -> [Double] {
    var previous = 1.0
    return survival.map { value in
      let cumulative = Swift.min(1, Swift.max(0, Double(value)))
      let conditional = previous > 0 ? cumulative / previous : 0
      previous = cumulative
      return Swift.min(1, Swift.max(0, conditional))
    }
  }

  /// Expected accepted draft tokens at `depth`, after the measured correction.
  func expectedTokens(depth: Int, predicted: [Float]) -> Double {
    let conditionals = Self.conditionals(predicted)
    var product = 1.0, total = 1.0
    for position in 0 ..< Swift.min(depth, conditionals.count) {
      product *= Swift.min(1, Swift.max(0, conditionals[position] * correction(position)))
      total += product
    }
    return total
  }

  /// Expected tokens per second at `depth`; a plain round is one token at batch 1 and pays no
  /// draft pass. A drafted width adds the measured draft pass to the verify step's time.
  func rate(depth: Int, predicted: [Float], profile: NativeDSparkThroughputProfile) -> Double {
    let tokens = expectedTokens(depth: depth, predicted: predicted)
    guard depth > 0 else { return tokens * profile.stepsPerSecond(batch: 1) }
    let verifySeconds = 1 / Swift.max(profile.stepsPerSecond(batch: depth + 1), 1e-9)
    return tokens / Swift.max(verifySeconds + draftSeconds, 1e-9)
  }

  /// The verification width for the next round, at most `limit` and the bundle's block.
  /// When `breakEvenPolicy` and `contextDepth` are supplied and the context/MoE `u(M)` crossover
  /// predicts no drafted width beats serial decode, falls back cleanly to `0` (serial).
  mutating func nextDepth(
    limit: Int,
    predicted: [Float],
    profile: NativeDSparkThroughputProfile,
    contextDepth: Int? = nil,
    breakEvenPolicy: NativeSpeculativeBreakEvenPolicy? = nil
  ) -> Int {
    rounds += 1
    let cap = Swift.min(limit, maximum, predicted.count)
    guard cap > 0 else { return 0 }
    if let contextDepth, let breakEvenPolicy {
      let expectedFirstAcc = acceptance(0)
      let policyCap = breakEvenPolicy.recommendedDraftCount(
        atContextDepth: contextDepth,
        expectedAcceptance: expectedFirstAcc,
        maxDraftCount: cap)
      if policyCap == 0 {
        idleRounds += 1
        return 0
      }
    }
    // Two rounds keep the bundle's confident prefix so the draft pass has a measured cost before
    // the policy can decide that drafting does not pay.
    if rounds <= Self.warmupRounds { return cap }
    // A measured round rate is the ground truth: it includes the target verify, the backbone
    // propose/commit and the head loop, which the step-rate profile alone cannot price.
    var best = 0
    var bestRate = throughput[0] ?? rate(depth: 0, predicted: predicted, profile: profile)
    for depth in 1 ... cap {
      let value = throughput[depth] ?? rate(depth: depth, predicted: predicted, profile: profile)
      if value > bestRate {
        best = depth
        bestRate = value
      }
    }
    if best == 0 {
      idleRounds += 1
      if idleRounds >= Self.probeInterval {
        idleRounds = 0
        return 1
      }
    } else {
      idleRounds = 0
    }
    return best
  }

  /// Folds one verified round into the measured conditionals and the draft-pass estimate.
  mutating func record(scheduled: Int, accepted: Int, draftSeconds: Double = 0, roundSeconds: Double = 0) {
    for position in attempts.indices {
      attempts[position] *= Self.decay
      successes[position] *= Self.decay
    }
    for position in 0 ..< Swift.min(scheduled, attempts.count) {
      attempts[position] += 1
      if accepted > position { successes[position] += 1 }
    }
    if roundSeconds.isFinite, roundSeconds > 0 {
      let sample = Double(accepted + 1) / roundSeconds
      throughput[scheduled] = throughput[scheduled].map {
        (1 - Self.throughputAlpha) * $0 + Self.throughputAlpha * sample
      } ?? sample
    }
    guard draftSeconds.isFinite, draftSeconds > 0 else { return }
    self.draftSeconds = draftObservations == 0 ? draftSeconds : 0.8 * self.draftSeconds + 0.2 * draftSeconds
    draftObservations += 1
  }
}

// MARK: - Context-Depth & MoE u(M) Speculative Break-Even Policy Curve

/// Analytical + calibrated speculative break-even model incorporating both context-depth KV
/// bandwidth growth and MoE unique-expert fanout `u(M) = E * (1 - (1 - K/E)^M)`
/// (`specs/orvlet-engine-dspark-speculation-row1583.md`). Automatically falls back to serial decode
/// (`draftCount == 0`) once drafting crosses below serial break-even.
struct NativeSpeculativeBreakEvenPolicy: Codable, Equatable, Sendable {
  /// Total routed experts per MoE layer (`1` for dense models).
  let totalExperts: Int
  /// Active routed experts per token (`1` for dense models).
  let activeExpertsPerToken: Int
  /// Active dense + non-routed weight bytes read per step (constant across small verify widths).
  let sharedWeightBytes: Double
  /// Bytes read per active routed expert across all MoE layers (so `M=1` reads `activeExpertsPerToken * bytesPerActiveExpert`).
  let bytesPerActiveExpert: Double
  /// KV cache bytes read across all attention layers per context token by the target model.
  let kvBytesPerContextToken: Double
  /// Extra fractional target KV/attention verify cost per additional drafted token in the verify block.
  let verifyKvOverheadPerDraftToken: Double
  /// Drafter KV cache bytes scanned per context token per draft token (defaults to 35% of target KV).
  let draftKvBytesPerContextToken: Double
  /// Effective memory bandwidth (GB/s) for the chip.
  let effectiveBandwidthGBPerSec: Double
  /// Fixed dispatch/kernel launch floor per target forward (ms).
  let targetDispatchFloorMs: Double
  /// Fixed draft pass overhead per speculative round (ms).
  let draftOverheadMs: Double
  /// Minimum speedup margin over serial decode required to keep drafting active (e.g. 1.03 = +3%).
  let minSpeedupMargin: Double

  init(
    totalExperts: Int = 1,
    activeExpertsPerToken: Int = 1,
    sharedWeightBytes: Double,
    bytesPerActiveExpert: Double = 0,
    kvBytesPerContextToken: Double,
    verifyKvOverheadPerDraftToken: Double = 0.45,
    draftKvBytesPerContextToken: Double? = nil,
    effectiveBandwidthGBPerSec: Double = 450.0,
    targetDispatchFloorMs: Double = 2.0,
    draftOverheadMs: Double = 4.0,
    minSpeedupMargin: Double = 1.02
  ) {
    self.totalExperts = max(1, totalExperts)
    self.activeExpertsPerToken = max(1, min(activeExpertsPerToken, max(1, totalExperts)))
    self.sharedWeightBytes = max(0, sharedWeightBytes)
    self.bytesPerActiveExpert = max(0, bytesPerActiveExpert)
    let clampedKV = max(0, kvBytesPerContextToken)
    self.kvBytesPerContextToken = clampedKV
    self.verifyKvOverheadPerDraftToken = max(0, verifyKvOverheadPerDraftToken)
    self.draftKvBytesPerContextToken = max(0, draftKvBytesPerContextToken ?? (clampedKV * 0.35))
    self.effectiveBandwidthGBPerSec = max(1.0, effectiveBandwidthGBPerSec)
    self.targetDispatchFloorMs = max(0, targetDispatchFloorMs)
    self.draftOverheadMs = max(0, draftOverheadMs)
    self.minSpeedupMargin = max(1.0, minSpeedupMargin)
  }

  /// Expected number of distinct routed experts touched by a verify block of `M` tokens under
  /// uniform top-K routing: `u(M) = E * (1 - (1 - K/E)^M)`. Returns `1.0` for dense models.
  static func expectedUniqueExperts(totalExperts E: Int, activeExperts K: Int, blockWidth M: Int) -> Double {
    guard E > 1, K >= 1, M >= 1 else { return 1.0 }
    let pNotPicked = max(0.0, 1.0 - Double(min(K, E)) / Double(E))
    return Double(E) * (1.0 - pow(pNotPicked, Double(M)))
  }

  struct Evaluation: Equatable, Sendable {
    let contextDepth: Int
    let draftCount: Int
    let blockWidth: Int
    let expectedUniqueExperts: Double
    let expectedEmittedTokens: Double
    let serialStepMs: Double
    let draftedRoundMs: Double
    let serialTokPerSec: Double
    let draftedTokPerSec: Double
    let speedup: Double
    let beatsSerial: Bool
  }

  /// Expected emitted tokens `1 + sum_{j=1..d} alpha^j` for geometric per-token acceptance `alpha`.
  static func expectedEmittedTokens(draftCount: Int, acceptance: Double) -> Double {
    guard draftCount > 0 else { return 1.0 }
    let a = min(1.0, max(0.0, acceptance))
    var total = 1.0
    var surv = 1.0
    for _ in 0 ..< draftCount {
      surv *= a
      total += surv
    }
    return total
  }

  /// Evaluates serial vs drafted throughput at `contextDepth` and `draftCount`.
  func evaluate(contextDepth: Int, draftCount: Int, expectedAcceptance: Double) -> Evaluation {
    let ctx = max(0, contextDepth)
    let d = max(0, draftCount)
    let M = d + 1
    let bwBytesPerMs = effectiveBandwidthGBPerSec * 1_000_000.0

    let u1 = Self.expectedUniqueExperts(totalExperts: totalExperts, activeExperts: activeExpertsPerToken, blockWidth: 1)
    let uM = Self.expectedUniqueExperts(totalExperts: totalExperts, activeExperts: activeExpertsPerToken, blockWidth: M)

    let serialBytes = sharedWeightBytes + u1 * bytesPerActiveExpert + Double(ctx) * kvBytesPerContextToken
    let serialMs = targetDispatchFloorMs + serialBytes / bwBytesPerMs

    // Verifying M tokens touches u(M) unique experts AND scales target verify attention + drafter KV scan with context depth.
    let kvVerifyMultiplier = 1.0 + verifyKvOverheadPerDraftToken * Double(max(0, M - 1))
    let verifyBytes = sharedWeightBytes + uM * bytesPerActiveExpert + Double(ctx + d) * kvBytesPerContextToken * kvVerifyMultiplier
    let verifyMs = targetDispatchFloorMs + verifyBytes / bwBytesPerMs
    let draftKvMs = (Double(d) * Double(ctx) * draftKvBytesPerContextToken) / bwBytesPerMs
    let roundMs = d == 0 ? serialMs : (verifyMs + draftOverheadMs + draftKvMs)

    let emitted = Self.expectedEmittedTokens(draftCount: d, acceptance: expectedAcceptance)
    let serialTps = 1000.0 / max(serialMs, 1e-6)
    let draftedTps = (emitted * 1000.0) / max(roundMs, 1e-6)
    let speedup = draftedTps / max(serialTps, 1e-6)
    return Evaluation(
      contextDepth: ctx,
      draftCount: d,
      blockWidth: M,
      expectedUniqueExperts: uM,
      expectedEmittedTokens: emitted,
      serialStepMs: serialMs,
      draftedRoundMs: roundMs,
      serialTokPerSec: serialTps,
      draftedTokPerSec: draftedTps,
      speedup: speedup,
      beatsSerial: d > 0 && speedup >= minSpeedupMargin)
  }

  /// Returns the optimal draft count in `1...maxDraftCount` that beats serial decode by at least
  /// `minSpeedupMargin`, or `0` (automatic serial fallback) when drafting is past break-even.
  func recommendedDraftCount(atContextDepth contextDepth: Int, expectedAcceptance: Double, maxDraftCount: Int) -> Int {
    guard maxDraftCount > 0 else { return 0 }
    var bestDraft = 0
    var bestTps = evaluate(contextDepth: contextDepth, draftCount: 0, expectedAcceptance: expectedAcceptance).serialTokPerSec * minSpeedupMargin
    for d in 1 ... maxDraftCount {
      let ev = evaluate(contextDepth: contextDepth, draftCount: d, expectedAcceptance: expectedAcceptance)
      if ev.beatsSerial && ev.draftedTokPerSec > bestTps {
        bestTps = ev.draftedTokPerSec
        bestDraft = d
      }
    }
    return bestDraft
  }

  /// Finds the smallest context depth in `0...maxSearchDepth` (stepping by `step`) where drafting
  /// `draftCount` tokens stops beating serial decode, or `nil` if it stays faster across the range.
  func breakEvenContextDepth(
    draftCount: Int,
    expectedAcceptance: Double,
    maxSearchDepth: Int = 131_072,
    step: Int = 512
  ) -> Int? {
    let strideStep = max(1, step)
    var depth = 0
    while depth <= maxSearchDepth {
      if !evaluate(contextDepth: depth, draftCount: draftCount, expectedAcceptance: expectedAcceptance).beatsSerial {
        return depth
      }
      depth += strideStep
    }
    return nil
  }
}

// MARK: - Target-Drafter Binding & Quantized Co-Calibration Gate

/// Verifies target-to-drafter revision/tokenizer binding (never accepting shape-only matches with
/// mismatched tokenizers or target revisions) and checks quantized-target acceptance retention and
/// confidence calibration before promoting a quantized target + drafter pair.
enum NativeDrafterCoCalibrationCheck {
  struct Binding: Codable, Equatable, Sendable {
    let targetRevision: String
    let targetTokenizerSHA256: String
    let drafterTargetRevision: String
    let drafterTokenizerSHA256: String
  }

  struct Metrics: Codable, Equatable, Sendable {
    let referenceAcceptanceRate: Double
    let quantizedAcceptanceRate: Double
    let meanPredictedSurvival: Double
    let meanRealizedAcceptance: Double
  }

  struct Report: Codable, Equatable, Sendable {
    let passed: Bool
    let bindingMatched: Bool
    let acceptanceRetentionRatio: Double
    let calibrationDelta: Double
    let failureReasons: [String]
  }

  static func evaluate(
    binding: Binding,
    metrics: Metrics,
    minAcceptanceRetention: Double = 0.90,
    maxCalibrationDelta: Double = 0.15
  ) -> Report {
    var failures: [String] = []
    let revMatch = !binding.targetRevision.isEmpty
      && binding.targetRevision == binding.drafterTargetRevision
    let tokMatch = !binding.targetTokenizerSHA256.isEmpty
      && binding.targetTokenizerSHA256.lowercased() == binding.drafterTokenizerSHA256.lowercased()
    if !revMatch {
      failures.append("target revision '\(binding.targetRevision)' disagrees with drafter binding '\(binding.drafterTargetRevision)'")
    }
    if !tokMatch {
      failures.append("target tokenizer SHA-256 disagrees with drafter tokenizer binding")
    }
    let retention = metrics.referenceAcceptanceRate > 0
      ? metrics.quantizedAcceptanceRate / metrics.referenceAcceptanceRate
      : (metrics.quantizedAcceptanceRate >= 0 ? 1.0 : 0.0)
    if retention < minAcceptanceRetention {
      failures.append(String(format: "quantized acceptance retention %.3f below threshold %.3f", retention, minAcceptanceRetention))
    }
    let calDelta = abs(metrics.meanPredictedSurvival - metrics.meanRealizedAcceptance)
    if calDelta > maxCalibrationDelta {
      failures.append(String(format: "drafter calibration error %.3f exceeds limit %.3f", calDelta, maxCalibrationDelta))
    }
    return Report(
      passed: failures.isEmpty,
      bindingMatched: revMatch && tokMatch,
      acceptanceRetentionRatio: retention,
      calibrationDelta: calDelta,
      failureReasons: failures)
  }
}
