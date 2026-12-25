// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Parent-only Metal qualification. No model, download or real engine binary is used.
@Suite(.serialized, .enabled(if: ProcessInfo.processInfo.environment["ORVLET_TEST_SINGLE_SORT_METAL"] == "1"))
struct NativeMoEPrefillPackingRow3247Tests {
  init() { MetalLibraryAnchor.register }
  @Test func payloadAndPermutationMatchReferenceWithOneSort() throws {
    #expect(Device.defaultDevice() == .gpu)
    for dtype: DType in [.float16, .bfloat16, .float32] {
      for geometry in [(64, 1, 32), (65, 1, 288), (33, 3, 96), (32, 16, 256)] {
        let (tokens, routes, width) = geometry
        let words: DType = dtype == .float32 ? .uint32 : .uint16
        // Raw signed zero, NaN, infinity and finite words; never cast through floating point.
        let patterns: [UInt32] = words == .uint32
          ? [0, 0x80000000, 0x7fc01234, 0xffc05678, 0x7f800000, 0x3f800000]
          : [0, 0x8000, 0x7e31, 0x7fc1, 0x7c00, 0x3f80]
        // Transpose supplies a noncontiguous input, requiring the packer's explicit contiguous copy.
        let raw = MLXArray((0..<(tokens * width)).map { patterns[$0 % patterns.count] })
          .asType(words).reshaped(width, tokens).transposed()
        let input = raw.view(dtype: dtype)
        let ids = MLXArray((0..<(tokens * routes)).map { UInt32(($0 / 3 + $0 % 2) % 7) })
          .reshaped(tokens, routes)
        var calls = 0
        let packed = try #require(NativeMoEPrefillPacking.pack(
          input, indices: ids, layout: .glm5NextSwitch, training: false, enabled: true,
          sort: { calls += 1; return argSort($0) }))
        if dtype == .float32 {
          let resident = try #require(NativeMoEPrefillPacking.pack(
            input, indices: ids, layout: .residentJANGH, training: false, enabled: true))
          #expect(resident.sortInvocations == 1)
          #expect(resident.input.view(dtype: .uint32).asArray(UInt32.self)
            == packed.input.view(dtype: .uint32).asArray(UInt32.self))
        }
        #expect(calls == 1)
        #expect(packed.sortInvocations == 1)
        let order = argSort(ids.flattened())
        let expected = take(raw, floorDivide(order, MLXArray(UInt32(routes))), axis: 0)
        #expect(packed.order.asArray(UInt32.self) == order.asArray(UInt32.self))
        #expect(packed.ids.asArray(UInt32.self) == take(ids.flattened(), order).asArray(UInt32.self))
        #expect(packed.inverse.asArray(UInt32.self) == argSort(order).asArray(UInt32.self))
        #expect(packed.input.view(dtype: words).asType(.uint32).asArray(UInt32.self)
          == expected.asType(.uint32).asArray(UInt32.self))
        let restored = take(packed.input, packed.inverse, axis: 0).view(dtype: words)
        let reference = take(raw, floorDivide(arange(tokens * routes, dtype: .uint32),
          MLXArray(UInt32(routes))), axis: 0)
        #expect(restored.asType(.uint32).asArray(UInt32.self) == reference.asType(.uint32).asArray(UInt32.self))
      }
    }
  }

  @Test func refusalDoesNotSort() {
    let input = MLXArray.zeros([64, 32], dtype: .float32)
    let ids = MLXArray.zeros([64, 1], dtype: .uint32)
    var calls = 0
    func refused(_ x: MLXArray, _ ids: MLXArray, training: Bool = false, enabled: Bool = true) {
      let packed = NativeMoEPrefillPacking.pack(x, indices: ids, layout: .residentJANGH,
        training: training, enabled: enabled, sort: { calls += 1; return argSort($0) })
      #expect(packed == nil)
    }
    refused(input, ids, training: true)
    refused(input, ids, enabled: false)
    refused(input.asType(.float16), ids)
    refused(input, ids.asType(.int32))
    refused(MLXArray.zeros([63, 32]), MLXArray.zeros([63, 1], dtype: .uint32))
    refused(MLXArray.zeros([0, 32]), MLXArray.zeros([0, 1], dtype: .uint32))
    #expect(calls == 0)
  }
}
