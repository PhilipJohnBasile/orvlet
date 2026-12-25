// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

struct NativeInkling2BatchedAndAgentDSparkTests {
  @Test func independentSequencesAndBoundedPaging() throws {
    try Device.withDefaultDevice(.cpu) {
      var owners: [CacheOwnerDescriptor] = []
      var visits: [LogicalVisit] = []
      for index in 0..<48 {
        let physical = index % 24
        let pass = index / 24
        let kind: CacheOwnerKind = physical % 6 == 5 ? .appendOnly : .boundedWindow(windowSize: 32)
        owners.append(.init(ownerIndex: 2 * index, physicalLayer: physical, passIndex: pass, kind: kind))
        owners.append(.init(ownerIndex: 2 * index + 1, physicalLayer: physical, passIndex: pass,
          kind: .recurrentState(slots: 4, kernelSize: 4)))
        visits.append(.init(visitIndex: index, physicalLayer: physical, passIndex: pass, phase: .recurrentCore,
          writeOwnerIndices: [2 * index, 2 * index + 1]))
      }
      let schedule = try LoopedExecutionSchedule(modelFamily: "inkling2_loop", activePasses: 2,
        maxPasses: 2, visits: visits, owners: owners)
      let cache = KVCacheCost(bytesPerToken: 8, windowBytesPerToken: 40, windowTokens: 32, fixedBytes: 192)
      let pages = Inkling2ExpertPaging(expertBytes: 1 << 22, pageBytes: 4096, hotPages: 2, stagingPages: 1)
      let lanes = [NativeInkling2BatchedLayout.Sequence(id: 7, context: 131072), .init(id: 2, context: 262144)]
      func layout(_ lanes: [NativeInkling2BatchedLayout.Sequence], _ limit: UInt64) throws -> NativeInkling2BatchedLayout {
        try NativeInkling2BatchedLayout(schedule: schedule, sequences: lanes, cache: cache, nonExpertBytes: 512,
          expertBytes: 1 << 22, paging: pages, limit: limit)
      }
      let expected: UInt64 = 512 + 3 * 4096 + (131072 + 262144) * 8 + 2 * (40 * 32 + 192)
      #expect(try layout(lanes, expected).warmBytes == expected)
      #expect(throws: CoreFailure.self) { try layout(lanes, expected - 1) }
      #expect(throws: CoreFailure.self) { try layout([lanes[0], lanes[0]], .max) }
      visits[47] = .init(visitIndex: 47, physicalLayer: 23, passIndex: 1, phase: .recurrentCore,
        writeOwnerIndices: [92, 93])
      let alias = try LoopedExecutionSchedule(modelFamily: "inkling2_loop", activePasses: 2, maxPasses: 2,
        visits: visits, owners: owners)
      #expect(throws: CoreFailure.self) {
        try NativeInkling2BatchedLayout(schedule: alias, sequences: lanes, cache: cache, nonExpertBytes: 512,
          expertBytes: 1 << 22, paging: pages, limit: .max)
      }
    }
  }

  @Test func sampledLawAndRepeatability() throws {
    try Device.withDefaultDevice(.cpu) {
      let q = [0.75, 0.25]
      let logits: [[Float]] = [[0, log(3.0)], [0, 0]]
      func sample(_ position: Int) throws -> Int {
        let random = NativeDSparkRandom(seed: 43)
        let token = random.sample(q, position: position, draw: 2)
        let sampling = NativeDSparkSampling(temperature: 1, unseededKey: 43)
        return try Inkling2StochasticVerifier.verify(draft: [token], proposal: [q], targetLogits: logits,
          sampling: sampling, position: position).emitted[0]
      }
      var ones = 0
      for position in 0..<4096 { ones += try sample(position) }
      #expect(abs(Double(ones) / 4096 - 0.75) < 0.03)
      let first = try sample(123)
      #expect(try sample(123) == first)
      #expect(throws: CoreFailure.self) {
        try Inkling2StochasticVerifier.verify(draft: [1], proposal: [[1, 0]], targetLogits: logits,
          sampling: .init(temperature: 1), position: 0)
      }
    }
  }

  @Test func toolJSONAndThinkingAdmission() throws {
    Device.withDefaultDevice(.cpu) {
      let tool = LocalToolDefinition(name: "lookup", description: "Lookup", parameters: Data("{}".utf8))
      var request = LocalInferenceRequest(messages: [], tools: [tool], toolChoice: .required, parallelTools: false,
        maxTokens: 20, temperature: 0.7)
      request.responseFormat = .jsonObject
      request.thinkingBudget = 4
      let all: NativeInkling2ServingBridge.AgentFeatures = [.sampled, .toolProtocol, .jsonMatcher, .thinkingBudget]
      #expect(NativeInkling2ServingBridge.accepts(request, agentFeatures: all))
      for missing in [NativeInkling2ServingBridge.AgentFeatures.sampled, .toolProtocol, .jsonMatcher, .thinkingBudget] {
        #expect(!NativeInkling2ServingBridge.acceptsProductionAgent(request, features: all.subtracting(missing)))
      }
      #expect(!NativeInkling2ServingBridge.accepts(request))
      request.thinkingBudget = -1
      #expect(!NativeInkling2ServingBridge.acceptsProductionAgent(request, features: all))
    }
  }

  @Test func restoreWrappedDFlareRowsAtAlignedPrefix() throws {
    try Device.withDefaultDevice(.cpu) {
      let local = Inkling2SlidingKVCache(windowSize: 4, rollbackSlack: 0)
      let caches: [KVCache] = [local, KVCacheSimple(), Inkling2SlidingKVCache(windowSize: 4, rollbackSlack: 0)]
      func append(_ start: Int, _ count: Int) {
        let row = MLXArray((start..<start + count).map(Float.init)).reshaped([1, 1, count, 1])
        for cache in caches { _ = cache.update(keys: row, values: row) }
      }
      append(0, 6)
      let before = try #require(local.capturePromptWindowSnapshot().keys).asArray(Float.self)
      let snap = try #require(Inkling2DFlareRing.capture(caches, position: 6))
      append(6, 3)
      #expect(Inkling2DFlareRing.capture(caches, position: 6) == nil)
      #expect(Inkling2DFlareRing.restore(caches, to: snap))
      #expect(caches.allSatisfy { $0.offset == 6 })
      let after = try #require(local.capturePromptWindowSnapshot().keys).asArray(Float.self)
      #expect(before == after)
    }
  }
}
