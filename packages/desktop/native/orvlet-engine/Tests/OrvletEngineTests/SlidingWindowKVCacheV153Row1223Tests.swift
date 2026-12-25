// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

private struct Row1223LayerObservation: Sendable {
  let maximumSize: Int
  var maximumRows: Int = 0
  var maximumSingleTokenRows: Int = 0
  var maximumOffset: Int = 0
}

private struct Row1223ObservationSummary: Sendable {
  let layers: [Row1223LayerObservation]
}

private final class Row1223CacheObservation: @unchecked Sendable {
  private let lock = NSLock()
  private var layers: [ObjectIdentifier: Row1223LayerObservation] = [:]

  func record(_ cache: RotatingKVCache, rows: Int, inputRows: Int) {
    lock.lock()
    defer { lock.unlock() }
    let id = ObjectIdentifier(cache)
    var layer = layers[id] ?? Row1223LayerObservation(maximumSize: cache.maxSize ?? 0)
    layer.maximumRows = max(layer.maximumRows, rows)
    if inputRows == 1 { layer.maximumSingleTokenRows = max(layer.maximumSingleTokenRows, rows) }
    layer.maximumOffset = max(layer.maximumOffset, cache.offset)
    layers[id] = layer
  }

  var summary: Row1223ObservationSummary {
    lock.lock()
    defer { lock.unlock() }
    return Row1223ObservationSummary(layers: Array(layers.values))
  }
}

/// Delegates the production model API and samples every model-native rotating cache after each
/// model call. Pinned MLXLMCommon declares `RotatingKVCache` public but not open, so the cache cannot
/// be subclassed from this module; the model's attention layers receive the unmodified instances.
/// The stored K/V buffer is never smaller than the rows an update returns, so these samples bound
/// the returned rows from above. Prefill runs inside the base model's `prepare`, so its rows are
/// sampled once when prefill finishes rather than after every chunk.
private final class Row1223ObservedLanguageModel: Module, LanguageModel {
  private let base: any LanguageModel
  private let observation: Row1223CacheObservation

  init(_ base: any LanguageModel, observation: Row1223CacheObservation) {
    self.base = base
    self.observation = observation
    super.init()
  }

  private func sample(_ cache: [KVCache]?, inputRows: Int) {
    for case let rotating as RotatingKVCache in cache ?? [] {
      let rows = rotating.innerState().map { $0.ndim > 2 ? $0.dim(2) : 0 }.max() ?? 0
      observation.record(rotating, rows: rows, inputRows: inputRows)
    }
  }

  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?,
    prefill: PrefillParameters) throws -> PrepareResult {
    let result = try base.prepare(input, cache: cache, state: state, prefill: prefill)
    sample(cache, inputRows: input.text.tokens.size)
    return result
  }

  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput {
    let output = base(input, cache: cache, state: state)
    sample(cache, inputRows: input.tokens.dim(-1))
    return output
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let output = base(inputs, cache: cache)
    sample(cache, inputRows: inputs.dim(-1))
    return output
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    try base.newCache(parameters: parameters)
  }
}

@Suite(.serialized) struct SlidingWindowKVCacheV153Row1223Tests {
  init() { MetalLibraryAnchor.register }

  @Test func rotatingCacheStorageStaysWithinItsWindowAfterWrap() {
    let window = 16
    let cache = RotatingKVCache(maxSize: window, step: 4)
    let token = MLXArray.zeros([1, 1, 1, 4])
    var maximumRows = 0
    for _ in 0..<128 {
      let (keys, values) = cache.update(keys: token, values: token)
      eval(keys, values)
      maximumRows = max(maximumRows, max(keys.dim(2), values.dim(2)))
    }

    #expect(cache.offset == 128)
    #expect(cache.maxSize == window)
    #expect(maximumRows <= window, "single-token decode never retains more rows than the rotating window")
  }

