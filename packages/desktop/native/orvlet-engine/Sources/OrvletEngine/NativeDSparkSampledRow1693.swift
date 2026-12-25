// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

// Row 1693 (specs/orvlet-engine-deepinfer-rows-1691-1694.md): DSpark beyond greedy single-request
// decoding. Sampled verification that keeps the target distribution, scheduling across several
// requests' blocks with a step-rate profile updated from a running median of measured step times, and
// grammar-constrained draft verification. After DeepInfer's sampler and variable-length MTP scheduling
// (Apache-2.0); re-implemented from the standard speculative-sampling rule, no code copied.

/// The request's sampling controls, applied identically to the draft and the target distributions.
struct NativeDSparkSampling: Equatable, Sendable {
  var temperature: Float
  var topK: Int = 0
  var topP: Float = 1
  /// Seeded requests keep row 504's rule: candidates are checked against the token plain decoding
  /// would sample at that position (verified one target token at a time by the caller when bitwise
  /// identity with plain decoding is required).
  var seed: UInt64? = nil
  /// The counter generator's key for an unseeded request (fresh per request when served).
  var unseededKey: UInt64 = 0xD5_9A4C

  /// Probabilities after temperature, top-k and top-p (top-k first, then the nucleus), renormalised.
  func distribution(_ logits: [Float]) -> [Double] {
    guard temperature > 0, !logits.isEmpty else {
      var one = [Double](repeating: 0, count: logits.count)
      if let best = logits.indices.max(by: { logits[$0] < logits[$1] }) { one[best] = 1 }
      return one
    }
    let scaled = logits.map { Double($0) / Double(temperature) }
    let peak = scaled.max() ?? 0
    var weights = scaled.map { $0.isFinite ? exp($0 - peak) : 0 }
    if topK > 0, topK < weights.count {
      let order = weights.indices.sorted { weights[$0] > weights[$1] }
      for index in order[topK...] { weights[index] = 0 }
    }
    var total = weights.reduce(0, +)
    if topP > 0, topP < 1, total > 0 {
      let order = weights.indices.sorted { weights[$0] > weights[$1] }
      var cumulative = 0.0
      var keep = Set<Int>()
      for index in order {
        keep.insert(index)
        cumulative += weights[index] / total
        if cumulative >= Double(topP) { break }
      }
      for index in weights.indices where !keep.contains(index) { weights[index] = 0 }
      total = weights.reduce(0, +)
    }
    return total > 0 ? weights.map { $0 / total } : weights
  }
}

/// Counter-based uniforms for verification: a function of (seed, absolute position, draw) only.
struct NativeDSparkRandom: Sendable {
  let seed: UInt64
  func uniform(position: Int, draw: Int) -> Double {
    let bits = MLXCounterSampler.mix(MLXCounterSampler.mix(seed ^ 0xD5_9A4C) ^ MLXCounterSampler.mix(UInt64(truncatingIfNeeded: position) &* 0x100000001B3)
      ^ UInt64(truncatingIfNeeded: draw))
    return Double(bits >> 11) / Double(1 << 53)
  }

  /// A token drawn from `probabilities` with the uniform for (position, draw).
  func sample(_ probabilities: [Double], position: Int, draw: Int) -> Int {
    let u = uniform(position: position, draw: draw)
    var cumulative = 0.0
    for (index, p) in probabilities.enumerated() {
      cumulative += p
      if u < cumulative { return index }
    }
    return probabilities.lastIndex(where: { $0 > 0 }) ?? 0
  }
}

/// A structured-output matcher the verifier advances over accepted tokens and rolls back over the
/// rejected suffix.
protocol NativeDSparkGrammar: AnyObject {
  func allows(_ token: Int) -> Bool
  func advance(_ token: Int)
  func rollback(_ count: Int)
}

/// Verification of one request's drafted block.
enum NativeDSparkVerifier {
  struct Outcome: Equatable {
    /// Draft tokens accepted (a prefix of the draft).
    let accepted: Int
    /// The target's own next token: the correction at the first rejection, or the bonus token.
    let next: Int
    /// Emitted tokens, `draft.prefix(accepted) + [next]`.
    let emitted: [Int]
    /// The verified prefix ended because the grammar rejected a draft token.
    let grammarStopped: Bool
  }

