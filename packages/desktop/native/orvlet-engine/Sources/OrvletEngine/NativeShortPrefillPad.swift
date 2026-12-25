// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLX
import MLXLMCommon

/// Row 2155: the pinned runtime's quantized matmul selects a different shape below 33 rows, which
/// moves the logits of a short prefill by about 0.1–0.2 even though the tokens are the same. A
/// prefill piece shorter than the shape-stable floor is therefore forwarded padded to that floor and
/// its padded key/value positions are trimmed again, so a pass of 128 tokens or fewer produces the
/// same raw row (and the same greedy token) however it is split
/// (specs/orvlet-engine-short-prefill-exactness-row-2155.md).
///
/// Only a trimmable cache is padded: a hybrid cache's recurrent state cannot be rewound by a trimmed
/// suffix, and those loads keep their ordinary schedule.
enum NativeShortPrefillPad {
  /// The smallest forward whose rows do not move with the batch size, measured on Qwen3-0.6B-4bit:
  /// every piece of 33 rows or more reproduced the reference row exactly, every piece of 32 rows or
  /// fewer did not (33+67 and 67+33 exact; 32+68, 99+1 and 70+30 not).
  static let shapeStableRows = 33

  /// The padded row count for a piece of `count` real tokens, or 0 when nothing is padded.
  static func padding(for count: Int, cache: [KVCache]) -> Int {
    guard count > 0, count < shapeStableRows, canTrimPromptCache(cache),
      !cache.contains(where: { $0 is NativeQwen4ExpPLECache }) else { return 0 }
    return shapeStableRows - count
  }

  /// `tokens` ([1, n]) repeated out to `padding` extra rows with its own last token, so the padded
  /// rows carry an ordinary vocabulary token and no mask is needed.
  static func padded(_ text: LMInput.Text, padding: Int) -> LMInput.Text {
    let tokens = text.tokens
    guard padding > 0, tokens.ndim == 2, tokens.dim(1) > 0 else { return text }
    let tail = repeated(tokens[0..., (-1)...], count: padding, axis: 1)
    return LMInput.Text(tokens: concatenated([tokens, tail], axis: 1))
  }

  /// Removes the padded positions from a trimmable cache. A refusal is a hard failure: the cache
  /// would otherwise keep positions the prompt never had.
  static func trim(_ padding: Int, cache: [KVCache]) throws {
    guard padding > 0 else { return }
    guard trimPromptCache(cache, numTokens: padding) == padding else {
      throw CoreFailure(code: "provider_failure",
        message: "A padded short prefill could not be trimmed back to its prompt.")
    }
    eval(cache.flatMap { $0.state })
  }
}
