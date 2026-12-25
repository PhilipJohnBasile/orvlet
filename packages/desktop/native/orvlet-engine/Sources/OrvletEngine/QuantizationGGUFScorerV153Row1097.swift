// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Foundation

/// The fixed sample's tokens and their measured perplexity for one artifact.
struct QuantizationSampleScore: Sendable, Equatable {
  let tokens: [Int]
  let measurement: QuantizationPerplexityMeasurement
}

extension NativeGGUFModel {
  /// Teacher-forced perplexity of the fixed evaluation sample (specs/quantization-matrix-v153-row-1097.md).
  /// Runs in its own ephemeral context: no sampler, no retained chat cache.
  func scoreQuantizationSample(contextLimit: Int) async throws -> QuantizationSampleScore {
    let tokens = Array(try tokenize(QuantizationEvaluationSampleV153Row1097.text, addSpecial: true, parseSpecial: false)
      .prefix(QuantizationEvaluationSampleV153Row1097.maximumScoredTokens))
    guard tokens.count >= 2 else {
      throw CoreFailure(code: "unavailable_capability", message: "The selected model tokenizer produced too few evaluation tokens.")
    }
    guard tokens.count <= contextLimit else {
      throw CoreFailure(code: "context_too_large", message: "The selected model context is too short for the quantization evaluation sample.")
    }
    let control = try GGUFControl()
    let input = tokens.map { Int32(clamping: $0) }
    let producer = Task.detached(priority: .userInitiated) { [self] in try await GGUFThreads.run { [self] in
      var error = [CChar](repeating: 0, count: 2048)
      var losses = [Double](repeating: 0, count: input.count - 1)
      let status = lab_gguf_score_tokens(pointer, input, input.count, control.pointer, &losses, &error, error.count)
      switch status {
      case 0: break
      case 1: throw CancellationError()
      case 2: throw CoreFailure(code: "invalid_input", message: NativeGGUFModel.message(error))
      default: throw CoreFailure(code: "provider_failure", message: NativeGGUFModel.message(error))
      }
      var accumulator = QuantizationPerplexityAccumulator()
      for loss in losses { try accumulator.add(loss: loss) }
      return accumulator
    } }
    let accumulator = try await withTaskCancellationHandler {
      let value = try await producer.value
      try Task.checkCancellation()
      return value
    } onCancel: { control.cancel() }
    return QuantizationSampleScore(tokens: tokens,
      measurement: try accumulator.measurement(corpusRevision: QuantizationEvaluationSampleV153Row1097.revision))
  }
}
