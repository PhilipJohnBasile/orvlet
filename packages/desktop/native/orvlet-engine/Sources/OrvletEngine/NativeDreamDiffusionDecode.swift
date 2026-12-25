// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Iterative shifted-logit mask-unmask denoising decode for Dream / DiffuCoder-7B
// (specs/orvlet-engine-dream-diffusion-row-2988.md).
// Upstream reference: apple/DiffuCoder-7B-cpGRPO generation_utils.py (Apache-2.0).

import Foundation
import MLX
import MLXLMCommon

/// Pure schedule, confidence, and selection helpers for Dream / DiffuCoder iterative denoising.
enum NativeDreamDiffusionSchedule {
  struct ActiveStep: Sendable, Equatable {
    let stepIndex: Int
    let totalSteps: Int
    let t: Double
    let s: Double
    let transferCount: Int
  }

  /// Resolves the effective denoising algorithm: at `temperature == 0`, the base Dream
  /// `generation_config.json` `"origin"` default resolves deterministically to `.entropy`
  /// (DiffuCoder-7B-cpGRPO's canonical deterministic confidence ordering).
  static func resolvedAlgorithm(
    configured: NativeDreamDenoisingAlgorithm,
    temperature: Float
  ) -> NativeDreamDenoisingAlgorithm {
    if temperature <= 0, configured == .origin {
      return .entropy
    }
    return configured
  }

  /// Exact `generation_utils.py` linear timestep transfer count at step `stepIndex` of `totalSteps`.
  /// On the final step (`stepIndex == totalSteps - 1`), all remaining masked positions transfer.
  static func transferCount(
    remainingMasks: Int,
    stepIndex: Int,
    totalSteps: Int,
    eps: Double = NativeDreamGenerationDefaults.defaultEps
  ) -> Int {
    guard remainingMasks > 0, totalSteps > 0 else { return 0 }
    if stepIndex >= totalSteps - 1 { return remainingMasks }
    let t = 1.0 - (1.0 - eps) * (Double(stepIndex) / Double(totalSteps))
    let s = 1.0 - (1.0 - eps) * (Double(stepIndex + 1) / Double(totalSteps))
    let ratio = max(0.0, min(1.0, 1.0 - s / t))
    return max(0, min(remainingMasks, Int(Double(remainingMasks) * ratio)))
  }

  /// Precomputes the sequence of active (non-zero transfer) denoising steps for a deterministic
  /// or confidence-ordered schedule. Skipping zero-transfer steps is bit-identical to running all
  /// `totalSteps` because zero-transfer steps do not modify the canvas.
  static func activeSteps(
    canvasLength: Int,
    totalSteps: Int,
    eps: Double = NativeDreamGenerationDefaults.defaultEps
  ) -> [ActiveStep] {
    guard canvasLength > 0, totalSteps > 0 else { return [] }
    var remaining = canvasLength
    var active: [ActiveStep] = []
    active.reserveCapacity(min(canvasLength, totalSteps))
    for stepIndex in 0..<totalSteps {
      guard remaining > 0 else { break }
      let t = 1.0 - (1.0 - eps) * (Double(stepIndex) / Double(totalSteps))
      let s = 1.0 - (1.0 - eps) * (Double(stepIndex + 1) / Double(totalSteps))
      let count = transferCount(remainingMasks: remaining, stepIndex: stepIndex, totalSteps: totalSteps, eps: eps)
      if count > 0 {
        active.append(ActiveStep(stepIndex: stepIndex, totalSteps: totalSteps, t: t, s: s, transferCount: count))
        remaining -= count
      }
    }
    return active
  }

  /// Selects the `transferCount` canvas positions with the highest confidence score.
  /// Ties break deterministically by lowest canvas position index; finite scores always beat NaN.
  static func selectTopConfidence(
    positions: [Int],
    confidence: [Float],
    transferCount: Int
  ) -> [Int] {
    precondition(positions.count == confidence.count, "Dream position/confidence count mismatch")
    guard transferCount > 0, !positions.isEmpty else { return [] }
    if transferCount >= positions.count {
      return positions
    }
    let ranked = zip(positions, confidence).sorted { lhs, rhs in
      let lFinite = lhs.1.isFinite
      let rFinite = rhs.1.isFinite
      if lFinite != rFinite { return lFinite }
      if lhs.1 != rhs.1 { return lhs.1 > rhs.1 }
      return lhs.0 < rhs.0
    }
    return ranked.prefix(transferCount).map(\.0)
  }

