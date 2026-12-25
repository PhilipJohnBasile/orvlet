// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLX
import Testing

@testable import OrvletEngine

struct NativeComposableServingTests {
  @Test(arguments: [64, 128, 256]) func fwhtPreservesNormAndRoundTrips(width: Int) throws {
    try Device.withDefaultDevice(.cpu) {
      let values = (0..<width).map { Float(($0 * 17 % 31) - 15) / 16 }
      let input = MLXArray(values, [1, width])
      let transformed = try NativeFWHTRotation.apply(input)
      let originalNorm = sqrt(sum(input * input)).item(Float.self)
      let rotatedNorm = sqrt(sum(transformed * transformed)).item(Float.self)
      let error = max(abs(try NativeFWHTRotation.apply(transformed) - input)).item(Float.self)
      #expect(abs(originalNorm - rotatedNorm) < 1e-5)
      #expect(error < 1e-5)
      #expect(throws: CoreFailure.self) { try NativeFWHTRotation.apply(MLXArray.zeros([3])) }
    }
  }

  @Test func memoryPoolsRoundIndependentlyAndNeverBorrow() throws {
    let plan = AVMPMemoryPoolPlanner(kvBudget: 4096, recurrentBudget: 800,
      pageTokens: 16, kvBytesPerToken: 32, recurrentBytesPerSlot: 400)
    #expect(try plan.plan(sequences: [16, 17], recurrentSlots: 2)
      == .init(kvPages: 3, recurrentSlots: 2, kvReservedBytes: 1536, recurrentReservedBytes: 800))
    #expect(throws: CoreFailure.self) { try plan.plan(sequences: [1, 1, 1], recurrentSlots: 3) }
    #expect(throws: CoreFailure.self) { try plan.plan(sequences: [129], recurrentSlots: 0) }
    #expect(throws: CoreFailure.self) { try plan.plan(sequences: [.max], recurrentSlots: 0) }
  }

  @Test func draftCalibrationValidatesTemperatureAndToolGuard() throws {
    #expect(try DraftCalibrationPolicy(temperature: 0.5, strictToolJSON: false).temperature == 0.5)
    #expect(try DraftCalibrationPolicy(temperature: 0.7, clamp: true, strictToolJSON: false).temperature == 0.6)
    #expect(throws: CoreFailure.self) { try DraftCalibrationPolicy(temperature: 0.3, strictToolJSON: false) }
    #expect(throws: CoreFailure.self) { try DraftCalibrationPolicy(temperature: .nan, clamp: true, strictToolJSON: false) }
    #expect(throws: CoreFailure.self) { try DraftCalibrationPolicy(temperature: 0.4, strictToolJSON: true) }
    #expect(try DraftCalibrationPolicy(temperature: 0.4, strictToolJSON: true,
      strictToolJSONRegressionPassed: true).temperature == 0.4)
  }

  @Test func treeAdapterCarriesExactPrefixAndCommitsOnlyOneBranch() throws {
    let identity = TreeWYServingAdapter.PrefixIdentity(model: "model@revision", tokenizer: "tokenizer@revision",
      profile: "fast", codec: "fp16", tokenIDs: [1, 2, 3])
    let parents = [-1, 0, 0, 1, 1, 2, 2, 6]
    let adapter = try TreeWYServingAdapter(parents: parents, prefix: identity, stateLayout: "treewy-key-major-gdn")
    #expect(adapter.prefix == identity)
    #expect(try adapter.verification.acceptedNode(for: [0, 2, 6, 7]) == 7)
    #expect(try adapter.verification.acceptedNode(for: []) == nil)
    #expect(throws: CoreFailure.self) { try adapter.verification.acceptedNode(for: [0, 1, 2]) }
    #expect(throws: CoreFailure.self) { try adapter.verification.acceptedNode(for: [1]) }
    #expect(throws: CoreFailure.self) {
      try TreeWYServingAdapter(parents: parents, prefix: identity, stateLayout: "unsupported")
    }
  }
}
