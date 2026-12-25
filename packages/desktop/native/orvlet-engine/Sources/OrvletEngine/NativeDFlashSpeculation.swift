// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

// DFlash 2 speculative decoding (specs/dflash2-speculation.md). The draft proposes a whole block in
// one pass; a pairwise selector walks one path through each position's top candidates; the target
// verifies the block in one forward and lossless acceptance keeps exactly the target distribution.
// Behavior follows Splash (github.com/incoai/splash @ f91c91e21dda483f8c59a248a444d0989a560d31):
// `draft_select_dflash` and `accept_sampled_lane` in runtime/metal/kernels/decode/sampling.metal.

/// A deterministic uniform source for one request (SplitMix64), so seeded runs reproduce.
struct NativeDFlashRandom {
  private var state: UInt64
  init(seed: UInt64) { state = seed }
  mutating func next() -> UInt64 {
    state &+= 0x9E37_79B9_7F4A_7C15
    var z = state
    z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
    z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
    return z ^ (z >> 31)
  }
  /// A uniform in [0, 1) with 24 bits of precision.
  mutating func uniform() -> Float { Float(next() >> 40) * (1 / Float(1 << 24)) }
}

/// The draft's per-position candidates and selector scores for one block.
struct NativeDFlashProposalScores {
  /// [position][candidate] token ids, best draft logit first.
  let candidates: [[Int]]
  /// [position][candidate] the draft's own logit of each candidate, U_t(b).
  let unary: [[Float]]
  /// [position][predecessor][candidate] the edge score <A(a) ⊙ H(h_t), B(b)>. Position 0 has one
  /// predecessor row (the anchor, the last verified token); later positions have one row per
  /// candidate of the previous position.
  let edges: [[[Float]]]

  var positions: Int { candidates.count }

  func validate() throws {
    let width = candidates.first?.count ?? 0
    guard positions > 0, width > 0, unary.count == positions, edges.count == positions,
      candidates.allSatisfy({ $0.count == width }), unary.allSatisfy({ $0.count == width }),
      edges.enumerated().allSatisfy({ index, rows in
        rows.count == (index == 0 ? 1 : width) && rows.allSatisfy { $0.count == width }
      })
    else { throw CoreFailure(code: "provider_failure", message: "The DFlash 2 draft produced malformed proposal scores.") }
  }
}

/// A request's logit processing, applied identically to the target's verify rows and to the draft's
/// candidates. It reproduces the plain MLX decode path: MLXLMCommon's `PenaltyProcessor` (repetition,
/// presence, frequency; history = prompt + every emitted token), then `TopPSampler`'s filters
/// (top-p → min-p → top-k on temperature-1 log-probabilities) or `CategoricalSampler`, then temperature.
struct NativeDFlashSampling {
  let temperature: Float
  let topP: Float, topK: Int, minP: Float
  /// The penalty processor at the committed history (prompt plus emitted tokens).
  private(set) var penalties: (any LogitProcessor)?

  init(temperature: Float, topP: Float = 1, topK: Int = 0, minP: Float = 0, penalties: (any LogitProcessor)? = nil) {
    self.temperature = temperature; self.topP = topP; self.topK = topK; self.minP = minP; self.penalties = penalties
  }

  init(parameters: GenerateParameters, processor: (any LogitProcessor)?) {
    self.init(temperature: parameters.temperature, topP: parameters.topP, topK: parameters.topK, minP: parameters.minP,
      penalties: processor)
  }

  init(parameters: GenerateParameters) {
    self.init(parameters: parameters, processor: parameters.processor())
  }

  /// Whether `TopPSampler` rather than `CategoricalSampler` would sample (`GenerateParameters.sampler()`).
  var filters: Bool { temperature > 0 && ((topP > 0 && topP < 1) || topK > 0 || minP > 0) }
  /// Whether the walk and verification need more than plain temperature.
  var processes: Bool { filters || penalties != nil }

  mutating func start(prompt: [Int]) { penalties?.prompt(MLXArray(prompt.map(Int32.init))) }
  mutating func append(_ token: Int) { penalties?.didSample(token: MLXArray(Int32(token))) }

  /// Penalized rows [n, V]: row r sees the committed history extended by `tokens[0 ..< r]`.
  func penalized(_ logits: MLXArray, extending tokens: [Int]) -> MLXArray {
    guard var processor = penalties?.copy() else { return logits }
    var rows: [MLXArray] = []
    for row in 0 ..< logits.dim(0) {
      rows.append(processor.process(logits: logits[row ..< (row + 1)]))
      if row < tokens.count { processor.didSample(token: MLXArray(Int32(tokens[row]))) }
    }
    return concatenated(rows, axis: 0)
  }

  /// The sampling distribution of penalized rows [..., n] (temperature > 0).
  func probabilities(_ logits: MLXArray) -> MLXArray {
    var logits = logits.asType(.float32)
    if filters { logits = filtered(logSoftmax(logits, axis: -1)) }
    return softmax(logits / temperature, axis: -1)
  }

