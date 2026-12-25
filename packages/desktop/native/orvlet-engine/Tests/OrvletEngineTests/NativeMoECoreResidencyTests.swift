// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// AX-9: MoE-CORE (specs/routed-expert-paging-prefetch-row-2293.md) — nonuniform layer residency,
// frequency-recency replacement, the cross-layer transition predictor and the double-buffered stager.

import Foundation
import Testing
@testable import OrvletEngine

/// Deterministic 53-bit linear congruential source, so hit-rate comparisons never depend on a seed.
private struct MoECoreLCG {
  var state: UInt64
  mutating func nextUnit() -> Double {
    state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
    return Double(state >> 11) / Double(1 << 53)
  }
}

private func pick(_ rng: inout MoECoreLCG, weights: [Double]) -> Int {
  let total = weights.reduce(0, +)
  var r = rng.nextUnit() * total
  for (index, weight) in weights.enumerated() {
    r -= weight
    if r < 0 { return index }
  }
  return weights.count - 1
}

@Suite struct NativeMoECoreResidencyTests {
  typealias Key = NativeRoutedExpertLayout.Expert

  // MARK: - Nonuniform allocator

  @Test func nonuniformAllocationSumsToTheBudgetAndFavoursHotLayers() {
    let allocation = NativeMoECoreNonuniformAllocator.allocate(
      totalSlots: 16, moeLayers: [0, 1, 2, 3], weights: [0: 10, 1: 3, 2: 2, 3: 1])
    #expect(allocation.consumedSlots == 16)
    #expect(allocation.slotsPerLayer.values.reduce(0, +) == 16)
    // The hot layer earns the most resident slots and strictly more than a cold layer.
    #expect(allocation.slotsPerLayer[0]! > allocation.slotsPerLayer[1]!)
    #expect(allocation.slotsPerLayer[0]! > allocation.slotsPerLayer[3]!)
  }

  @Test func nonuniformAllocationNeverExceedsTheGlobalCap() {
    for totalSlots in [1, 2, 3, 4, 5, 8, 16, 64, 1000] {
      let layers = [0, 1, 2, 3, 4, 5]
      var weights: [Int: Double] = [:]
      for (index, layer) in layers.enumerated() { weights[layer] = Double(index + 1) }
      let allocation = NativeMoECoreNonuniformAllocator.allocate(
        totalSlots: totalSlots, moeLayers: layers, weights: weights)
      #expect(allocation.slotsPerLayer.values.reduce(0, +) <= totalSlots)
      #expect(allocation.consumedSlots <= totalSlots)
    }
  }

  // MARK: - Frequency-recency replacement

  @Test func frequencyRecencyEvictsColdEntriesBeforeHotAndWarmPinsLast() {
    let pinned = Key(layer: 0, expert: 0)
    let hot = Key(layer: 0, expert: 1)
    let coldA = Key(layer: 0, expert: 2)
    let coldB = Key(layer: 0, expert: 3)
    let coldC = Key(layer: 0, expert: 4)

    var policy = NativeMoECoreReplacementPolicy(capacity: 3, warmPins: [pinned])
    #expect(policy.insert(pinned).isEmpty)
    #expect(policy.insert(hot).isEmpty)
    for _ in 0..<5 { policy.touch(hot) }
    #expect(policy.insert(coldA).isEmpty)
    // The cold entry is evicted before the hot one and before the warm pin.
    #expect(policy.insert(coldB) == [coldA])
    #expect(policy.resident.contains(pinned))
    #expect(policy.resident.contains(hot))
    #expect(policy.insert(coldC).count >= 1)
    #expect(policy.resident.contains(pinned), "a warm-pinned entry is never evicted while others exist")
  }

  @Test func frequencyRecencyBeatsLRUAtEqualSlots() {
    // 3 hot experts, 5 cold, 4 slots. Each cycle: 100 hot accesses, then a cold sweep of 5. LRU evicts
    // the hot set during the sweep; frequency-recency keeps it because cold entries stay low-frequency.
    var rng = MoECoreLCG(state: 0x5EED_2610_0195_0)
    let hotWeights: [Double] = [1, 1, 1]
    let coldWeights: [Double] = [1, 1, 1, 1, 1]
    var trace: [Key] = []
    for _ in 0..<60 {
      for _ in 0..<100 { trace.append(Key(layer: 0, expert: pick(&rng, weights: hotWeights))) }
      for _ in 0..<5 { trace.append(Key(layer: 0, expert: 3 + pick(&rng, weights: coldWeights))) }
    }

    let lru = simulate(trace: trace, slotsPerLayer: [0: 4], freqRecency: false)
    let freq = simulate(trace: trace, slotsPerLayer: [0: 4], freqRecency: true)
    #expect(freq.hits > lru.hits)
  }

  // MARK: - Combined nonuniform + frequency-recency vs uniform LRU

