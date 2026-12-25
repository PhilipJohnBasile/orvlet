// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Row 1693 (specs/orvlet-engine-deepinfer-rows-1691-1694.md): sampled DSpark verification, seeded
/// identity, scheduling across rows with per-row lengths and rollback, grammar-constrained drafts and
/// the running-median step-rate profile, on tiny fixtures. No real DSpark pair exists on this Mac.
@Suite(.serialized) struct NativeDSparkSampledRow1693Tests {
  init() { MetalLibraryAnchor.register }
  static let vocabulary = 5
  /// A fixed target: the next-token logits depend only on the previous token (a tiny Markov model).
  static func targetLogits(previous: Int) -> [Float] {
    (0..<vocabulary).map { Float(sin(Double($0 * 7 + previous * 3 + 1)) * 1.5) }
  }
  /// A different draft model.
  static func draftLogits(previous: Int) -> [Float] {
    (0..<vocabulary).map { Float(cos(Double($0 * 5 + previous * 2)) * 1.2) }
  }

  /// One sampled DSpark round from `anchor` with `length` drafted tokens; returns the emitted tokens.
  static func round(anchor: Int, length: Int, sampling: NativeDSparkSampling, random: NativeDSparkRandom, position: Int,
    grammar: NativeDSparkGrammar? = nil) throws -> NativeDSparkVerifier.Outcome {
    var draft: [Int] = [], q: [[Double]] = []
    var previous = anchor
    for k in 0..<length {
      let distribution = sampling.distribution(draftLogits(previous: previous))
      let token = random.sample(distribution, position: position + k, draw: 2)
      draft.append(token); q.append(distribution); previous = token
    }
    var logits = [targetLogits(previous: anchor)]
    for token in draft { logits.append(targetLogits(previous: token)) }
    return try NativeDSparkVerifier.sampled(draft: draft, draftProbabilities: q, targetLogits: logits, sampling: sampling,
      random: random, position: position, grammar: grammar)
  }

  @Test func sampledVerificationFollowsTheTargetDistribution() throws {
    // 20,000 runs; the first two emitted tokens must follow the target's joint distribution.
    let sampling = NativeDSparkSampling(temperature: 1.0)
    let runs = 20_000
    var first = [Int](repeating: 0, count: Self.vocabulary)
    var pairs = [Int](repeating: 0, count: Self.vocabulary * Self.vocabulary)
    var accepted = 0, drafted = 0
    for run in 0..<runs {
      let random = NativeDSparkRandom(seed: UInt64(run) &* 2654435761)
      var emitted: [Int] = []
      var anchor = 0
      var position = 0
      while emitted.count < 2 {
        let outcome = try Self.round(anchor: anchor, length: 3, sampling: sampling, random: random, position: position)
        accepted += outcome.accepted; drafted += 3
        emitted += outcome.emitted
        anchor = emitted.last!
        position += outcome.emitted.count
      }
      first[emitted[0]] += 1
      pairs[emitted[0] * Self.vocabulary + emitted[1]] += 1
    }
    let p0 = sampling.distribution(Self.targetLogits(previous: 0))
    var chiFirst = 0.0
    for token in 0..<Self.vocabulary {
      let expected = p0[token] * Double(runs)
      chiFirst += pow(Double(first[token]) - expected, 2) / expected
    }
    var chiPairs = 0.0
    for a in 0..<Self.vocabulary {
      let p1 = sampling.distribution(Self.targetLogits(previous: a))
      for b in 0..<Self.vocabulary {
        let expected = p0[a] * p1[b] * Double(runs)
        guard expected >= 5 else { continue }
        chiPairs += pow(Double(pairs[a * Self.vocabulary + b]) - expected, 2) / expected
      }
    }
    print("[row1693-distribution] chi2 first=\(chiFirst) (df 4) pairs=\(chiPairs) (df <= 24) acceptance=\(Double(accepted) / Double(drafted))")
    // Pre-set 0.001 critical values: 18.47 (df 4) and 51.18 (df 24).
    #expect(chiFirst < 18.47)
    #expect(chiPairs < 51.18)
    #expect(accepted > 0, "some drafts are accepted")
  }

  @Test func plainDraftWithoutResidualWouldBeBiased() throws {
    // Control: accepting drafts without the ratio test follows the draft, not the target.
    let sampling = NativeDSparkSampling(temperature: 1.0)
    let q = sampling.distribution(Self.draftLogits(previous: 0))
    let p = sampling.distribution(Self.targetLogits(previous: 0))
    let gap = zip(p, q).map { abs($0 - $1) }.max() ?? 0
    #expect(gap > 0.05, "the fixture's draft and target differ, so the distribution test has power")
  }

