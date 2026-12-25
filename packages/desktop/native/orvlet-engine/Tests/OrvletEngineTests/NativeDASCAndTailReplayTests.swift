// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeDASCAndTailReplayTests {
  init() { MetalLibraryAnchor.register }

  @Test func packsTheLongestHorizonHeadsAndRestoresTheirOriginalBits() throws {
    let aLog: [Float] = [2, -8, -1, 4, -5, 0, 8, -3, 1, 5]
    let heads = try #require(NativeDASCCompressedState.retainedHeads(aLog: aLog, keepRatio: 0.35))
    #expect(heads == [1, 4, 7])
    #expect(heads.map { aLog[$0] }.max()! < aLog.indices.filter { !heads.contains($0) }.map { aLog[$0] }.min()!)
    let values = (0..<(10 * 8 * 8)).map { Float($0 + 1) / 8 }
    let recurrent = MLXArray(values, [1, 10, 8, 8])
    let convolution = MLXArray.ones([1, 2, 8])
    let exact = NativeRecurrentCheckpoints.Checkpoint(position: 64, states: [[convolution, recurrent]])
    let packed = NativeRecurrentCheckpoints.compress(exact, layers: [0],
      selections: [0: .init(headCount: 10, retained: heads)])
    #expect(Double(exact.bytes) / Double(packed.bytes) >= 2.5)
    let mamba = MambaCache(), attention = KVCacheSimple()
    attention.offset = 64
    #expect(NativeRecurrentCheckpoints.restore([mamba, attention], layers: [0], to: packed))
    #expect(mamba.state[0].asArray(Float.self) == convolution.asArray(Float.self))
    let restored = mamba.state[1].asArray(Float.self)
    for head in 0..<10 {
      let range = (head * 64)..<((head + 1) * 64)
      if heads.contains(head) {
        #expect(restored[range].map(\.bitPattern) == values[range].map(\.bitPattern))
      } else {
        #expect(restored[range].allSatisfy { $0.bitPattern == 0 })
      }
    }
  }

  @Test func tailReplayReadsExactKVAndOnlyForwardsTheBoundedSuffix() throws {
    let lcp = 4099, retained = 4321
    let tokens = Array(0..<retained)
    let original = MLXArray(tokens.map(Float.init), [1, 1, retained, 1])
    let attention = KVCacheSimple(), mamba = MambaCache()
    attention.state = [original, original]
    mamba.state = [MLXArray(123), MLXArray(456)]
    mamba.offset = retained
    var replayed: [Int] = []
    let replayCount = NativeTailReplay.restore([mamba, attention], layers: [0], tokens: tokens, position: lcp) {
      chunk, scratch in
      let start = try #require(chunk.first)
      #expect(scratch[1].offset == start)
      if replayed.isEmpty { #expect(scratch[0].state.isEmpty) }
      replayed += chunk
      let wrongKV = MLXArray.zeros([1, 1, chunk.count, 1])
      let (keys, _) = scratch[1].update(keys: wrongKV, values: wrongKV)
      #expect(keys.dim(2) == start + chunk.count)
      #expect(keys[0, 0, start, 0].item(Float.self) == Float(start))
      let freshMamba = try #require(scratch[0] as? MambaCache)
      freshMamba.state = [MLXArray(999), MLXArray(777)]
    }
    let count = try #require(replayCount)
    #expect(count == 327)
    #expect(replayed == Array(tokens[(lcp - count)..<lcp]))
    #expect(attention.offset == lcp && mamba.offset == lcp)
    #expect(attention.state[0].asArray(Float.self) == tokens.prefix(lcp).map(Float.init))
    #expect(mamba.state[1].item(Int.self) == 777)
  }

  @Test func chatPolicyKeepsExactReuseBitIdenticalAndOptsIntoAnUnalignedHit() throws {
    typealias Fixture = NativeRecurrentPromptCheckpointsTests
    let model = try Fixture.tinyModel(), governor = EngineGovernor(observeSystem: false)
    let prompt = Fixture.prompt(100, seed: 3)
    let lcp = 95
    let next = Array(prompt.prefix(lcp)) + [383, 382, 381, 380]
    let schedule = NativePromptSchedule.forModel(model, tokens: next.count, prefill: Fixture.prefill)

    func retainedPrefix(experiment: NativeHybridReuseExperiment?) throws -> NativePromptReuse.Prefix {
      let reuse = NativePromptReuse()
      let earlier = try Fixture.turn(model, prompt: prompt)
      try Fixture.keep(earlier, prompt: prompt, in: reuse, admission: reuse.begin(partition: .default), governor: governor)
      let admission = reuse.begin(partition: .default)
      return try NativeHybridReuseExperiment.$current.withValue(experiment) {
        try #require(reuse.take(admission: admission, key: "tiny", prompt: next, schedule: schedule))
      }
    }

    let exact = try retainedPrefix(experiment: nil)
    #expect(exact.tokens == 64)
    let coldTurn = try Fixture.turn(model, prompt: next)
    let exactTurn = try Fixture.turn(model, prompt: next, reused: exact)
    #expect(exactTurn.row == coldTurn.row && exactTurn.tokens == coldTurn.tokens)

    let experiment = try #require(NativeHybridReuseExperiment(model: model, compresses: false, policy: .approximateTailReplay))
    let approx = try retainedPrefix(experiment: experiment)
    #expect(approx.tokens == lcp)
    #expect(approx.cache.allSatisfy { $0.offset == lcp })
    #expect(approx.resumedSchedule?.tokens == lcp)
  }

  @Test func fimCapturesCompressedInteriorAnchorsAndReplaysAnUnalignedHit() throws {
    typealias Fixture = NativeRecurrentPromptCheckpointsTests
    let model = try Fixture.tinyModel()
    let experiment = try #require(NativeHybridReuseExperiment(model: model, compresses: true, policy: .approximateTailReplay))
    let cache = try model.newCache(parameters: nil)
    let layers = try #require(NativeRecurrentCheckpoints.recurrentLayers(cache))
    let prompt = Fixture.prompt(100, seed: 3)
    let fim = NativeHybridFIMPrefixCache(maxAnchors: 4, anchorStride: 32)
    let admission = fim.begin()
    let boundary = NativeHybridReuseExperiment.$current.withValue(experiment) {
      NativeHybridFIMPrefillBoundary(model, promptTokens: prompt, recurrentLayers: layers,
        reusedPositions: 0, anchorStride: 32, maxAnchors: 4)
    }
    _ = try boundary.prepare(LMInput(tokens: MLXArray(prompt.map(Int32.init))), cache: cache,
      state: nil, prefill: Fixture.prefill)
    let end = try #require(boundary.endAnchor)
    #expect(end.recurrent.compressed.isEmpty)
    let interior = boundary.capturedAnchors.filter { $0.position < end.position }
    #expect(interior.count == 3 && interior.allSatisfy { $0.recurrent.compressed.count == layers.count })
    #expect(fim.stage(admission: admission, key: "fim", promptTokens: prompt, cache: cache,
      recurrentLayers: layers, anchors: boundary.capturedAnchors, endAnchor: end, retainedHidden: nil))
    let governor = EngineGovernor(observeSystem: false)
    #expect(fim.commit(reserve: CacheAndReasoningTests.reserve(governor)))

    let next = Array(prompt.prefix(95)) + [383, 382, 381, 380]
    let taken = try NativeHybridReuseExperiment.$current.withValue(experiment) {
      try #require(fim.take(admission: fim.begin(), key: "fim", promptTokens: next, requireHidden: false))
    }
    #expect(taken.reusedTokens == 95 && taken.cache.allSatisfy { $0.offset == 95 })
    #expect(taken.inheritedAnchors.map(\.position) == [32, 64])
  }
}