  @Test func nonuniformPlusFrequencyRecencyBeatsUniformLRU() {
    // Four layers, eight experts each, one global budget of 16 slots. Layer 0 dominates the trace.
    let layers = [0, 1, 2, 3]
    let layerWeights: [Double] = [75, 15, 7, 3]
    let expertWeights: [Double] = (0..<8).map { 1.0 / Double($0 + 1) }

    var rng = MoECoreLCG(state: 0x2610_0195_0)
    var trace: [Key] = []
    for _ in 0..<4_000 {
      let layer = layers[pick(&rng, weights: layerWeights)]
      trace.append(Key(layer: layer, expert: pick(&rng, weights: expertWeights)))
    }

    let uniform: [Int: Int] = [0: 4, 1: 4, 2: 4, 3: 4]
    let nonuniform = NativeMoECoreNonuniformAllocator.allocate(
      totalSlots: 16, moeLayers: layers, weights: [0: 10, 1: 3, 2: 2, 3: 1]).slotsPerLayer

    let uniformLRU = simulate(trace: trace, slotsPerLayer: uniform, freqRecency: false)
    let nonuniformFreq = simulate(trace: trace, slotsPerLayer: nonuniform, freqRecency: true)
    #expect(nonuniformFreq.hits > uniformLRU.hits)
  }

  private func simulate(
    trace: [Key], slotsPerLayer: [Int: Int], freqRecency: Bool
  ) -> (hits: Int, misses: Int) {
    var freqCaches: [Int: NativeMoECoreReplacementPolicy] = [:]
    var lruCaches: [Int: NativeExpertLRUPolicy] = [:]
    var hits = 0
    var misses = 0
    for key in trace {
      let layer = key.layer
      if freqRecency {
        var cache = freqCaches[layer] ?? NativeMoECoreReplacementPolicy(
          capacity: slotsPerLayer[layer] ?? 0)
        if cache.contains(key) {
          hits += 1
          cache.touch(key)
        } else {
          misses += 1
          cache.insert(key)
        }
        freqCaches[layer] = cache
      } else {
        var cache = lruCaches[layer] ?? NativeExpertLRUPolicy(capacity: slotsPerLayer[layer] ?? 0)
        if cache.contains(key) {
          hits += 1
          cache.touch(key)
        } else {
          misses += 1
          cache.insert(key, prefetched: false)
        }
        lruCaches[layer] = cache
      }
    }
    return (hits, misses)
  }

  // MARK: - Cross-layer transition predictor

  @Test func crossLayerPredictorRecoversCorrelatedTransitions() {
    let predictor = NativeCrossLayerExpertPredictor()
    for _ in 0..<200 {
      predictor.observe(layer: 0, fromExpert: 0, toExpert: 2)
      predictor.observe(layer: 0, fromExpert: 0, toExpert: 2)
      predictor.observe(layer: 0, fromExpert: 0, toExpert: 7)
      predictor.observe(layer: 0, fromExpert: 1, toExpert: 5)
    }
    #expect(predictor.topK(layer: 0, fromExpert: 0, k: 3).first == 2)
    #expect(predictor.topK(layer: 0, fromExpert: 0, k: 1) == [2])
    #expect(predictor.topK(layer: 0, fromExpert: 1, k: 1) == [5])
    // The predicted next-layer experts are the exact shape `prefetchNextLayer` consumes.
    #expect(predictor.predictedNextLayer(after: 0, fromExpert: 0, k: 1) == [2])
  }

  @Test func predictorDecayLetsARecentRegimeDominate() {
    let predictor = NativeCrossLayerExpertPredictor()
    // An old regime: 0 -> 2.
    for _ in 0..<200 { predictor.observe(layer: 0, fromExpert: 0, toExpert: 2) }
    // A newer regime with decay down-weights the old observations: 0 -> 9.
    for _ in 0..<50 { predictor.observe(layer: 0, fromExpert: 0, toExpert: 9, decay: 0.8) }
    #expect(predictor.topK(layer: 0, fromExpert: 0, k: 1) == [9])
  }

  // MARK: - Double-buffered prefill stager

  @Test func doubleBufferStagerBoundsPeakAndOverlapsEveryBatch() {
    let plan = NativeMoECoreDoubleBufferPlan(tokensPerBuffer: 8, expertBytesPerToken: 1_024)
    #expect(plan.bufferBytes == 8_192)
    #expect(plan.peakBytes == 16_384)

    let chunks = plan.chunks(for: 37)  // 37 tokens -> 8,8,8,8,5
    #expect(chunks == [8, 8, 8, 8, 5])

    let stager = NativeMoECoreDoubleBufferStager(plan: plan)
    let peak = stager.runPrefill(chunks: chunks)
    #expect(peak <= plan.peakBytes)
    #expect(stager.overlapCount == chunks.count - 1, "every stage/consume pair overlaps")
  }

  @Test func doubleBufferPeakNeverExceedsTwoBuffersEvenForLongPrefills() {
    let plan = NativeMoECoreDoubleBufferPlan(tokensPerBuffer: 256, expertBytesPerToken: 8)
    let stager = NativeMoECoreDoubleBufferStager(plan: plan)
    for _ in 0..<100 {
      let peak = stager.runPrefill(chunks: Array(repeating: 256, count: 32))
      #expect(peak <= plan.peakBytes)
    }
  }
}
