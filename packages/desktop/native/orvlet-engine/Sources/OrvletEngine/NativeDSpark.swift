// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

// DSpark confidence-scheduled speculative decoding (specs/orvlet-engine-dspark-speculation-row1583.md),
// after arXiv 2607.05147. A parallel backbone drafts a block in one pass, a Markov head makes the block
// semi-autoregressive, a confidence head estimates prefix survival and a scheduler picks how many draft
// tokens to verify. Verification is the target's own greedy argmax, so output equals plain greedy decoding.

/// A backbone's output for one block: hidden rows and base logits for proposal positions 1...g.
struct NativeDSparkBlock {
  /// [g, hidden]
  let hidden: MLXArray
  /// [g, vocabulary], the parallel stage's U_k.
  let logits: MLXArray
}

protocol NativeDSparkBackbone: AnyObject {
  /// Proposal positions per block (g); the block holds the anchor plus g masked rows.
  var proposalCount: Int { get }
  var contextLength: Int { get }
  func commit(_ features: MLXArray) throws
  func propose(anchor: Int, target: NativeDFlashTarget) throws -> NativeDSparkBlock
}

/// The existing DFlash 2 draft runtime as a DSpark parallel backbone (the paper's backbone is DFlash based).
final class NativeDSparkDFlashBackbone: NativeDSparkBackbone {
  private let runtime: NativeDFlashDraftRuntime
  init(runtime: NativeDFlashDraftRuntime) { self.runtime = runtime }
  var proposalCount: Int { runtime.blockSize - 1 }
  var contextLength: Int { runtime.contextLength }
  func commit(_ features: MLXArray) throws { try runtime.commit(features) }
  func propose(anchor: Int, target: NativeDFlashTarget) throws -> NativeDSparkBlock {
    let final = runtime.blockHidden(anchor: anchor, target: target)
    return NativeDSparkBlock(hidden: final[0, 1...], logits: target.head(final)[0, 1...].asType(.float32))
  }
}

/// Per-position confidence calibration (the paper's Sequential Temperature Scaling output): the logit of
/// position k is divided by `temperatures[k]` before the sigmoid. Missing positions use 1.
struct NativeDSparkCalibration: Equatable, Sendable {
  var temperatures: [Float] = []
  func temperature(at position: Int) -> Float {
    position < temperatures.count && temperatures[position] > 0 ? temperatures[position] : 1
  }
}

/// Markov bias and confidence heads. W1 [V, r], W2 [r, V], w [hidden + r], bias scalar.
struct NativeDSparkHead: @unchecked Sendable {
  let w1: MLXArray
  let w2: MLXArray
  let confidenceWeights: MLXArray
  let confidenceBias: Float
  let calibration: NativeDSparkCalibration

  init(w1: MLXArray, w2: MLXArray, confidenceWeights: MLXArray, confidenceBias: Float = 0,
    calibration: NativeDSparkCalibration = .init()) throws {
    guard w1.ndim == 2, w2.ndim == 2, w1.dim(1) == w2.dim(0), w1.dim(0) == w2.dim(1),
      confidenceWeights.ndim == 1
    else { throw CoreFailure(code: "invalid_input", message: "DSpark head tensors have inconsistent shapes.") }
    self.w1 = w1; self.w2 = w2; self.confidenceWeights = confidenceWeights
    self.confidenceBias = confidenceBias; self.calibration = calibration
  }

  var rank: Int { w1.dim(1) }
  var vocabulary: Int { w1.dim(0) }

  /// B(previous, .): [V]
  func bias(previous: Int) -> MLXArray {
    matmul(w1[previous].reshaped(1, rank), w2).reshaped(vocabulary).asType(.float32)
  }

