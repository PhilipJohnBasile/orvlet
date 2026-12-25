// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// Ahead-of-first-request Metal pipeline compilation for a loaded MLX language model
/// (specs/orvlet-engine-metal-pipeline-archives-v153-row-1208.md, "Load-time pipeline warm").
/// Runs the request path's own prompt boundary, sampling pipeline, prefill and decode on throwaway
/// caches so MLX creates (and its device archive persists) the GPU pipelines a first request needs.
/// No output, cache or state is kept.
enum NativeMLXPipelineWarmup {
  /// Prompt lengths: one not aligned to MLX's GEMM/attention tiles and one aligned, so both
  /// specializations exist before the first request.
  static let promptLengths = [37, 64]
  /// Decoded tokens after each prefill (decode-shape kernels and sampling).
  static let decodeTokens = 3

  /// `ORVLET_ENGINE_PIPELINE_WARMUP=0` turns the warm off (measurement and troubleshooting).
  static func enabled(_ environment: [String: String] = ProcessInfo.processInfo.environment) -> Bool {
    environment["ORVLET_ENGINE_PIPELINE_WARMUP"] != "0"
  }

  struct Receipt: Sendable, Equatable {
    let prompts: Int
    let decodedTokens: Int
    let milliseconds: Int
  }

  /// Token IDs of `length` ordinary text tokens; nil when the tokenizer yields none.
  static func tokens(length: Int, tokenizer: any Tokenizer) -> [Int]? {
    let text = "Rivers, mountains, libraries, markets, clocks and gardens appear in plain sentences. "
    let piece = tokenizer.encode(text: text, addSpecialTokens: false)
    guard !piece.isEmpty, length > 0 else { return nil }
    return (0..<length).map { piece[$0 % piece.count] }
  }

  /// Runs inside `ModelContainer.perform`. Throws only for cancellation or model failures; the
  /// caller treats every failure as "not warmed" and never fails the load.
  static func run(context: ModelContext, kvCacheConfiguration: KVCacheConfiguration?) throws -> Receipt {
    let started = ContinuousClock.now
    var decoded = 0, prompts = 0
    for length in promptLengths {
      try Task.checkCancellation()
      guard let ids = tokens(length: length, tokenizer: context.tokenizer) else { break }
      let parameters = GenerateParameters(maxTokens: decodeTokens, kvCache: kvCacheConfiguration,
        temperature: 0, prefill: NativePromptBoundary.prefill)
      let cache = try context.model.newCache(parameters: parameters)
      // The same boundary schedule (final token reserved) and sampling pipeline as a cold request.
      let boundary = NativePromptBoundary(context.model, enabled: true,
        schedule: NativePromptSchedule.forModel(context.model, tokens: ids.count))
      let pipeline = NativeSamplingPipeline(parameters: parameters, promptTokens: ids, dry: nil)
      var iterator = try TokenIterator(input: LMInput(tokens: MLXArray(ids.map { Int32($0) })), model: boundary,
        cache: cache, parameters: pipeline.parameters, components: pipeline.components)
      for _ in 0..<decodeTokens {
        try Task.checkCancellation()
        guard autoreleasepool(invoking: { iterator.next() }) != nil else { break }
        decoded += 1
      }
      prompts += 1
    }
    Stream.gpu.synchronize()
    let elapsed = started.duration(to: .now).components
    return Receipt(prompts: prompts, decodedTokens: decoded,
      milliseconds: Int(elapsed.seconds * 1000 + elapsed.attoseconds / 1_000_000_000_000_000))
  }
}
