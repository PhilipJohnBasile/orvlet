// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

/// Owner-confined model adapter. Call only within the existing admitted GPU model turn
/// and after reserving the checkpoint plus workspace bytes in the existing governor.
final class NativeT5Model {
  struct Response {
    let text: String
    let tokenIDs: [Int32]
    let inputTokens: Int
    let outputTokens: Int
    let stoppedByEOS: Bool
  }
  let checkpoint: NativeT5Checkpoint
  let tokenizer: NativeT5Tokenizer
  let core: HF2000T5Core
  /// How the loaded weights are stored: the row 1116 mapping or the buffered fallback.
  let weightStorage: NativeSafetensorsSlice.Storage

  static func workspaceBytes(for geometry: HF2000T5Geometry) -> UInt64 {
    // Conservative batch-one full-prefix allowance. The four beams execute sequentially.
    let length: UInt64 = 512
    let attention = UInt64(geometry.heads) * length * length * 4 * 8
    let hidden = length * UInt64(max(geometry.channels, geometry.heads * geometry.keyValue, geometry.feedForward)) * 4 * 16
    let logits = length * UInt64(geometry.vocabulary) * 4 * 2
    return max(512 << 20, attention + hidden + logits)
  }

  init(admitted checkpoint: NativeT5Checkpoint, checkCancellation: () throws -> Void) throws {
    try checkCancellation()
    try checkpoint.verifyUnchanged(checkCancellation: checkCancellation)
    self.checkpoint = checkpoint
    tokenizer = try NativeT5Tokenizer(configuration: checkpoint.tokenizerConfiguration,
      data: checkpoint.tokenizerData, geometry: checkpoint.geometry)
    // A Metal-targeted load takes the copy-on-write mapping when every tensor is aligned
    // (specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md) and otherwise falls back.
    let weights = try MLX.loadArrays(url: checkpoint.weightsURL, stream: .gpu)
    try checkCancellation()
    // Placeholder layers must not retain or advance the process-global PRNG state.
    // The core replaces every placeholder with the admitted original trained tensor.
    core = try withRandomState(MLXRandom.RandomState(seed: 0)) {
      try HF2000T5Core(configuration: checkpoint.configuration, admittedIndependentTensors: weights)
    }
    eval(Array(weights.values))
    weightStorage = weights.values.allSatisfy(NativeSafetensorsSlice.isMemoryMapped) ? .memoryMapped : .buffered
    try checkCancellation()
    try checkpoint.verifyUnchanged(checkCancellation: checkCancellation)
  }

  func generate(text: String, originalTask: String? = nil,
    checkCancellation: () throws -> Void) throws -> Response {
    try checkCancellation()
    let resolved = try NativeT5GenerationPolicy.resolve(configuration: checkpoint.configuration,
      generation: checkpoint.generation, task: originalTask, geometry: checkpoint.geometry)
    let input = try tokenizer.encode(resolved.prefix + text)
    let hidden = try core.encoderHidden(input, checkCancellation: checkCancellation)
    let result = try NativeT5Generation.generate(policy: resolved.policy, vocabulary: checkpoint.geometry.vocabulary,
      checkCancellation: checkCancellation) { prefix in
      try core.nextLogProbabilities(prefix, encoderHidden: hidden, checkCancellation: checkCancellation)
    }
    try checkCancellation()
    let decoded = try tokenizer.decode(result.tokens, cleanUpTokenizationSpaces: false)
    try checkCancellation()
    return .init(text: decoded, tokenIDs: result.tokens, inputTokens: input.count,
      outputTokens: result.tokens.count - 1, stoppedByEOS: result.stoppedByEOS)
  }
}
