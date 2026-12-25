// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2534: sliding-window K/V release with INT8 KV. A sliding-window checkpoint (Gemma 3) loaded
/// through the production 8-bit KV path releases every rotating layer's rows beyond its window
/// while the full-attention layers keep the whole history at 8 bits. The resident KV bytes after a
/// long prefill are measured against the full-precision, full-history requirement for the same
/// checkpoint and prompt, and must be at least 70% lower
/// (specs/orvlet-engine-cache-and-reasoning.md, "Sliding-window KV bound" and "Opt-in 8-bit cache").
@Suite(.serialized) struct SlidingWindowInt8KVRows2534Tests {
  init() { MetalLibraryAnchor.register }

  struct Measurement: Sendable {
    var promptTokens = 0
    var residentBytes: UInt64 = 0
    var rotatingLayers = 0
    var rotatingMaxRows = 0
    var globalLayers = 0
    var globalBytes: UInt64 = 0
    var globalOffsets: [Int] = []
    var decodedToken: Int?
  }

  /// Token bytes of every tensor a cache layer holds. Quantized layers carry packed words plus a
  /// half scale and bias per group, so this is the real resident store, not an estimate.
  private static func stateBytes(_ cache: [KVCache]) -> UInt64 {
    cache.reduce(0) { total, layer in
      total + layer.state.reduce(0) { $0 + UInt64($1.nbytes) }
    }
  }

