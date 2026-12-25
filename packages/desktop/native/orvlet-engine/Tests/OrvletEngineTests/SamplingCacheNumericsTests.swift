// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

private struct LogitCandidate: Codable, Sendable, Equatable {
  let id: Int
  let value: Float
}
private struct LogitFrame: Codable, Sendable, Equatable {
  let dtype: String
  let logitsSHA256: String
  let topTwo: [LogitCandidate]
  let chosen: LogitCandidate
  let chosenMargin: Float
  let eos: [LogitCandidate]
}
private final class MarginRecorder: LogitProcessor, @unchecked Sendable {
  let endTokens: Set<Int>
  var row: [Float] = []
  var dtype = ""
  var frames: [LogitFrame] = []
  init(endTokens: Set<Int>) { self.endTokens = endTokens }
  func prompt(_ prompt: MLXArray) {}
  func process(logits: MLXArray) -> MLXArray {
    dtype = String(describing: logits.dtype)
    row = logits.asType(.float32).reshaped(-1).asArray(Float.self)
    return logits
  }
  func didSample(token: MLXArray) {
    let chosen = token.item(Int.self)
    var best = -1, second = -1
    for id in row.indices {
      if best < 0 || row[id] > row[best] { second = best; best = id }
      else if second < 0 || row[id] > row[second] { second = id }
    }
    let runnerUp = best == chosen ? second : best
    let fingerprint = row.withUnsafeBytes { SHA256.hash(data: Data($0)).map { String(format: "%02x", $0) }.joined() }
    frames.append(.init(dtype: dtype, logitsSHA256: fingerprint, topTwo: [best, second].map { .init(id: $0, value: row[$0]) },
      chosen: .init(id: chosen, value: row[chosen]), chosenMargin: row[chosen] - row[runnerUp],
      eos: endTokens.sorted().filter { row.indices.contains($0) }.map { .init(id: $0, value: row[$0]) }))
    row = []
  }
  func copy() -> MarginRecorder {
    let result = MarginRecorder(endTokens: endTokens)
    result.row = row; result.dtype = dtype; result.frames = frames
    return result
  }
}
private struct NumericalRun: Codable, Sendable {
  let elapsedMilliseconds: Double
  let prefillMilliseconds: Double
  let memoryBefore: Memory.Snapshot
  let memoryAfter: Memory.Snapshot
  let cacheByDType: [String: SamplingDTypeBytes]
  let tokens: [Int]
  let text: String
  let raw: [LogitFrame]
  let penalized: [LogitFrame]
  func sameResult(as other: Self) -> Bool {
    tokens == other.tokens && text == other.text && raw == other.raw && penalized == other.penalized
  }
}
private struct NumericalCase: Codable, Sendable {
  let prefillPolicy: String
  let computeProfile: String
  let cacheIdentity: String
  let frequencyPenalty: Float
  let cold: NumericalRun
  let coldRepeat: NumericalRun
  let warmAfterGeneration: NumericalRun
  let warmWithoutGeneration: NumericalRun
  let maximumCacheDifference: Float
  let coldRepeatExact: Bool
  let warmPathsExact: Bool
  let coldWarmTokensEqual: Bool
  let coldWarmFramesEqual: Bool
  let maximumTrackedRawDifference: Float
}
private struct NumericalReceipt: Codable, Sendable {
  let fixture: String
  let modelIdentity: String
  let promptSHA256: String
  let promptTokens: [Int]
  let suffixTokens: Int
  let cases: [NumericalCase]
  let computeProfiles: [SamplingComputeProfile]
}