  /// `TopPSampler`'s filters, in its order, on log-probabilities (MLXLMCommon Evaluate.swift).
  private func filtered(_ logprobs: MLXArray) -> MLXArray {
    var logprobs = logprobs
    let negInf = MLXArray(-Float.infinity)
    if topP > 0 && topP < 1 {
      let sortedIndices = argSort(logprobs, axis: -1)
      let sortedLogprobs = takeAlong(logprobs, sortedIndices, axis: -1)
      let cumulative = cumsum(exp(sortedLogprobs), axis: -1)
      let kept = MLX.where(cumulative .> (1 - MLXArray(topP)), sortedLogprobs, negInf)
      logprobs = putAlong(logprobs, sortedIndices, values: kept, axis: -1)
    }
    if minP > 0 {
      let threshold = logprobs.max(axis: -1, keepDims: true) + log(MLXArray(minP))
      logprobs = MLX.where(logprobs .>= threshold, logprobs, negInf)
    }
    if topK > 0, topK < logprobs.dim(-1) {
      let masked = argPartition(-logprobs, kth: topK - 1, axis: -1)[0..., topK...]
      logprobs = putAlong(logprobs, masked, values: negInf, axis: -1)
    }
    return logprobs
  }

  /// One position's candidate scores: the penalties applied to the candidates' own draft logits
  /// (`processor` holds the history up to this position) plus the selector edges.
  func candidateValues(ids: [Int], unary: [Float], edges: [Float], processor: (any LogitProcessor)?, vocabulary: Int)
    -> [Float] {
    guard let processor, vocabulary > 0 else { return zip(unary, edges).map { $0 + $1 } }
    // Non-candidate entries are never read back; zeros keep every penalty finite.
    let index = MLXArray(ids.map(Int32.init)).reshaped(1, ids.count)
    let row = putAlong(MLXArray.zeros([1, vocabulary], dtype: .float32), index,
      values: MLXArray(unary).reshaped(1, ids.count), axis: -1)
    let penalized = takeAlong(processor.process(logits: row), index, axis: -1).asArray(Float.self)
    return zip(penalized, edges).map { $0 + $1 }
  }

  /// The proposal distribution over one position's candidates (temperature > 0).
  func candidateDistribution(_ values: [Float]) -> [Float] {
    guard !values.isEmpty else { return [] }
    guard values.contains(where: { $0.isFinite }) else {
      // Every draft candidate was masked to -inf by an active grammar/tool constraint: draw from a
      // finite uniform proposal so q never contains NaN; target verification rejects illegal tokens
      // losslessly and samples strictly from the masked target distribution.
      return Array(repeating: 1 / Float(values.count), count: values.count)
    }
    if !filters {
      let maximum = values.max() ?? 0
      let q = values.map { $0.isFinite ? Float(exp(Double(($0 - maximum) / temperature))) : Float(0) }
      let sum = q.reduce(0, +)
      guard sum > 0 else { return Array(repeating: 1 / Float(values.count), count: values.count) }
      return q.map { $0 / sum }
    }
    return probabilities(MLXArray(values).reshaped(1, values.count)).asArray(Float.self)
  }
}

/// The selector's walk (Splash `draft_select_dflash`): each position scores its candidates by the
/// unary score plus the edge from the previously chosen candidate, then picks greedily or draws at the
/// request temperature. The draw's distribution is returned so acceptance can stay lossless.
enum NativeDFlashSelector {
  struct Path: Equatable {
    let tokens: [Int]
    /// [position][candidate] the proposal distribution q each token was drawn from; empty when greedy.
    let probabilities: [[Float]]
  }

  /// `uniforms` holds one value per position when sampling (temperature > 0).
  static func walk(_ scores: NativeDFlashProposalScores, temperature: Float, uniforms: [Float]) -> Path {
    walk(scores, sampling: NativeDFlashSampling(temperature: temperature), vocabulary: 0, uniforms: uniforms)
  }

  /// The walk under a request's logit processing: position p's penalties see the committed history
  /// plus the path chosen before p, exactly as the target's verify row p does.
  static func walk(_ scores: NativeDFlashProposalScores, sampling: NativeDFlashSampling, vocabulary: Int,
    uniforms: [Float]) -> Path {
    let temperature = sampling.temperature
    var processor = sampling.penalties?.copy()
    var predecessor = 0
    var tokens: [Int] = []
    var probabilities: [[Float]] = []
    for position in 0 ..< scores.positions {
      let edges = scores.edges[position][position == 0 ? 0 : predecessor]
      let values = sampling.candidateValues(ids: scores.candidates[position], unary: scores.unary[position],
        edges: edges, processor: processor, vocabulary: vocabulary)
      var selected = 0
      if temperature > 0 {
        let q = sampling.candidateDistribution(values)
        // A filtered q can hold zeros; rounding never selects one (the draw must have q(d) > 0).
        selected = q.lastIndex(where: { $0 > 0 }) ?? values.count - 1
        var cumulative: Float = 0
        for (index, probability) in q.enumerated() {
          cumulative += probability
          if cumulative > uniforms[position] { selected = index; break }
        }
        probabilities.append(q)
      } else {
        for index in 1 ..< values.count where values[index] > values[selected] { selected = index }
      }
      predecessor = selected
      tokens.append(scores.candidates[position][selected])
      processor?.didSample(token: MLXArray(Int32(tokens[position])))
    }
    return Path(tokens: tokens, probabilities: probabilities)
  }
}