  /// Sampled verification. `draft[i]` was drawn from `draftProbabilities[i]`; `targetLogits` holds
  /// the target's logits for the `draft.count + 1` positions `[anchor, d_1 ... d_l]`. Token i is
  /// accepted with probability min(1, p(d_i) / q(d_i)); the first rejected position is resampled from
  /// the normalised residual max(0, p - q); when every draft is accepted the bonus token is sampled
  /// from p. Emitted tokens follow the target distribution exactly. `position` is the absolute
  /// position of the first token this round emits. A grammar masks p (and the residual) and ends the
  /// verified prefix at the first draft token it does not allow.
  static func sampled(draft: [Int], draftProbabilities: [[Double]], targetLogits: [[Float]], sampling: NativeDSparkSampling,
    random: NativeDSparkRandom, position: Int, grammar: NativeDSparkGrammar? = nil) throws -> Outcome {
    guard draftProbabilities.count == draft.count, targetLogits.count == draft.count + 1 else {
      throw CoreFailure(code: "provider_failure", message: "The DSpark verification shapes do not match the draft.")
    }
    var accepted = 0
    var grammarStopped = false
    for index in draft.indices {
      var p = sampling.distribution(targetLogits[index])
      if let grammar { p = masked(p, grammar) }
      let token = draft[index]
      if let grammar, !grammar.allows(token) {
        grammarStopped = true
        return finish(draft: draft, accepted: accepted, next: random.sample(p, position: position + index, draw: 1),
          grammar: grammar, grammarStopped: grammarStopped)
      }
      let q = draftProbabilities[index][token]
      let ratio = q > 0 ? p[token] / q : 0
      if random.uniform(position: position + index, draw: 0) < min(1, ratio) {
        accepted += 1
        grammar?.advance(token)
        continue
      }
      let residual = normalised(zip(p, draftProbabilities[index]).map { max(0, $0 - $1) })
      let next = random.sample(residual ?? p, position: position + index, draw: 1)
      return finish(draft: draft, accepted: accepted, next: next, grammar: grammar, grammarStopped: false)
    }
    var p = sampling.distribution(targetLogits[draft.count])
    if let grammar { p = masked(p, grammar) }
    return finish(draft: draft, accepted: accepted, next: random.sample(p, position: position + draft.count, draw: 1),
      grammar: grammar, grammarStopped: grammarStopped)
  }

  /// Seeded verification (row 504's rule): a draft token is accepted only when it equals the token
  /// plain decoding samples at that position with the request's counter-based generator, so the
  /// emitted tokens are exactly plain decoding's for the same target logits.
  static func seeded(draft: [Int], targetLogits: [[Float]], sampling: NativeDSparkSampling, random: NativeDSparkRandom,
    position: Int, grammar: NativeDSparkGrammar? = nil) throws -> Outcome {
    guard targetLogits.count == draft.count + 1 else {
      throw CoreFailure(code: "provider_failure", message: "The DSpark verification shapes do not match the draft.")
    }
    var accepted = 0
    for index in 0...draft.count {
      var p = sampling.distribution(targetLogits[index])
      if let grammar { p = masked(p, grammar) }
      let plain = random.sample(p, position: position + index, draw: 1)
      if index < draft.count, draft[index] == plain {
        accepted += 1
        grammar?.advance(plain)
        continue
      }
      let stopped = index < draft.count && grammar.map { !$0.allows(draft[index]) } == true
      return finish(draft: draft, accepted: accepted, next: plain, grammar: grammar, grammarStopped: stopped)
    }
    fatalError("unreachable")
  }

  /// Greedy verification with an optional grammar: the longest prefix equal to the (masked) argmax.
  static func greedy(draft: [Int], targetLogits: [[Float]], grammar: NativeDSparkGrammar? = nil) throws -> Outcome {
    guard targetLogits.count == draft.count + 1 else {
      throw CoreFailure(code: "provider_failure", message: "The DSpark verification shapes do not match the draft.")
    }
    var accepted = 0
    for index in 0...draft.count {
      let row = targetLogits[index]
      let best = row.indices.filter { grammar?.allows($0) ?? true }.max { row[$0] < row[$1] } ?? 0
      if index < draft.count, draft[index] == best {
        accepted += 1
        grammar?.advance(best)
        continue
      }
      let stopped = index < draft.count && grammar.map { !$0.allows(draft[index]) } == true
      return finish(draft: draft, accepted: accepted, next: best, grammar: grammar, grammarStopped: stopped)
    }
    fatalError("unreachable")
  }

