// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// Row 2765 (specs/orvlet-engine-self-trained-draft-head.md): the idle draft-head trainer, the head itself and the
/// verified speculative loop that uses it. Everything runs on the user's machine against the resident target; the
/// target's weights are never modified, and the target's argmax decides every emitted token.

/// The frozen target a head is trained against: its decoder, its input embedding and its output projection.
struct NativeDraftHeadTarget {
  let model: Qwen3Model
  let hiddenSize: Int
  let vocabularySize: Int
  /// `[vocab, hidden]` input embedding (also the output projection when the target ties them).
  let embedWeight: MLXArray
  /// `[vocab, hidden]` output projection.
  let outputWeight: MLXArray
  let stopTokens: Set<Int>

  init(model: any LanguageModel, stopTokens: Set<Int> = []) throws {
    guard let qwen = model as? Qwen3Model else {
      throw CoreFailure(code: "unavailable_capability",
        message: "Draft-head self-training supports dense Qwen3 targets only.")
    }
    let flat = Dictionary(uniqueKeysWithValues: qwen.parameters().flattened())
    guard let embed = flat["model.embed_tokens.weight"], flat["model.embed_tokens.scales"] == nil else {
      throw CoreFailure(code: "unavailable_capability",
        message: "Draft-head self-training needs an unquantized input embedding.")
    }
    var output = embed
    if let separate = flat["lm_head.weight"] {
      guard flat["lm_head.scales"] == nil else {
        throw CoreFailure(code: "unavailable_capability",
          message: "Draft-head self-training needs an unquantized output projection.")
      }
      output = separate
    }
    self.model = qwen
    self.embedWeight = embed
    self.outputWeight = output
    self.hiddenSize = embed.dim(1)
    self.vocabularySize = embed.dim(0)
    self.stopTokens = stopTokens
  }

  func newCache() -> [KVCache] { (try? model.newCache(parameters: nil)) ?? [] }

  /// Final (post-norm) hidden states `[1, L, hidden]`.
  func hidden(_ tokens: MLXArray, cache: [KVCache]?) -> MLXArray {
    model.model(tokens, cache: (cache?.isEmpty ?? true) ? nil : cache)
  }

  func logits(_ hidden: MLXArray) -> MLXArray { matmul(hidden, outputWeight.T) }
  func embed(_ tokens: MLXArray) -> MLXArray { embedWeight.take(tokens, axis: 0) }
}

/// A depth-1 EAGLE-style head: `r = h + silu([h ; E(next)] Wi) Wo`, scored by the target's own output projection.
struct NativeDraftHead: @unchecked Sendable {
  /// `[2 * hidden, hidden]`
  var wi: MLXArray
  /// `[hidden, hidden]`; zero at the start, so an untrained head repeats the target's own next token.
  var wo: MLXArray

  init(hiddenSize d: Int, seed: UInt64 = 2765) {
    let key = MLXRandom.key(seed)
    wi = MLXRandom.normal([2 * d, d], key: key) * (1 / Float(2 * d).squareRoot())
    wo = MLXArray.zeros([d, d])
    eval(wi, wo)
  }

  init(wi: MLXArray, wo: MLXArray) {
    self.wi = wi
    self.wo = wo
    eval(self.wi, self.wo)
  }

  func isFinite() -> Bool {
    let okWi = all(MLX.isFinite(wi))
    let okWo = all(MLX.isFinite(wo))
    eval(okWi, okWo)
    return okWi.item(Bool.self) && okWo.item(Bool.self)
  }

  var parameterCount: Int { wi.size + wo.size }

  /// The head's feature before the output projection. `h`, `e`: `[N, hidden]`.
  static func features(_ params: [MLXArray], h: MLXArray, e: MLXArray) -> MLXArray {
    let hf = h.asType(.float32)
    let z = concatenated([hf, e.asType(.float32)], axis: -1)
    return hf + matmul(silu(matmul(z, params[0])), params[1])
  }

  /// Proposed next-next token ids for `[N]` examples.
  func propose(target: NativeDraftHeadTarget, h: MLXArray, e: MLXArray) -> MLXArray {
    let r = Self.features([wi, wo], h: h, e: e)
    return target.logits(r.asType(target.outputWeight.dtype)).argMax(axis: -1)
  }
}