  /// One round's block: left-to-right argmax of U_k + B, and the per-position confidences c_k.
  func draft(anchor: Int, block: NativeDSparkBlock, count: Int) throws -> (tokens: [Int], confidence: [Float]) {
    let positions = Swift.min(count, block.logits.dim(0))
    guard positions > 0, block.logits.dim(1) == vocabulary, block.hidden.dim(0) == block.logits.dim(0),
      block.hidden.dim(1) + rank == confidenceWeights.dim(0)
    else { throw CoreFailure(code: "provider_failure", message: "The DSpark backbone output does not match its head.") }
    var tokens: [Int] = [], confidence: [Float] = []
    var previous = anchor
    for k in 0 ..< positions {
      let embedded = w1[previous].reshaped(1, rank)
      let biased = block.logits[k] + matmul(embedded, w2).reshaped(vocabulary).asType(.float32)
      let token = argMax(biased, axis: -1)
      let features = concatenated([block.hidden[k].asType(.float32).reshaped(1, -1), embedded.asType(.float32)], axis: 1)
      let logit = (features * confidenceWeights.asType(.float32).reshaped(1, -1)).sum() + MLXArray(confidenceBias)
      let value = sigmoid(logit / MLXArray(calibration.temperature(at: k)))
      eval(token, value)
      let id = token.item(Int.self)
      tokens.append(id); confidence.append(value.item(Float.self))
      previous = id
    }
    return (tokens, confidence)
  }

  /// a_j = prod_{i<=j} c_i
  static func survival(_ confidence: [Float]) -> [Float] {
    var product: Float = 1
    return confidence.map { product *= Swift.min(1, Swift.max(0, $0)); return product }
  }
}

/// Engine step-rate profile SPS(B): steps per second at verification batch size B, piecewise linear over
/// measured points (sorted by batch size) and flat beyond the last point.
struct NativeDSparkThroughputProfile: Equatable, Sendable {
  struct Point: Equatable, Sendable { let batch: Int; let stepsPerSecond: Double }
  let points: [Point]

  init(points: [Point]) throws {
    let sorted = points.sorted { $0.batch < $1.batch }
    guard !sorted.isEmpty, sorted.allSatisfy({ $0.batch > 0 && $0.stepsPerSecond > 0 }),
      Set(sorted.map(\.batch)).count == sorted.count
    else { throw CoreFailure(code: "invalid_input", message: "The DSpark throughput profile needs positive, distinct batch sizes.") }
    self.points = sorted
  }

  func stepsPerSecond(batch: Int) -> Double {
    guard let first = points.first, let last = points.last else { return 1 }
    if batch <= first.batch { return first.stepsPerSecond }
    if batch >= last.batch { return last.stepsPerSecond }
    for index in 1 ..< points.count where batch <= points[index].batch {
      let a = points[index - 1], b = points[index]
      let t = Double(batch - a.batch) / Double(b.batch - a.batch)
      return a.stepsPerSecond + t * (b.stepsPerSecond - a.stepsPerSecond)
    }
    return last.stepsPerSecond
  }
}

/// Paper Algorithm 1: admit (request, position) pairs by descending survival while the objective
/// Theta = tau * SPS(B) rises, stopping at the first decrease.
enum NativeDSparkScheduler {
  /// Per-request verification lengths for `survivals[r][j-1] = a_{r,j}`.
  static func lengths(survivals: [[Float]], profile: NativeDSparkThroughputProfile) -> [Int] {
    var lengths = Array(repeating: 0, count: survivals.count)
    var pairs: [(request: Int, position: Int, value: Float)] = []
    for (request, row) in survivals.enumerated() {
      for (position, value) in row.enumerated() { pairs.append((request, position, value)) }
    }
    // Descending survival; ties keep prefix order so a request's length is always a prefix.
    pairs.sort { $0.value != $1.value ? $0.value > $1.value : ($0.position != $1.position ? $0.position < $1.position : $0.request < $1.request) }
    var tau = Double(survivals.count)
    var batch = survivals.count
    var best = tau * profile.stepsPerSecond(batch: batch)
    for pair in pairs {
      guard pair.position == lengths[pair.request] else { continue }
      let nextTau = tau + Double(pair.value)
      let nextBatch = batch + 1
      let theta = nextTau * profile.stepsPerSecond(batch: nextBatch)
      if theta < best { break }
      lengths[pair.request] += 1
      tau = nextTau; batch = nextBatch; best = theta
    }
    return lengths
  }
}

/// Cumulative DSpark statistics of a loaded package, as the engine status reports them.
struct NativeDSparkStatusSummary: Codable, Sendable, Equatable {
  var requests: Int
  var rounds: Int
  var proposedTokens: Int
  var acceptedTokens: Int
  var acceptanceRate: Double
  var meanAcceptedLength: Double
  var meanScheduledLength: Double
  var meanPredictedAccepted: Double
  var tokensPerTargetCall: Double
  var positionAcceptance: [Double]
  var blockSize: Int
}

