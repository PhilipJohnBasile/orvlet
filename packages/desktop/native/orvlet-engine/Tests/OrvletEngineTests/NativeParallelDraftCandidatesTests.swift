// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

private final class Row1200BatchObservation {
  private let lock = NSLock()
  private var recorded: [[Int]] = []

  func record(_ input: MLXArray) {
    lock.withLock { recorded.append(input.shape) }
  }

  var shapes: [[Int]] { lock.withLock { recorded } }
}

/// A deterministic transition model with two controlled candidate scores. It also records the
/// actual batch and sequence dimensions received by each model call.
private final class Row1200TransitionModel: Module, LanguageModel, KVCacheDimensionProvider {
  let offset: Int
  let observation: Row1200BatchObservation
  var kvHeads: [Int] { [1] }

  init(offset: Int, observation: Row1200BatchObservation = Row1200BatchObservation()) {
    self.offset = offset; self.observation = observation
    super.init()
  }

  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?,
    prefill: PrefillParameters) throws -> PrepareResult {
    .tokens(input.text)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    observation.record(inputs)
    let batch = inputs.dim(0), positions = inputs.dim(1)
    for entry in cache ?? [] {
      let keys = MLXArray.zeros([batch, 1, positions, 4])
      _ = entry.update(keys: keys, values: keys)
    }
    let tokens = inputs.asArray(Int.self)
    let vocabulary = 16
    var scores = [Float](repeating: -100, count: batch * positions * vocabulary)
    for index in tokens.indices {
      let row = index / positions, position = index % positions
      let base = (tokens[index] + offset) % vocabulary
      let start = (row * positions + position) * vocabulary
      scores[start + base] = 100
      scores[start + ((base + 1) % vocabulary)] = 50
    }
    return MLXArray(scores, [batch, positions, vocabulary])
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] { [KVCacheSimple()] }
}

@Suite(.serialized)
struct NativeParallelDraftCandidatesTests {
  private struct Run: Equatable {
    let tokens: [Int]
    let mainOffset: Int
    let draftOffset: Int
    let telemetry: SpeculativeDecodingTelemetry?
    let targetShapes: [[Int]]
    let draftShapes: [[Int]]
  }

  private func run(targetStep: Int, draftStep: Int, maximum: Int, parallel: Bool) throws -> Run {
    MetalLibraryAnchor.register
    let targetObservation = Row1200BatchObservation()
    let draftObservation = Row1200BatchObservation()
    let target = Row1200TransitionModel(offset: targetStep, observation: targetObservation)
    let draft = Row1200TransitionModel(offset: draftStep, observation: draftObservation)
    let prompt = LMInput(tokens: MLXArray([Int32(1), 2]))
    let parameters = GenerateParameters(maxTokens: maximum, temperature: 0, seed: 19)
    var tokens: [Int] = []
    var mainOffset = 0, draftOffset = 0
    var telemetry: SpeculativeDecodingTelemetry?
    if parallel {
      let mainCache: [KVCache] = [KVCacheSimple()]
      let draftCache: [KVCache] = [KVCacheSimple()]
      let mainBoundary = NativePromptBoundary(target)
      let draftBoundary = NativePromptBoundary(draft)
      let pipeline = NativeSamplingPipeline(parameters: parameters, promptTokens: [1, 2])
      var iterator = try #require(try NativeParallelDraftCandidateIterator.prepare(
        input: prompt, mainModel: mainBoundary, draftModel: draftBoundary,
        mainCache: mainCache, draftCache: draftCache, parameters: pipeline.parameters,
        numDraftTokens: 3, components: pipeline.components))
      while let token = iterator.next() { tokens.append(token) }
      mainOffset = mainCache[0].offset
      draftOffset = draftCache[0].offset
      telemetry = iterator.speculativeDecodingTelemetry
    } else {
      let targetCache = KVCacheSimple()
      var iterator = try TokenIterator(input: prompt, model: target, cache: [targetCache], parameters: parameters)
      while let token = iterator.next() { tokens.append(token) }
      mainOffset = targetCache.offset
    }
    return Run(tokens: tokens, mainOffset: mainOffset, draftOffset: draftOffset,
      telemetry: telemetry,
      targetShapes: targetObservation.shapes, draftShapes: draftObservation.shapes)
  }

  @Test func parallelEligibilityRequiresUnmodifiedGreedySampling() {
    var request = LocalInferenceRequest(messages: [], tools: [], toolChoice: .auto, parallelTools: false)
    request.temperature = 0
    #expect(NativeSpeculativeGeneration.acceptsParallelCandidates(request))

    request.sampling.topP = 0.9
    #expect(!NativeSpeculativeGeneration.acceptsParallelCandidates(request))
    request.sampling.topP = nil
    request.sampling.frequencyPenalty = 0.2
    #expect(!NativeSpeculativeGeneration.acceptsParallelCandidates(request))
  }

  @Test func targetMatchingBranchesEmitTheOrdinaryGreedySequence() throws {
    for maximum in [1, 2, 3, 4, 7] {
      let expected = try run(targetStep: 1, draftStep: 1, maximum: maximum, parallel: false)
      let actual = try run(targetStep: 1, draftStep: 1, maximum: maximum, parallel: true)
      #expect(actual.tokens == expected.tokens)
      #expect((actual.telemetry?.acceptedDraftTokenCount ?? 0) > 0)
      #expect(actual.targetShapes.contains { $0.count == 2 && $0[0] == 2 })
      #expect(actual.mainOffset == actual.draftOffset)
    }
  }

  @Test func rejectedBranchesUseTheTargetCorrectionWithoutChangingGreedyOutput() throws {
    for maximum in [1, 2, 5, 8] {
      let expected = try run(targetStep: 1, draftStep: 5, maximum: maximum, parallel: false)
      let actual = try run(targetStep: 1, draftStep: 5, maximum: maximum, parallel: true)
      #expect(actual.tokens == expected.tokens)
      #expect(actual.telemetry?.acceptedDraftTokenCount == 0)
      #expect((actual.telemetry?.draftTokenCount ?? 0) >= 2)
      #expect(actual.targetShapes.contains { $0.count == 2 && $0[0] == 2 })
      #expect(actual.mainOffset == actual.draftOffset)
    }
  }

  @Test func longestMatchingPrefixWinsWhenBranchesDivergeAfterTheirFirstToken() throws {
    for maximum in [2, 5, 8] {
      let expected = try run(targetStep: 2, draftStep: 1, maximum: maximum, parallel: false)
      let actual = try run(targetStep: 2, draftStep: 1, maximum: maximum, parallel: true)
      #expect(actual.tokens == expected.tokens)
      #expect((actual.telemetry?.acceptedDraftTokenCount ?? 0) > 0)
      #expect((actual.telemetry?.acceptedDraftTokenCount ?? 0) < (actual.telemetry?.draftTokenCount ?? 0))
      #expect(actual.targetShapes.contains { $0.count == 2 && $0[0] == 2 })
      #expect(actual.mainOffset == actual.draftOffset)
    }
  }
}