/// Teacher-forced `(h_i, x_{i+1}) -> x_{i+2}` examples from corpus samples, labelled on reply positions only.
struct NativeDraftHeadExamples {
  var h: MLXArray
  var e: MLXArray
  var y: MLXArray
  var count: Int { y.size }

  static func build(target: NativeDraftHeadTarget, samples: [NativeDraftTrainingCorpus.Sample],
    maximumContext: Int = 384) -> NativeDraftHeadExamples? {
    var hs: [MLXArray] = [], es: [MLXArray] = [], ys: [MLXArray] = []
    for sample in samples {
      // Keep the tail of long samples; the reply start moves with the cut.
      let cut = max(0, sample.tokens.count - maximumContext)
      let tokens = Array(sample.tokens[cut...])
      let replyStart = max(0, sample.replyStart - cut)
      guard tokens.count >= 3 else { continue }
      let first = max(0, replyStart - 2)
      let last = tokens.count - 3
      guard first <= last else { continue }
      let ids = MLXArray(tokens.map(Int32.init)).reshaped(1, -1)
      let hidden = target.hidden(ids, cache: nil)[0, first...last, 0...]
      let embedded = target.embed(MLXArray(tokens[(first + 1)...(last + 1)].map(Int32.init)))
      let labels = MLXArray(tokens[(first + 2)...(last + 2)].map(Int32.init))
      eval(hidden, embedded, labels)
      hs.append(hidden); es.append(embedded); ys.append(labels)
    }
    guard !hs.isEmpty else { return nil }
    let result = NativeDraftHeadExamples(h: concatenated(hs, axis: 0), e: concatenated(es, axis: 0),
      y: concatenated(ys, axis: 0))
    eval(result.h, result.e, result.y)
    return result
  }
}

/// A small deterministic generator so a round's batches are reproducible.
struct NativeDraftHeadSplitMix: RandomNumberGenerator {
  var state: UInt64
  mutating func next() -> UInt64 {
    state &+= 0x9E37_79B9_7F4A_7C15
    var z = state
    z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
    z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
    return z ^ (z >> 31)
  }
}

/// Idle-round trainer. Not thread-safe: use inside one `ModelContainer.perform` (or one task).
final class NativeDraftHeadTrainer {
  struct Settings: Sendable {
    var heldOutEvery = 5
    var stepsPerRound = 30
    var batchSize = 256
    var learningRate: Float = 2e-3
    var maximumContext = 384
    var seed: UInt64 = 2765
  }

  struct RoundReport: Equatable, Sendable {
    var round: Int
    var steps: Int
    var trainLoss: Float
    var proposed: Int
    var accepted: Int
    var shipped: Bool
    var interrupted: Bool
    var rate: Double { proposed > 0 ? Double(accepted) / Double(proposed) : 0 }
  }

  let target: NativeDraftHeadTarget
  var settings: Settings
  private(set) var head: NativeDraftHead
  /// The head serving would use: the last candidate that passed the ship gate (nil until one does).
  private(set) var shipped: NativeDraftHead?
  private(set) var shippedRate: Double
  private(set) var ledger = NativeDraftHeadRoundLedger()
  private(set) var baselineRate: Double = 0
  private(set) var rounds: [RoundReport] = []
  private var train: NativeDraftHeadExamples?
  private var heldOut: NativeDraftHeadExamples?
  private let hadInitialHead: Bool
  private let initialShippedRateFloor: Double?
  private var firstM: [MLXArray] = []
  private var firstV: [MLXArray] = []
  private var adamStep = 0
  private var rng: NativeDraftHeadSplitMix