/// Lossless acceptance (Splash `accept_sampled_lane` and `vocabulary_draw`).
enum NativeDFlashAcceptance {
  struct Outcome: Equatable {
    let accepted: Int
    /// The target's token after the accepted prefix: the rejection's correction, or the bonus token.
    let correction: Int
  }

  /// Greedy: a draft token survives while it equals the target's argmax; `targetArgmax` has one
  /// entry per verify row (draft count + 1).
  static func greedy(draft: [Int], targetArgmax: (Int) -> Int) -> Outcome {
    var accepted = 0
    while accepted < draft.count, draft[accepted] == targetArgmax(accepted) { accepted += 1 }
    return Outcome(accepted: accepted, correction: targetArgmax(accepted))
  }

  /// Sampled: accept token d at row r when u * q(d) < p(d); otherwise draw the correction from the
  /// residual max(p - q, 0) (the whole p when nothing remains). After a fully accepted block the bonus
  /// token is drawn from p of the last row. This keeps every emitted token distributed exactly as the
  /// target's p (Leviathan et al. 2023, Chen et al. 2023), since q is the distribution d was drawn from.
  static func sampled(draft: [Int], candidates: [[Int]], proposal: [[Float]], target: (Int) -> [Float],
    random: inout NativeDFlashRandom) -> Outcome {
    var accepted = 0
    while accepted < draft.count {
      let token = draft[accepted]
      let q = lookup(token, candidates[accepted], proposal[accepted])
      let p = target(accepted)
      let u = random.uniform()
      guard u * q < p[token] else {
        var residual = p
        for (index, id) in candidates[accepted].enumerated() where id < residual.count {
          residual[id] = Swift.max(0, residual[id] - proposal[accepted][index])
        }
        let drawn = draw(residual, random.uniform()) ?? draw(p, random.uniform()) ?? token
        return Outcome(accepted: accepted, correction: drawn)
      }
      accepted += 1
    }
    let p = target(accepted)
    return Outcome(accepted: accepted, correction: draw(p, random.uniform()) ?? 0)
  }

  static func lookup(_ token: Int, _ ids: [Int], _ probabilities: [Float]) -> Float {
    ids.firstIndex(of: token).map { probabilities[$0] } ?? 0
  }

  /// GPU-resident inverse-CDF draw from unnormalized non-negative 1-D weights `[V]`.
  /// Transfers only 8 bytes (`[drawnIndex, validFlag]`) from GPU to CPU instead of copying `[V]`
  /// Float32 probabilities across the unified-memory / host boundary.
  static func drawOnGPU(weights: MLXArray, uniform: Float) -> Int? {
    let vocab = weights.dim(-1)
    guard vocab > 0 else { return nil }
    let w = weights.dtype == .float32 ? weights : weights.asType(.float32)
    let cum = cumsum(w, axis: -1)
    let total = cum[vocab - 1]
    let positive = w .> MLXArray(Float(0))
    let threshold = total * MLXArray(uniform)
    let above = (cum .> threshold) .&& positive
    let hasMass = total .> MLXArray(Float(0))
    let anyAbove = MLX.any(above)
    let firstAbove = argMax(above.asType(.int32), axis: -1).asType(.int32)
    let indices = MLXArray(0 ..< Int32(vocab))
    let lastPos = MLX.max(MLX.where(positive, indices, MLXArray(Int32(-1)))).asType(.int32)
    let selected = MLX.where(anyAbove, firstAbove, lastPos)
    let valid = MLX.where(hasMass .&& (lastPos .>= MLXArray(Int32(0))), MLXArray(Int32(1)), MLXArray(Int32(0)))
    let pair = stacked([selected, valid])
    eval(pair)
    let result = pair.asArray(Int32.self)
    return result[1] != 0 ? Int(result[0]) : nil
  }

  /// GPU-resident lossless sampled acceptance: transfers only `4 * draft.count` bytes of drafted
  /// target probabilities plus `<= 16` bytes for the single correction/bonus token ID, eliminating
  /// the `[K + 1, V]` Float32 GPU->CPU copy (`10–17 MB`/round on large vocabularies).
  static func sampledOnGPU(
    draft: [Int],
    candidates: [[Int]],
    proposal: [[Float]],
    probabilities: MLXArray,
    statePending: [MLXArray] = [],
    random: inout NativeDFlashRandom
  ) -> Outcome {
    let k = draft.count
    let vocab = probabilities.dim(-1)
    var accepted = 0
    if k > 0 {
      let draftIds = MLXArray(draft.map(Int32.init)).reshaped(k, 1)
      let pDraft = takeAlong(probabilities[0 ..< k], draftIds, axis: -1).squeezed(axis: -1)
      eval([pDraft, probabilities] + statePending)
      let pDraftValues = pDraft.asArray(Float.self)
      while accepted < k {
        let token = draft[accepted]
        let q = lookup(token, candidates[accepted], proposal[accepted])
        let u = random.uniform()
        guard u * q < pDraftValues[accepted] else {
          let pRow = probabilities[accepted]
          var qById: [Int32: Float] = [:]
          qById.reserveCapacity(candidates[accepted].count)
          for (index, id) in candidates[accepted].enumerated() where id >= 0 && id < vocab {
            qById[Int32(id), default: 0] += proposal[accepted][index]
          }
          let residual: MLXArray
          if qById.isEmpty {
            residual = pRow
          } else {
            let ids = Array(qById.keys)
            let vals = ids.map { qById[$0]! }
            let qSparse = putAlong(
              MLXArray.zeros([vocab], dtype: .float32),
              MLXArray(ids),
              values: MLXArray(vals),
              axis: -1)
            residual = MLX.maximum(pRow - qSparse, MLXArray(Float(0)))
          }
          let drawn = drawOnGPU(weights: residual, uniform: random.uniform())
            ?? drawOnGPU(weights: pRow, uniform: random.uniform())
            ?? token
          return Outcome(accepted: accepted, correction: drawn)
        }
        accepted += 1
      }
    } else if !statePending.isEmpty {
      eval([probabilities] + statePending)
    }
    let bonus = drawOnGPU(weights: probabilities[accepted], uniform: random.uniform()) ?? 0
    return Outcome(accepted: accepted, correction: bonus)
  }