  @Test func slidingWindowModelGenerationKeepsRotatingCacheBounded() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_SLIDING_WINDOW_LIBRARY_FOLDER"],
      !folder.isEmpty
    else {
      print("skipped: set ORVLET_ENGINE_TEST_SLIDING_WINDOW_LIBRARY_FOLDER to a completed local MLX checkpoint; this test never downloads models")
      return
    }

    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: folder, isDirectory: true))
    try #require(selection.weightsBytes <= 1 << 30,
      "The explicit sliding-window diagnostic fixture must have at most 1 GiB of model weights.")
    guard let declaredGeometry = selection.cacheGeometry else {
      Issue.record("The selected sliding-window checkpoint has no inspectable KV geometry.")
      return
    }
    #expect(declaredGeometry.slidingLayers > 0 && declaredGeometry.slidingWindow > 0,
      "the explicit fixture must declare sliding-window layers")

    // Use the same local loader and cacheStatus boundary as MLXEngine.load. No model hub or network
    // path is involved; a bad or incomplete explicit fixture is a test failure.
    let container = try await EngineVisionLoader.load(selection, loader: selection.loader)
    let status = try await container.cacheStatus(parameters: nil)
    #expect(status.phase == .planned)
    let topology = KVCacheTopology(status)
    let windows = topology.layers.compactMap { layer -> Int? in
      if case .window(let size) = layer { return size }
      return nil
    }
    guard let maximumWindow = windows.max(), !windows.isEmpty else {
      Issue.record("The loaded model did not report any rotating attention cache leaves.")
      return
    }
    let geometry = declaredGeometry.reconciled(with: topology)
    #expect(geometry.slidingLayers == windows.count)
    #expect(geometry.slidingWindow == maximumWindow)
    let cost = geometry.cost(.float16)
    #expect(cost.windowTokens == maximumWindow + KVCacheGeometry.prefillChunkTokens)

    var repetitions = max(64, min(maximumWindow + 128, max(64, geometry.trainedContextTokens / 4)))
    var prompt = String(repeating: "cache window bounded generation evidence. ", count: repetitions)
    func makeRequest(_ prompt: String) -> LocalInferenceRequest {
      LocalInferenceRequest(messages: [LocalChatMessage(role: .user, content: prompt)], tools: [],
        toolChoice: .none, parallelTools: false, maxTokens: 8, temperature: 0)
    }
    func preparedTokenCount(_ request: LocalInferenceRequest) async throws -> Int {
      try await container.perform { context in
        let (userInput, _) = try NativeChatInput.userInput(configuration: context.configuration, request: request)
        let input = try await context.processor.prepare(input: userInput)
        return input.text.tokens.size
      }
    }
    var request = makeRequest(prompt)
    var promptTokens = try await preparedTokenCount(request)
    for _ in 0..<8 where promptTokens <= maximumWindow || promptTokens + 8 >= geometry.trainedContextTokens {
      if promptTokens <= maximumWindow {
        repetitions = min(repetitions * 2, max(64, geometry.trainedContextTokens / 2))
      } else {
        repetitions = max(32, repetitions / 2)
      }
      prompt = String(repeating: "cache window bounded generation evidence. ", count: repetitions)
      request = makeRequest(prompt)
      promptTokens = try await preparedTokenCount(request)
    }
    guard promptTokens > maximumWindow, promptTokens + 8 < geometry.trainedContextTokens else {
      Issue.record("Could not prepare a prompt longer than the measured window and inside the fixture's trained context.")
      return
    }

    let observation = Row1223CacheObservation()
    let generationRequest = request
    let completion = try await EnginePrefillChunk.$current.withValue(KVCacheGeometry.prefillChunkTokens) {
      try await container.perform { context in
        let observedModel = Row1223ObservedLanguageModel(context.model, observation: observation)
        let observedContext = ModelContext(configuration: context.configuration, model: observedModel,
          processor: context.processor, tokenizer: context.tokenizer)
        return try await NativeAPIGeneration.generate(context: observedContext, request: generationRequest,
          contextLimit: geometry.trainedContextTokens, onSnapshot: { _ in })
      }
    }
    let observed = observation.summary
    let observedCapacities = Dictionary(grouping: observed.layers.map(\.maximumSize), by: { $0 }).mapValues(\.count)
    let expectedCapacities = Dictionary(grouping: windows, by: { $0 }).mapValues(\.count)
    #expect(completion.outputTokens > 0, "the production model generation must complete at least one token")
    #expect(observed.layers.count >= windows.count, "observed rotating cache leaves: \(observed.layers.count), runtime leaves: \(windows.count)")
    #expect(observedCapacities == expectedCapacities, "the actual model cache factories must match cacheStatus")
    #expect(observed.layers.allSatisfy { $0.maximumOffset > $0.maximumSize },
      "the generated prompt advances every observed sliding cache beyond its window")
    #expect(observed.layers.allSatisfy { $0.maximumRows <= $0.maximumSize + KVCacheGeometry.prefillChunkTokens - 1 },
      "prefill may hold one chunk beyond the window while generation stays bounded")
    #expect(observed.layers.allSatisfy { $0.maximumSingleTokenRows <= $0.maximumSize },
      "single-token decode stays within each cache's configured window")
    print("[row-1223] layers=\(observed.layers.count) windows=\(windows) promptTokens=\(promptTokens) outputTokens=\(completion.outputTokens) maximumRows=\(observed.layers.map(\.maximumRows))")
  }
  /// Greedy decode through the model-native bounded caches must pick the same tokens as a cache-free
  /// full-history forward pass (the unbounded reference: every past token is recomputed, nothing is
  /// evicted, and the sliding layers apply the same window mask). Also records per-layer cache rows.
  @Test func slidingWindowGreedyDecodeMatchesUnboundedReference() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_SLIDING_WINDOW_LIBRARY_FOLDER"],
      !folder.isEmpty
    else {
      print("skipped: set ORVLET_ENGINE_TEST_SLIDING_WINDOW_LIBRARY_FOLDER to a completed local MLX checkpoint; this test never downloads models")
      return
    }
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: folder, isDirectory: true))
    try #require(selection.weightsBytes <= 1 << 30)
    let container = try await EngineVisionLoader.load(selection, loader: selection.loader)
    let status = try await container.cacheStatus(parameters: nil)
    let topology = KVCacheTopology(status)
    let windows = topology.layers.compactMap { layer -> Int? in
      if case .window(let size) = layer { return size }
      return nil
    }
    guard let maximumWindow = windows.max() else {
      Issue.record("The loaded model did not report any rotating attention cache leaves.")
      return
    }
    let prompt = String(repeating: "cache window bounded generation evidence. ", count: 160)
    let request = LocalInferenceRequest(messages: [LocalChatMessage(role: .user, content: prompt)], tools: [],
      toolChoice: .none, parallelTools: false, maxTokens: 8, temperature: 0)
    let steps = 8
    let report = try await container.perform { context -> (promptTokens: Int, generated: [Int], reference: [Int], rows: [Int], kinds: [String], maxLogitGap: Float) in
      let (userInput, _) = try NativeChatInput.userInput(configuration: context.configuration, request: request)
      let input = try await context.processor.prepare(input: userInput)
      let promptIds = input.text.tokens.reshaped([1, -1])
      let promptCount = promptIds.dim(1)
      let model = context.model
      let caches = try model.newCache(parameters: nil)
      var logits = MLXArray(0)
      var position = 0
      while position < promptCount {
        let end = min(position + KVCacheGeometry.prefillChunkTokens, promptCount)
        logits = model(promptIds[0..., position..<end], cache: caches)
        eval(logits)
        position = end
      }
      var generated: [Int] = []
      var reference: [Int] = []
      var maxGap: Float = 0
      var history = promptIds
      for _ in 0..<steps {
        let next = argMax(logits[0, -1], axis: -1)
        let nextId = next.item(Int.self)
        // Unbounded reference: no cache, full history recomputed.
        let full = model(history, cache: nil)
        let fullLast = full[0, -1].asType(.float32)
        eval(fullLast)
        reference.append(argMax(fullLast, axis: -1).item(Int.self))
        let cachedLast = logits[0, -1].asType(.float32)
        maxGap = max(maxGap, abs(cachedLast - fullLast).max().item(Float.self))
        generated.append(nextId)
        history = concatenated([history, MLXArray([Int32(nextId)]).reshaped([1, 1])], axis: 1)
        logits = model(MLXArray([Int32(nextId)]).reshaped([1, 1]), cache: caches)
        eval(logits)
      }
      let rows = caches.map { cache in cache.innerState().map { $0.ndim > 2 ? $0.dim(2) : 0 }.max() ?? 0 }
      let kinds = caches.map { String(describing: type(of: $0)) }
      return (promptCount, generated, reference, rows, kinds, maxGap)
    }
    print("[row-1223-ref] promptTokens=\(report.promptTokens) window=\(maximumWindow) generated=\(report.generated) reference=\(report.reference) maxLogitGap=\(report.maxLogitGap)")
    print("[row-1223-ref] cacheKinds=\(report.kinds)")
    print("[row-1223-ref] cacheRowsAfterDecode=\(report.rows)")
    #expect(report.promptTokens > maximumWindow)
    #expect(report.generated == report.reference, "bounded sliding caches must reproduce the unbounded greedy tokens")
    for (kind, rows) in zip(report.kinds, report.rows) where kind.contains("Rotating") {
      #expect(rows <= maximumWindow + KVCacheGeometry.prefillChunkTokens - 1, "rotating layer stays bounded")
    }
    #expect(report.rows.max() ?? 0 >= report.promptTokens, "full-attention layers retain the whole history")
  }
}