  init(target: NativeDraftHeadTarget, settings: Settings = Settings(),
    initialHead: NativeDraftHead? = nil, initialShippedRate: Double? = nil,
    initialBaselineRate: Double? = nil) {
    self.target = target
    self.settings = settings
    self.initialShippedRateFloor = initialShippedRate
    if let initialHead, initialHead.wi.shape == [2 * target.hiddenSize, target.hiddenSize],
      initialHead.wo.shape == [target.hiddenSize, target.hiddenSize], initialHead.isFinite() {
      head = initialHead
      shipped = initialHead
      hadInitialHead = true
      shippedRate = initialShippedRate ?? 0
      baselineRate = initialBaselineRate ?? 0
    } else {
      head = NativeDraftHead(hiddenSize: target.hiddenSize, seed: settings.seed)
      hadInitialHead = false
      shippedRate = initialShippedRate ?? 0
    }
    rng = NativeDraftHeadSplitMix(state: settings.seed)
    firstM = [MLXArray.zeros(like: head.wi), MLXArray.zeros(like: head.wo)]
    firstV = [MLXArray.zeros(like: head.wi), MLXArray.zeros(like: head.wo)]
  }

  /// Splits the corpus samples into a training slice and a fixed held-out slice and builds their examples with
  /// frozen target passes. Returns false when either slice has no usable example.
  func prepare(samples: [NativeDraftTrainingCorpus.Sample]) -> Bool {
    var trainSamples: [NativeDraftTrainingCorpus.Sample] = [], heldSamples: [NativeDraftTrainingCorpus.Sample] = []
    for (index, sample) in samples.enumerated() {
      if index % settings.heldOutEvery == settings.heldOutEvery - 1 { heldSamples.append(sample) } else { trainSamples.append(sample) }
    }
    guard let trainSet = NativeDraftHeadExamples.build(target: target, samples: trainSamples, maximumContext: settings.maximumContext),
      let heldSet = NativeDraftHeadExamples.build(target: target, samples: heldSamples, maximumContext: settings.maximumContext)
    else { return false }
    train = trainSet
    heldOut = heldSet
    let base = heldOutAcceptance(head)
    let measuredRate = Double(base.accepted) / Double(max(1, base.proposed))
    if !hadInitialHead {
      baselineRate = measuredRate
      shippedRate = max(measuredRate, initialShippedRateFloor ?? 0)
    } else {
      // Compare against the stronger of the incumbent's measured rate on this slice and its recorded floor.
      shippedRate = max(measuredRate, initialShippedRateFloor ?? 0)
    }
    return true
  }

  var trainExampleCount: Int { train?.count ?? 0 }
  var heldOutExampleCount: Int { heldOut?.count ?? 0 }

  /// Accepted/proposed for a depth-1 draft on the held-out slice: the head's top-1 equals the target's next-next token.
  func heldOutAcceptance(_ candidate: NativeDraftHead) -> (proposed: Int, accepted: Int) {
    guard let heldOut else { return (0, 0) }
    var accepted = 0
    let chunk = 512
    var start = 0
    while start < heldOut.count {
      let end = min(heldOut.count, start + chunk)
      let guess = candidate.propose(target: target, h: heldOut.h[start..<end, 0...], e: heldOut.e[start..<end, 0...])
      let hits = (guess .== heldOut.y[start..<end]).asType(.int32).sum()
      eval(hits)
      accepted += hits.item(Int.self)
      start = end
    }
    return (heldOut.count, accepted)
  }