/// Visible acceptance statistics for one request.
struct NativeDSparkStatistics: Equatable, Sendable {
  private(set) var rounds = 0
  private(set) var draftedTokens = 0
  private(set) var acceptedTokens = 0
  private(set) var targetCalls = 0
  private(set) var emittedTokens = 0
  /// acceptedLengthHistogram[n] counts rounds that accepted n draft tokens.
  private(set) var acceptedLengthHistogram: [Int: Int] = [:]
  private(set) var scheduledLengthHistogram: [Int: Int] = [:]
  /// Per proposal position: how often it was verified and how often it was accepted.
  private(set) var positionVerified: [Int] = []
  private(set) var positionAccepted: [Int] = []
  private(set) var predictedSurvivalSum: Double = 0

  var acceptanceRate: Double { draftedTokens == 0 ? 0 : Double(acceptedTokens) / Double(draftedTokens) }
  var meanAcceptedLength: Double { rounds == 0 ? 0 : Double(acceptedTokens) / Double(rounds) }
  var meanScheduledLength: Double { rounds == 0 ? 0 : Double(draftedTokens) / Double(rounds) }
  /// Mean predicted expected accepted draft tokens per round (sum of survival over the scheduled prefix).
  var meanPredictedAccepted: Double { rounds == 0 ? 0 : predictedSurvivalSum / Double(rounds) }
  var tokensPerTargetCall: Double { targetCalls == 0 ? 0 : Double(emittedTokens) / Double(targetCalls) }
  func positionAcceptance(_ position: Int) -> Double {
    position < positionVerified.count && positionVerified[position] > 0
      ? Double(positionAccepted[position]) / Double(positionVerified[position]) : 0
  }

  /// Adds another request's counters (for per-load cumulative statistics).
  mutating func merge(_ other: NativeDSparkStatistics) {
    rounds += other.rounds; draftedTokens += other.draftedTokens; acceptedTokens += other.acceptedTokens
    targetCalls += other.targetCalls; emittedTokens += other.emittedTokens
    predictedSurvivalSum += other.predictedSurvivalSum
    for (key, value) in other.acceptedLengthHistogram { acceptedLengthHistogram[key, default: 0] += value }
    for (key, value) in other.scheduledLengthHistogram { scheduledLengthHistogram[key, default: 0] += value }
    while positionVerified.count < other.positionVerified.count { positionVerified.append(0); positionAccepted.append(0) }
    for index in other.positionVerified.indices {
      positionVerified[index] += other.positionVerified[index]
      positionAccepted[index] += other.positionAccepted[index]
    }
  }

  /// The statistics as the API reports them (`usage.speculative_decoding`, engine status).
  var json: [String: Any] {
    ["method": "dspark", "rounds": rounds, "proposed_tokens": draftedTokens, "accepted_tokens": acceptedTokens,
     "rejected_tokens": draftedTokens - acceptedTokens, "target_calls": targetCalls, "emitted_tokens": emittedTokens,
     "acceptance_rate": acceptanceRate, "mean_accepted_length": meanAcceptedLength,
     "mean_scheduled_length": meanScheduledLength, "mean_predicted_accepted": meanPredictedAccepted,
     "tokens_per_target_call": tokensPerTargetCall,
     "accepted_length_histogram": Dictionary(uniqueKeysWithValues: acceptedLengthHistogram.map { (String($0.key), $0.value) }),
     "scheduled_length_histogram": Dictionary(uniqueKeysWithValues: scheduledLengthHistogram.map { (String($0.key), $0.value) }),
     "position_acceptance": positionVerified.indices.map { positionAcceptance($0) }]
  }

  mutating func record(scheduled: Int, accepted: Int, predictedSurvival: [Float]) {
    targetCalls += 1
    emittedTokens += accepted + 1
    // Row 2436: the receipt counts every width, including a plain round (0) the adaptive policy
    // chose. The acceptance counters below still describe drafted rounds only.
    scheduledLengthHistogram[scheduled, default: 0] += 1
    guard scheduled > 0 else { return }
    rounds += 1
    draftedTokens += scheduled; acceptedTokens += accepted
    acceptedLengthHistogram[accepted, default: 0] += 1
    while positionVerified.count < scheduled { positionVerified.append(0); positionAccepted.append(0) }
    for position in 0 ..< scheduled {
      positionVerified[position] += 1
      if position < accepted { positionAccepted[position] += 1 }
    }
    predictedSurvivalSum += predictedSurvival.prefix(scheduled).reduce(0) { $0 + Double($1) }
  }
}

