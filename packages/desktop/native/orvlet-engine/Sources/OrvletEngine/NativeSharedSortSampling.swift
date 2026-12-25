// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// One vocabulary sort for top-p, min-p and top-k together (specs/orvlet-engine-flint-sampling-row-2182.md), after the idea of
// recursive-oss/rec pull request 23 (clean-room).

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// The pinned `TopPSampler` sorts the vocabulary for top-p and then partitions it again for top-k. The survivors of top-p and min-p are
/// a prefix of the probability ranking, so top-k is the same ranking cut at `k`: this processor sorts once, builds all three masks on
/// the sorted order, scatters the kept log-probabilities back once, and leaves temperature and the draw to `CategoricalSampler`.
/// `filters` is nil when fewer than two filters would run (nothing to share), and the library path is used unchanged.
struct NativeSharedSortProcessor: LogitProcessor {
  struct Filters: Equatable, Sendable {
    let topP: Float?
    let minP: Float?
    let topK: Int?

    init?(_ parameters: GenerateParameters) {
      topP = parameters.topP > 0 && parameters.topP < 1 ? parameters.topP : nil
      minP = parameters.minP > 0 ? parameters.minP : nil
      topK = parameters.topK > 0 ? parameters.topK : nil
      guard parameters.temperature > 0, [topP != nil, minP != nil, topK != nil].filter({ $0 }).count >= 2, topP != nil
      else { return nil }
    }
  }

  let filters: Filters
  /// Vocabulary sorts performed (tests count them).
  nonisolated(unsafe) static var sortCount = 0

  /// `parameters` with the filters this processor now applies switched off, so the library sampler only draws.
  static func neutralized(_ parameters: GenerateParameters) -> GenerateParameters {
    var next = parameters
    next.topP = 1; next.minP = 0; next.topK = 0
    return next
  }

  func prompt(_ prompt: MLXArray) {}
  func didSample(token: MLXArray) {}
  func copy() -> NativeSharedSortProcessor { self }

  func process(logits: MLXArray) -> MLXArray {
    let logprobs = logSoftmax(logits.dtype == .bfloat16 ? logits.asType(.float32) : logits)
    let vocabulary = logprobs.dim(-1)
    Self.sortCount += 1
    let order = argSort(logprobs, axis: -1)
    let sorted = takeAlong(logprobs, order, axis: -1)
    var keep = MLXArray(true)
    if let topP = filters.topP { keep = keep .&& (cumsum(exp(sorted), axis: -1) .> (1 - topP)) }
    if let minP = filters.minP {
      keep = keep .&& (sorted .>= (sorted[.ellipsis, (vocabulary - 1)...] + Float(Foundation.log(Double(minP)))))
    }
    if let topK = filters.topK, topK < vocabulary { keep = keep .&& (MLX.arange(vocabulary, dtype: .int32) .>= Int32(vocabulary - topK)) }
    let filtered = MLX.where(keep, sorted, MLXArray(-Float.infinity))
    return putAlong(logprobs, order, values: filtered, axis: -1)
  }
}
