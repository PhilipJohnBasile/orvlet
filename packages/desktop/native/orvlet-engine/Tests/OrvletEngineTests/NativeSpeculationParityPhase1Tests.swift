// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Phase 1 speculation parity verification:
/// - Parity A/B: stateful `LogitProcessor` (structured-output / tool-call grammar FSM) composes
///   inside `NativeDFlashSampling` so every verify row and emitted token calls `didSample(token:)`,
///   MTP appends `toolConstraint`, and DFlash 2 admits unforced tool-protocol thinking.
/// - Parity C: GPU-side `NativeDFlashAcceptance.sampledOnGPU` matches CPU `sampled` without copying
///   full `[K + 1, V]` Float32 probability tensors to CPU, and handles all-masked candidates cleanly.
/// - Parity D: `NativeAsymmetricKVCache.trim(_:)` and `NativeSnapMLACache.trim(_:)` decrement
///   `tailCount` without flushing unquantized tail tokens into quantized history.
@Suite(.serialized)
struct NativeSpeculationParityPhase1Tests {
  init() { MetalLibraryAnchor.register }

  private final class SequenceFSMProcessor: LogitProcessor, @unchecked Sendable {
    let sequence: [Int]
    private var step: Int
    private let lock = NSLock()

    init(sequence: [Int], step: Int = 0) {
      self.sequence = sequence
      self.step = step
    }

    func copy() -> SequenceFSMProcessor {
      lock.withLock { SequenceFSMProcessor(sequence: sequence, step: step) }
    }

    func prompt(_ prompt: MLXArray) {}

    func process(logits: MLXArray) -> MLXArray {
      let current = lock.withLock { step }
      guard current < sequence.count else { return logits }
      let allowed = sequence[current]
      let vocab = logits.dim(-1)
      var masked = Array(repeating: -Float.infinity, count: vocab)
      if allowed < vocab {
        masked[allowed] = 0
      }
      let rowMask = MLXArray(masked).reshaped(1, vocab).asType(logits.dtype)
      return logits + rowMask
    }

    func didSample(token: MLXArray) {
      let value = token.reshaped(-1)[0].item(Int.self)
      lock.withLock {
        if step < sequence.count && value == sequence[step] {
          step += 1
        }
      }
    }
  }

  private final class ConstantVocabTarget: NativeDFlashTarget {
    let vocab: Int
    let featureWidth: Int
    var offset = 0
    private var lastRows = 0

    init(vocab: Int = 32, featureWidth: Int = 8) {
      self.vocab = vocab
      self.featureWidth = featureWidth
    }

    func forward(_ tokens: [Int]) throws -> (logits: MLXArray, features: MLXArray?) {
      offset += tokens.count
      lastRows = tokens.count
      // Uniform logits slightly preferring token 0 so ONLY an advancing FSM can emit sequence[0..N].
      var raw = Array(repeating: Float(0.0), count: tokens.count * vocab)
      for r in 0 ..< tokens.count { raw[r * vocab] = 2.0 }
      let logits = MLXArray(raw).reshaped(tokens.count, vocab)
      let features = MLXArray.zeros([tokens.count, featureWidth], dtype: .float32)
      return (logits, features)
    }

    func rollback(keeping kept: Int) throws {
      offset -= max(0, lastRows - kept)
    }

    func embed(_ tokens: MLXArray) -> MLXArray { MLXArray.zeros([1, tokens.dim(-1), featureWidth]) }
    func head(_ hidden: MLXArray) -> MLXArray { MLXArray.zeros([1, hidden.dim(-2), vocab]) }
  }

  private final class AdversarialFixedDrafter: NativeDFlashDrafter {
    let blockSize = 4
    var contextLength = 0
    let proposedToken: Int

    init(proposedToken: Int = 0) { self.proposedToken = proposedToken }

    func commit(_ features: MLXArray) throws {
      contextLength += features.dim(0)
    }

    func propose(anchor: Int, target: NativeDFlashTarget) throws -> NativeDFlashProposalScores {
      // Deliberately propose token `proposedToken` (which the FSM forbids at later steps) alongside
      // a few other candidates so verify must advance the FSM per row and emit the exact sequence.
      let cands = [proposedToken, 1, 2, 3]
      let unary: [Float] = [3.0, 0.5, 0.2, 0.1]
      let positions = blockSize - 1
      let edges: [[[Float]]] = (0 ..< positions).map { pos in
        pos == 0 ? [[0, 0, 0, 0]] : Array(repeating: [0, 0, 0, 0], count: cands.count)
      }
      return NativeDFlashProposalScores(
        candidates: Array(repeating: cands, count: positions),
        unary: Array(repeating: unary, count: positions),
        edges: edges)
    }
  }

