// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Streaming cross-entropy accumulator for teacher-forced next-token logits. Callers provide raw
/// model logits and the exact next token from the fixed evaluation sample; no generation sampler is
/// involved (specs/quantization-matrix-v153-row-1097.md).
struct QuantizationPerplexityAccumulator: Sendable {
  private(set) var scoredTokens = 0
  private var negativeLogLikelihood = 0.0

  static func targetToken(_ tokens: [Int], position: Int) -> Int? {
    tokens.indices.contains(position) && position > 0 ? tokens[position] : nil
  }

  mutating func score(logits: [Float], targetToken: Int) throws {
    guard !logits.isEmpty, logits.indices.contains(targetToken) else {
      throw invalid("The evaluation scorer returned logits without the requested target token.")
    }
    guard logits.allSatisfy({ !$0.isNaN && $0 != .infinity }) else {
      throw invalid("The evaluation scorer returned invalid logits.")
    }
    let maximum = logits.max() ?? -.infinity
    guard maximum.isFinite, logits[targetToken].isFinite else {
      throw invalid("The evaluation scorer returned no finite probability for a target token.")
    }
    let normalizer = Double(maximum) + log(logits.reduce(0.0) { partial, value in
      partial + (value == -.infinity ? 0 : exp(Double(value - maximum)))
    })
    let loss = normalizer - Double(logits[targetToken])
    guard normalizer.isFinite, loss.isFinite, loss >= 0 else {
      throw invalid("The evaluation scorer returned an invalid token loss.")
    }
    negativeLogLikelihood += loss
    scoredTokens += 1
  }

  /// A token loss the native runtime already computed from unmodified logits
  /// (`lab_gguf_score_tokens`): `logsumexp(logits) - logits[target]`.
  mutating func add(loss: Double) throws {
    guard loss.isFinite, loss >= 0 else { throw invalid("The evaluation scorer returned an invalid token loss.") }
    negativeLogLikelihood += loss
    scoredTokens += 1
  }

  func measurement(corpusRevision: String) throws -> QuantizationPerplexityMeasurement {
    guard !corpusRevision.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      corpusRevision.utf8.count <= 64, scoredTokens > 0 else {
      throw invalid("A perplexity measurement needs a corpus revision and at least one scored token.")
    }
    let mean = negativeLogLikelihood / Double(scoredTokens)
    let perplexity = exp(mean)
    guard mean.isFinite, perplexity.isFinite else {
      throw invalid("The evaluation sample produced an unrepresentable perplexity.")
    }
    return QuantizationPerplexityMeasurement(corpusRevision: corpusRevision, scoredTokens: scoredTokens,
      meanNegativeLogLikelihood: mean, perplexity: perplexity)
  }

  private func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "provider_failure", message: message)
  }
}

struct QuantizationPerplexityMeasurement: Codable, Sendable, Equatable {
  let corpusRevision: String
  let scoredTokens: Int
  let meanNegativeLogLikelihood: Double
  let perplexity: Double
}