  /// A draw from unnormalized weights; nil when they carry no mass.
  static func draw(_ weights: [Float], _ uniform: Float) -> Int? {
    let total = weights.reduce(0.0) { $0 + Double($1) }
    guard total > 0 else { return nil }
    let threshold = Double(uniform) * total
    var cumulative = 0.0
    var last: Int?
    for (index, weight) in weights.enumerated() where weight > 0 {
      cumulative += Double(weight)
      last = index
      if cumulative > threshold { return index }
    }
    return last
  }
}

/// The target side of DFlash 2: forwards tokens through its own cache and returns the logits and
/// the hidden features of the draft's `target_layer_ids`, concatenated in that order.
protocol NativeDFlashTarget: AnyObject {
  var offset: Int { get }
  /// Row 2978: a hybrid target whose prompt can be kept and resumed from recurrent checkpoints.
  var isHybridTarget: Bool { get }
  /// The recurrent layer indices of the target's cache, in checkpoint order.
  var recurrentLayerIndices: [Int]? { get }
  /// The recurrent checkpoint at the cache's current position, or nil when it cannot be kept.
  func recurrentCheckpoint() -> NativeRecurrentCheckpoints.Checkpoint?
  /// logits [n, vocabulary] and features [n, featureWidth] for `tokens` at positions offset...
  /// Features are nil only for a one-token forward the target cannot capture (hybrid decode path).
  func forward(_ tokens: [Int]) throws -> (logits: MLXArray, features: MLXArray?)
  /// Same forward as `forward(_:)`, returning lazy arrays plus `statePending` so the decode loop
  /// can fuse greedy `argMax` or sampled probabilities into one GPU synchronization.
  func forwardLazy(_ tokens: [Int]) throws -> (logits: MLXArray, features: MLXArray?, statePending: [MLXArray])
  /// Prefill preserves ordinary target forward boundaries and captures even singleton features.
  func prefill(_ tokens: [Int]) throws -> (logits: MLXArray, features: MLXArray?)
  /// Keeps the first `kept` rows of the last forward and drops the rest, leaving the state exactly
  /// as if only those rows had been forwarded (trim, or restore-and-replay for recurrent state).
  func rollback(keeping kept: Int) throws
  /// The target's token embedding, [1, n] -> [1, n, hidden], shared with the draft.
  func embed(_ tokens: MLXArray) -> MLXArray
  /// The target's vocabulary head, [..., hidden] -> [..., vocabulary], shared with the draft.
  func head(_ hidden: MLXArray) -> MLXArray
}

/// The draft side: context state built only from committed (verified) target features.
protocol NativeDFlashDrafter: AnyObject {
  /// Query rows of one block, the anchor included (Splash `block_size`).
  var blockSize: Int { get }
  /// Positions whose features have been committed.
  var contextLength: Int { get }
  /// Row 2978: the sliding window a resumed turn can seed from a retained feature tail, or nil
  /// when this drafter needs every committed row (it then never resumes).
  var reuseWindow: Int? { get }
  /// Seeds an empty draft context so the next commit lands at `position` (row 2978).
  func resumeContext(at position: Int) throws
  /// Appends verified target features [n, featureWidth] at positions contextLength...
  func commit(_ features: MLXArray) throws
  /// The same, with the n tokens of those rows. A drafter that pairs features with tokens (an MTP
  /// head) needs them; the default ignores them.
  func commit(_ features: MLXArray, tokens: [Int]) throws
  /// One parallel pass over [anchor, mask...]; never changes the committed context.
  func propose(anchor: Int, target: NativeDFlashTarget) throws -> NativeDFlashProposalScores
  /// The same pass, scoring only the first `positions` proposals (row 2614: a shallow round does not
  /// pay for the vocabulary head and selector of positions it will not verify). The result holds at
  /// least `positions` positions; a drafter without a cheaper form returns its whole block.
  func propose(anchor: Int, target: NativeDFlashTarget, positions: Int) throws -> NativeDFlashProposalScores
}