/// The latest statistics of one request's iterator.
final class NativeDSparkStatisticsSink: @unchecked Sendable {
  private let lock = NSLock()
  private var stored = NativeDSparkStatistics()
  var value: NativeDSparkStatistics {
    get { lock.withLock { stored } }
    set { lock.withLock { stored = newValue } }
  }
}

/// Greedy DSpark decode loop. Between rounds the target cache and the backbone context both cover exactly
/// the verified positions and `anchor` (the last emitted token) has been fed to neither.
struct NativeDSparkIterator: TokenIteratorProtocol {
  private let target: NativeDFlashTarget
  private let backbone: NativeDSparkBackbone
  private let head: NativeDSparkHead
  private let profile: NativeDSparkThroughputProfile
  private let estimator: NativeDSparkStepRateEstimator?
  private let sampling: NativeDSparkSampling?
  private let grammar: (any NativeDSparkGrammar)?
  private let pacing: (any LogitProcessor)?
  /// A seeded request's own plain-decoding sampler (row 504's rule): every emitted token is the draw
  /// plain decoding makes at that position, consumed in the same order.
  private let seededSampler: (any LogitSampler)?
  private let failure: NativeDFlashFailure?
  /// Row 2436: each round's verification width from measured acceptance over the confidence head's
  /// predicted survival and the measured step-rate profile. `false` pins the confidence schedule for
  /// an A/B measurement.
  private let adaptsDepth: Bool
  private var depthPolicy: NativeDSparkAdaptiveDepth
  private var anchor: Int
  private var pending: [Int]
  private var pendingIndex = 0
  private var telemetry = SpeculativeDecodingTelemetry()
  private(set) var statistics = NativeDSparkStatistics() { didSet { statisticsSink?.value = statistics } }
  /// Receives the statistics after every round (the iterator itself is consumed by the generation task).
  var statisticsSink: NativeDSparkStatisticsSink?

  let maxTokens: Int?
  var tokenCount: Int { telemetry.emittedTokenCount }
  let promptPrefillTime: TimeInterval
  var state: LMOutput.State? { nil }
  var speculativeDecodingTelemetry: SpeculativeDecodingTelemetry? { telemetry.roundCount > 0 ? telemetry : nil }
  var targetOffset: Int { target.offset }
  var backboneContextLength: Int { backbone.contextLength }

  init(prompt: [Int], target: NativeDFlashTarget, backbone: NativeDSparkBackbone, head: NativeDSparkHead,
    profile: NativeDSparkThroughputProfile, maxTokens: Int?, pacing: (any LogitProcessor)? = nil,
    failure: NativeDFlashFailure? = nil, prefillChunk: Int = 512,
    sampling: NativeDSparkSampling? = nil, grammar: (any NativeDSparkGrammar)? = nil,
    estimator: NativeDSparkStepRateEstimator? = nil, seededSampler: (any LogitSampler)? = nil,
    adaptsDepth: Bool = ProcessInfo.processInfo.environment["ORVLET_DSPARK_FIXED_DEPTH"] != "1") throws {
    guard !prompt.isEmpty, target.offset == backbone.contextLength, backbone.proposalCount >= 1 else {
      throw CoreFailure(code: "invalid_input", message: "DSpark needs a non-empty prompt and fresh, aligned target and backbone states.")
    }
    self.target = target; self.backbone = backbone; self.head = head; self.profile = profile
    self.estimator = estimator; self.sampling = sampling; self.grammar = grammar
    self.pacing = pacing; self.failure = failure; self.maxTokens = maxTokens
    self.seededSampler = seededSampler
    self.adaptsDepth = adaptsDepth
    depthPolicy = NativeDSparkAdaptiveDepth(maximum: backbone.proposalCount)
    let started = Date.timeIntervalSinceReferenceDate
    var last: MLXArray?
    var start = 0
    while start < prompt.count {
      try Task.checkCancellation()
      var end = Swift.min(prompt.count, start + Swift.max(2, prefillChunk))
      if prompt.count - end == 1 { end = prompt.count }
      let chunk = Array(prompt[start ..< end])
      let (logits, features) = try target.forward(chunk)
      guard let features else {
        throw CoreFailure(code: "unavailable_capability", message: "DSpark needs at least two prompt tokens for this target.")
      }
      try backbone.commit(features)
      last = logits[(chunk.count - 1) ..< chunk.count]
      start += chunk.count
    }
    let row = pacing?.process(logits: last!) ?? last!
    let first: Int
    if let sampling, sampling.temperature > 0 {
      if let seededSampler {
        first = seededSampler.sample(logits: row.reshaped(1, -1)).reshaped(-1)[0].item(Int.self)
      } else {
        let random = NativeDSparkRandom(seed: sampling.seed ?? sampling.unseededKey)
        let plain = sampling.distribution(row.reshaped(-1).asType(.float32).asArray(Float.self))
        // Row 1693: a guided answer's first token must already satisfy its grammar.
        let distribution = grammar.map { NativeDSparkVerifier.masked(plain, $0) } ?? plain
        first = random.sample(distribution, position: prompt.count, draw: 1)
      }
    } else if let grammar {
      let values = row.reshaped(-1).asType(.float32).asArray(Float.self)
      let best = values.indices.filter { grammar.allows($0) }.max { values[$0] < values[$1] } ?? 0
      first = best
    } else {
      first = argMax(row, axis: -1).asArray(Int.self)[0]
    }
    // The first token is emitted with the answer, so the matcher holds it. A seeded request never
    // carries a grammar: the route refuses that pair rather than serving it unconstrained.
    grammar?.advance(first)
    anchor = first
    pending = [first]
    promptPrefillTime = Date.timeIntervalSinceReferenceDate - started
  }