  /// One idle round: `stepsPerRound` Adam steps on random training batches, then a held-out measurement and the ship
  /// decision. `shouldContinue` is polled between steps; a false answer ends the round early (nothing ships).
  @discardableResult
  func runRound(shouldContinue: () -> Bool = { true }) -> RoundReport? {
    guard let train, heldOut != nil, train.count > 0 else { return nil }
    let wlmT = target.outputWeight.T
    let outputType = target.outputWeight.dtype
    var total: Float = 0
    var steps = 0
    var interrupted = false
    for _ in 0..<settings.stepsPerRound {
      guard shouldContinue() else { interrupted = true; break }
      let count = min(settings.batchSize, train.count)
      let indices = (0..<count).map { _ in Int32(truncatingIfNeeded: Int.random(in: 0..<train.count, using: &rng)) }
      let index = MLXArray(indices)
      let h = train.h.take(index, axis: 0), e = train.e.take(index, axis: 0), y = train.y.take(index, axis: 0)
      let step = valueAndGrad({ (params: [MLXArray]) -> [MLXArray] in
        let r = NativeDraftHead.features(params, h: h, e: e)
        let logits = matmul(r.asType(outputType), wlmT).asType(.float32)
        return [crossEntropy(logits: logits, targets: y, reduction: .mean)]
      }, argumentNumbers: [0, 1])
      let (values, grads) = step([head.wi, head.wo])
      adamStep += 1
      let b1: Float = 0.9, b2: Float = 0.999, eps: Float = 1e-8
      let c1 = 1 - powf(b1, Float(adamStep)), c2 = 1 - powf(b2, Float(adamStep))
      var updated: [MLXArray] = [], ms: [MLXArray] = [], vs: [MLXArray] = []
      for (i, param) in [head.wi, head.wo].enumerated() {
        let g = grads[i]
        let m = b1 * firstM[i] + (1 - b1) * g
        let v = b2 * firstV[i] + (1 - b2) * g * g
        let next = param - settings.learningRate * (m / c1) / (MLX.sqrt(v / c2) + eps)
        updated.append(next); ms.append(m); vs.append(v)
      }
      eval(updated + ms + vs + values)
      head.wi = updated[0]; head.wo = updated[1]
      firstM = ms; firstV = vs
      total += values[0].item(Float.self)
      steps += 1
    }
    let measured = heldOutAcceptance(head)
    var report = RoundReport(round: rounds.count + 1, steps: steps, trainLoss: steps > 0 ? total / Float(steps) : 0,
      proposed: measured.proposed, accepted: measured.accepted, shipped: false, interrupted: interrupted)
    if !interrupted, head.isFinite() {
      ledger.record(proposed: measured.proposed, accepted: measured.accepted)
      if ledger.shouldShip(incumbentRate: shippedRate) {
        shipped = head
        shippedRate = report.rate
        report.shipped = true
      }
    }
    rounds.append(report)
    return report
  }
}

/// Verified greedy decoding with a draft head, and the plain greedy reference it must equal.
enum NativeDraftHeadSpeculator {
  struct Result: Equatable {
    var tokens: [Int]
    var proposed = 0
    var accepted = 0
    var rate: Double { proposed > 0 ? Double(accepted) / Double(proposed) : 0 }
  }

  private static func finish(_ tokens: [Int], maxTokens: Int, stops: Set<Int>) -> [Int] {
    var out: [Int] = []
    for token in tokens {
      if out.count >= maxTokens { break }
      out.append(token)
      if stops.contains(token) { break }
    }
    return out
  }

  private static func lastHidden(_ hidden: MLXArray) -> MLXArray { hidden[0..., (hidden.dim(1) - 1)..., 0...] }

  /// One-token-at-a-time greedy decoding (the reference).
  static func plain(target: NativeDraftHeadTarget, prompt: [Int], maxTokens: Int) -> [Int] {
    let cache = target.newCache()
    var hidden = lastHidden(target.hidden(MLXArray(prompt.map(Int32.init)).reshaped(1, -1), cache: cache))
    var out: [Int] = []
    while out.count < maxTokens {
      let next = target.logits(hidden).argMax(axis: -1)
      eval(next)
      let token = next.item(Int.self)
      out.append(token)
      if target.stopTokens.contains(token) { break }
      hidden = target.hidden(MLXArray([Int32(token)]).reshaped(1, 1), cache: cache)
    }
    return out
  }

  /// How the target checks a draft.
  enum Verification: String, Sendable {
    /// One forward pass over `[pending, draft]` (the fast path); a rejected draft is trimmed from the KV cache.
    /// MLX kernels may round a two-row pass differently from two one-row passes, so a near-tie can flip.
    case batched
    /// The pending token and, only if the target's own argmax equals the draft, the draft are each fed as a
    /// one-token step: the same computations plain decoding does, so the text is identical by construction.
    case exact
  }

