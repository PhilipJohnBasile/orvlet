// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLLM
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct MLXPhaseAdmissionRow1450Tests {
  /// 112 is outside MLX's fused prefill widths (64, 72, 80, 96, 128, 192, 256 under MLX core 0.32.2).
  @Test func unsupportedHeadWidthKeepsTheLoadedModelOnFixedAdmission() throws {
    MetalLibraryAnchor.register
    let config = try JSONDecoder().decode(Qwen3Configuration.self, from: Data(#"{"hidden_size":224,"num_hidden_layers":1,"intermediate_size":448,"num_attention_heads":2,"num_key_value_heads":1,"head_dim":112,"rms_norm_eps":0.000001,"vocab_size":128,"max_position_embeddings":2048}"#.utf8))
    let model = Qwen3Model(config)
    let geometry = KVCacheGeometry(layers: 1, fullAttentionLayers: 1, attentionHeads: 2,
      kvHeads: 1, headDim: 112, hiddenSize: 224, trainedContextTokens: 2048)
    #expect(NativeMLXPhasePricing.inspect(model, geometry: geometry, vocabulary: 128) == nil)
  }

  @Test func realGovernorChoosesEachAffordableChunkWithoutIncreasingItsCap() throws {
    let pricing = NativeMLXPhasePricing(hiddenSize: 1024, intermediateSize: 2816,
      attentionWidth: 1536, vocabularySize: 151936)
    let plan = NativeTurnAdmissionPlan(kvBytesPerToken: 2048, contextTokens: 32768, maximumTokens: 1024)
    let candidates = try pricing.candidates(plan: plan, promptTokens: 8192, totalTokens: 9216, preferredChunk: 2048)
    #expect(candidates.map { $0.chunk } == [2048, 1024, 512])
    for target in candidates {
      let cap = try target.estimate.total()
      let governor = EngineGovernor(budget: NativeMemoryBudget(physical: 16 << 30, recommended: 12 << 30),
        observeSystem: false, systemAvailable: { nil })
      governor.configureWiredLimit(bytes: cap)
      var admitted: (chunk: Int, lease: NativeMemoryLease)?
      for candidate in candidates {
        do {
          admitted = (candidate.chunk, try governor.reserveModelMemory(candidate.estimate, job: "phase-control"))
          break
        } catch let failure as CoreFailure { #expect(failure.code == "resource_pressure") }
      }
      #expect(admitted?.chunk == target.chunk)
      #expect(governor.wiredBudgetBytes == cap && governor.reservedBytes == cap)
      #expect(target.prefillBytes <= cap && target.decodeBytes <= cap)
      admitted = nil
      #expect(governor.reservedBytes == 0)
    }
    let smallest = try #require(candidates.last)
    let governor = EngineGovernor(observeSystem: false, systemAvailable: { nil })
    let tooSmall = try smallest.estimate.total() - 1
    governor.configureWiredLimit(bytes: tooSmall)
    for candidate in candidates {
      #expect(throws: CoreFailure.self) { try governor.reserveModelMemory(candidate.estimate, job: "phase-refusal") }
    }
    #expect(governor.reservedBytes == 0 && governor.wiredBudgetBytes == tooSmall)
  }

  @Test func theUncappedDefaultIs512AndCandidatesOnlyGoDown() {
    #expect(NativeMLXPhasePricing.chunkCandidates(preferredChunk: nil) == [512, 256, 128])
    #expect(NativeMLXPhasePricing.chunkCandidates(preferredChunk: 2048) == [2048, 1024, 512])
    #expect(NativeMLXPhasePricing.chunkCandidates(preferredChunk: 1024) == [1024, 512, 256])
    #expect(NativeMLXPhasePricing.chunkCandidates(preferredChunk: 96) == [96, 32])
    #expect(NativeMLXPhasePricing.chunkCandidates(preferredChunk: 32) == [32])
    for preferred in [nil, 32, 96, 512, 1024, 2048] as [Int?] {
      let chunks = NativeMLXPhasePricing.chunkCandidates(preferredChunk: preferred)
      #expect(chunks.first == (preferred ?? 512) && chunks == chunks.sorted(by: >), "never above the ceiling")
      #expect(chunks.allSatisfy { $0 == chunks.first || $0 % 32 == 0 })
    }
  }

  @Test func aRetainedPartitionChunkIsTriedFirstSoTheReuseIdentityStaysStable() throws {
    let pricing = NativeMLXPhasePricing(hiddenSize: 1024, intermediateSize: 2816,
      attentionWidth: 1536, vocabularySize: 151936)
    let plan = NativeTurnAdmissionPlan(kvBytesPerToken: 2048, contextTokens: 32768, maximumTokens: 1024)
    let candidates = try pricing.candidates(plan: plan, promptTokens: 8192, totalTokens: 9216, preferredChunk: 2048)
    #expect(NativeMLXPhasePricing.retainedFirst(candidates, retainedChunk: 1024).map(\.chunk) == [1024, 2048, 512])
    #expect(NativeMLXPhasePricing.retainedFirst(candidates, retainedChunk: 2048).map(\.chunk) == [2048, 1024, 512])
    #expect(NativeMLXPhasePricing.retainedFirst(candidates, retainedChunk: 640).map(\.chunk) == [2048, 1024, 512],
      "a chunk that is not a candidate never adds a new admission option")
    #expect(NativeMLXPhasePricing.retainedFirst(candidates, retainedChunk: nil).map(\.chunk) == [2048, 1024, 512])

    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    let partition = PromptCachePartition(key: "chunk-preference", salt: nil)
    #expect(store.retainedChunk(partition) == nil)
    _ = CacheAndReasoningTests.turn(store, partition, [1, 2, 3], governor: governor,
      key: "model/upstream/chunk:1024/" + NativePromptBoundary.policy)
    #expect(store.retainedChunk(partition) == 1024)
    #expect(store.retainedChunk(.default) == nil)
  }

  @Test func explicitCeilingAndDecodePeakCannotBeHiddenBySmallerChunks() throws {
    let pricing = NativeMLXPhasePricing(hiddenSize: 1024, intermediateSize: 2816,
      attentionWidth: 1536, vocabularySize: 151936)
    let plan = NativeTurnAdmissionPlan(kvBytesPerToken: 1 << 20, contextTokens: 32768, maximumTokens: 30000)
    let candidates = try pricing.candidates(plan: plan, promptTokens: 512, totalTokens: 32768, preferredChunk: 256)
    #expect(candidates.count == 1 && candidates[0].chunk == 256)
    #expect(try candidates[0].estimate.total() == candidates[0].decodeBytes)
    #expect(candidates[0].decodeBytes > candidates[0].prefillBytes)
  }

  @Test func idleReclamationPreservesProtectedPendingAndStagedAdmissions() {
    MetalLibraryAnchor.register
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false, systemAvailable: { nil })
    let incoming = PromptCachePartition(key: "incoming", salt: nil)
    let idle = PromptCachePartition(key: "idle", salt: nil)
    let running = PromptCachePartition(key: "running", salt: nil)
    for partition in [incoming, idle, running] {
      _ = CacheAndReasoningTests.turn(store, partition, Array(1...5), governor: governor)
    }
    let admission = store.begin(partition: running)
    _ = store.stage(admission: admission, key: "model/upstream", partition: running,
      prompt: Array(1...6), cache: CacheAndReasoningTests.cache(6), boundary: CacheAndReasoningTests.boundary(tokens: 6))
    let before = store.stats(enabled: true) { UInt64($0) * 1024 }
    let reserved = governor.reservedBytes
    let reclaimed = store.reclaimIdle(excluding: incoming)
    #expect(reclaimed.cleared == 1 && reclaimed.tokens == 5)
    #expect(store.retained(incoming) != nil && store.retained(running) != nil && store.retained(idle) == nil)
    #expect(store.admission(for: running) != nil)
    #expect(governor.reservedBytes < reserved)
    let after = store.stats(enabled: true) { UInt64($0) * 1024 }
    #expect(after.requests == before.requests && after.hits == before.hits && after.misses == before.misses)
    #expect(store.commit(reserve: CacheAndReasoningTests.reserve(governor)))
    #expect(store.retained(running)?.tokens.count == 6)
    _ = store.clear()
    #expect(governor.reservedBytes == 0)
  }

  @Test func rawTextAdmissionCountsTheActualCompletionPromptOnce() {
    let raw = String(repeating: "full prompt ", count: 100)
    var request = LocalInferenceRequest(messages: [.init(role: .user, content: raw)], tools: [],
      toolChoice: .none, parallelTools: false, maxTokens: 16, temperature: 0)
    request.rawPrompt = raw
    #expect(NativeTurnText(request).text.components(separatedBy: raw).count == 2)
  }
}