  mutating func next() -> Int? {
    guard !Task.isCancelled else { return nil }
    if maxTokens.map({ tokenCount >= $0 }) == true { return nil }
    if pendingIndex >= pending.count {
      pending.removeAll(keepingCapacity: true)
      pendingIndex = 0
      do { try autoreleasepool { try round() } } catch {
        if !(error is CancellationError) { failure?.record(error) }
        return nil
      }
    }
    guard pendingIndex < pending.count else { return nil }
    let token = pending[pendingIndex]
    pendingIndex += 1
    telemetry = Self.counted(telemetry, emitted: 1)
    return token
  }

  mutating func discardGeneratedToken() { telemetry = Self.counted(telemetry, emitted: -1) }

  private mutating func round() throws {
    let roundStarted = Date.timeIntervalSinceReferenceDate
    let remaining = maxTokens.map { $0 - tokenCount } ?? backbone.proposalCount + 1
    guard remaining > 0 else { return }
    guard target.offset == backbone.contextLength else {
      throw CoreFailure(code: "provider_failure", message: "DSpark target and backbone states diverged.")
    }
    // One token of every round is the target's, so drafts never exceed remaining - 1.
    let cap = Swift.min(backbone.proposalCount, remaining - 1)
    let activeProfile = estimator?.profile ?? profile
    var draft: [Int] = [], survival: [Float] = [], draftProbs: [[Double]] = []
    var draftSeconds = 0.0
    let position = target.offset
    if cap > 0 {
      let draftStarted = Date.timeIntervalSinceReferenceDate
      let block = try backbone.propose(anchor: anchor, target: target)
      if let sampling, sampling.temperature > 0 {
        let rand = NativeDSparkRandom(seed: sampling.seed ?? sampling.unseededKey)
        let drafted = try head.draftSampled(anchor: anchor, block: block, count: cap, sampling: sampling,
          random: rand, position: position, grammar: grammar)
        // The proposals are not part of the answer yet: the matcher holds only the accepted ones.
        grammar?.rollback(drafted.tokens.count)
        survival = NativeDSparkHead.survival(drafted.confidence)
        let scheduled = schedule(survival: survival, profile: activeProfile, limit: cap)
        draft = Array(drafted.tokens.prefix(scheduled))
        draftProbs = Array(drafted.probabilities.prefix(scheduled))
      } else {
        let drafted = try head.draft(anchor: anchor, block: block, count: cap)
        survival = NativeDSparkHead.survival(drafted.confidence)
        let scheduled = schedule(survival: survival, profile: activeProfile, limit: cap)
        draft = Array(drafted.tokens.prefix(scheduled))
      }
      draftSeconds = Date.timeIntervalSinceReferenceDate - draftStarted
    }
    try Task.checkCancellation()
    let stepStarted = Date.timeIntervalSinceReferenceDate
    let (rawLogits, features) = try target.forward([anchor] + draft)
    estimator?.record(batch: draft.count + 1, seconds: Date.timeIntervalSinceReferenceDate - stepStarted)
    let logits = pacing?.process(logits: rawLogits) ?? rawLogits
    let accepted: Int
    let correction: Int
    if let sampling, sampling.temperature > 0, let seededSampler {
      // Seeded: accept a draft token only when it equals plain decoding's draw at that position.
      var acc = 0, next = 0
      for index in 0 ... draft.count {
        let token = seededSampler.sample(logits: logits[index ..< (index + 1)]).reshaped(-1)[0].item(Int.self)
        if index < draft.count, token == draft[index] { acc += 1 } else { next = token; break }
      }
      accepted = acc
      correction = next
    } else if let sampling, sampling.temperature > 0 {
      let rows = (0 ..< (draft.count + 1)).map { logits[$0].asType(.float32).asArray(Float.self) }
      let rand = NativeDSparkRandom(seed: sampling.seed ?? sampling.unseededKey)
      let outcome = try (sampling.seed != nil
        ? NativeDSparkVerifier.seeded(draft: draft, targetLogits: rows, sampling: sampling, random: rand, position: position, grammar: grammar)
        : NativeDSparkVerifier.sampled(draft: draft, draftProbabilities: draftProbs, targetLogits: rows, sampling: sampling, random: rand, position: position, grammar: grammar))
      accepted = outcome.accepted
      correction = outcome.next
    } else if let grammar {
      let rows = (0 ..< (draft.count + 1)).map { logits[$0].asType(.float32).asArray(Float.self) }
      let outcome = try NativeDSparkVerifier.greedy(draft: draft, targetLogits: rows, grammar: grammar)
      accepted = outcome.accepted
      correction = outcome.next
    } else {
      let argmax = argMax(logits, axis: -1).asArray(Int.self)
      var acc = 0
      while acc < draft.count, draft[acc] == argmax[acc] { acc += 1 }
      accepted = acc
      correction = argmax[acc]
    }
    if accepted < draft.count { try target.rollback(keeping: accepted + 1) }
    if let features { try backbone.commit(features[0 ..< (accepted + 1)]) } else if cap > 0 {
      throw CoreFailure(code: "provider_failure", message: "The DSpark target did not expose the backbone's hidden states.")
    }
    pending = Array(draft.prefix(accepted)) + [correction]
    anchor = correction
    if cap > 0 {
      depthPolicy.record(scheduled: draft.count, accepted: accepted, draftSeconds: draftSeconds,
        roundSeconds: Date.timeIntervalSinceReferenceDate - roundStarted)
    }
    statistics.record(scheduled: draft.count, accepted: accepted, predictedSurvival: survival)
    let drafted = draft.count > 0
    telemetry = SpeculativeDecodingTelemetry(roundCount: telemetry.roundCount + (drafted ? 1 : 0),
      draftTokenCount: telemetry.draftTokenCount + draft.count,
      acceptedDraftTokenCount: telemetry.acceptedDraftTokenCount + accepted,
      targetModelCallCount: telemetry.targetModelCallCount + 1,
      draftModelCallCount: telemetry.draftModelCallCount + (cap > 0 ? 1 : 0),
      targetVerifiedTokenCount: telemetry.targetVerifiedTokenCount + draft.count + 1,
      emittedTokenCount: telemetry.emittedTokenCount)
  }

  /// Row 2436: the bundle's confidence schedule is the starting point. The adaptive policy may trim
  /// it (including to zero, a plain round) from this request's measured acceptance and the measured
  /// step-rate profile.
  private mutating func schedule(survival: [Float], profile: NativeDSparkThroughputProfile, limit: Int) -> Int {
    guard adaptsDepth else {
      return NativeDSparkBatchScheduler.lengths(survivals: [survival], profile: profile)[0]
    }
    return depthPolicy.nextDepth(limit: limit, predicted: survival, profile: profile)
  }

  private static func counted(_ current: SpeculativeDecodingTelemetry, emitted: Int) -> SpeculativeDecodingTelemetry {
    SpeculativeDecodingTelemetry(roundCount: current.roundCount, draftTokenCount: current.draftTokenCount,
      acceptedDraftTokenCount: current.acceptedDraftTokenCount, targetModelCallCount: current.targetModelCallCount,
      draftModelCallCount: current.draftModelCallCount, targetVerifiedTokenCount: current.targetVerifiedTokenCount,
      emittedTokenCount: Swift.max(0, current.emittedTokenCount + emitted))
  }
}
