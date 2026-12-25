// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

struct NativeExoticCoreM10Tests {
  @Test func orderedBorrowsAndTransitionIdentity() throws {
    try Device.withDefaultDevice(.cpu) {
      func build(_ metadata: AdaptiveTransitionMetadata?, producerFirst: Bool = true,
        sourcePass: Int = 0, guidance: NativeLoopCDConfig? = nil) throws -> LoopedExecutionSchedule {
        let producer = LogicalVisit(visitIndex: producerFirst ? 0 : 1, physicalLayer: 0, passIndex: 0,
          phase: .recurrentCore, writeOwnerIndices: [0])
        let consumer = LogicalVisit(visitIndex: producerFirst ? 1 : 0, physicalLayer: 0, passIndex: 1,
          phase: .recurrentCore, writeOwnerIndices: [], readBindings: [.init(sourceOwnerIndex: 0, sourcePassIndex: sourcePass)],
          adaptiveTransition: metadata)
        return try LoopedExecutionSchedule(modelFamily: "fixture", activePasses: 2, maxPasses: 2,
          visits: producerFirst ? [producer, consumer] : [consumer, producer],
          owners: [.init(ownerIndex: 0, physicalLayer: 0, passIndex: 0, kind: .appendOnly)], loopCD: guidance)
      }
      let fixed = try build(nil)
      #expect(fixed.visits.allSatisfy { $0.adaptiveTransition == nil })
      #expect(throws: CoreFailure.self) { try build(nil, producerFirst: false) }
      #expect(throws: CoreFailure.self) { try build(nil, sourcePass: 1) }
      func key(_ id: String, _ parent: String, _ depth: Int, _ boundary: Int) throws -> String {
        try build(.init(transitionId: id, parentState: parent, depth: depth, commitBoundary: boundary)).fingerprint.keyComponent
      }
      let keys = try [key("a", "b", 1, 2), key("a", "b", 1, 3), key("a", "b", 2, 2),
        key("x", "b", 1, 2), key("a", "x", 1, 2)]
      #expect(Set(keys + [fixed.fingerprint.keyComponent]).count == 6)
      #expect(try key("a", "b", 1, 2) == keys[0])
      #expect(try build(nil, guidance: NativeLoopCDConfig(loopcd: true)).fingerprint != fixed.fingerprint)
    }
  }

  @Test func wispSeparateProjectionsOnBothSidesOfFormerThreshold() throws {
    Device.withDefaultDevice(.cpu) {
      let config = NativeWisp21Qwen2Configuration(hiddenSize: 32, hiddenLayers: 1, intermediateSize: 64,
        attentionHeads: 4, kvHeads: 2, vocabularySize: 64)
      let layer = NativeWisp21Qwen2Attention(config)
      for length in [32, 33] {
        let x = MLXArray((0..<(length * 32)).map { Float($0 % 13) / 13 }).reshaped(1, length, 32)
        func split(_ projection: Linear, heads: Int) -> MLXArray {
          projection(x).reshaped(1, length, heads, 8).transposed(0, 2, 1, 3)
        }
        let q = applyRotaryPosition(layer.rope, to: split(layer.wq, heads: 4), offset: nil)
        let k = applyRotaryPosition(layer.rope, to: split(layer.wk, heads: 2), offset: nil)
        let v = split(layer.wv, heads: 2)
        let attention = attentionWithCacheUpdate(queries: q, keys: k, values: v, cache: nil,
          scale: layer.scale, mask: .causal).transposed(0, 2, 1, 3).reshaped(1, length, 32)
        let expected = layer.wo(attention).asArray(Float.self)
        let actual = layer(x, mask: .causal, cache: nil).asArray(Float.self)
        #expect(actual == expected)
      }
    }
  }
}
