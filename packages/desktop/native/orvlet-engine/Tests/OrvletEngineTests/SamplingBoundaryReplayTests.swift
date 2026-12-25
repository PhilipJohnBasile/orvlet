// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

private func replayHash(_ data: Data) -> String {
  SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

/// Request-local adapter using only public prepare/logit APIs; no application cache changes.
private final class ReplayProbeModel: Module, LanguageModel {
  let base: any LanguageModel
  let replay: LMOutput?
  var captured: LMOutput?
  var forwardedRows: [Int] = []
  init(_ base: any LanguageModel, replay: LMOutput? = nil) {
    self.base = base; self.replay = replay
  }
  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?, prefill: PrefillParameters) throws -> PrepareResult {
    if let replay {
      precondition(input.text.tokens.size == 0, "An exact hit already holds the entire prompt")
      return .logits(replay)
    }
    return try base.prepare(input, cache: cache, state: state, prefill: prefill)
  }
  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput {
    forwardedRows.append(input.tokens.shape.last!)
    let result = base(input, cache: cache, state: state)
    if captured == nil {
      // Materialize an independent last row, not a view retaining the full prefill logit tensor.
      let row = result.logits[0..., (-1)..., 0...]
      captured = LMOutput(logits: MLXArray(data: row.asData(access: .copy)), state: result.state)
    }
    return result
  }
  func newCache(parameters: GenerateParameters?) throws -> [KVCache] { try base.newCache(parameters: parameters) }
}

private final class ReplayFrameRecorder: LogitProcessor, @unchecked Sendable {
  var hashes: [String] = []
  func prompt(_ prompt: MLXArray) {}
  func process(logits: MLXArray) -> MLXArray {
    hashes.append(replayHash(logits.asData(access: .copy).data))
    return logits
  }
  func didSample(token: MLXArray) {}
  func copy() -> ReplayFrameRecorder { let result = ReplayFrameRecorder(); result.hashes = hashes; return result }
}
private struct ReplayResult: Codable {
  let tokens: [Int]
  let rawHashes: [String]
  let penalizedHashes: [String]
  let initialKVOffset: Int
  let prefillMilliseconds: Double
  let elapsedMilliseconds: Double
  let forwardedRows: [Int]
  func same(_ other: Self) -> Bool {
    tokens == other.tokens && rawHashes == other.rawHashes && penalizedHashes == other.penalizedHashes
  }
}
private struct ReplayExecution {
  let result: ReplayResult
  let promptCache: [KVCache]
  let promptOutput: LMOutput
}
private struct ReplayCase: Codable {
  let promptCount: Int
  let promptSHA256: String
  let frequency: Float
  let cacheIdentity: String
  let exactReusedTokens: Int
  let partialReusedTokens: Int
  let rawLogitBytes: Int
  let cold: ReplayResult
  let coldRepeat: ReplayResult
  let exact: ReplayResult
  let partial: ReplayResult
  let exactEqual: Bool
  let partialEqual: Bool
}