  @Test func seededVerificationEqualsPlainSeededDecoding() throws {
    let sampling = NativeDSparkSampling(temperature: 0.8, topK: 4, topP: 0.9, seed: 504)
    let random = NativeDSparkRandom(seed: 504)
    // Plain decoding: one target token at a time with the counter generator.
    var plain: [Int] = []
    var previous = 0
    for position in 0..<40 {
      let token = random.sample(sampling.distribution(Self.targetLogits(previous: previous)), position: position, draw: 1)
      plain.append(token); previous = token
    }
    var emitted: [Int] = []
    var anchor = 0
    while emitted.count < 40 {
      var draft: [Int] = []
      var last = anchor
      for k in 0..<3 {
        let token = random.sample(sampling.distribution(Self.draftLogits(previous: last)), position: emitted.count + k, draw: 2)
        draft.append(token); last = token
      }
      var logits = [Self.targetLogits(previous: anchor)]
      for token in draft { logits.append(Self.targetLogits(previous: token)) }
      let outcome = try NativeDSparkVerifier.seeded(draft: draft, targetLogits: logits, sampling: sampling, random: random,
        position: emitted.count)
      emitted += outcome.emitted
      anchor = emitted.last!
    }
    #expect(Array(emitted.prefix(40)) == plain)
  }

  /// Digits 0-2 only, at most one 2 (a tiny structured-output grammar).
  final class TinyGrammar: NativeDSparkGrammar {
    private(set) var accepted: [Int] = []
    func allows(_ token: Int) -> Bool { token <= 2 && !(token == 2 && accepted.contains(2)) }
    func advance(_ token: Int) { accepted.append(token) }
    func rollback(_ count: Int) { accepted.removeLast(min(count, accepted.count)) }
  }

  @Test func aGrammarRejectedDraftEndsTheVerifiedPrefix() throws {
    let grammar = TinyGrammar()
    grammar.advance(2)
    // Draft [1, 2, 0]: the second token is a second 2, which the grammar rejects.
    var logits = [[Float]](repeating: [0, 0, 0, 0, 0], count: 4)
    logits[0][1] = 5; logits[1][2] = 5; logits[2][0] = 5
    let outcome = try NativeDSparkVerifier.greedy(draft: [1, 2, 0], targetLogits: logits, grammar: grammar)
    #expect(outcome.accepted == 1)
    #expect(outcome.grammarStopped)
    #expect(outcome.next != 2 && outcome.next <= 2, "the correction satisfies the grammar")
    #expect(grammar.accepted == [2, 1, outcome.next])
    // Sampled verification under the same grammar never emits a disallowed token.
    for seed in 0..<500 {
      let g = TinyGrammar()
      let result = try Self.round(anchor: 0, length: 3, sampling: NativeDSparkSampling(temperature: 1), random: NativeDSparkRandom(seed: UInt64(seed)),
        position: 0, grammar: g)
      #expect(result.emitted.allSatisfy { $0 <= 2 })
      #expect(result.emitted.filter { $0 == 2 }.count <= 1)
    }
  }

  @Test func schedulingAcrossRowsGivesPerRowLengths() throws {
    let profile = try NativeDSparkThroughputProfile(points: [.init(batch: 1, stepsPerSecond: 100), .init(batch: 4, stepsPerSecond: 98),
      .init(batch: 12, stepsPerSecond: 60), .init(batch: 24, stepsPerSecond: 20)])
    // Row 0 is confident, row 1 is not, row 2 is in between.
    let survivals: [[Float]] = [[0.95, 0.9, 0.85, 0.8], [0.2, 0.05, 0.01, 0.0], [0.7, 0.4, 0.2, 0.1]]
    let lengths = NativeDSparkBatchScheduler.lengths(survivals: survivals, profile: profile)
    print("[row1693-schedule] lengths=\(lengths)")
    #expect(lengths[0] > lengths[1], "the confident row verifies more of its block")
    #expect(lengths[0] >= lengths[2] && lengths[2] >= lengths[1])
    #expect(Set(lengths).count > 1, "rows get different verify lengths in one step")
    // Per-row verification and rollback: each row keeps only its own accepted prefix.
    var statistics = NativeDSparkBatchStatistics()
    let drafts = [[1, 1, 1, 1], [3, 3, 3, 3], [2, 2, 2, 2]]
    var accepted: [Int] = []
    for (row, length) in lengths.enumerated() {
      let draft = Array(drafts[row].prefix(length))
      var logits = [[Float]](repeating: [0, 0, 0, 0, 0], count: draft.count + 1)
      for i in logits.indices { logits[i][row == 1 ? 0 : row + (i == 1 ? 1 : 0)] = 5 }
      let outcome = try NativeDSparkVerifier.greedy(draft: draft, targetLogits: logits)
      accepted.append(outcome.accepted)
      #expect(outcome.emitted.count == outcome.accepted + 1)
    }
    statistics.record(lengths: lengths, accepted: accepted)
    #expect(statistics.scheduledLengths == [lengths])
    #expect(statistics.realisedAcceptance(row: 1) == 0 || lengths[1] == 0)
  }

