// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Deterministic target used to check the pinned MTP verifier without model files.
/// Every target forward predicts `targetToken`, emits the state required by the MTP
/// iterator, and advances a normal cache so the verifier must check each proposal.
private final class Row1114TargetProbe: Module, LanguageModel, KVCacheDimensionProvider {
  let targetToken: Int
  var kvHeads: [Int] { [1] }

  init(targetToken: Int = 5) {
    self.targetToken = targetToken
    super.init()
  }

  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?, prefill: PrefillParameters) throws -> PrepareResult {
    .tokens(input.text)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    logits(positions: inputs.dim(-1))
  }

  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput {
    let positions = input.tokens.dim(-1)
    let keys = MLXArray.zeros([1, 1, positions, 4])
    for entry in cache ?? [] { _ = entry.update(keys: keys, values: keys) }

    let values = logits(positions: positions)
    guard state?[mtpEmitFlagKey] == true else { return LMOutput(logits: values) }

    let length = cache?.first?.offset ?? positions
    var mtpState = LMOutput.State()
    mtpState[mtpLastHiddenStatesKey] = MLXArray.zeros([1, positions, 4])
    mtpState[mtpSharedKVSourceIndicesKey] = ["full_attention": 0]
    mtpState[mtpSharedKVStatesKey] = [
      "full_attention": (
        MLXArray.zeros([1, 1, length, 4]),
        MLXArray.zeros([1, 1, length, 4])
      ),
    ]
    mtpState[mtpSharedKVOffsetsKey] = ["full_attention": length]
    return LMOutput(logits: values, state: mtpState)
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    [KVCacheSimple()]
  }

  private func logits(positions: Int) -> MLXArray {
    let vocabulary = 16
    var values = [Float](repeating: -100, count: positions * vocabulary)
    for position in 0 ..< positions { values[position * vocabulary + targetToken] = 100 }
    return MLXArray(values, [1, positions, vocabulary])
  }
}

/// A local synthetic MTP head. It can either agree with the target or produce
/// a deliberately wrong candidate, so this suite observes both acceptance and correction.
private final class Row1114MTPHeadProbe: Module, MTPDrafterModel {
  let proposedToken: Int32
  let requiresGreedySampling: Bool

  init(proposedToken: Int32, requiresGreedySampling: Bool = false) {
    self.proposedToken = proposedToken
    self.requiresGreedySampling = requiresGreedySampling
    super.init()
  }

  func draftBlock(
    target: any LanguageModel,
    lastToken: MLXArray,
    lastHidden: MLXArray,
    sharedKV: [String: (MLXArray, MLXArray)],
    positionDeltas: MLXArray?,
    queryOffset: Int,
    blockSize: Int,
    sampler: any LogitSampler
  ) -> MLXArray {
    MLXArray(
      Array(repeating: proposedToken, count: lastToken.dim(0) * (blockSize - 1)),
      [lastToken.dim(0), blockSize - 1]
    )
  }
}

@Suite(.serialized)
struct NativeMTPVerificationRow1114Tests {
  private func greedyTokens(maxTokens: Int) throws -> [Int] {
    let model = Row1114TargetProbe()
    let input = LMInput(tokens: MLXArray([Int32(1), 2, 3]))
    var iterator = try TokenIterator(
      input: input,
      model: model,
      cache: model.newCache(parameters: nil),
      parameters: GenerateParameters(maxTokens: maxTokens, temperature: 0)
    )
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    return tokens
  }

  private func mtpTokens(
    proposedToken: Int32,
    maxTokens: Int,
    temperature: Float = 0,
    requiresGreedySampling: Bool = false
  ) throws -> (tokens: [Int], iterator: MTPSpeculativeTokenIterator) {
    let model = Row1114TargetProbe()
    let input = LMInput(tokens: MLXArray([Int32(1), 2, 3]))
    var iterator = try MTPSpeculativeTokenIterator(
      input: input,
      mainModel: model,
      drafter: Row1114MTPHeadProbe(
        proposedToken: proposedToken,
        requiresGreedySampling: requiresGreedySampling
      ),
      mainCache: model.newCache(parameters: nil),
      parameters: GenerateParameters(maxTokens: maxTokens, temperature: temperature),
      blockSize: 4
    )
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    return (tokens, iterator)
  }