  /// Loads the fixture once at `precision`, prefills a long prompt in the production chunk size and
  /// reports the cache's resident bytes and layer offsets.
  private static func measure(
    folder: String, precision: KVCachePrecision, prompt: String
  ) async throws -> (measurement: Measurement, geometry: KVCacheGeometry) {
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: folder, isDirectory: true))
    try #require(selection.weightsBytes <= 1 << 30,
      "The explicit sliding-window diagnostic fixture must have at most 1 GiB of model weights.")
    let geometry = try #require(selection.cacheGeometry)
    let container = try await EngineVisionLoader.load(selection, loader: selection.loader)
    if precision != .float16 {
      let applied = try await configureQuantizedKVModel(container: container, precision: precision, geometry: geometry)
      try #require(applied, "the fixture's full-attention layers must accept \(precision.label)")
    }
    let request = LocalInferenceRequest(messages: [LocalChatMessage(role: .user, content: prompt)], tools: [],
      toolChoice: .none, parallelTools: false, maxTokens: 4, temperature: 0)
    let result = try await container.perform { context -> Measurement in
      let (userInput, _) = try NativeChatInput.userInput(configuration: context.configuration, request: request)
      let input = try await context.processor.prepare(input: userInput)
      let ids = input.text.tokens.reshaped([1, -1])
      let count = ids.dim(1)
      let caches = try context.model.newCache(parameters: nil)
      var logits = MLXArray(0)
      var position = 0
      while position < count {
        let end = min(position + KVCacheGeometry.prefillChunkTokens, count)
        logits = context.model(ids[0..., position..<end], cache: caches)
        eval(logits)
        position = end
      }
      var measurement = Measurement(promptTokens: count)
      measurement.residentBytes = stateBytes(caches)
      for cache in caches {
        if let rotating = cache as? RotatingKVCache {
          measurement.rotatingLayers += 1
          measurement.rotatingMaxRows = max(measurement.rotatingMaxRows,
            rotating.innerState().map { $0.ndim > 2 ? $0.dim(2) : 0 }.max() ?? 0)
        } else {
          measurement.globalLayers += 1
          measurement.globalBytes += cache.state.reduce(0) { $0 + UInt64($1.nbytes) }
          measurement.globalOffsets.append(cache.offset)
        }
      }
      measurement.decodedToken = argMax(logits[0, -1], axis: -1).item(Int.self)
      return measurement
    }
    return (result, geometry)
  }

  /// The priced geometry already tells the story before weights load: a 26-layer Gemma-3-1B keeps
  /// 22 layers inside a 512-token window and stores the 4 global layers at 8 bits, so the priced
  /// long-context cache is a small fraction of the 16-bit full-history requirement.
  @Test func pricedGeometryShowsTheWindowAndInt8Savings() throws {
    let configuration: [String: Any] = [
      "num_hidden_layers": 26, "num_attention_heads": 4, "num_key_value_heads": 1, "head_dim": 256,
      "hidden_size": 1152, "sliding_window": 512, "sliding_window_pattern": 6,
      "max_position_embeddings": 32_768,
    ]
    let geometry = try KVCacheGeometry(config: configuration)
    #expect(geometry.fullAttentionLayers == 4)
    #expect(geometry.slidingLayers == 22)
    let tokens = 32_768
    let fullHistory16 = UInt64(geometry.layers) * UInt64(geometry.kvHeads) * UInt64(geometry.headDim) * 2 * 2 * UInt64(tokens)
    let priced = try geometry.cost(.int8).bytes(tokens: tokens)
    #expect(Double(priced) <= 0.30 * Double(fullHistory16), "priced int8 + window: \(priced) of \(fullHistory16) bytes")
  }

  /// Real weights: after a prefill longer than the window, the rotating caches stay bounded, the
  /// global layers hold the whole prompt at 8 bits, and the resident KV is at least 70% below the
  /// 16-bit full-history requirement.
  @Test func longPrefillReleasesWindowedRowsAndKeepsEightBitGlobalHistory() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_SLIDING_WINDOW_LIBRARY_FOLDER"],
      !folder.isEmpty
    else {
      print("skipped: set ORVLET_ENGINE_TEST_SLIDING_WINDOW_LIBRARY_FOLDER to a completed local sliding-window MLX checkpoint; this test never downloads models")
      return
    }
    let inspection = try await LocalMLXModel.inspect(URL(fileURLWithPath: folder, isDirectory: true))
    let geometry = try #require(inspection.cacheGeometry)
    try #require(geometry.slidingLayers > 0 && geometry.fullAttentionLayers > 0,
      "the fixture must mix sliding and full-attention layers")
    let window = geometry.slidingWindow
    let target = min(geometry.trainedContextTokens - 2_048, 32_000)
    try #require(target > window * 8, "the fixture's trained context is too short for a long-context measurement")

    func prompt(for repetitions: Int) -> String {
      String(repeating: "sliding window kv release measurement evidence. ", count: repetitions)
    }
    var repetitions = max(256, target / 8)
    var text = prompt(for: repetitions)
    func tokenCount(_ text: String) async throws -> Int {
      let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: folder, isDirectory: true))
      let container = try await EngineVisionLoader.load(selection, loader: selection.loader)
      return try await container.perform { context in
        let request = LocalInferenceRequest(messages: [LocalChatMessage(role: .user, content: text)], tools: [],
          toolChoice: .none, parallelTools: false, maxTokens: 1, temperature: 0)
        let (userInput, _) = try NativeChatInput.userInput(configuration: context.configuration, request: request)
        return try await context.processor.prepare(input: userInput).text.tokens.size
      }
    }
    var tokens = try await tokenCount(text)
    for _ in 0..<6 where abs(tokens - target) > target / 4 {
      repetitions = max(32, Int(Double(repetitions) * Double(target) / Double(max(tokens, 1))))
      text = prompt(for: repetitions)
      tokens = try await tokenCount(text)
    }
    print("[row2534] fixture \(geometry.layers) layers, \(geometry.slidingLayers) sliding window \(window), \(geometry.fullAttentionLayers) global; prompt about \(tokens) tokens")

    let eight = try await Self.measure(folder: folder, precision: .int8, prompt: text)
    let measurement = eight.measurement
    let promptTokens = measurement.promptTokens
    try #require(promptTokens > window * 4, "the measured prompt (\(promptTokens)) must exceed four windows")
    try #require(measurement.rotatingLayers == geometry.slidingLayers)
    try #require(measurement.globalLayers == geometry.fullAttentionLayers)
    #expect(measurement.rotatingMaxRows <= window + KVCacheGeometry.prefillChunkTokens,
      "rotating rows \(measurement.rotatingMaxRows) stay within window \(window) plus one prefill chunk")
    #expect(measurement.globalOffsets.allSatisfy { $0 >= promptTokens },
      "every full-attention layer keeps the whole history: \(measurement.globalOffsets) of \(promptTokens)")
    #expect(measurement.globalBytes > 0)
    #expect(measurement.decodedToken != nil, "the measured caches are usable for a decode step")

    // The 16-bit full-history requirement for the same layers and prompt, with no release at all.
    let fullHistory16 = UInt64(geometry.layers) * UInt64(geometry.kvHeads) * UInt64(geometry.headDim) * 2 * 2
      * UInt64(promptTokens)
    let resident = measurement.residentBytes
    let reduction = 1 - Double(resident) / Double(fullHistory16)
    print("[row2534] int8 resident KV \(resident) bytes vs 16-bit full history \(fullHistory16) bytes: "
      + String(format: "%.1f%% lower", reduction * 100)
      + "; global layers \(measurement.globalBytes) bytes, rotating rows \(measurement.rotatingMaxRows)")
    #expect(reduction >= 0.70, "resident KV is only \(String(format: "%.1f", reduction * 100))% below full history")

    // The same model at 16 bits with its windows still releasing: reported for the receipt, so the
    // bar above is not read as the 8-bit cache alone replacing the window release.
    let sixteen = try await Self.measure(folder: folder, precision: .float16, prompt: text)
    let sameModelReduction = 1 - Double(resident) / Double(sixteen.measurement.residentBytes)
    print("[row2534] same model 16-bit resident \(sixteen.measurement.residentBytes) bytes; "
      + "int8 is " + String(format: "%.1f%%", sameModelReduction * 100) + " lower")
  }
}