  /// Deterministic default canvas length when the API caller omits `max_tokens`:
  /// caps to `min(available, defaultSteps)` so Dream never allocates a 131K mask canvas by default.
  static func defaultCanvasLength(
    requestedMaxTokens: Int?,
    promptTokens: Int,
    contextTokens: Int,
    defaultSteps: Int
  ) -> Int? {
    if let requestedMaxTokens { return requestedMaxTokens }
    let available = contextTokens - promptTokens
    guard available > 0 else { return nil }
    return min(available, max(1, defaultSteps))
  }
}

/// Deterministic splitmix64/LCG RNG for seeded stochastic sampling (`temperature > 0` or `alg_temp > 0`).
struct NativeDreamSamplerRNG {
  private var state: UInt64

  init(seed: UInt64?) {
    let raw = seed ?? UInt64.random(in: 1...UInt64.max)
    state = raw == 0 ? 0x9E37_79B9_7F4A_7C15 : raw
  }

  mutating func nextUniform() -> Float {
    state = state &* 6364136223846793005 &+ 1442695040888963407
    // Strictly in (0, 1) to keep log/Gumbel finite.
    let raw = Float(state >> 40) / Float(1 << 24)
    return min(max(raw, 1e-7), 1.0 - 1e-7)
  }

  mutating func nextGumbel() -> Float {
    let u = nextUniform()
    return -Darwin.log(-Darwin.log(u))
  }
}

/// Owns a single Dream / DiffuCoder denoising request's mutable canvas `[Int32]` and mask state.
///
/// Key invariants:
/// - Every active denoising step runs a full bidirectional forward pass over `[prompt..., canvas...]`
///   and aligns logits via `NativeDreamDiffusionModel.shiftedLogits` (position `p >= 1` is predicted
///   from `rawLogits[0, p - 1, :]`).
/// - The `<|mask|>` token logit is suppressed to `-infinity`, so mask tokens are never predicted.
/// - Already-unmasked positions are immutable in Dream diffusion, enabling lossless monotonic
///   prefix streaming and lossless early-stop as soon as the contiguous unmasked prefix hits EOS.
final class NativeDreamDiffusionMachine {
  struct StepTelemetry: Sendable, Equatable {
    var stepsExecuted: Int = 0
    var activeStepsPlanned: Int = 0
    var stoppedEarlyAtEOS: Bool = false
    var cancelled: Bool = false
    var prefillDuration: TimeInterval = 0
    var denoiseDuration: TimeInterval = 0
  }

  let model: any NativeDreamDiffusionForwarding
  let promptLength: Int
  let generationLength: Int
  let maskTokenID: Int32
  let eosTokenIDs: Set<Int>
  let algorithm: NativeDreamDenoisingAlgorithm
  let temperature: Float
  let topP: Float
  let topK: Int
  let algorithmTemperature: Float
  let eps: Double
  let totalSteps: Int

  /// Full sequence `[prompt..., responseCanvas...]` of length `promptLength + generationLength`.
  private(set) var canvas: [Int32]
  /// `true` while response slot `i` (`0..<generationLength`) is still masked.
  private(set) var masked: [Bool]
  private(set) var remainingMasks: Int
  private(set) var telemetry = StepTelemetry()

  private let activeSchedule: [NativeDreamDiffusionSchedule.ActiveStep]
  private var nextScheduleCursor = 0
  private var stochasticStepIndex = 0
  private var rng: NativeDreamSamplerRNG
  private var initialStepExecuted = false