  @Test func acceptedMTPBlockMatchesTheOrdinaryTargetAndReducesTargetRounds() throws {
    MetalLibraryAnchor.register
    let baseline = try greedyTokens(maxTokens: 24)
    let speculative = try mtpTokens(proposedToken: 5, maxTokens: 24)
    let telemetry = try #require(speculative.iterator.speculativeDecodingTelemetry)

    #expect(speculative.tokens == baseline)
    #expect(speculative.tokens.allSatisfy { $0 == 5 })
    #expect(speculative.iterator.proposedCount > 0)
    #expect(speculative.iterator.acceptedCount == speculative.iterator.proposedCount)
    #expect(telemetry.emittedTokenCount == speculative.tokens.count)
    #expect(telemetry.targetModelCallCount < telemetry.emittedTokenCount)
    #expect(telemetry.draftModelCallCount == telemetry.roundCount)
  }

  @Test func rejectedMTPBlockEmitsOnlyTargetCorrections() throws {
    MetalLibraryAnchor.register
    let baseline = try greedyTokens(maxTokens: 12)
    let speculative = try mtpTokens(proposedToken: 6, maxTokens: 12)
    let telemetry = try #require(speculative.iterator.speculativeDecodingTelemetry)

    #expect(speculative.tokens == baseline)
    #expect(speculative.tokens.allSatisfy { $0 == 5 })
    #expect(speculative.iterator.proposedCount > 0)
    #expect(speculative.iterator.acceptedCount == 0)
    #expect(telemetry.emittedTokenCount == speculative.tokens.count)
  }

  @Test func greedyOnlyMTPHeadFallsBackForSampledRequests() throws {
    MetalLibraryAnchor.register
    let baseline = try greedyTokens(maxTokens: 12)
    let speculative = try mtpTokens(
      proposedToken: 6,
      maxTokens: 12,
      temperature: 0.8,
      requiresGreedySampling: true
    )

    #expect(speculative.tokens == baseline)
    #expect(speculative.iterator.proposedCount == 0)
    #expect(speculative.iterator.speculativeDecodingTelemetry == nil)
  }

  @Test func productionEngineMTPMatchesGreedyTargetWhenLocalFixtureIsConfigured() async throws {
    guard let targetPath = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MTP_TARGET_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_MTP_TARGET_FOLDER to an installed target folder with a native MTP sidecar")
      return
    }

    MetalLibraryAnchor.register
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.idleUnloadSeconds = 0
    options.libraryFolders = [.init(id: "row-1114-mtp", path: targetPath)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    do {
      let models = await host.models()
      let target = try #require(models.first { $0.libraryFolderId == "row-1114-mtp" })
      var mtpProfile = NativeLoadProfile()
      mtpProfile.mtpDepth = 1
      let loaded = try await host.load(target.id, profile: mtpProfile)
      #expect(loaded.model?.mtpDepth == 1)

      let tool = LocalToolDefinition(name: "unused", description: "Unused verification tool.",
        parameters: Data(#"{"type":"object"}"#.utf8))
      var request = LocalInferenceRequest(messages: [.init(role: .user, content: "Reply with exactly the word red.")],
        tools: [tool], toolChoice: .none, parallelTools: false, maxTokens: 48, temperature: 0)
      request.sampling.seed = 42
      let speculative = try await host.complete(model: target.id, request: request)
      let mtpStatus = await host.status()
      try #require(mtpStatus.model?.mtpAcceptance != nil, "The production route must report actual MTP proposals")

      _ = try await host.unload()
      let ordinaryLoad = try await host.load(target.id, profile: NativeLoadProfile())
      #expect(ordinaryLoad.model?.mtpDepth == nil)
      let ordinary = try await host.complete(model: target.id, request: request)
      #expect(speculative.text == ordinary.text)
      #expect(speculative.finishReason == ordinary.finishReason)
      #expect(speculative.outputTokens == ordinary.outputTokens)
      _ = try await host.unload()
      await host.shutdown()
    } catch {
      await host.shutdown()
      throw error
    }
  }
}