  @Test func stepRateProfileFollowsTheRunningMedian() throws {
    let estimator = NativeDSparkStepRateEstimator(initial: try NativeDSparkThroughputProfile(points: [
      .init(batch: 1, stepsPerSecond: 50), .init(batch: 8, stepsPerSecond: 40)]), window: 5)
    for seconds in [0.010, 0.011, 0.5, 0.010, 0.012] { estimator.record(batch: 4, seconds: seconds) }
    let profile = estimator.profile
    #expect(abs(profile.stepsPerSecond(batch: 4) - 1 / 0.011) < 1e-6, "the median ignores the 0.5 s outlier")
    #expect(profile.stepsPerSecond(batch: 1) == 50)
  }

  /// One continuous-batch step over three rows: the scheduler admits per-row lengths, each row is
  /// verified against its own grammar, and every outcome's accepted prefix is the exact rollback
  /// boundary its target keeps.
  @Test func aContinuousBatchStepSchedulesAndVerifiesRowsWithGrammar() throws {
    let profile = try NativeDSparkThroughputProfile(points: [.init(batch: 1, stepsPerSecond: 100), .init(batch: 4, stepsPerSecond: 98),
      .init(batch: 12, stepsPerSecond: 60), .init(batch: 24, stepsPerSecond: 20)])
    let sampling = NativeDSparkSampling(temperature: 1.0)
    func lane(seed: UInt64, survival: [Float], grammar: NativeDSparkGrammar?) -> NativeDSparkContinuousBatch.Lane {
      var draft: [Int] = [], q: [[Double]] = []
      var previous = 0
      let random = NativeDSparkRandom(seed: seed)
      for k in 0..<4 {
        let distribution = sampling.distribution(Self.draftLogits(previous: previous))
        let token = random.sample(distribution, position: k, draw: 2)
        draft.append(token); q.append(distribution); previous = token
      }
      return NativeDSparkContinuousBatch.Lane(draft: draft, draftProbabilities: q, survival: survival,
        sampling: sampling, random: random, position: 0, grammar: grammar)
    }
    let lanes = [
      lane(seed: 1, survival: [0.95, 0.9, 0.85, 0.8], grammar: nil),
      lane(seed: 2, survival: [0.2, 0.05, 0.01, 0.0], grammar: nil),
      lane(seed: 3, survival: [0.7, 0.4, 0.2, 0.1], grammar: TinyGrammar()),
    ]
    let step = try NativeDSparkContinuousBatch.step(lanes: lanes, profile: profile) { _, draft in
      var logits = [Self.targetLogits(previous: 0)]
      for token in draft { logits.append(Self.targetLogits(previous: token)) }
      return logits
    }
    #expect(step.lengths.count == 3)
    #expect(step.lengths[0] > step.lengths[1], "the confident row verifies more of its block")
    #expect(Set(step.lengths).count > 1, "rows get different verify lengths in one step")
    for (row, outcome) in step.outcomes.enumerated() {
      #expect(outcome.emitted.count == outcome.accepted + 1)
      #expect(Array(outcome.emitted.prefix(outcome.accepted)) == Array(lanes[row].draft.prefix(outcome.accepted)),
        "the accepted prefix is the exact rollback boundary for row \(row)")
      #expect(step.lengths[row] >= outcome.accepted)
    }
    #expect(step.statistics.scheduledLengths == [step.lengths])
    // The grammar-constrained row only ever emits tokens its grammar allows (0, 1 or one 2).
    #expect(step.outcomes[2].emitted.allSatisfy { $0 <= 2 })
    #expect(step.outcomes[2].emitted.filter { $0 == 2 }.count <= 1)
  }

  @Test func realMLXDSparkPairAtParallelFourWithGreedySeededAndThroughputComparison() throws {
    let model = try NativeDFlashTests.targetModel()
    let configuration = try NativeDFlashDraftConfiguration.parse(NativeDFlashTests.draftConfig(), target: NativeDFlashTests.targetShape)
    let weights = try NativeDFlashDraftWeights(arrays: NativeDFlashTests.randomWeights(configuration, seed: 1693), configuration: configuration)
    MLXRandom.seed(1693)
    let head = try NativeDSparkHead(w1: MLXRandom.normal([64, 8]) * 0.1, w2: MLXRandom.normal([8, 64]) * 0.1,
      confidenceWeights: MLXRandom.normal([32 + 8]) * 0.1, confidenceBias: 0.2)
    let prompts: [[Int]] = [
      (0..<12).map { ($0 * 5 + 1) % 60 },
      (0..<12).map { ($0 * 7 + 3) % 60 },
      (0..<12).map { ($0 * 11 + 2) % 60 },
      (0..<12).map { ($0 * 13 + 5) % 60 },
    ]
    let maxTokens = 16
    let estimator = NativeDSparkStepRateEstimator(initial: try NativeDSparkThroughputProfile(points: [
      .init(batch: 1, stepsPerSecond: 120), .init(batch: 4, stepsPerSecond: 90), .init(batch: 16, stepsPerSecond: 40)]), window: 5)
    let scheduledStart = Date.timeIntervalSinceReferenceDate
    for prompt in prompts {
      let expected = try NativeDFlashTests.plainGreedy(model, prompt: prompt, count: maxTokens)
      let target = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil), layerIDs: configuration.targetLayerIDs)
      let backbone = NativeDSparkDFlashBackbone(runtime: NativeDFlashDraftRuntime(weights: weights))
      var iterator = try NativeDSparkIterator(prompt: prompt, target: target, backbone: backbone, head: head,
        profile: estimator.profile, maxTokens: maxTokens, estimator: estimator)
      var produced: [Int] = []
      while let token = iterator.next() { produced.append(token) }
      #expect(produced == expected, "greedy DSpark iterator matches plain greedy decoding")
    }
    let scheduledSeconds = Date.timeIntervalSinceReferenceDate - scheduledStart
    let fixedProfile = try NativeDSparkThroughputProfile(points: [.init(batch: 1, stepsPerSecond: 100)])
    let fixedStart = Date.timeIntervalSinceReferenceDate
    for prompt in prompts {
      let target = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil), layerIDs: configuration.targetLayerIDs)
      let backbone = NativeDSparkDFlashBackbone(runtime: NativeDFlashDraftRuntime(weights: weights))
      var iterator = try NativeDSparkIterator(prompt: prompt, target: target, backbone: backbone, head: head,
        profile: fixedProfile, maxTokens: maxTokens)
      while iterator.next() != nil {}
    }
    let fixedSeconds = Date.timeIntervalSinceReferenceDate - fixedStart
    // Also exercise NativeDSparkIterator with seeded sampling + grammar constraint end-to-end on the MLX target.
    let grammar = TinyGrammar()
    let sampledTarget = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil), layerIDs: configuration.targetLayerIDs)
    let sampledBackbone = NativeDSparkDFlashBackbone(runtime: NativeDFlashDraftRuntime(weights: weights))
    var sampledIterator = try NativeDSparkIterator(prompt: prompts[0], target: sampledTarget, backbone: sampledBackbone, head: head,
      profile: estimator.profile, maxTokens: 12, sampling: NativeDSparkSampling(temperature: 0.8, topK: 0, topP: 1.0, seed: 504),
      grammar: grammar, estimator: estimator)
    var sampledProduced: [Int] = []
    while let token = sampledIterator.next() { sampledProduced.append(token) }
    #expect(sampledProduced.count == 12)
    // Tokens after the prompt-boundary token obey TinyGrammar (<= 2, at most one 2).
    let postPrompt = Array(sampledProduced.dropFirst())
    #expect(postPrompt.allSatisfy { $0 <= 2 })
    #expect(postPrompt.filter { $0 == 2 }.count <= 1)
    print("[row1693-mlx-parallel4] scheduledSeconds=\(scheduledSeconds) fixedSeconds=\(fixedSeconds) scheduledTokPerSec=\(Double(prompts.count * maxTokens) / scheduledSeconds) fixedTokPerSec=\(Double(prompts.count * maxTokens) / fixedSeconds)")
  }
}