  init(
    model: any NativeDreamDiffusionForwarding,
    promptTokens: [Int32],
    generationLength: Int,
    defaults: NativeDreamGenerationDefaults,
    parameters: GenerateParameters,
    eosTokenIDs: Set<Int>
  ) {
    self.model = model
    self.promptLength = promptTokens.count
    self.generationLength = max(0, generationLength)
    self.maskTokenID = Int32(defaults.maskTokenID ?? model.contract.maskTokenID)
    var mergedEOS = eosTokenIDs
    for id in model.contract.eosTokenIDs { mergedEOS.insert(id) }
    for id in defaults.eosTokenIDs { mergedEOS.insert(id) }
    self.eosTokenIDs = mergedEOS

    self.temperature = max(0, parameters.temperature)
    self.topP = parameters.topP
    self.topK = parameters.topK
    self.algorithm = NativeDreamDiffusionSchedule.resolvedAlgorithm(
      configured: defaults.algorithm, temperature: self.temperature)
    self.algorithmTemperature = self.temperature <= 0 ? 0 : defaults.algorithmTemperature
    self.eps = defaults.eps
    self.totalSteps = max(1, defaults.steps)
    self.rng = NativeDreamSamplerRNG(seed: parameters.seed)

    var initialCanvas = promptTokens
    initialCanvas.reserveCapacity(promptTokens.count + self.generationLength)
    if self.generationLength > 0 {
      initialCanvas.append(contentsOf: repeatElement(self.maskTokenID, count: self.generationLength))
    }
    self.canvas = initialCanvas
    self.masked = [Bool](repeating: true, count: self.generationLength)
    self.remainingMasks = self.generationLength

    if self.algorithm == .origin && self.temperature > 0 {
      self.activeSchedule = []
      self.telemetry.activeStepsPlanned = self.totalSteps
    } else {
      let schedule = NativeDreamDiffusionSchedule.activeSteps(
        canvasLength: self.generationLength,
        totalSteps: self.totalSteps,
        eps: self.eps)
      self.activeSchedule = schedule
      self.telemetry.activeStepsPlanned = schedule.count
    }
  }

  /// Length of the leading response prefix whose slots are finalized (unmasked).
  var finalizedPrefixLength: Int {
    var length = 0
    while length < generationLength && !masked[length] {
      length += 1
    }
    return length
  }

  /// First EOS index within the finalized contiguous prefix, or `nil` if none yet.
  var finalizedPrefixEOSIndex: Int? {
    for index in 0..<finalizedPrefixLength {
      if eosTokenIDs.contains(Int(canvas[promptLength + index])) {
        return index
      }
    }
    return nil
  }

  /// Response token ID at response slot `index` (`0..<generationLength`).
  func responseToken(at index: Int) -> Int {
    Int(canvas[promptLength + index])
  }

  /// Returns all finalized response tokens (optionally trimmed before the first EOS token).
  func generatedTokens(trimAtEOS: Bool = true) -> [Int] {
    let prefix = finalizedPrefixLength
    var tokens: [Int] = []
    tokens.reserveCapacity(prefix)
    for index in 0..<prefix {
      let id = Int(canvas[promptLength + index])
      if trimAtEOS, eosTokenIDs.contains(id) {
        break
      }
      tokens.append(id)
    }
    return tokens
  }

  /// Runs the initial step (step 0) during prefill and records `telemetry.prefillDuration`.
  @discardableResult
  func runInitialStep(isCancelled: () -> Bool = { Task.isCancelled }) -> Bool {
    guard !initialStepExecuted else { return true }
    initialStepExecuted = true
    guard generationLength > 0 else { return true }
    let started = ContinuousClock.now
    let ran = stepOnce(isCancelled: isCancelled)
    let elapsed = started.duration(to: .now).components
    telemetry.prefillDuration = Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
    return ran
  }

  /// Advances denoising until response slot `targetIndex` is unmasked, a finalized prefix EOS
  /// precedes or lands at `targetIndex`, all masks resolve, or cancellation fires.
  func resolveThrough(
    responseIndex targetIndex: Int,
    isCancelled: () -> Bool = { Task.isCancelled }
  ) {
    guard targetIndex >= 0, targetIndex < generationLength else { return }
    if !initialStepExecuted {
      _ = runInitialStep(isCancelled: isCancelled)
    }
    while masked[targetIndex] && remainingMasks > 0 {
      if let eosIndex = finalizedPrefixEOSIndex, eosIndex <= targetIndex {
        telemetry.stoppedEarlyAtEOS = true
        return
      }
      if isCancelled() {
        telemetry.cancelled = true
        return
      }
      let started = ContinuousClock.now
      let progressed = stepOnce(isCancelled: isCancelled)
      let elapsed = started.duration(to: .now).components
      telemetry.denoiseDuration += Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
      if !progressed { return }
    }
    if let eosIndex = finalizedPrefixEOSIndex, eosIndex <= targetIndex, remainingMasks > 0 {
      telemetry.stoppedEarlyAtEOS = true
    }
  }