  @Test func statefulFSMProcessorAdvancesAcrossDFlashVerifyRowsAndRounds() throws {
    let expected = [7, 13, 2, 19, 5, 29, 11, 4]
    let fsm = SequenceFSMProcessor(sequence: expected)
    let parameters = GenerateParameters(maxTokens: expected.count, temperature: 0)
    let sampling = NativeDFlashSampling(parameters: parameters, processor: fsm)

    // First verify `penalized(..., extending:)` advances per verify row.
    let raw = MLXArray.zeros([3, 32], dtype: .float32)
    let maskedRows = sampling.penalized(raw, extending: [7, 13])
    let rowArgmax = argMax(maskedRows, axis: -1).asArray(Int.self)
    #expect(rowArgmax == [7, 13, 2], "Each verify row must see the FSM state advanced by preceding draft tokens")

    // Now run full DFlash iterator with an adversarial drafter (greedy and sampled).
    for temperature: Float in [0.0, 0.8] {
      let target = ConstantVocabTarget(vocab: 32)
      let drafter = AdversarialFixedDrafter(proposedToken: 0)
      let params = GenerateParameters(maxTokens: expected.count, temperature: temperature)
      let iterSampling = NativeDFlashSampling(parameters: params, processor: SequenceFSMProcessor(sequence: expected))
      var iterator = try NativeDFlashIterator(
        prompt: [1, 2, 3],
        target: target,
        drafter: drafter,
        sampling: iterSampling,
        seed: 2026,
        maxTokens: expected.count)
      var emitted: [Int] = []
      while let tok = iterator.next() { emitted.append(tok) }
      #expect(emitted == expected, "DFlash iterator (T=\(temperature)) must advance stateful FSM on every emitted token")
    }
  }

  @Test func candidateDistributionNeverProducesNaNWhenAllCandidatesAreMasked() {
    let sampling = NativeDFlashSampling(temperature: 0.7)
    let q = sampling.candidateDistribution([-.infinity, -.infinity, -.infinity, -.infinity])
    #expect(q.count == 4)
    #expect(q.allSatisfy { $0.isFinite && $0 > 0 })
    let sum = q.reduce(0, +)
    #expect(abs(sum - 1.0) < 1e-5)
  }

  @Test func gpuSampledAcceptanceMatchesCPUAcrossRejectionBonusAndZeroResidualEdgeCases() {
    let vocab = 128
    var rngA = NativeDFlashRandom(seed: 0xC0FFEE_2026)
    var rngB = NativeDFlashRandom(seed: 0xC0FFEE_2026)
    MLXRandom.seed(42)

    for round in 0 ..< 40 {
      let k = (round % 4) + 1
      let logits = MLXRandom.normal([k + 1, vocab]) * Float(1.2)
      let probs = softmax(logits, axis: -1)
      eval(probs)
      let cpuRows: [[Float]] = (0 ... k).map { probs[$0].asArray(Float.self) }

      var draft: [Int] = []
      var candidates: [[Int]] = []
      var proposal: [[Float]] = []
      for r in 0 ..< k {
        let cands = [(round * 7 + r * 3) % vocab, (round * 11 + r * 5 + 1) % vocab, (r + 17) % vocab, (r + 31) % vocab]
        var dedup: [Int] = []
        for id in cands where !dedup.contains(id) { dedup.append(id) }
        // Every 5th round, force q >= p on all candidates to exercise the zero-mass residual fallback!
        let q: [Float]
        if round % 5 == 0 {
          q = Array(repeating: 1.0 / Float(dedup.count), count: dedup.count)
        } else {
          let rawQ = dedup.enumerated().map { Float($0.offset + 1) }
          let total = rawQ.reduce(0, +)
          q = rawQ.map { $0 / total }
        }
        candidates.append(dedup)
        proposal.append(q)
        draft.append(dedup[r % dedup.count])
      }

      let cpuOutcome = NativeDFlashAcceptance.sampled(
        draft: draft,
        candidates: candidates,
        proposal: proposal,
        target: { cpuRows[$0] },
        random: &rngA)
      let gpuOutcome = NativeDFlashAcceptance.sampledOnGPU(
        draft: draft,
        candidates: candidates,
        proposal: proposal,
        probabilities: probs,
        random: &rngB)

      #expect(gpuOutcome == cpuOutcome, "GPU sampled acceptance diverged from CPU reference on round \(round)")
    }

    // Explicit edge-uniform check: 0.0 and 0.9999999 on sparse weights.
    var sparse = Array(repeating: Float(0), count: 64)
    sparse[5] = 0.25
    sparse[42] = 0.75
    let sparseArray = MLXArray(sparse)
    #expect(NativeDFlashAcceptance.drawOnGPU(weights: sparseArray, uniform: 0.0) == 5)
    #expect(NativeDFlashAcceptance.drawOnGPU(weights: sparseArray, uniform: 0.99999994) == 42)
    #expect(NativeDFlashAcceptance.drawOnGPU(weights: MLXArray.zeros([64], dtype: .float32), uniform: 0.5) == nil)
  }

