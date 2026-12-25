// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// Batch-invariant MLX inference (row 1691, specs/orvlet-engine-deepinfer-rows-1691-1694.md).
///
/// With the load setting on, a request's tokens and log-probabilities do not depend on which other
/// requests share its decode forwards. The technique follows DeepInfer's batch-invariant mode and
/// counter-based sampler (Apache-2.0; re-implemented for MLX, no code copied):
///
/// - Every decode step of a request runs through the batched cache view, including steps where it is
///   alone, so RoPE, attention and every reduction take the same path at every width.
/// - The load is qualified on this Mac: each distinct linear layer, embedding head and norm of the
///   model is run on one row inside widths 1 through the slot count, and its output for that row must
///   be bitwise identical at every width. A model whose kernels change with the width is refused.
/// - Prompt reuse is off for the load, so a request's prefill chunks depend only on its own prompt.
/// - Sampling draws from a counter-based generator: the random numbers for a token are a function of
///   the request seed and the token's absolute position only (Gumbel-max over the filtered
///   distribution), never of a shared generator state or of row order.
enum MLXBatchInvariance {
  /// The refusal when `model`'s kernels give a row different results at different batch widths.
  static func qualify(_ model: any LanguageModel, slots: Int) throws -> Report {
    guard let module = model as? Module else {
      throw CoreFailure(code: "unavailable_capability", message: "Batch-invariant results need an MLX module model.")
    }
    let width = min(max(slots, 2), 8)
    var seen = Set<String>()
    var probed = 0
    for (name, leaf) in module.leafModules().flattened() {
      guard let probe = Probe(leaf), seen.insert(probe.signature).inserted else { continue }
      if let reason = probe.mismatch(width: width) {
        throw CoreFailure(code: "unavailable_capability",
          message: "Batch-invariant results are not available for this model on this Mac: \(name) (\(probe.signature)) \(reason). Load it with Batch-invariant results off.")
      }
      probed += 1
    }
    guard probed > 0 else {
      throw CoreFailure(code: "unavailable_capability", message: "Batch-invariant results found no layer to qualify in this model.")
    }
    return Report(probedShapes: probed, width: width)
  }

  struct Report: Sendable, Equatable {
    let probedShapes: Int
    let width: Int
  }

  /// One row through a layer at every batch width.
  struct Probe {
    let signature: String
    let input: Int
    let dtype: DType
    let apply: (MLXArray) -> MLXArray

    init?(_ module: Module) {
      switch module {
      case let layer as QuantizedLinear:
        let (out, input) = layer.shape
        self.init(signature: "quantized \(input)x\(out) \(layer.bits)-bit g\(layer.groupSize) \(layer.mode)", input: input,
          dtype: layer.scales.dtype) { layer($0) }
      case let layer as Linear:
        let (out, input) = layer.shape
        self.init(signature: "linear \(input)x\(out) \(layer.weight.dtype)", input: input, dtype: layer.weight.dtype) { layer($0) }
      case let layer as QuantizedEmbedding:
        let dimensions = layer.scales.dim(0)
        let input = layer.weight.dim(1) * 32 / layer.bits
        self.init(signature: "quantized head \(input)x\(dimensions) \(layer.bits)-bit g\(layer.groupSize)", input: input,
          dtype: layer.scales.dtype) { layer.asLinear($0) }
      case let layer as Embedding:
        self.init(signature: "head \(layer.weight.dim(1))x\(layer.weight.dim(0)) \(layer.weight.dtype)", input: layer.weight.dim(1),
          dtype: layer.weight.dtype) { layer.asLinear($0) }
      case let layer as RMSNorm:
        self.init(signature: "rmsnorm \(layer.weight.dim(0)) \(layer.weight.dtype)", input: layer.weight.dim(0),
          dtype: layer.weight.dtype) { layer($0) }
      default:
        return nil
      }
    }

    init(signature: String, input: Int, dtype: DType, apply: @escaping (MLXArray) -> MLXArray) {
      self.signature = signature; self.input = input; self.dtype = dtype; self.apply = apply
    }

