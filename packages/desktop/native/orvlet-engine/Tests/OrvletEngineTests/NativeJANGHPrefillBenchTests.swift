// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Opt-in synthetic benchmark of the routed JANGH prefill kernels at the
/// Naive-N0.5-Flash hot shape: 2048 tokens x top-8 = 16384 routed rows over
/// 256 experts, hidden 4096, expert intermediate 2048. Gate/up and down are
/// timed separately. Run with ORVLET_JANGH_PREFILL_BENCH=1 (several GiB of
/// synthetic banks); `ORVLET_JANGH_PREFILL_BENCH_BITS=2,4` selects bit widths.
@Suite(.serialized)
struct NativeJANGHPrefillBenchTests {
  init() { MetalLibraryAnchor.register }

  static let enabled = ProcessInfo.processInfo.environment["ORVLET_JANGH_PREFILL_BENCH"] == "1"

  /// Deterministic pseudo-random packed words built on the GPU.
  private func bank(experts: Int, output: Int, input: Int, bits: Int, salt: UInt32)
    -> (MLXArray, MLXArray)
  {
    let words = input * bits / 32
    var v = MLXArray(UInt32(0)..<UInt32(experts * output * words)) * UInt32(2_654_435_761)
      + MLXArray(salt)
    v = v ^ (v >> UInt32(15))
    v = v * UInt32(2_246_822_519)
    let packed = v.reshaped(experts, output, words)
    let scales = (MLXArray(Int32(0)..<Int32(experts * output)) % 11 + 1).asType(.float32) * 0.002
    let s = scales.reshaped(experts, output).asType(.float16)
    eval(packed, s)
    return (packed, s)
  }

  @Test(.enabled(if: NativeJANGHPrefillBenchTests.enabled))
  func hotShapeKernelTiming() throws {
    let tokens = 2048, routes = 8, experts = 256, hidden = 4096, expertDim = 2048
    let rows = tokens * routes
    let bitsList = (ProcessInfo.processInfo.environment["ORVLET_JANGH_PREFILL_BENCH_BITS"] ?? "2,3,4")
      .split(separator: ",").compactMap { Int($0) }
    // Uniform pseudo-random top-8 routes: ~64 rows per expert with ragged runs.
    var ids = [UInt32](repeating: 0, count: rows)
    var state: UInt64 = 0x9E37_79B9_7F4A_7C15
    for i in 0..<rows {
      state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
      ids[i] = UInt32((state >> 33) % UInt64(experts))
    }
    ids.sort()
    let sortedIds = MLXArray(ids)
    let x = sin(MLXArray(Int32(0)..<Int32(rows * hidden)).asType(.float32) * 0.013)
      .reshaped(rows, hidden)
    let h = cos(MLXArray(Int32(0)..<Int32(rows * expertDim)).asType(.float32) * 0.017)
      .reshaped(rows, expertDim) * 0.1
    let scores = MLXArray([Float](repeating: 0.125, count: rows))
    eval(x, h, scores)
    func time(_ body: () throws -> MLXArray) rethrows -> Double {
      eval(try body())
      var best = Double.infinity
      for _ in 0..<5 {
        let start = DispatchTime.now().uptimeNanoseconds
        eval(try body())
        best = min(best, Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6)
      }
      return best
    }
    for bits in bitsList {
      let contract = try NativeJANGHFormatContract(
        configuration: try NativeJANGHDecodeTests.contractData(bits: bits))
      let (gp, gs) = bank(experts: experts, output: expertDim, input: hidden, bits: bits, salt: 1)
      let (up, us) = bank(experts: experts, output: expertDim, input: hidden, bits: bits, salt: 2)
      let (dp, ds) = bank(experts: experts, output: hidden, input: expertDim, bits: bits, salt: 3)
      for variant in NativeJANGHPrefillKernels.Variant.allCases where variant != .tile32F32 && variant.isAvailable {
        let parent = "model.layers.1.mlp.switch_mlp"
        let kernels = try NativeJANGHPrefillKernels(
          contract: contract, gateModule: parent + ".gate_proj", upModule: parent + ".up_proj",
          downModule: parent + ".down_proj", variant: variant)
        let tiles = NativeJANGHPrefillKernels.deviceTiles(
          expertIds: sortedIds, experts: experts, rowTile: kernels.rowTile)
        eval(tiles)
        let gu = try time {
          try kernels.gateUp(
            x, gatePacked: gp, gateScales: gs, upPacked: up, upScales: us, tiles: tiles, limit: nil)
        }
        let down = try time {
          try kernels.down(h, packed: dp, scales: ds, tiles: tiles, scores: scores)
        }
        print(String(
          format: "JANGH hot prefill bits%d %@: gate/up %.2f ms, down %.2f ms, total %.2f ms",
          bits, variant.rawValue, gu, down, gu + down))
      }
    }
  }
}