  private static func finish(draft: [Int], accepted: Int, next: Int, grammar: NativeDSparkGrammar?, grammarStopped: Bool) -> Outcome {
    grammar?.advance(next)
    return Outcome(accepted: accepted, next: next, emitted: Array(draft.prefix(accepted)) + [next], grammarStopped: grammarStopped)
  }

  /// The distribution restricted to tokens the grammar allows (renormalised).
  static func masked(_ p: [Double], _ grammar: NativeDSparkGrammar) -> [Double] {
    normalised(p.enumerated().map { grammar.allows($0.offset) ? $0.element : 0 }) ?? p
  }

  private static func normalised(_ values: [Double]) -> [Double]? {
    let total = values.reduce(0, +)
    return total > 0 ? values.map { $0 / total } : nil
  }
}

extension NativeDSparkHead {
  /// A sampled block: each position's draft distribution q_k is the Markov-biased logits under the
  /// request's sampling controls, and d_k is drawn from it with the counter generator (draw index 2,
  /// distinct from verification's draws).
  /// `grammar` (row 1693) masks each position's draft distribution, so a guided answer's proposals
  /// are drawn from the same restricted distribution the verifier compares against. The caller rolls
  /// the matcher back over the drafted tokens and advances it only over the accepted ones.
  func draftSampled(anchor: Int, block: NativeDSparkBlock, count: Int, sampling: NativeDSparkSampling,
    random: NativeDSparkRandom, position: Int, grammar: NativeDSparkGrammar? = nil
  ) throws -> (tokens: [Int], probabilities: [[Double]], confidence: [Float]) {
    let positions = Swift.min(count, block.logits.dim(0))
    guard positions > 0, block.logits.dim(1) == vocabulary, block.hidden.dim(0) == block.logits.dim(0),
      block.hidden.dim(1) + rank == confidenceWeights.dim(0)
    else { throw CoreFailure(code: "provider_failure", message: "The DSpark backbone output does not match its head.") }
    var tokens: [Int] = [], probabilities: [[Double]] = [], confidence: [Float] = []
    var previous = anchor
    for k in 0 ..< positions {
      let embedded = w1[previous].reshaped(1, rank)
      let biased = block.logits[k] + matmul(embedded, w2).reshaped(vocabulary).asType(.float32)
      let features = concatenated([block.hidden[k].asType(.float32).reshaped(1, -1), embedded.asType(.float32)], axis: 1)
      let logit = (features * confidenceWeights.asType(.float32).reshaped(1, -1)).sum() + MLXArray(confidenceBias)
      let value = sigmoid(logit / MLXArray(calibration.temperature(at: k)))
      eval(biased, value)
      let plain = sampling.distribution(biased.asArray(Float.self))
      let q = grammar.map { NativeDSparkVerifier.masked(plain, $0) } ?? plain
      let id = random.sample(q, position: position + k, draw: 2)
      grammar?.advance(id)
      tokens.append(id); probabilities.append(q); confidence.append(value.item(Float.self))
      previous = id
    }
    return (tokens, probabilities, confidence)
  }
}

/// The step-rate profile kept current from measured verification steps: a running median of the
/// last `window` step times per verification batch size, as DeepInfer's runtime estimator does.
final class NativeDSparkStepRateEstimator: @unchecked Sendable {
  private let lock = NSLock()
  private let window: Int
  private var samples: [Int: [Double]] = [:]
  private var seed: NativeDSparkThroughputProfile

  init(initial: NativeDSparkThroughputProfile, window: Int = 31) {
    seed = initial
    self.window = max(1, window)
  }

  /// Replaces the initial profile (for example with one measured after load); measurements stay.
  func reseed(_ profile: NativeDSparkThroughputProfile) { lock.withLock { seed = profile } }

  func record(batch: Int, seconds: Double) {
    guard batch > 0, seconds > 0, seconds.isFinite else { return }
    lock.withLock {
      var values = samples[batch, default: []]
      values.append(seconds)
      if values.count > window { values.removeFirst(values.count - window) }
      samples[batch] = values
    }
  }

  /// Measured batch sizes use their median step time; the initial profile fills the others.
  var profile: NativeDSparkThroughputProfile {
    lock.withLock {
      var points = Dictionary(uniqueKeysWithValues: seed.points.map { ($0.batch, $0.stepsPerSecond) })
      for (batch, values) in samples where !values.isEmpty {
        let sorted = values.sorted()
        let median = sorted.count % 2 == 1 ? sorted[sorted.count / 2] : (sorted[sorted.count / 2 - 1] + sorted[sorted.count / 2]) / 2
        points[batch] = 1 / median
      }
      return (try? NativeDSparkThroughputProfile(points: points.map { .init(batch: $0.key, stepsPerSecond: $0.value) })) ?? seed
    }
  }
}