extension NativeDFlashTarget {
  func forwardLazy(_ tokens: [Int]) throws -> (logits: MLXArray, features: MLXArray?, statePending: [MLXArray]) {
    let (logits, features) = try forward(tokens)
    return (logits, features, [])
  }
  func prefill(_ tokens: [Int]) throws -> (logits: MLXArray, features: MLXArray?) { try forward(tokens) }
  var isHybridTarget: Bool { false }
  var recurrentLayerIndices: [Int]? { nil }
  func recurrentCheckpoint() -> NativeRecurrentCheckpoints.Checkpoint? { nil }
}

extension NativeDFlashDrafter {
  var reuseWindow: Int? { nil }
  func resumeContext(at _: Int) throws {
    throw CoreFailure(code: "unavailable_capability", message: "This draft cannot resume a kept prompt.")
  }
  func commit(_ features: MLXArray, tokens: [Int]) throws { try commit(features) }
  func propose(anchor: Int, target: NativeDFlashTarget, positions _: Int) throws -> NativeDFlashProposalScores {
    try propose(anchor: anchor, target: target)
  }
}

/// The first failure of a running DFlash iterator, read by the request owner after the token loop.
final class NativeDFlashFailure: @unchecked Sendable {
  private let lock = NSLock()
  private var stored: Error?
  var error: Error? { lock.withLock { stored } }
  func record(_ error: Error) { lock.withLock { if stored == nil { stored = error } } }
}

/// What one DFlash prefill records so its prompt can be kept (row 2978): the recurrent
/// checkpoints at the last complete chunk ends and at the prompt's end, the feature rows the
/// draft's window still needs at those positions, the raw final logits row and the chunk
/// schedule the prompt was forwarded on. Filled by the iterator's prefill when passed in.
final class NativeDFlashPromptStage: @unchecked Sendable {
  var layers: [Int]?
  var chunks: [NativeRecurrentCheckpoints.Checkpoint] = []
  var end: NativeRecurrentCheckpoints.Checkpoint?
  /// Captured feature rows covering `[featureStart, promptTokens)`.
  var features: MLXArray?
  var featureStart = 0
  /// The raw logits row of the prompt's last forwarded position, `[1, vocabulary]`.
  var boundaryRow: MLXArray?
  var schedule: [Int] = []
  var promptTokens = 0
}

/// A kept DFlash prompt a new turn resumes from (row 2978): the target cache already stands
/// at `prefixTokens`; the draft context is seeded from the retained feature tail, which ends
/// exactly at the prefix. `boundaryRow` is the kept raw final row, used when the suffix is
/// empty (the identical prompt again).
struct NativeDFlashResume {
  let prefixTokens: Int
  let tailFeatures: MLXArray
  let tailStart: Int
  let boundaryRow: MLXArray?
}

/// The DFlash 2 decode loop as a token iterator. Invariant between rounds: the target cache and the
/// draft context both cover exactly the verified positions, and `anchor` (the last emitted token) has
/// not been fed to either. A rejection rolls back the target's rejected rows; the draft only ever receives
/// verified rows, so nothing rejected survives in either state.
struct NativeDFlashIterator: TokenIteratorProtocol {
  private let target: NativeDFlashTarget
  private let drafter: NativeDFlashDrafter
  private var sampling: NativeDFlashSampling
  private var temperature: Float { sampling.temperature }
  private let vocabulary: Int
  private var random: NativeDFlashRandom
  /// Seeded exact acceptance (row 2138): nil unless the request carries a seed, samples
  /// temperature above 0 and applies no penalty processor; then every emitted token is the
  /// target's own keyed sample, byte-identical to plain decoding of that seed.
  private let seeded: NativeSeededAcceptance?
  private let pacing: (any LogitProcessor)?
  private let failure: NativeDFlashFailure?
  private var anchor: Int
  private var pending: [Int]
  private var pendingIndex = 0
  private var telemetry = SpeculativeDecodingTelemetry()
  /// Proposals verified per round: the draft's whole block (`blockSize - 1`) unless a smaller
  /// `draftTokens` was loaded. The draft always runs its full trained block.
  let maximumProposals: Int
  /// Opt-in phase timing (NativeSpeculationProfile); nil unless enabled.
  private let profile: NativeSpeculationProfile?
  /// Row 2614: picks each round's depth from the verify cost table and this request's acceptance.
  /// Nil keeps the fixed `maximumProposals` depth.
  private var depthPolicy: NativeDFlashDepthPolicy?
  /// Row 2436: records every round's verification width for the completion's receipt.
  private let widthSink: NativeDraftWidthSink?
  /// Row 2205: observes each emitted token in emission order (the reasoning splitter's
  /// dedicated-end count). Called from `next()` only, so a token is counted before its text
  /// can reach the splitter.
  private let onToken: (@Sendable (Int) -> Void)?

  let maxTokens: Int?
  var tokenCount: Int { telemetry.emittedTokenCount }
  let promptPrefillTime: TimeInterval
  var state: LMOutput.State? { nil }
  var speculativeDecodingTelemetry: SpeculativeDecodingTelemetry? { telemetry.roundCount > 0 ? telemetry : nil }
  /// Positions held by the target cache and the draft context (equal between rounds).
  var targetOffset: Int { target.offset }
  var draftContextLength: Int { drafter.contextLength }

