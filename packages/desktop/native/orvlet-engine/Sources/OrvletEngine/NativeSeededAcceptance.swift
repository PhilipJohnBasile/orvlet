// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// Seeded exact acceptance for the tree and block drafters (row 2138,
/// specs/dflash2-speculation.md, "Seeded exact acceptance"): plain decoding's draw for emission
/// index `i` of a seeded request is fed by the (i + 1)-th split of `MLXRandom.key(seed)` —
/// `GenerateParameters(seed:).sampler()` resolves exactly one split per sampled token — so the
/// draw is a pure function of (seed, position). This type reproduces that stream outside the
/// library sampler, caches each split's key so a position can be re-sampled from exact logits
/// after a chain re-verify, and never touches the draft side: acceptance compares the draft token
/// against the target's own sample, and the correction and bonus tokens are the same sample. Both
/// drafters therefore emit exactly the tokens plain decoding of the same seed emits.
final class NativeSeededAcceptance {
  private let state: MLXRandom.RandomState
  private let temperature: Float
  private let topP: Float
  private let topK: Int
  private let minP: Float
  /// `GenerateParameters.sampler()`'s TopPSampler branch: any set filter selects it.
  private let usesFilters: Bool
  /// One key per emission index, in emission order: `key(for: i)` is the (i + 1)-th split of
  /// `MLXRandom.key(seed)` — plain decoding's stream — generated on demand and cached so a round
  /// may visit (and re-derive) positions beyond what it has emitted without desyncing the stream.
  private var keys: [MLXArray] = []
  /// Keyed draws consumed so far — diagnostics for the byte-identity tests (row 2138).
  private(set) var draws = 0

  private func key(for index: Int) -> MLXArray {
    precondition(index >= 0, "emission index \(index)")
    while keys.count <= index { keys.append(state.next()) }
    return keys[index]
  }

  /// Draws are consumed only for temperature above 0; callers gate on a seeded, sampled request
  /// (a seeded greedy request never reads the sampler, row 2137).
  init(parameters: GenerateParameters) {
    precondition(parameters.temperature > 0, "the seeded acceptance only draws for sampled requests")
    state = MLXRandom.RandomState(seed: parameters.seed ?? 0)
    temperature = parameters.temperature
    topP = parameters.topP
    topK = parameters.topK
    minP = parameters.minP
    usesFilters = (topP > 0 && topP < 1) || topK > 0 || minP > 0
  }

  /// The target's own sample for the next emitted position (sequential callers, DFlash 2): one
  /// key split consumed, exactly as the library sampler consumes it for plain decoding.
  func sampleNext(_ logits: MLXArray) -> Int {
    sample(logits, at: keys.count)
  }

  /// The target's own sample for an explicit emission index: the draft tree walks rows in path
  /// order (= emission order) and may visit a row it never emits, so it names its positions.
  func sample(_ logits: MLXArray, at index: Int) -> Int {
    draws += 1
    return Self.token(logits, key: key(for: index), temperature: temperature, topP: topP, topK: topK,
      minP: minP, usesFilters: usesFilters)
  }

  /// Re-derives the sample of an emission index from this round's exact (chain) logits. No new
  /// split is consumed when the key exists, so the emission stream stays aligned with plain's.
  func resample(_ index: Int, from logits: MLXArray) -> Int {
    precondition(index >= 0, "emission index \(index)")
    return Self.token(logits, key: key(for: index), temperature: temperature, topP: topP, topK: topK,
      minP: minP, usesFilters: usesFilters)
  }

  /// Replicates `GenerateParameters.sampler()` (MLXLMCommon Evaluate.swift) token-for-token: the
  /// TopPSampler branch runs its own logSoftmax and top-p → min-p → top-k filter order, the
  /// categorical branch feeds the raw logits, and both end in the same `MLXRandom.categorical`
  /// over this key. Plain decoding and the speculative paths therefore read the same draw.
  static func token(_ logits: MLXArray, key: MLXArray, temperature: Float, topP: Float, topK: Int,
    minP: Float, usesFilters: Bool
  ) -> Int {
    // The library samplers always see a [1, V] row; normalizing keeps `categorical`'s random
    // value layout identical to theirs whatever slice shape a caller passes.
    let row = logits.ndim == 1 ? logits.reshaped(1, logits.dim(0)) : logits
    if temperature <= 0 { return Int(argMax(row, axis: -1).asType(.int32).item(Int32.self)) }
    let sample: MLXArray
    if usesFilters {
      var logprobs = row
      if logprobs.dtype == .bfloat16 { logprobs = logprobs.asType(.float32) }
      logprobs = logSoftmax(logprobs, axis: -1)
      let negative = MLXArray(-Float.infinity)
      if topP > 0 && topP < 1 {
        let order = argSort(logprobs, axis: -1)
        let sorted = takeAlong(logprobs, order, axis: -1)
        let cumulative = cumsum(exp(sorted), axis: -1)
        logprobs = putAlong(logprobs, order, values: MLX.where(cumulative .> (1 - MLXArray(topP)), sorted, negative),
          axis: -1)
      }
      if minP > 0 {
        let threshold = logprobs.max(axis: -1, keepDims: true) + log(MLXArray(minP))
        logprobs = MLX.where(logprobs .>= threshold, logprobs, negative)
      }
      if topK > 0, topK < logprobs.dim(-1) {
        let dropped = argPartition(-logprobs, kth: topK - 1, axis: -1)[0..., topK...]
        logprobs = putAlong(logprobs, dropped, values: negative, axis: -1)
      }
      sample = categorical(logprobs * (1 / MLXArray(temperature)), axis: -1, key: key)
    } else {
      sample = categorical(row * (1 / MLXArray(temperature)), axis: -1, key: key)
    }
    return Int(sample.asType(.int32).item(Int32.self))
  }
}
