// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLX
import XCTest
@testable import OrvletEngine

final class Flux2KleinPatchLayoutRow1414Tests: XCTestCase {
  func testPackAndUnpackRoundTripPreservesEveryChannelAndPatchPosition() {
    let values = (0 ..< 1 * 4 * 6 * 2).map(Float.init)
    let latents = MLXArray(values).reshaped(1, 4, 6, 2)
    let packed = Flux2KleinPatchLayoutRow1414.pack(latents)
    let unpacked = Flux2KleinPatchLayoutRow1414.unpack(packed, height: 4, width: 6, channels: 2)
    eval(packed, unpacked)
    XCTAssertEqual(packed.shape, [1, 6, 8])
    XCTAssertEqual(unpacked.shape, [1, 4, 6, 2])
    XCTAssertEqual(unpacked.asArray(Float.self), values)
  }

  func testPackUsesDiffusersChannelThenPatchRowThenPatchColumnOrdering() {
    let values: [Float] = [
      0, 1, 2, 3,
      4, 5, 6, 7,
      8, 9, 10, 11,
      12, 13, 14, 15,
    ]
    let latents = MLXArray(values).reshaped(1, 2, 2, 4)
    let packed = Flux2KleinPatchLayoutRow1414.pack(latents)
    eval(packed)
    XCTAssertEqual(packed.asArray(Float.self), [
      0, 4, 8, 12,
      1, 5, 9, 13,
      2, 6, 10, 14,
      3, 7, 11, 15,
    ])
  }
}
