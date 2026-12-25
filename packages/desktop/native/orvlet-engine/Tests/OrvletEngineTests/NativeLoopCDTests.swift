// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

struct NativeLoopCDTests {
  @Test func adaptiveMarginAndIndependentOverrides() throws {
    try Device.withDefaultDevice(.cpu) {
      let model = try NativeLoopCDConfig(loopcd: true)
      let f: [Float] = [log(3.0), 0]
      let e: [Float] = [0, 1]
      let output = try NativeLoopCDContract.applyContrastiveLogits(finalLogits: f, earlierLogits: e, config: model)
      // p = (0.75,0.25), so the requested 0.5 maximum supplies an effective 0.25.
      #expect(abs(output[0] - f[0] * 1.25) < 0.000001)
      #expect(abs(output[1] + 0.25) < 0.000001)
      let zero = try model.resolving(loopcd: nil, loopcd_max_strength: 0)
      #expect(try NativeLoopCDContract.applyContrastiveLogits(finalLogits: f, earlierLogits: [], config: zero) == f)
      let disabled = try model.resolving(loopcd: false, loopcd_max_strength: nil)
      #expect(disabled.maxStrength == 0.5 && !disabled.loopcd)
      for bad in [Double.nan, .infinity, -0.1, 2.001] {
        #expect(throws: CoreFailure.self) { try model.resolving(loopcd: nil, loopcd_max_strength: bad) }
      }
      #expect(throws: CoreFailure.self) {
        try NativeLoopCDContract.applyContrastiveLogits(finalLogits: f, earlierLogits: [1], config: model)
      }
    }
  }

  @Test func verificationPrefixAndBatchRequirements() throws {
    try Device.withDefaultDevice(.cpu) {
      let policy = try NativeLoopCDConfig(loopcd: true, loopcd_max_strength: 2)
      for method in [NativeLoopCDContract.DraftMethod.mtp, .dspark] {
        for missing in 0...3 {
          let contract = NativeLoopCDContract(config: policy, contrastsVerifiedTarget: missing != 0,
            retainsAlignedPrefixRows: missing != 1, isolatesBatchRows: missing != 2)
          if missing == 3 {
            try contract.validateComposition(draftMethod: method, prefixCaching: true, continuousBatching: true)
          } else {
            #expect(throws: CoreFailure.self) {
              try contract.validateComposition(draftMethod: method, prefixCaching: true, continuousBatching: true)
            }
          }
        }
      }
    }
  }
}