@Suite(.serialized) struct SamplingCacheNumericsTests {
  @Test func actualColdAndIndependentWarmPathsRetainUnmodifiedEvidence() async throws {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"],
      let receipt = ProcessInfo.processInfo.environment["ORVLET_ENGINE_SAMPLING_NUMERICS_RECEIPT"] else {
      print("skipped: real sampler numerics needs fixture and explicit receipt paths")
      return
    }
    MetalLibraryAnchor.register
    let model = try await LocalMLXModel.inspect(URL(fileURLWithPath: path))
    try #require(model.weightsBytes <= 1 << 30, "Diagnostic fixture must have at most 1 GiB of artifact weights")
    let container = try await EngineVisionLoader.load(model, loader: .language)
    let result = try await container.perform { context in
      let request = LocalInferenceRequest(messages: [.init(role: .user, content:
        "Continue repeating red only, with no explanation: red red red red red red red red red red red red")],
        tools: [], toolChoice: .none, parallelTools: true, maxTokens: 16, temperature: 0)
      let user = try NativeChatInput.userInput(configuration: context.configuration, request: request).input
      let input = try await context.processor.prepare(input: user)
      let tokens = input.text.tokens.asArray(Int.self)
      let suffix = LMInput(tokens: MLXArray([Int32(tokens.last!)]))
      var endTokens = context.configuration.eosTokenIds
      if let eos = context.tokenizer.eosTokenId { endTokens.insert(eos) }
      var cases: [NumericalCase] = []
      let promptDigest = SHA256.hash(data: try JSONEncoder().encode(tokens)).map { String(format: "%02x", $0) }.joined()
      var profiles: [SamplingComputeProfile] = []
      for computeProfile in ["native", "floating-parameters-float32"] {
        eval(context.model.parameters().flattened().map { $0.1 })
        Memory.clearCache()
        let before = SamplingParameterInventory.capture(context.model)
        Memory.peakMemory = 0
        let memoryBefore = Memory.snapshot()
        let castStarted = ContinuousClock.now
        if computeProfile == "floating-parameters-float32" {
          context.model.apply { $0.dtype.isFloatingPoint ? $0.asType(.float32) : $0 }
          eval(context.model.parameters().flattened().map { $0.1 })
        }
        let castTime = castStarted.duration(to: ContinuousClock.now).components
        Memory.clearCache()
        let memoryAfter = Memory.snapshot()
        let after = SamplingParameterInventory.capture(context.model)
        profiles.append(.init(name: computeProfile, before: before, after: after,
          castMilliseconds: Double(castTime.seconds) * 1000 + Double(castTime.attoseconds) / 1e15,
          memoryBefore: memoryBefore, memoryAfter: memoryAfter))
        let steps: [Int?] = computeProfile == "native" ? [nil, 1] : [nil]
        for stepSize in steps {
          let policy = stepSize == nil ? "balanced-default" : "balanced-step1"
          for frequency: Float in [0, 2] {
            let parameters = GenerateParameters(maxTokens: 16, temperature: 0,
              repetitionPenalty: 1, presencePenalty: 0, frequencyPenalty: frequency, prefill: .init(stepSize: stepSize), seed: 42)
            let coldCache = try context.model.newCache(parameters: parameters)
            let cold = try Self.run(context, input: input, fullPrompt: tokens, cache: coldCache,
              parameters: parameters, endTokens: endTokens)
            let coldRepeat = try Self.run(context, input: input, fullPrompt: tokens,
              cache: context.model.newCache(parameters: parameters), parameters: parameters, endTokens: endTokens)
            // Match NativePromptReuse.stage followed by take: only the common prompt prefix remains.
            try Self.trim(coldCache, to: tokens.count - 1)
            let independent = try context.model.newCache(parameters: parameters)
            _ = try Self.run(context, input: input, fullPrompt: tokens, cache: independent,
              parameters: parameters, endTokens: endTokens, prefillOnly: true)
            try Self.trim(independent, to: tokens.count - 1)
            let cacheDifference = Self.cacheDifference(coldCache, independent)
            let warm = try Self.run(context, input: suffix, fullPrompt: tokens, cache: coldCache,
              parameters: parameters, endTokens: endTokens)
            let warmReference = try Self.run(context, input: suffix, fullPrompt: tokens, cache: independent,
              parameters: parameters, endTokens: endTokens)
            cases.append(.init(prefillPolicy: policy, computeProfile: computeProfile,
              cacheIdentity: model.identity + "/compute:" + computeProfile + "/prefill:" + policy + "/prompt:" + promptDigest,
              frequencyPenalty: frequency, cold: cold, coldRepeat: coldRepeat,
              warmAfterGeneration: warm, warmWithoutGeneration: warmReference,
              maximumCacheDifference: cacheDifference, coldRepeatExact: cold.sameResult(as: coldRepeat),
              warmPathsExact: warm.sameResult(as: warmReference), coldWarmTokensEqual: cold.tokens == warm.tokens,
              coldWarmFramesEqual: cold.sameResult(as: warm), maximumTrackedRawDifference: Self.trackedDifference(cold.raw, warm.raw)))
          }
        }
      }
      return NumericalReceipt(fixture: path, modelIdentity: model.identity, promptSHA256: promptDigest,
        promptTokens: tokens, suffixTokens: 1, cases: cases, computeProfiles: profiles)
    }
    try JSONEncoder().encode(result).write(to: URL(fileURLWithPath: receipt), options: .atomic)
    // These isolate cache-state corruption from a numerical cold/warm shape difference.
    // Default-policy cold/warm differences remain evidence; the canonical candidate is checked separately.
    for item in result.cases {
      #expect(item.coldRepeatExact)
      #expect(item.maximumCacheDifference == 0)
      #expect(item.warmPathsExact)
      if item.prefillPolicy == "balanced-step1" {
        #expect(item.cold.sameResult(as: item.warmAfterGeneration))
      }
    }
    for profile in result.computeProfiles {
      #expect(profile.before.packedSHA256 == profile.after.packedSHA256)
      #expect(profile.before.packedBytes == profile.after.packedBytes)
      #expect(profile.before.quantizedModules == profile.after.quantizedModules)
    }
    for item in result.cases where item.computeProfile == "floating-parameters-float32" {
      #expect(item.cold.raw.allSatisfy { $0.dtype == "float32" })
      #expect(item.cold.cacheByDType.keys.allSatisfy { $0 == "float32" })
    }
    print("sampling numerics receipt: \(receipt)")
  }

