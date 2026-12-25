// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// Fixed, local-only text scored identically for each selected quantization artifact.
enum QuantizationEvaluationSampleV153Row1097 {
  static let revision = "orvlet-plain-prose-v1"
  static let maximumScoredTokens = 256
  static let forwardChunk = 64
  static let text = """
    A small observatory stands beside a quiet lake. Each evening, the keeper opens the roof and records the position of the stars. Clouds sometimes cover the sky, so the notebook also records the weather and the time. Years later, another observer can compare those notes and see how the seasons changed.

    The town library moved into an old station after the last train stopped running. The waiting room became a reading area, and the platform became a garden. Volunteers kept the original clock above the door. Children visit on Saturdays to borrow books, repair bicycles, and learn how the station once connected nearby villages.

    A field researcher carries a paper map, a pencil, and a small radio. Before leaving the trail, she writes down the route and the expected return time. At each crossing she checks the river level and marks the safest path. These simple records help the next group plan carefully when the weather changes.

    The market opens shortly after sunrise. Farmers place apples, beans, bread, and flowers on wooden tables. Buyers walk slowly through the rows and ask where each crop was grown. At noon, the sellers pack what remains and share a meal beneath the trees. The square is swept clean before evening.

    In winter, the mountain path is closed when fresh snow hides its edges. Rangers measure the depth near the bridge and inspect the signs along the route. They reopen the path only after the slope is stable. Visitors are asked to stay with the marked trail and carry enough water for the return journey.

    A repair shop keeps a record of every tool it lends. The owner writes the tool name, the borrower's initials, and the date on a card. When the tool returns, the card goes back into a drawer. The routine is simple, but it prevents confusion and helps the shop replace worn equipment before it fails.
    """

  static func tokens(_ tokenizer: any Tokenizer, limit: Int = maximumScoredTokens) throws -> [Int] {
    guard (2...maximumScoredTokens).contains(limit) else {
      throw CoreFailure(code: "invalid_input", message: "The evaluation token limit is outside the supported range.")
    }
    let ids = Array(tokenizer.encode(text: text, addSpecialTokens: true).prefix(limit))
    guard ids.count >= 2 else {
      throw CoreFailure(code: "unavailable_capability", message: "The selected model tokenizer produced too few evaluation tokens.")
    }
    return ids
  }
}

/// Direct next-token scoring for an MLX language model. The model sees the preceding tokens in its
/// normal cache; each output row is scored against the next token from the fixed sample.
enum QuantizationMLXScorerV153Row1097 {
  static func score(context: ModelContext, contextLimit: Int, tokens selectedTokens: [Int]? = nil) throws -> QuantizationSampleScore {
    let tokens = try selectedTokens ?? QuantizationEvaluationSampleV153Row1097.tokens(context.tokenizer)
    guard (2...QuantizationEvaluationSampleV153Row1097.maximumScoredTokens).contains(tokens.count) else {
      throw CoreFailure(code: "invalid_input", message: "The selected quantization sample token sequence is outside the supported range.")
    }
    guard tokens.count <= contextLimit else {
      throw CoreFailure(code: "context_too_large", message: "The selected model context is too short for the quantization evaluation sample.")
    }
    var accumulator = QuantizationPerplexityAccumulator()
    let parameters = GenerateParameters(maxTokens: 1, temperature: 1)
    let cache = try context.model.newCache(parameters: parameters)
    guard !cache.isEmpty else {
      throw CoreFailure(code: "unavailable_capability", message: "The selected MLX model did not provide a language-model cache for evaluation.")
    }
    for start in stride(from: 0, to: tokens.count - 1, by: QuantizationEvaluationSampleV153Row1097.forwardChunk) {
      try Task.checkCancellation()
      let end = min(tokens.count - 1, start + QuantizationEvaluationSampleV153Row1097.forwardChunk)
      let input = MLXArray(tokens[start..<end].map(Int32.init))[.newAxis]
      let logits = context.model(input, cache: cache)
      eval(logits, cache.flatMap { $0.state })
      let shape = logits.shape
      guard shape.count == 3, shape[0] == 1, shape[1] == end - start, shape[2] > 1 else {
        throw CoreFailure(code: "unavailable_capability", message: "The selected MLX model returned an unsupported evaluation-logit shape.")
      }
      let vocabSize = shape[2]
      let values = logits.asArray(Float.self)
      for row in 0..<(end - start) {
        let targetPosition = start + row + 1
        guard let target = QuantizationPerplexityAccumulator.targetToken(tokens, position: targetPosition), target < vocabSize else {
          throw CoreFailure(code: "provider_failure", message: "The evaluation target is outside the selected model vocabulary.")
        }
        let offset = row * vocabSize
        try accumulator.score(logits: Array(values[offset..<(offset + vocabSize)]), targetToken: target)
      }
    }
    return QuantizationSampleScore(tokens: tokens,
      measurement: try accumulator.measurement(corpusRevision: QuantizationEvaluationSampleV153Row1097.revision))
  }
}