  /// Runs the full denoising schedule to completion (or lossless early-stop on finalized prefix EOS
  /// or cancellation). Useful for offline/synthetic tests and batch inspection.
  func denoiseAll(isCancelled: () -> Bool = { Task.isCancelled }) {
    guard generationLength > 0 else { return }
    if !initialStepExecuted {
      _ = runInitialStep(isCancelled: isCancelled)
    }
    while remainingMasks > 0 {
      if finalizedPrefixEOSIndex != nil {
        telemetry.stoppedEarlyAtEOS = true
        return
      }
      if isCancelled() {
        telemetry.cancelled = true
        return
      }
      let started = ContinuousClock.now
      let progressed = stepOnce(isCancelled: isCancelled)
      let elapsed = started.duration(to: .now).components
      telemetry.denoiseDuration += Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
      if !progressed { return }
    }
  }

  /// Executes one active bidirectional denoising forward pass and unmasks scheduled positions.
  @discardableResult
  private func stepOnce(isCancelled: () -> Bool) -> Bool {
    guard remainingMasks > 0 else { return false }
    if isCancelled() {
      telemetry.cancelled = true
      return false
    }

    // Collect currently masked response slots (offsets into `canvas` are `promptLength + slot`).
    var maskedSlots: [Int] = []
    maskedSlots.reserveCapacity(remainingMasks)
    for slot in 0..<generationLength where masked[slot] {
      maskedSlots.append(slot)
    }
    guard !maskedSlots.isEmpty else { return false }

    // Determine transfer count or stochastic origin transfer probability.
    let transferCount: Int
    let originProbability: Double?
    if algorithm == .origin && temperature > 0 {
      guard stochasticStepIndex < totalSteps else { return false }
      let i = stochasticStepIndex
      stochasticStepIndex += 1
      if i >= totalSteps - 1 {
        transferCount = maskedSlots.count
        originProbability = nil
      } else {
        let t = 1.0 - (1.0 - eps) * (Double(i) / Double(totalSteps))
        let s = 1.0 - (1.0 - eps) * (Double(i + 1) / Double(totalSteps))
        transferCount = 0
        originProbability = max(0.0, min(1.0, 1.0 - s / t))
      }
    } else {
      guard nextScheduleCursor < activeSchedule.count else {
        // Defensive fallback: unmask all remaining slots so the loop always terminates.
        return unmaskSlots(maskedSlots, transferCount: maskedSlots.count, originProbability: nil)
      }
      let step = activeSchedule[nextScheduleCursor]
      nextScheduleCursor += 1
      transferCount = min(maskedSlots.count, step.transferCount)
      originProbability = nil
    }

    return unmaskSlots(maskedSlots, transferCount: transferCount, originProbability: originProbability)
  }

