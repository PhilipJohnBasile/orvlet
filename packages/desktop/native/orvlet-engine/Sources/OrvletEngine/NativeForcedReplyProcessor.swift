// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// Owned test instrumentation (`LocalInferenceRequest.forcedReply`): forces the model's first sampled tokens to a fixed reply
/// followed by the turn-end token, so a real checkpoint reproduces a reply shape it rarely writes (a tool call inside a
/// reasoning block it never closes, row 2258). No wire parser assigns it.
final class NativeForcedReplyProcessor: LogitProcessor, @unchecked Sendable {
  private let tokens: [Int]
  private let lock = NSLock()
  private var index = 0

  init(tokens: [Int]) { self.tokens = tokens }

  func prompt(_ prompt: MLXArray) {}

  func process(logits: MLXArray) -> MLXArray {
    lock.withLock {
      guard index < tokens.count else { return logits }
      let vocab = logits.dim(-1)
      guard tokens[index] >= 0, tokens[index] < vocab else { return logits }
      var mask = [Float](repeating: -.infinity, count: vocab)
      mask[tokens[index]] = 0
      return logits + MLXArray(mask).asType(logits.dtype)
    }
  }

  func didSample(token: MLXArray) { lock.withLock { index += 1 } }

  func copy() -> NativeForcedReplyProcessor { lock.withLock { let copy = NativeForcedReplyProcessor(tokens: tokens); copy.index = index; return copy } }
}