/// One scheduling step across several continuous-batch rows: every row drafts, the scheduler admits
/// (request, position) pairs from all rows by predicted survival against the shared step-rate
/// profile, and each row is verified with its own length and rolled back on its own.
struct NativeDSparkBatchStatistics: Equatable, Sendable {
  private(set) var steps = 0
  /// Scheduled verify lengths per step, row by row.
  private(set) var scheduledLengths: [[Int]] = []
  private(set) var acceptedPerRow: [Int: Int] = [:]
  private(set) var draftedPerRow: [Int: Int] = [:]

  func realisedAcceptance(row: Int) -> Double {
    let drafted = draftedPerRow[row] ?? 0
    return drafted == 0 ? 0 : Double(acceptedPerRow[row] ?? 0) / Double(drafted)
  }

  mutating func record(lengths: [Int], accepted: [Int]) {
    steps += 1
    scheduledLengths.append(lengths)
    for (row, length) in lengths.enumerated() {
      draftedPerRow[row, default: 0] += length
      acceptedPerRow[row, default: 0] += accepted[row]
    }
  }
}

enum NativeDSparkBatchScheduler {
  /// Per-row verify lengths for one step, each capped at its row's drafted block.
  static func lengths(survivals: [[Float]], profile: NativeDSparkThroughputProfile) -> [Int] {
    NativeDSparkScheduler.lengths(survivals: survivals, profile: profile)
  }
}

/// One continuous-batch DSpark step (row 1693, specs/orvlet-engine-deepinfer-rows-1691-1694.md,
/// "Batch scheduling"): every row drafts its block, the shared step-rate profile admits (request,
/// position) pairs across all rows, each row is verified with its own length, and the per-row
/// `accepted` prefix is the exact rollback boundary its target keeps.
///
/// `targetLogits(row:draft:)` returns that row's target logits for `[anchor] + draft` (`draft.count
/// + 1` rows). The MLX row-batched verify forward plugs in here when a `parallel > 1` load serves
/// drafts; until then each row's caller runs its own forward and hands the rows back. Verification is
/// row-local (counter-based uniforms keyed by seed, absolute position and draw index), so a row's
/// outcome never depends on the other rows in the step.
enum NativeDSparkContinuousBatch {
  struct Lane {
    let draft: [Int]
    let draftProbabilities: [[Double]]
    let survival: [Float]
    let sampling: NativeDSparkSampling
    let random: NativeDSparkRandom
    let position: Int
    let grammar: (any NativeDSparkGrammar)?
  }

  struct Step: Equatable {
    let lengths: [Int]
    let outcomes: [NativeDSparkVerifier.Outcome]
    let statistics: NativeDSparkBatchStatistics
  }

  static func step(lanes: [Lane], profile: NativeDSparkThroughputProfile,
    targetLogits: (Int, [Int]) throws -> [[Float]]) throws -> Step {
    let lengths = NativeDSparkBatchScheduler.lengths(survivals: lanes.map(\.survival), profile: profile)
    var outcomes: [NativeDSparkVerifier.Outcome] = []
    outcomes.reserveCapacity(lanes.count)
    var accepted = [Int](repeating: 0, count: lanes.count)
    for (row, lane) in lanes.enumerated() {
      let draft = Array(lane.draft.prefix(lengths[row]))
      let probabilities = Array(lane.draftProbabilities.prefix(lengths[row]))
      let logits = try targetLogits(row, draft)
      guard logits.count == draft.count + 1 else {
        throw CoreFailure(code: "provider_failure", message: "The DSpark batch target returned the wrong logits for a row.")
      }
      let outcome = try NativeDSparkVerifier.sampled(draft: draft, draftProbabilities: probabilities,
        targetLogits: logits, sampling: lane.sampling, random: lane.random, position: lane.position,
        grammar: lane.grammar)
      outcomes.append(outcome)
      accepted[row] = outcome.accepted
    }
    var statistics = NativeDSparkBatchStatistics()
    statistics.record(lengths: lengths, accepted: accepted)
    return Step(lengths: lengths, outcomes: outcomes, statistics: statistics)
  }
}