  /// Prefills along the ordinary target schedule and draws the first token from the target.
  init(prompt: [Int], target: NativeDFlashTarget, drafter: NativeDFlashDrafter, temperature: Float, seed: UInt64?,
    maxTokens: Int?, pacing: (any LogitProcessor)? = nil, failure: NativeDFlashFailure? = nil,
    prefillChunk: Int = 512, promptSchedule: NativePromptSchedule? = nil, maximumProposals: Int? = nil, profile: NativeSpeculationProfile? = nil,
    depthPolicy: NativeDFlashDepthPolicy? = nil, widthSink: NativeDraftWidthSink? = nil,
    onToken: (@Sendable (Int) -> Void)? = nil) throws {
    try self.init(prompt: prompt, target: target, drafter: drafter, sampling: NativeDFlashSampling(temperature: temperature),
      seed: seed, maxTokens: maxTokens, pacing: pacing, failure: failure, prefillChunk: prefillChunk, promptSchedule: promptSchedule,
      maximumProposals: maximumProposals, profile: profile, depthPolicy: depthPolicy, widthSink: widthSink,
      onToken: onToken)
  }

  /// The ordinary target's canonical prompt shapes, including its reserved final row.
  static func chunkSchedule(tokens: Int, prefillChunk: Int) -> [Int] {
    NativePromptSchedule.standard(tokens: tokens,
      prefill: PrefillParameters(stepSize: Swift.max(2, prefillChunk), chunking: .remainder),
      reservesFinalToken: true)?.chunks ?? []
  }

  init(prompt: [Int], target: NativeDFlashTarget, drafter: NativeDFlashDrafter, sampling: NativeDFlashSampling,
    seed: UInt64?, maxTokens: Int?, pacing: (any LogitProcessor)? = nil, failure: NativeDFlashFailure? = nil,
    prefillChunk: Int = 512, promptSchedule: NativePromptSchedule? = nil, maximumProposals: Int? = nil, profile: NativeSpeculationProfile? = nil,
    seeded: NativeSeededAcceptance? = nil, depthPolicy: NativeDFlashDepthPolicy? = nil,
    resumed: NativeDFlashResume? = nil, stage: NativeDFlashPromptStage? = nil,
    widthSink: NativeDraftWidthSink? = nil, onToken: (@Sendable (Int) -> Void)? = nil) throws {
    let aligned: Bool = if let resumed {
      target.offset == resumed.prefixTokens && drafter.contextLength == 0
        && resumed.prefixTokens <= prompt.count && resumed.tailStart >= 0
        && resumed.tailStart + resumed.tailFeatures.dim(0) == resumed.prefixTokens
        && drafter.reuseWindow != nil
    } else {
      target.offset == drafter.contextLength
    }
    guard !prompt.isEmpty, aligned, drafter.blockSize >= 2 else {
      throw CoreFailure(code: "invalid_input", message: "DFlash 2 needs a non-empty prompt and fresh, aligned target and draft states.")
    }
    guard maximumProposals.map({ (1 ..< drafter.blockSize).contains($0) }) ?? true else {
      throw CoreFailure(code: "invalid_input", message: "DFlash 2 proposals must be from 1 to \(drafter.blockSize - 1).")
    }
    self.maximumProposals = maximumProposals ?? drafter.blockSize - 1
    self.profile = profile
    self.depthPolicy = depthPolicy
    self.widthSink = widthSink
    self.onToken = onToken
    self.target = target; self.drafter = drafter; self.pacing = pacing
    self.seeded = seeded
    var sampling = sampling
    sampling.start(prompt: prompt)
    self.failure = failure
    self.maxTokens = maxTokens
    var random = NativeDFlashRandom(seed: seed ?? UInt64.random(in: .min ... .max))
    let started = Date.timeIntervalSinceReferenceDate
    guard promptSchedule.map({ $0.tokens == prompt.count }) ?? true else {
      throw CoreFailure(code: "invalid_input", message: "The DFlash 2 prefill schedule must cover the complete prompt.")
    }
    let schedule = promptSchedule?.chunks ?? Self.chunkSchedule(tokens: prompt.count, prefillChunk: prefillChunk)
    // Row 2978: staging records only on a hybrid target with a windowed draft; anything else
    // keeps the cold-only behavior and the stage box stays empty.
    let staging = stage != nil && target.isHybridTarget && drafter.reuseWindow != nil
    let keepRows = staging ? (drafter.reuseWindow! - 1) + 3 * Swift.max(2, prefillChunk) : 0
    var featureChunks: [(start: Int, features: MLXArray)] = []
    var checkpoints: [NativeRecurrentCheckpoints.Checkpoint] = []
    var last: MLXArray?
    var start = 0
    if let resumed {
      try drafter.resumeContext(at: resumed.tailStart)
      try drafter.commit(resumed.tailFeatures,
        tokens: Array(prompt[resumed.tailStart ..< resumed.prefixTokens]))
      if staging { featureChunks.append((resumed.tailStart, resumed.tailFeatures)) }
      start = resumed.prefixTokens
      if start == prompt.count {
        guard let boundaryRow = resumed.boundaryRow else {
          throw CoreFailure(code: "invalid_input", message: "A resumed DFlash 2 turn with no suffix needs the kept final row.")
        }
        last = boundaryRow
      }
    }
    var chunkIndex = 0
    var consumed = 0
    while consumed < start, chunkIndex < schedule.count {
      consumed += schedule[chunkIndex]
      chunkIndex += 1
    }
    guard consumed == start else {
      throw CoreFailure(code: "invalid_input", message: "A resumed DFlash 2 turn must resume at a prefill chunk end.")
    }
    while start < prompt.count {
      try Task.checkCancellation()
      let count = schedule[chunkIndex]
      chunkIndex += 1
      let chunk = Array(prompt[start ..< (start + count)])
      let (logits, features) = try target.prefill(chunk)
      guard let features else {
        throw CoreFailure(code: "unavailable_capability", message: "The DFlash 2 target could not capture the prompt features.")
      }
      try drafter.commit(features, tokens: chunk)
      last = logits[(chunk.count - 1) ..< chunk.count]
      start += chunk.count
      if staging {
        featureChunks.append((start - chunk.count, features))
        while featureChunks.count > 1, let first = featureChunks.first,
          first.start + first.features.dim(0) <= start - keepRows { featureChunks.removeFirst() }
        if start < prompt.count, let checkpoint = target.recurrentCheckpoint() {
          checkpoints.append(NativeRecurrentCheckpoints.compacted(checkpoint))
          if checkpoints.count > NativeRecurrentCheckpoints.retainedChunkCheckpoints {
            checkpoints.removeFirst()
          }
        }
      }
    }
    if staging, let stage {
      stage.layers = target.recurrentLayerIndices
      stage.chunks = checkpoints
      stage.end = target.recurrentCheckpoint()
      let keepStart = Swift.max(featureChunks.first?.start ?? prompt.count, prompt.count - keepRows)
      let kept = featureChunks.filter { $0.start + $0.features.dim(0) > keepStart }
      if !kept.isEmpty {
        let rows = kept.map { chunk -> MLXArray in
          chunk.start >= keepStart ? chunk.features : chunk.features[(keepStart - chunk.start)...]
        }
        stage.features = rows.count == 1 ? rows[0] : concatenated(rows, axis: 0)
        stage.featureStart = keepStart
      }
      stage.boundaryRow = last
      stage.schedule = schedule
      stage.promptTokens = prompt.count
      if stage.layers == nil || stage.end == nil || stage.features == nil || stage.boundaryRow == nil {
        stage.layers = nil; stage.chunks = []; stage.end = nil; stage.features = nil; stage.boundaryRow = nil
      }
    }
    vocabulary = last!.dim(-1)
    let firstRow = sampling.penalized(last!, extending: [])
    // Seeded exact acceptance (row 2138): the first token is the target's own keyed sample, the
    // very draw plain decoding makes at this position.
    let first = seeded?.sampleNext(firstRow) ?? Self.sample(firstRow, sampling: sampling, random: &random)
    sampling.append(first)
    self.sampling = sampling
    anchor = first
    pending = [first]
    self.random = random
    promptPrefillTime = Date.timeIntervalSinceReferenceDate - started
  }