  private func unmaskSlots(
    _ maskedSlots: [Int],
    transferCount: Int,
    originProbability: Double?
  ) -> Bool {
    // 1. Full bidirectional forward pass over `[prompt..., canvas...]` and shifted-logit alignment.
    let input = MLXArray(canvas).reshaped(1, canvas.count)
    let rawLogits = model.forwardBidirectional(input)
    let shifted = NativeDreamDiffusionModel.shiftedLogits(rawLogits)
    telemetry.stepsExecuted += 1

    // 2. Gather shifted logits ONLY at currently masked canvas positions -> `[M, V]`.
    let maskPositions = maskedSlots.map { Int32(promptLength + $0) }
    let gatherIndices = MLXArray(maskPositions)
    let gathered = shifted[0, gatherIndices, 0...].asType(.float32)

    let maskCount = maskedSlots.count
    let vocabSize = gathered.dim(-1)

    // 3. Suppress `maskTokenID` to -inf so `<|mask|>` can never be predicted or emitted.
    let cleanLogits: MLXArray
    let maskIDInt = Int(maskTokenID)
    if maskIDInt >= 0 && maskIDInt < vocabSize {
      let maskColumn = broadcast(MLXArray(maskTokenID).reshaped(1, 1), to: [maskCount, 1])
      cleanLogits = putAlong(
        gathered,
        maskColumn,
        values: MLXArray.full([maskCount, 1], values: MLXArray(-Float.infinity)),
        axis: -1)
    } else {
      cleanLogits = gathered
    }

    // 4. Token prediction (`x0`) and confidence scores (`confidence`) in MLX to avoid copying
    //    `[M, V]` (~300 MB for 512 x 152K) onto the Swift heap.
    let predictedIDs: [Int32]
    let confidenceScores: [Float]

    if temperature <= 0 {
      let x0 = argMax(cleanLogits, axis: -1)
      let probs = softmax(cleanLogits, axis: -1, precise: true)
      let confArray = computeConfidence(probs: probs, chosen: x0, vocabSize: vocabSize)
      eval(x0, confArray)
      predictedIDs = x0.asArray(Int32.self)
      confidenceScores = confArray.asArray(Float.self)
    } else {
      var scaled = cleanLogits / MLXArray(temperature)
      if topK > 0 && topK < vocabSize {
        let kth = vocabSize - topK
        let partitionIdx = argPartition(scaled, kth: kth, axis: -1)[0..., kth..<(kth + 1)]
        let threshold = takeAlong(scaled, partitionIdx, axis: -1)
        scaled = MLX.where(scaled .< threshold, MLXArray(-Float.infinity), scaled)
      }
      if topP > 0 && topP < 1 {
        let order = argSort(-scaled, axis: -1)
        let sortedLogits = takeAlong(scaled, order, axis: -1)
        let sortedProbs = softmax(sortedLogits, axis: -1, precise: true)
        let cumulative = cumsum(sortedProbs, axis: -1) - sortedProbs
        let keepFirst = MLXArray.arange(vocabSize, dtype: .int32).reshaped(1, vocabSize) .== MLXArray(Int32(0))
        let drop = (cumulative .> MLXArray(topP)) .&& logicalNot(keepFirst)
        let filteredSorted = MLX.where(drop, MLXArray(-Float.infinity), sortedLogits)
        scaled = putAlong(scaled, order, values: filteredSorted, axis: -1)
      }
      // Deterministic seeded categorical sampling in MLX.
      let probs = softmax(scaled, axis: -1, precise: true)
      let seedKey = MLXRandom.key(UInt64(bitPattern: Int64(rng.nextUniform() * Float(Int32.max))) &* 0x9E37_79B9_7F4A_7C15 ^ UInt64(telemetry.stepsExecuted))
      let x0 = MLXRandom.categorical(scaled, axis: -1, key: seedKey).asType(.int32)
      let confArray = computeConfidence(probs: probs, chosen: x0, vocabSize: vocabSize)
      eval(x0, confArray)
      predictedIDs = x0.asArray(Int32.self)
      confidenceScores = confArray.asArray(Float.self)
    }

    // 5. Choose which masked slots unmask on this step.
    let chosenSlots: [Int]
    if let originProbability {
      var selected: [Int] = []
      for slot in maskedSlots {
        if Double(rng.nextUniform()) < originProbability {
          selected.append(slot)
        }
      }
      chosenSlots = selected
    } else if algorithmTemperature > 0 && transferCount < maskedSlots.count {
      let perturbed = confidenceScores.map { $0 + algorithmTemperature * rng.nextGumbel() }
      chosenSlots = NativeDreamDiffusionSchedule.selectTopConfidence(
        positions: maskedSlots, confidence: perturbed, transferCount: transferCount)
    } else {
      chosenSlots = NativeDreamDiffusionSchedule.selectTopConfidence(
        positions: maskedSlots, confidence: confidenceScores, transferCount: transferCount)
    }

    // Map slot -> index in `maskedSlots` for O(1) lookup.
    var slotToLocalIndex: [Int: Int] = Dictionary(minimumCapacity: maskedSlots.count)
    for (localIndex, slot) in maskedSlots.enumerated() {
      slotToLocalIndex[slot] = localIndex
    }
    for slot in chosenSlots {
      guard let localIndex = slotToLocalIndex[slot], masked[slot] else { continue }
      canvas[promptLength + slot] = predictedIDs[localIndex]
      masked[slot] = false
      remainingMasks -= 1
    }

    // Clear transient MLX graph buffers periodically on long multi-step generations.
    if telemetry.stepsExecuted % 32 == 0 {
      MLX.Memory.clearCache()
    }
    return true
  }

  private func computeConfidence(probs: MLXArray, chosen: MLXArray, vocabSize: Int) -> MLXArray {
    let maskCount = probs.dim(0)
    switch algorithm {
    case .entropy, .origin:
      // Negative Shannon entropy: sum_v p_v * log(p_v + 1e-10) (generation_utils.py:463).
      let epsilon = MLXArray(Float(1e-10))
      return (probs * log(probs + epsilon)).sum(axis: -1)
    case .maskgitPlus:
      return takeAlong(probs, chosen.reshaped(maskCount, 1), axis: -1).reshaped(maskCount)
    case .topkMargin:
      guard vocabSize >= 2 else {
        return takeAlong(probs, chosen.reshaped(maskCount, 1), axis: -1).reshaped(maskCount)
      }
      let kth = vocabSize - 2
      let top2Idx = argPartition(probs, kth: kth, axis: -1)[0..., kth...]
      let top2 = takeAlong(probs, top2Idx, axis: -1)
      return top2.max(axis: -1) - top2.min(axis: -1)
    }
  }
}