@Suite(.serialized) struct SamplingBoundaryReplayTests {
  @Test func fixedBulkBoundariesAndCopiedRawLogitsRetainActualEvidence() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let path = env["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"],
      let receiptPath = env["ORVLET_ENGINE_BOUNDARY_REPLAY_RECEIPT"] else {
      print("skipped: boundary replay diagnostic needs fixture and receipt paths")
      return
    }
    MetalLibraryAnchor.register
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: path))
    try #require(selection.weightsBytes <= 1 << 30)
    let container = try await EngineVisionLoader.load(selection, loader: .language)
    let cases = try await container.perform { context in
      let prose = context.tokenizer.encode(text: "The careful engineer measured the cache and recorded every result. ")
      let tail = context.tokenizer.encode(text: " A different ending changes this request.")
      try #require(!prose.isEmpty && !tail.isEmpty)
      var cases: [ReplayCase] = []
      for count in [33, 511, 512, 513, 1024, 1025] {
        let prompt = (0..<count).map { prose[$0 % prose.count] }
        let digest = replayHash(try JSONEncoder().encode(prompt))
        for frequency: Float in [0, 2] {
          let parameters = GenerateParameters(maxTokens: 8, temperature: 0,
            repetitionPenalty: 1, presencePenalty: 0, frequencyPenalty: frequency,
            prefill: .init(stepSize: 512, chunking: .remainder), seed: 42)
          let cold = try Self.run(context, prompt: prompt, fed: prompt, cache:
            context.model.newCache(parameters: parameters), parameters: parameters)
          let repeated = try Self.run(context, prompt: prompt, fed: prompt, cache:
            context.model.newCache(parameters: parameters), parameters: parameters)
          let exact = try Self.run(context, prompt: prompt, fed: [], cache: cold.promptCache.map { $0.copy() },
            parameters: parameters, replay: cold.promptOutput)
          // The prior request differs after a complete block; the unfinished block is recomputed.
          let reused = ((count - 1) / 512) * 512
          let previous = Array(prompt.prefix(reused)) + (0..<(count - reused + 17)).map { tail[$0 % tail.count] }
          let previousRun = try Self.run(context, prompt: previous, fed: previous, cache:
            context.model.newCache(parameters: parameters), parameters: parameters)
          let partialCache = previousRun.promptCache.map { $0.copy() }
          if reused > 0 {
            let trim = previous.count - reused
            try #require(trimPromptCache(partialCache, numTokens: trim) == trim)
          }
          let cache = reused > 0 ? partialCache : try context.model.newCache(parameters: parameters)
          let partial = try Self.run(context, prompt: prompt, fed: Array(prompt.dropFirst(reused)),
            cache: cache, parameters: parameters)
          cases.append(.init(promptCount: count, promptSHA256: digest, frequency: frequency,
            cacheIdentity: selection.identity + ":native:remainder512:" + digest,
            exactReusedTokens: count, partialReusedTokens: reused, rawLogitBytes: cold.promptOutput.logits.nbytes,
            cold: cold.result, coldRepeat: repeated.result, exact: exact.result, partial: partial.result,
            exactEqual: cold.result.same(exact.result), partialEqual: cold.result.same(partial.result)))
          #expect(cold.result.same(repeated.result))
          #expect(cold.result.initialKVOffset == count && exact.result.initialKVOffset == count)
          #expect(partial.result.initialKVOffset == count)
          #expect(cold.result.same(exact.result))
          #expect(cold.result.same(partial.result))
        }
      }
      return cases
    }
    let encoder = JSONEncoder(); encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    try encoder.encode(cases).write(to: URL(fileURLWithPath: receiptPath))
    print("Boundary replay receipt: \(receiptPath)")
  }

  private static func run(_ context: ModelContext, prompt: [Int], fed: [Int], cache: [KVCache],
    parameters: GenerateParameters, replay: LMOutput? = nil) throws -> ReplayExecution {
    let model = ReplayProbeModel(context.model, replay: replay)
    let raw = ReplayFrameRecorder(), penalized = ReplayFrameRecorder()
    let pipeline = NativeSamplingPipeline(parameters: parameters, promptTokens: prompt)
    let components = GenerationComponents(logitProcessorFactory: {
      ChainedLogitProcessor(processors: [raw, pipeline.components.logitProcessor(parameters: pipeline.parameters)!, penalized])
    })
    let started = ContinuousClock.now
    var iterator = try TokenIterator(input: LMInput(tokens: MLXArray(fed.map(Int32.init))), model: model,
      cache: cache, parameters: pipeline.parameters, components: components)
    eval(cache.flatMap { $0.state })
    let ready = ContinuousClock.now
    let initialOffset = try #require(cache.first?.offset)
    let snapshot = cache.map { $0.copy() }
    let output = try #require(replay ?? model.captured)
    try #require(output.state == nil, "This diagnostic qualifies stateless text models only")
    var tokens: [Int] = []
    while tokens.count < 8, let token = iterator.next() { tokens.append(token) }
    eval(cache.flatMap { $0.state })
    func ms(_ end: ContinuousClock.Instant) -> Double {
      let duration = started.duration(to: end).components
      return Double(duration.seconds) * 1000 + Double(duration.attoseconds) / 1e15
    }
    return .init(result: .init(tokens: tokens, rawHashes: raw.hashes, penalizedHashes: penalized.hashes,
      initialKVOffset: initialOffset, prefillMilliseconds: ms(ready), elapsedMilliseconds: ms(.now),
      forwardedRows: model.forwardedRows), promptCache: snapshot, promptOutput: output)
  }
}