  mutating func next() -> Int? {
    guard !Task.isCancelled else { return nil }
    if maxTokens.map({ tokenCount >= $0 }) == true { return nil }
    if pendingIndex >= pending.count {
      pending.removeAll(keepingCapacity: true)
      pendingIndex = 0
      do { try autoreleasepool { try round() } } catch {
        // The token loop ends here; the request owner rethrows the recorded failure.
        if !(error is CancellationError) { failure?.record(error) }
        return nil
      }
    }
    guard pendingIndex < pending.count else { return nil }
    let token = pending[pendingIndex]
    pendingIndex += 1
    onToken?(token)
    telemetry = Self.counted(telemetry, emitted: 1)
    return token
  }

  mutating func discardGeneratedToken() { telemetry = Self.counted(telemetry, emitted: -1) }

  private static func sample(_ row: MLXArray, sampling: NativeDFlashSampling, random: inout NativeDFlashRandom) -> Int {
    if sampling.temperature <= 0 { return argMax(row, axis: -1).asArray(Int.self)[0] }
    return NativeDFlashAcceptance.drawOnGPU(
      weights: sampling.probabilities(row).squeezed(axis: 0),
      uniform: random.uniform()) ?? 0
  }

  private mutating func round() throws {
    let remaining = maxTokens.map { $0 - tokenCount } ?? drafter.blockSize
    guard remaining > 0 else { return }
    guard target.offset == drafter.contextLength else {
      throw CoreFailure(code: "provider_failure", message: "DFlash 2 target and draft states diverged.")
    }
    // One token of every round is the target's, so the draft never exceeds remaining - 1.
    var depth = Swift.min(maximumProposals, remaining - 1)
    // Row 2614: a depth policy trades the deeper verify's measured cost against the acceptance this
    // request has shown; it only ever lowers the depth, so every bound above still holds.
    if depth > 0, depthPolicy != nil { depth = depthPolicy!.nextDepth(limit: depth) }
    widthSink?.record(depth)
    var mark = NativeSpeculationProfile.now()
    var draft: [Int] = []
    var path = NativeDFlashSelector.Path(tokens: [], probabilities: [])
    var scores: NativeDFlashProposalScores?
    if depth > 0 {
      let proposal = try drafter.propose(anchor: anchor, target: target, positions: depth)
      try proposal.validate()
      let uniforms = temperature > 0 ? (0 ..< proposal.positions).map { _ in random.uniform() } : []
      path = NativeDFlashSelector.walk(proposal, sampling: sampling, vocabulary: vocabulary, uniforms: uniforms)
      draft = Array(path.tokens.prefix(depth))
      scores = proposal
    }
    try Task.checkCancellation()
    if let profile { mark = profile.add("draft", since: mark) }

    let rawLogits: MLXArray
    let features: MLXArray?
    let statePending: [MLXArray]
    if profile != nil {
      (rawLogits, features) = try target.forward([anchor] + draft)
      statePending = []
    } else {
      (rawLogits, features, statePending) = try target.forwardLazy([anchor] + draft)
    }
    if let profile { mark = profile.add("verify", since: mark) }
    // Row r is processed at the committed history plus draft[0 ..< r], as plain decoding would see it.
    let logits = sampling.penalized(pacing?.process(logits: rawLogits) ?? rawLogits, extending: draft)
    let outcome: NativeDFlashAcceptance.Outcome
    if let seeded, temperature > 0 {
      if !statePending.isEmpty { eval([logits] + statePending) }
      // Seeded exact acceptance (row 2138): rows are consumed in emission order, one keyed draw
      // each, exactly as plain decoding would draw them; a draft token survives only while it
      // equals the target's own sample, and the correction is that sample. Byte-identical to
      // plain decoding of the same seed.
      var accepted = 0
      var correction = 0
      for row in 0 ... draft.count {
        let token = seeded.sampleNext(logits[row])
        if row < draft.count, token == draft[row] { accepted += 1 } else { correction = token; break }
      }
      outcome = NativeDFlashAcceptance.Outcome(accepted: accepted, correction: correction)
    } else if temperature > 0 {
      let probabilities = sampling.probabilities(logits)
      outcome = NativeDFlashAcceptance.sampledOnGPU(
        draft: draft,
        candidates: scores?.candidates ?? [],
        proposal: path.probabilities,
        probabilities: probabilities,
        statePending: statePending,
        random: &random)
    } else {
      let argmaxArray = argMax(logits, axis: -1)
      if !statePending.isEmpty { eval([argmaxArray] + statePending) }
      let argmax = argmaxArray.asArray(Int.self)
      outcome = NativeDFlashAcceptance.greedy(draft: draft, targetArgmax: { argmax[$0] })
    }

    if let profile { mark = profile.add("accept", since: mark) }

    // Roll back the rejected verify rows; commit only the anchor and the accepted rows to the draft.
    // Only a depth-0 round (the request's last token) can lack features, and nothing reads them.
    if outcome.accepted < draft.count { try target.rollback(keeping: outcome.accepted + 1) }
    if let profile { mark = profile.add("rollback", since: mark) }
    if let features {
      try drafter.commit(features[0 ..< (outcome.accepted + 1)], tokens: [anchor] + Array(draft.prefix(outcome.accepted)))
    } else if depth > 0 {
      throw CoreFailure(code: "provider_failure", message: "The DFlash 2 target did not expose the draft's hidden states.")
    }
    if depth > 0 { depthPolicy?.record(depth: depth, accepted: outcome.accepted) }
    if let profile {
      profile.add("commit", since: mark)
      if depth > 0 { profile.round(accepted: outcome.accepted) }
    }
    pending = Array(draft.prefix(outcome.accepted)) + [outcome.correction]
    for token in pending { sampling.append(token) }
    anchor = outcome.correction
    telemetry = SpeculativeDecodingTelemetry(roundCount: telemetry.roundCount + (depth > 0 ? 1 : 0),
      draftTokenCount: telemetry.draftTokenCount + draft.count,
      acceptedDraftTokenCount: telemetry.acceptedDraftTokenCount + outcome.accepted,
      targetModelCallCount: telemetry.targetModelCallCount + 1,
      draftModelCallCount: telemetry.draftModelCallCount + (depth > 0 ? 1 : 0),
      targetVerifiedTokenCount: telemetry.targetVerifiedTokenCount + draft.count + 1,
      emittedTokenCount: telemetry.emittedTokenCount)
  }

  private static func counted(_ current: SpeculativeDecodingTelemetry, emitted: Int) -> SpeculativeDecodingTelemetry {
    SpeculativeDecodingTelemetry(roundCount: current.roundCount, draftTokenCount: current.draftTokenCount,
      acceptedDraftTokenCount: current.acceptedDraftTokenCount, targetModelCallCount: current.targetModelCallCount,
      draftModelCallCount: current.draftModelCallCount, targetVerifiedTokenCount: current.targetVerifiedTokenCount,
      emittedTokenCount: Swift.max(0, current.emittedTokenCount + emitted))
  }
}
