// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// Teacher-forced log-probabilities of a raw prompt's own tokens (row 2023). A fresh cache, chunked
/// forwards; each row scores the next prompt token. Nothing is kept.
enum MLXPromptLogprobs {
  static let forwardChunk = 64

  static func score(context: ModelContext, prompt: String, top: Int, contextLimit: Int) throws -> [LocalTokenLogprob?] {
    let tokens = context.tokenizer.encode(text: prompt, addSpecialTokens: true)
    guard !tokens.isEmpty else { throw CoreFailure(code: "invalid_input", message: "The prompt has no tokens.") }
    guard tokens.count <= LocalReplyReceipt.maximumPromptTokens, tokens.count <= contextLimit else {
      throw CoreFailure(code: "invalid_input",
        message: "prompt_logprobs scores at most \(LocalReplyReceipt.maximumPromptTokens) prompt tokens within the loaded context.")
    }
    let cache = try context.model.newCache(parameters: GenerateParameters(maxTokens: 1, temperature: 1))
    guard !cache.isEmpty else {
      throw CoreFailure(code: "unavailable_capability", message: "This model provides no language-model cache for prompt scoring.")
    }
    func bytes(_ id: Int) -> [UInt8] { Array(context.tokenizer.decode(tokenIds: [id], skipSpecialTokens: false).utf8) }
    var result: [LocalTokenLogprob?] = [nil]
    for start in stride(from: 0, to: tokens.count - 1, by: forwardChunk) {
      try Task.checkCancellation()
      let end = min(tokens.count - 1, start + forwardChunk)
      let logits = context.model(MLXArray(tokens[start..<end].map(Int32.init))[.newAxis], cache: cache)
      eval(logits, cache.flatMap { $0.state })
      let shape = logits.shape
      guard shape.count == 3, shape[0] == 1, shape[1] == end - start, shape[2] > 1 else {
        throw CoreFailure(code: "unavailable_capability", message: "This model returned an unsupported logit shape for prompt scoring.")
      }
      let vocabulary = shape[2]
      let values = logits.asArray(Float.self)
      for row in 0..<(end - start) {
        let target = tokens[start + row + 1]
        guard target >= 0, target < vocabulary else {
          throw CoreFailure(code: "provider_failure", message: "A prompt token is outside the model vocabulary.")
        }
        let evaluated = TokenLogprobMath.evaluate(Array(values[(row * vocabulary)..<((row + 1) * vocabulary)]), chosen: target, top: top)
        result.append(LocalTokenLogprob(bytes: bytes(target), logprob: evaluated.logprob,
          top: evaluated.top.map { .init(bytes: bytes($0.id), logprob: $0.logprob) }))
      }
    }
    return result
  }
}
