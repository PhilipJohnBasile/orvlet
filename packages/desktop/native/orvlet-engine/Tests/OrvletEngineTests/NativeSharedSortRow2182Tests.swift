// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// One shared vocabulary sort for top-p, min-p and top-k (specs/orvlet-engine-flint-sampling-row-2182.md).
@Suite(.serialized) struct NativeSharedSortRow2182Tests {
  init() { MetalLibraryAnchor.register }

  static func parameters(topP: Float, topK: Int, minP: Float = 0, temperature: Float = 0.8) -> GenerateParameters {
    var parameters = GenerateParameters(temperature: temperature)
    parameters.topP = topP; parameters.topK = topK; parameters.minP = minP
    return parameters
  }

  /// Distinct logits per row (ties at the k boundary are the one case the two forms may break differently).
  static func logits(_ row: Int, vocabulary: Int) -> MLXArray {
    MLXRandom.seed(UInt64(1000 + row))
    let base = MLXRandom.normal([1, vocabulary]) * 3
    return base + MLXArray((0..<vocabulary).map { Float($0) * 1e-6 }).reshaped(1, vocabulary)
  }

  @Test func theSharedSortGivesTheSameTokensAsThePinnedSamplerAtAFixedSeed() {
    for (topP, topK, minP) in [(0.95 as Float, 20, 0 as Float), (0.9, 5, 0), (0.5, 50, 0.02), (0.99, 1000, 0.05), (0.95, 20, 0.1)] {
      let parameters = Self.parameters(topP: topP, topK: topK, minP: minP)
      let filters = NativeSharedSortProcessor.Filters(parameters)!
      let processor = NativeSharedSortProcessor(filters: filters)
      let pinned = TopPSampler(temperature: 0.8, topP: topP, topK: topK, minP: minP, seed: 99)
      let shared = CategoricalSampler(temperature: 0.8, seed: 99)
      var expected: [Int] = [], produced: [Int] = []
      for row in 0..<150 {
        let logits = Self.logits(row, vocabulary: 4096)
        expected.append(pinned.sample(logits: logits).item(Int.self))
        produced.append(shared.sample(logits: processor.process(logits: logits)).item(Int.self))
      }
      #expect(expected == produced, "topP \(topP) topK \(topK) minP \(minP): first difference at \(zip(expected, produced).enumerated().first { $0.element.0 != $0.element.1 }?.offset ?? -1)")
    }
  }

  @Test func oneSortPerTokenAndNoPartition() {
    let processor = NativeSharedSortProcessor(filters: NativeSharedSortProcessor.Filters(Self.parameters(topP: 0.95, topK: 20))!)
    let before = NativeSharedSortProcessor.sortCount
    for row in 0..<10 { eval(processor.process(logits: Self.logits(row, vocabulary: 2048))) }
    #expect(NativeSharedSortProcessor.sortCount - before == 10, "exactly one vocabulary sort per token")
  }

  @Test func theFilterRunsOnlyWhenTwoFiltersShareASort() {
    #expect(NativeSharedSortProcessor.Filters(Self.parameters(topP: 0.95, topK: 0)) == nil, "top-p alone keeps the library path")
    #expect(NativeSharedSortProcessor.Filters(Self.parameters(topP: 1, topK: 20)) == nil, "top-k alone keeps the library path")
    #expect(NativeSharedSortProcessor.Filters(Self.parameters(topP: 0.95, topK: 20, temperature: 0)) == nil, "greedy needs no filter")
    #expect(NativeSharedSortProcessor.Filters(Self.parameters(topP: 1, topK: 20, minP: 0.05)) == nil, "min-p with top-k and no top-p: no sort at all")
    #expect(NativeSharedSortProcessor.Filters(Self.parameters(topP: 0.9, topK: 0, minP: 0.05)) != nil)
    let neutral = NativeSharedSortProcessor.neutralized(Self.parameters(topP: 0.95, topK: 20, minP: 0.1))
    #expect(neutral.topP == 1 && neutral.topK == 0 && neutral.minP == 0)
  }

  @Test func theFilterTimesAgainstThePinnedSamplerOnARealVocabulary() {
    let logits = Self.logits(7, vocabulary: 150_144)
    let parameters = Self.parameters(topP: 0.95, topK: 20)
    let processor = NativeSharedSortProcessor(filters: NativeSharedSortProcessor.Filters(parameters)!)
    let pinned = TopPSampler(temperature: 1, topP: 0.95, topK: 20, seed: 1), shared = CategoricalSampler(temperature: 1, seed: 1)
    func time(_ body: () -> MLXArray) -> Double {
      for _ in 0..<5 { eval(body()) }
      let start = Date()
      for _ in 0..<60 { eval(body()) }
      return Date().timeIntervalSince(start) / 60 * 1000
    }
    let a = time { pinned.sample(logits: logits) }, b = time { shared.sample(logits: processor.process(logits: logits)) }
    print("FLINT_SORT pinned \(a) ms, shared \(b) ms per token at a 150,144-token vocabulary")
  }
}