  /// Greedy decoding where `head` drafts one token per step and the target verifies it: the target's argmax over
  /// the pending token's position decides what is emitted, and a rejected draft never enters the output.
  static func speculative(target: NativeDraftHeadTarget, head: NativeDraftHead, prompt: [Int], maxTokens: Int,
    verification: Verification = .batched) -> Result {
    let cache = target.newCache()
    var h = lastHidden(target.hidden(MLXArray(prompt.map(Int32.init)).reshaped(1, -1), cache: cache))
    let first = target.logits(h).argMax(axis: -1)
    eval(first)
    var pending = first.item(Int.self)
    var result = Result(tokens: [pending])
    if verification == .batched {
      for layer in cache { precondition(layer.isTrimmable, "batched verification needs a trimmable cache") }
    }
    while result.tokens.count < maxTokens, !target.stopTokens.contains(pending) {
      let draft = head.propose(target: target, h: h.reshaped(1, -1), e: target.embed(MLXArray([Int32(pending)])))
      eval(draft)
      let drafted = draft.item(Int.self)
      result.proposed += 1
      switch verification {
      case .batched:
        let stepCache = NativeRowExactAttentionCache.wrapping(cache)
        let hidden = target.hidden(MLXArray([Int32(pending), Int32(drafted)]).reshaped(1, 2), cache: stepCache)
        let picks = target.logits(hidden).argMax(axis: -1).reshaped(2)
        eval(picks, hidden)
        let verified = picks.asArray(Int32.self).map(Int.init)
        if verified[0] == drafted {
          result.accepted += 1
          result.tokens.append(drafted)
          if target.stopTokens.contains(drafted) { break }
          result.tokens.append(verified[1])
          pending = verified[1]
          h = hidden[0..., 1..<2, 0...]
        } else {
          for layer in cache { _ = layer.trim(1) }
          result.tokens.append(verified[0])
          pending = verified[0]
          h = hidden[0..., 0..<1, 0...]
        }
      case .exact:
        let afterPending = target.hidden(MLXArray([Int32(pending)]).reshaped(1, 1), cache: cache)
        let own = target.logits(afterPending).argMax(axis: -1)
        eval(own, afterPending)
        let ownToken = own.item(Int.self)
        if ownToken == drafted {
          result.accepted += 1
          result.tokens.append(drafted)
          if target.stopTokens.contains(drafted) { break }
          let afterDraft = target.hidden(MLXArray([Int32(drafted)]).reshaped(1, 1), cache: cache)
          let next = target.logits(afterDraft).argMax(axis: -1)
          eval(next, afterDraft)
          pending = next.item(Int.self)
          result.tokens.append(pending)
          h = afterDraft
        } else {
          result.tokens.append(ownToken)
          pending = ownToken
          h = afterPending
        }
      }
    }
    result.tokens = finish(result.tokens, maxTokens: maxTokens, stops: target.stopTokens)
    return result
  }

  /// Qualifies whether 2-row `.batched` verification (through `NativeRowExactAttentionCache`) is
  /// 100% token-for-token identical to plain single-token greedy decoding on this target; falls
  /// back to `.exact` whenever 2-row kernel rounding diverges (e.g. dense bf16 Metal GEMM vs GEMV).
  static func qualifyVerificationMode(target: NativeDraftHeadTarget, head: NativeDraftHead,
    prompts: [[Int]], maxTokens: Int = 64) -> Verification {
    if let override = ProcessInfo.processInfo.environment["ORVLET_ENGINE_DRAFT_HEAD_VERIFY"],
      let forced = Verification(rawValue: override) {
      return forced
    }
    // On Metal GPU, dense 2-row BF16/FP16 GEMM diverges from 1-row GEMV on longer trajectories
    // even when short probes agree; fail closed to `.exact` on GPU unless explicitly overridden.
    if Device.defaultDevice() != .cpu { return .exact }
    let probes = prompts.filter { !$0.isEmpty }.prefix(6)
    guard !probes.isEmpty else { return .exact }
    for prompt in probes {
      let reference = plain(target: target, prompt: prompt, maxTokens: maxTokens)
      let batched = speculative(target: target, head: head, prompt: prompt, maxTokens: maxTokens, verification: .batched)
      if batched.tokens != reference { return .exact }
    }
    return .batched
  }
}
