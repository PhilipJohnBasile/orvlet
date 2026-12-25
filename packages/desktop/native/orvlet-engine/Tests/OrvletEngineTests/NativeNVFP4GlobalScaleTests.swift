// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLX
import Testing
@testable import OrvletEngine

@Suite struct NativeNVFP4GlobalScaleTests {
  @Test func packedFP8ProjectionPreservesE4M3CodesAndTensorScale() {
    MetalLibraryAnchor.register
    let codes: [UInt8] = [0x01, 0x28, 0x38, 0x7e, 0x81, 0xa8, 0xb8, 0xfe]
    let decoded: [Float] = [1 / 512, 0.25, 1, 448, -1 / 512, -0.25, -1, -448]
    let width = 64, rows = 16, multiplier: Float = 0.00337
    let bytes = (0..<(rows * width)).map { codes[($0 / width + $0 % width) % codes.count] }
    let reference = (0..<(rows * width)).map { decoded[($0 / width + $0 % width) % codes.count] * multiplier }
    let layer = NativeNemotronPackedLinear(weight: MLXArray(bytes, [rows, width]).view(dtype: .uint32),
      scales: MLXArray.full([rows, width / 32], values: MLXArray(UInt8(127)), dtype: .uint8),
      multiplier: MLXArray(multiplier), mode: .mxfp8, bias: nil)
    #expect(arrayEqual(layer(MLXArray.eye(width)), MLXArray(reference, [rows, width]).T).item(Bool.self))
  }

  /// Identity input exposes every decoded weight. Both halves of each byte, both
  /// signs, alternating block scales, and repeated out-of-order expert IDs matter.
  @Test func packedProjectionsMatchScalarReconstruction() {
    MetalLibraryAnchor.register
    let width = 64, rows = 16, experts = 3
    let table: [Float] = [0, 0.5, 1, 1.5, 2, 3, 4, 6]
    let multipliers: [Float] = [0.00337, 0.01119, 0.02823]
    var packed: [UInt32] = [], scaleBytes: [UInt8] = [], reference: [Float] = []
    for expert in 0..<experts {
      for row in 0..<rows {
        for start in stride(from: 0, to: width, by: 8) {
          let small = (row + start / 16 + expert).isMultiple(of: 2)
          if start.isMultiple(of: 16) { scaleBytes.append(small ? 0x30 : 0x40) }
          var word: UInt32 = 0
          for lane in 0..<8 {
            let code = (expert * 5 + row + start + lane) % 16
            word |= UInt32(code) << (4 * lane)
            let signed = code < 8 ? table[code] : -table[code - 8]
            reference.append(signed * (small ? 0.5 : 2) * multipliers[expert])
          }
          packed.append(word)
        }
      }
    }
    let weights = MLXArray(packed, [experts, rows, width / 8])
    let scales = MLXArray(scaleBytes, [experts, rows, width / 16])
    let globals = MLXArray(multipliers)
    let expected = MLXArray(reference, [experts, rows, width]).swappedAxes(-1, -2)
    let identity = MLXArray.eye(width)
    for e in 0..<experts {
      let dense = NativeNemotronPackedLinear(weight: weights[e], scales: scales[e],
        multiplier: globals[e], mode: .nvfp4, bias: nil)
      #expect(arrayEqual(dense(identity), expected[e]).item(Bool.self))
    }
    let projection = NativeNVFP4ExpertProjection(weight: weights, scales: scales, multiplier: globals)
    for (ids, sorted) in [([2, 0, 2, 1], false), ([0, 1, 2, 2], true)] {
      let indices = MLXArray(ids.map(Int32.init))
      #expect(arrayEqual(projection(identity, indices, sortedIndices: sorted), expected[indices]).item(Bool.self))
    }
  }
}