  private static func run(_ context: ModelContext, input: LMInput, fullPrompt: [Int], cache: [KVCache],
    parameters: GenerateParameters, endTokens: Set<Int>, prefillOnly: Bool = false) throws -> NumericalRun {
    Memory.peakMemory = 0
    let memoryBefore = Memory.snapshot()
    let started = ContinuousClock.now
    let raw = MarginRecorder(endTokens: endTokens), penalized = MarginRecorder(endTokens: endTokens)
    let pipeline = NativeSamplingPipeline(parameters: parameters, promptTokens: fullPrompt)
    let penaltyComponents = pipeline.components
    let iteratorParameters = pipeline.parameters
    let components = GenerationComponents(logitProcessorFactory: {
      ChainedLogitProcessor(processors: [raw,
        penaltyComponents.logitProcessor(parameters: iteratorParameters)!, penalized])
    })
    var iterator = try TokenIterator(input: input, model: context.model, cache: cache,
      parameters: pipeline.parameters, components: components)
    let prefilled = ContinuousClock.now
    var tokens: [Int] = []
    if !prefillOnly {
      while tokens.count < 16, let token = iterator.next() {
        tokens.append(token)
        if endTokens.contains(token) { break }
      }
    }
    eval(cache.flatMap { $0.state })
    var cacheByDType: [String: SamplingDTypeBytes] = [:]
    for array in cache.flatMap({ $0.state }) {
      let dtype = String(describing: array.dtype)
      cacheByDType[dtype, default: .init()].arrays += 1
      cacheByDType[dtype, default: .init()].bytes += array.nbytes
    }
    let memoryAfter = Memory.snapshot()
    let elapsed = started.duration(to: ContinuousClock.now).components
    let prefillTime = started.duration(to: prefilled).components
    return .init(elapsedMilliseconds: Double(elapsed.seconds) * 1000 + Double(elapsed.attoseconds) / 1e15,
      prefillMilliseconds: Double(prefillTime.seconds) * 1000 + Double(prefillTime.attoseconds) / 1e15,
      memoryBefore: memoryBefore, memoryAfter: memoryAfter, cacheByDType: cacheByDType,
      tokens: tokens, text: context.tokenizer.decode(tokenIds: tokens), raw: raw.frames, penalized: penalized.frames)
  }
  private static func trackedDifference(_ left: [LogitFrame], _ right: [LogitFrame]) -> Float {
    var maximum: Float = 0
    for (a, b) in zip(left.prefix(2), right.prefix(2)) {
      let candidates = Dictionary((a.topTwo + a.eos + [a.chosen]).map { ($0.id, $0.value) }, uniquingKeysWith: { x, _ in x })
      for candidate in b.topTwo + b.eos + [b.chosen] {
        if let value = candidates[candidate.id] { maximum = max(maximum, abs(value - candidate.value)) }
      }
    }
    return maximum
  }
  private static func trim(_ cache: [KVCache], to tokens: Int) throws {
    let offset = try #require(cache.first?.offset)
    let count = offset - tokens
    #expect(count >= 0)
    #expect(trimPromptCache(cache, numTokens: count) == count)
    #expect(cache.allSatisfy { $0.offset == tokens })
  }
  private static func cacheDifference(_ left: [KVCache], _ right: [KVCache]) -> Float {
    var maximum: Float = 0
    #expect(left.count == right.count)
    for (a, b) in zip(left, right) {
      #expect(a.state.count == b.state.count)
      for (x, y) in zip(a.state, b.state) {
        #expect(x.shape == y.shape)
        let values = abs(x.asType(.float32) - y.asType(.float32))
        maximum = max(maximum, values.max().item(Float.self))
      }
    }
    return maximum
  }
}