  @Test func mtpComponentsAppendToolConstraintAfterMask() throws {
    let parameters = GenerateParameters(temperature: 0, seed: 7)
    let fsm1 = SequenceFSMProcessor(sequence: [5])
    let fsm2 = SequenceFSMProcessor(sequence: [5])
    let comps = NativeMTPGeneration.components(parameters: parameters, promptTokens: [1, 2], mask: fsm1, toolConstraint: fsm2)
    let combined = try #require(comps.logitProcessor(parameters: parameters))
    let out = combined.process(logits: MLXArray.zeros([1, 16], dtype: .float32)).asArray(Float.self)
    #expect(out[5] == 0)
    #expect(out[0] == -.infinity)
  }

  @Test func asymmetricKVCacheTrimDoesNotFlushTailOnSpeculativeRollback() {
    MLXRandom.seed(101)
    let precision = AsymmetricKVPrecision(keyBits: 8, valueBits: 4, valueQuantMode: .affine, groupSize: 32)
    let cache = NativeAsymmetricKVCache(precision: precision)
    let refCache = NativeAsymmetricKVCache(precision: precision)

    // Populate 64-token quantized history identically on both caches.
    let prefillK = MLXRandom.normal([1, 2, 64, 64]).asType(.float16)
    let prefillV = MLXRandom.normal([1, 2, 64, 64]).asType(.float16)
    let prefillQ = MLXRandom.normal([1, 4, 64, 64]).asType(.float16)
    eval(prefillK, prefillV, prefillQ)
    let _ = cache.updateAndAttend(queries: prefillQ, keys: prefillK, values: prefillV, scale: 0.125, mask: .causal)
    let _ = refCache.updateAndAttend(queries: prefillQ, keys: prefillK, values: prefillV, scale: 0.125, mask: .causal)
    #expect(cache.quantizedOffset == 64)
    #expect(cache.tailCount == 0)

    // Append 4 decode tokens into the unquantized FP16 tail, keeping only the first 2 on reference.
    var stepKs: [MLXArray] = []
    var stepVs: [MLXArray] = []
    for i in 0 ..< 4 {
      let q = MLXRandom.normal([1, 4, 1, 64]).asType(.float16)
      let k = MLXRandom.normal([1, 2, 1, 64]).asType(.float16)
      let v = MLXRandom.normal([1, 2, 1, 64]).asType(.float16)
      eval(q, k, v)
      stepKs.append(k); stepVs.append(v)
      _ = cache.updateAndAttend(queries: q, keys: k, values: v, scale: 0.125, mask: .none)
      if i < 2 {
        _ = refCache.updateAndAttend(queries: q, keys: k, values: v, scale: 0.125, mask: .none)
      }
    }
    #expect(cache.quantizedOffset == 64)
    #expect(cache.tailCount == 4)

    // Forced-wrong-draft rollback: drop the last 2 tail tokens WITHOUT flushing the tail!
    let trimmed = cache.trim(2)
    #expect(trimmed == 2)
    #expect(cache.offset == 66)
    #expect(cache.quantizedOffset == 64, "trim(2) within tail must not flush unquantized tail into quantized history")
    #expect(cache.tailCount == 2)

    // Next decode step must match the reference cache that never saw the 2 rejected tokens!
    let nextQ = MLXRandom.normal([1, 4, 1, 64]).asType(.float16)
    let nextK = MLXRandom.normal([1, 2, 1, 64]).asType(.float16)
    let nextV = MLXRandom.normal([1, 2, 1, 64]).asType(.float16)
    eval(nextQ, nextK, nextV)
    let rolledOut = cache.updateAndAttend(queries: nextQ, keys: nextK, values: nextV, scale: 0.125, mask: .none)
    let refOut = refCache.updateAndAttend(queries: nextQ, keys: nextK, values: nextV, scale: 0.125, mask: .none)
    eval(rolledOut, refOut)
    let maxDiff = MLX.max(MLX.abs(rolledOut.asType(.float32) - refOut.asType(.float32))).item(Float.self)
    #expect(maxDiff == 0.0, "Non-flushing rollback must be bit-identical to reference cache (diff=\(maxDiff))")

    // Trim crossing tail into quantized history must drop tail then quantizedOffset cleanly.
    let crossTrimmed = cache.trim(5)
    #expect(crossTrimmed == 5)
    #expect(cache.tailCount == 0)
    #expect(cache.quantizedOffset == 62)
    #expect(cache.offset == 62)
  }