/// `TokenIteratorProtocol` adapter driving `NativeDreamDiffusionMachine` through Orvlet Engine's
/// standard token ring and guarded tool-call streaming pipelines.
///
/// - Runs step 0 in `init` and reports its duration as `promptPrefillTime`.
/// - Emits contiguous unmasked prefix tokens monotonically as they finalize.
/// - Yields the first finalized prefix EOS token so consuming loops (`NativeRingTokenLoop` and
///   `MLXLMCommon.generateTokenTask`) record `stopReason = .stop` and omit EOS text cleanly, then
///   halts without running any further denoising steps.
struct NativeDreamDiffusionIterator: TokenIteratorProtocol {
  let machine: NativeDreamDiffusionMachine
  var maxTokens: Int?
  var tokenCount = 0
  var promptPrefillTime: TimeInterval = 0

  private var nextEmitIndex = 0
  private var finished = false

  init(
    input: LMInput,
    model: any NativeDreamDiffusionForwarding,
    parameters: GenerateParameters,
    defaults: NativeDreamGenerationDefaults = .default,
    eosTokenIDs: Set<Int> = []
  ) throws {
    let promptIDs = input.text.tokens.asArray(Int32.self)
    guard !promptIDs.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "Dream diffusion requires a non-empty prompt.")
    }
    let genLength = Swift.max(0, parameters.maxTokens ?? defaults.steps)
    let totalLength = promptIDs.count + genLength
    guard totalLength <= model.contract.contextLimit else {
      throw CoreFailure(
        code: "invalid_input",
        message: "Prompt plus diffusion canvas exceeds context length: \(promptIDs.count) + \(genLength) > \(model.contract.contextLimit) tokens")
    }
    maxTokens = genLength
    machine = NativeDreamDiffusionMachine(
      model: model,
      promptTokens: promptIDs,
      generationLength: genLength,
      defaults: defaults,
      parameters: parameters,
      eosTokenIDs: eosTokenIDs)
    if genLength > 0 {
      _ = machine.runInitialStep()
      promptPrefillTime = machine.telemetry.prefillDuration
    }
  }

  mutating func discardGeneratedToken() {
    if tokenCount > 0 { tokenCount -= 1 }
  }

  mutating func next() -> Int? {
    guard !finished else { return nil }
    guard nextEmitIndex < machine.generationLength else {
      finished = true
      return nil
    }
    if Task.isCancelled {
      finished = true
      return nil
    }
    machine.resolveThrough(responseIndex: nextEmitIndex)
    if machine.telemetry.cancelled || Task.isCancelled {
      finished = true
      return nil
    }
    guard nextEmitIndex < machine.finalizedPrefixLength else {
      finished = true
      return nil
    }
    let token = machine.responseToken(at: nextEmitIndex)
    nextEmitIndex += 1
    tokenCount += 1
    if machine.eosTokenIDs.contains(token) {
      // Stop denoising immediately once the contiguous finalized prefix hits EOS.
      finished = true
    }
    return token
  }
}

extension NativeDreamDiffusionIterator {
  /// Features unavailable for whole-canvas iterative denoising diffusion decoding
  /// (specs/orvlet-engine-dream-diffusion-row-2988.md, section 5).
  static func refuseUnsupported(_ request: LocalInferenceRequest) throws {
    let note = "Dream / DiffuCoder denoises a full bidirectional canvas iteratively; this feature requires autoregressive single-step logit constraints."
    guard request.controls.isEmpty else {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "logit_bias, banned_strings and token_healing are unavailable for Dream diffusion models. " + note)
    }
    guard request.responseFormat == nil else {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "Structured output is unavailable for Dream diffusion models. " + note)
    }
    guard request.logprobs == nil, request.promptLogprobs == nil else {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "Log-probabilities are unavailable for Dream diffusion models. " + note)
    }
    guard request.prediction == nil else {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "Prompt-lookup prediction is unavailable for Dream diffusion decoding.")
    }
    guard request.thinkingBudget == nil, request.thinkingReserve == nil,
      !request.loopGuard, request.reasoningLoop == .off, !request.effectiveStrictThinking
    else {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "Thinking budgets and loop guards are unavailable for Dream diffusion models. " + note)
    }
    guard NativeDRYSettings(request.sampling) == nil else {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "DRY sampling is unavailable for Dream diffusion models. " + note)
    }
  }
}