    /// Nil when row 0 is bitwise identical for widths 1...`width`, else what differed.
    func mismatch(width: Int) -> String? {
      let rows = MLXRandom.normal([width, 1, input], key: MLXRandom.key(1691)).asType(dtype)
      let reference = apply(rows[0..<1])
      eval(reference)
      for count in 2...width {
        let batched = apply(rows[0..<count])[0..<1]
        let equal = (batched .== reference).all()
        eval(equal)
        if !equal.item(Bool.self) { return "gives a row a different result at batch width \(count) than alone" }
      }
      return nil
    }
  }
}

/// Counter-based sampling for batch-invariant loads (row 1691). It runs as the last logit
/// processor of a request whose sampler is greedy: it applies the request's temperature, top-p, min-p
/// and top-k to the processed logits and adds Gumbel noise drawn from a key that depends only on the
/// seed and the absolute position of the token being sampled, so the argmax is a sample of the
/// filtered distribution that does not depend on other rows or on how many draws came before.
final class MLXCounterSampler: LogitProcessor, @unchecked Sendable {
  let seed: UInt64
  let temperature: Float
  let topP: Float
  let topK: Int
  let minP: Float
  private let lock = NSLock()
  private var position: Int

  /// `position`: the absolute position of the first sampled token (the prompt's token count).
  init(seed: UInt64, temperature: Float, topP: Float, topK: Int, minP: Float, position: Int) {
    self.seed = seed; self.temperature = temperature; self.topP = topP; self.topK = topK; self.minP = minP
    self.position = position
  }

  /// SplitMix64 finalizer: the counter-based key derivation.
  static func mix(_ value: UInt64) -> UInt64 {
    var z = value &+ 0x9E37_79B9_7F4A_7C15
    z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
    z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
    return z ^ (z >> 31)
  }

  /// The generator key for (seed, absolute position, draw index).
  static func key(seed: UInt64, position: Int, draw: Int = 0) -> MLXArray {
    MLXRandom.key(mix(mix(seed) ^ mix(UInt64(truncatingIfNeeded: position) &* 0x100000001B3) ^ UInt64(truncatingIfNeeded: draw)))
  }

  func prompt(_ prompt: MLXArray) {}

  func process(logits: MLXArray) -> MLXArray {
    let current = lock.withLock { position }
    return Self.perturbed(logits, seed: seed, position: current, temperature: temperature, topP: topP, topK: topK, minP: minP)
  }

  func didSample(token: MLXArray) { lock.withLock { position += 1 } }

  func copy() -> MLXCounterSampler {
    lock.withLock {
      MLXCounterSampler(seed: seed, temperature: temperature, topP: topP, topK: topK, minP: minP, position: position)
    }
  }

  /// Filtered log-probabilities divided by the temperature, plus the position's Gumbel noise.
  static func perturbed(_ logits: MLXArray, seed: UInt64, position: Int, temperature: Float, topP: Float, topK: Int,
    minP: Float) -> MLXArray {
    var logprobs = logSoftmax(logits.asType(.float32), axis: -1)
    let negative = MLXArray(-Float.infinity)
    if topP > 0 && topP < 1 {
      let order = argSort(logprobs, axis: -1)
      let sorted = takeAlong(logprobs, order, axis: -1)
      let cumulative = cumsum(exp(sorted), axis: -1)
      logprobs = putAlong(logprobs, order, values: MLX.where(cumulative .> (1 - topP), sorted, negative), axis: -1)
    }
    if minP > 0 {
      let threshold = logprobs.max(axis: -1, keepDims: true) + log(MLXArray(minP))
      logprobs = MLX.where(logprobs .>= threshold, logprobs, negative)
    }
    if topK > 0, topK < logprobs.dim(-1) {
      let dropped = argPartition(-logprobs, kth: topK - 1, axis: -1)[0..., topK...]
      logprobs = putAlong(logprobs, dropped, values: negative, axis: -1)
    }
    let noise = MLXRandom.gumbel(logprobs.shape, key: key(seed: seed, position: position))
    return logprobs * (1 / temperature) + noise
  }
}
