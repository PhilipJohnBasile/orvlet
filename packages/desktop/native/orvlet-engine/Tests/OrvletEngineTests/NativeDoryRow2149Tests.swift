// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2149: Dory's 1/2/4 loop mapping, per-loop key/value pricing and a looped reference forward,
/// proved with a synthetic 72-layer configuration and a two-dimensional block. No Dory checkpoint is
/// read.
struct NativeDoryRow2149Tests {
  private func object(_ overrides: [String: Any] = [:]) -> [String: Any] {
    var config: [String: Any] = [
      "model_type": "dory",
      "hidden_size": 2560, "num_hidden_layers": 72, "vocab_size": 131_072,
      "num_attention_heads": 32, "num_key_value_heads": 8, "head_dim": 80,
      "dory_config": [
        "input_layers": 16, "recurrent_layers": 40, "output_layers": 16,
        "max_loops": 4, "sliding_window": 1024,
      ],
    ]
    for (key, value) in overrides { config[key] = value }
    return config
  }

  private func configuration() throws -> NativeDory.Configuration {
    try NativeDory.Configuration.parse(object())
  }

  @Test func effortMapsToTheRowsOneTwoFourLoops() throws {
    let config = try configuration()
    #expect(try config.loops(forEffort: "low") == 1)
    #expect(try config.loops(forEffort: "medium") == 2)
    #expect(try config.loops(forEffort: "high") == 4)
    #expect(try config.loops(forEffort: "minimal") == 1)
  }

  @Test func anUnknownEffortIsRefusedRatherThanDefaulted() {
    #expect(throws: CoreFailure.self) {
      _ = try NativeDory.Configuration.parse(object()).loops(forEffort: "extreme")
    }
  }

  @Test func theLayerSplitMustAddUp() {
    #expect(throws: CoreFailure.self) {
      try NativeDory.Configuration.parse(object([
        "dory_config": [
          "input_layers": 16, "recurrent_layers": 40, "output_layers": 8,
          "max_loops": 4, "sliding_window": 1024,
        ]
      ]))
    }
  }

  @Test func aDecreasingLoopMapIsRefused() {
    #expect(throws: CoreFailure.self) {
      try NativeDory.Configuration.parse(object([
        "dory_config": [
          "input_layers": 16, "recurrent_layers": 40, "output_layers": 16,
          "max_loops": 4, "sliding_window": 1024,
          "loop_map": ["low": 2, "medium": 1, "high": 4],
        ]
      ]))
    }
  }

  @Test func aLoopCountBeyondMaxLoopsIsRefused() {
    #expect(throws: CoreFailure.self) {
      try NativeDory.Configuration.parse(object([
        "dory_config": [
          "input_layers": 16, "recurrent_layers": 40, "output_layers": 16,
          "max_loops": 2, "sliding_window": 1024,
        ]
      ]))
    }
  }

  @Test func perLoopCachingCostsLoopsTimesTheCache() throws {
    let config = try configuration()
    let one = NativeDory.kvBytes(configuration: config, tokens: 1024, loops: 1, mode: .lastLoop)
    let fourLast = NativeDory.kvBytes(configuration: config, tokens: 1024, loops: 4, mode: .lastLoop)
    let fourPerLoop = NativeDory.kvBytes(configuration: config, tokens: 1024, loops: 4, mode: .perLoop)
    #expect(one == fourLast)
    #expect(fourPerLoop == one * 4)
    #expect(NativeDory.perLoopOverheadBytes(configuration: config, tokens: 1024, loops: 4) == one * 3)
    let expected = UInt64(72) * 1024 * UInt64(2 * 8 * 80) * 2
    #expect(one == expected)
  }

  @Test func anEmptyContextCostsNothing() throws {
    let config = try configuration()
    #expect(NativeDory.kvBytes(configuration: config, tokens: 0, loops: 4, mode: .perLoop) == 0)
    #expect(NativeDory.kvBytes(configuration: config, tokens: 128, loops: 0, mode: .perLoop) == 0)
  }

  @Test func incrementalPerLoopKeysMatchAFullForward() {
    for loops in 1 ... 4 {
      let difference = NativeDory.perLoopDifference(input: [0.3, -0.2], loops: loops)
      #expect(difference < NativeDory.perLoopTolerance)
    }
  }

  @Test func eachLoopHasItsOwnStateSoLastLoopIsNotEquivalent() {
    let reference = NativeDory.LoopedReference()
    let full = reference.forward(input: [0.3, -0.2], loops: 4)
    #expect(full.states.count == 4)
    #expect(full.keys.count == 4)
    #expect(full.states[0] != full.states[1])
    #expect(full.states[1] != full.states[3])
    #expect(full.keys[0] != full.keys[3])
  }

  @Test func aShortTokenBudgetKeepsAtLeastOneLoop() throws {
    let config = try configuration()
    #expect(try config.loops(forEffort: "high", tokenBudget: 0) == 1)
    #expect(try config.loops(forEffort: "high", tokenBudget: 40) == 1)
    #expect(try config.loops(forEffort: "high", tokenBudget: 160) == 4)
  }
}