  @Test func snapMLACacheTrimDoesNotFlushTailOnSpeculativeRollback() {
    MLXRandom.seed(202)
    let precision = AsymmetricKVPrecision(keyBits: 8, valueBits: 4, valueQuantMode: .affine, groupSize: 64)
    let cache = NativeSnapMLACache(kvLoraRank: 128, qkRopeHeadDim: 32, precision: precision)
    let refCache = NativeSnapMLACache(kvLoraRank: 128, qkRopeHeadDim: 32, precision: precision)

    let prefillLat = MLXRandom.normal([1, 1, 64, 128]).asType(.float16)
    let prefillRope = MLXRandom.normal([1, 1, 64, 32]).asType(.float16)
    let prefillKeys = concatenated([prefillLat, prefillRope], axis: -1)
    let prefillQ = MLXRandom.normal([1, 4, 64, 160]).asType(.float16)
    eval(prefillLat, prefillRope, prefillKeys, prefillQ)
    _ = cache.updateAndAttend(queries: prefillQ, keys: prefillKeys, values: prefillLat, scale: 0.08, mask: .causal)
    _ = refCache.updateAndAttend(queries: prefillQ, keys: prefillKeys, values: prefillLat, scale: 0.08, mask: .causal)
    #expect(cache.quantizedOffset == 64)
    #expect(cache.tailCount == 0)

    for i in 0 ..< 4 {
      let q = MLXRandom.normal([1, 4, 1, 160]).asType(.float16)
      let lat = MLXRandom.normal([1, 1, 1, 128]).asType(.float16)
      let rope = MLXRandom.normal([1, 1, 1, 32]).asType(.float16)
      let k = concatenated([lat, rope], axis: -1)
      eval(q, lat, rope, k)
      _ = cache.updateAndAttend(queries: q, keys: k, values: lat, scale: 0.08, mask: .none)
      if i < 2 {
        _ = refCache.updateAndAttend(queries: q, keys: k, values: lat, scale: 0.08, mask: .none)
      }
    }
    #expect(cache.quantizedOffset == 64)
    #expect(cache.tailCount == 4)

    let trimmed = cache.trim(2)
    #expect(trimmed == 2)
    #expect(cache.quantizedOffset == 64, "SnapMLA trim within tail must not flush unquantized tail")
    #expect(cache.tailCount == 2)
    #expect(cache.offset == 66)

    let nextQ = MLXRandom.normal([1, 4, 1, 160]).asType(.float16)
    let nextLat = MLXRandom.normal([1, 1, 1, 128]).asType(.float16)
    let nextRope = MLXRandom.normal([1, 1, 1, 32]).asType(.float16)
    let nextK = concatenated([nextLat, nextRope], axis: -1)
    eval(nextQ, nextLat, nextRope, nextK)
    let rolledOut = cache.updateAndAttend(queries: nextQ, keys: nextK, values: nextLat, scale: 0.08, mask: .none)
    let refOut = refCache.updateAndAttend(queries: nextQ, keys: nextK, values: nextLat, scale: 0.08, mask: .none)
    eval(rolledOut, refOut)
    let maxDiff = MLX.max(MLX.abs(rolledOut.asType(.float32) - refOut.asType(.float32))).item(Float.self)
    #expect(maxDiff == 0.0, "Non-flushing SnapMLA rollback must be bit-identical to reference cache (diff=\(maxDiff))")

    let crossTrimmed = cache.trim(5)
    #expect(crossTrimmed == 5)
    #expect(cache.tailCount == 0)
    #expect(cache.quantizedOffset == 62)
  }
}
