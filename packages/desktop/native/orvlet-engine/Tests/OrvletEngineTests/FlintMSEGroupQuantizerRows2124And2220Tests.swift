// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing

@testable import OrvletEngine

/// Rows 2124 and 2220: the MSE-rule group quantizer packs MLX's layout (MLX dequantizes it), recovers an
/// already-quantized tensor exactly at the same width (MLX's min/max re-quantization does not), and is
/// never worse than MLX's min/max grid at lower widths.
@Suite(.serialized) struct FlintMSEGroupQuantizerRows2124And2220Tests {
  init() { MetalLibraryAnchor.register }

  static func sample(rows: Int = 8, inner: Int = 256, seed: UInt64 = 5) -> MLXArray {
    MLXRandom.seed(seed)
    // Heavy-tailed rows like real expert weights.
    let base = MLXRandom.normal([rows, inner]) * 0.02
    return base * (1 + 4 * square(square(MLXRandom.uniform(0 ..< 1, [rows, inner]))))
  }

  static func relative(_ a: MLXArray, _ b: MLXArray) -> Float {
    (abs(a - b).mean() / abs(a).mean()).item(Float.self)
  }

  /// Strict FP32 agreement needs MLX_ENABLE_TF32=0 at process launch: bare `swift test`
  /// defaults TF32 on, where the quantized GEMM and the dequantized GEMM round
  /// differently (measured gaps ~6e-3 on 256-wide dots).
  static var quantizedMatmulTolerance: Float {
    ProcessInfo.processInfo.environment["MLX_ENABLE_TF32"] == "0" ? 1e-4 : 2e-2
  }

  @Test(arguments: [2, 3, 4, 5, 8]) func packedWordsDequantizeThroughMLX(bits: Int) {
    let x = Self.sample()
    let q = FlintMSEGroupQuantizer.quantize(x, groupSize: 64, bits: bits)
    #expect(q.packed.dtype == .uint32)
    #expect(q.packed.shape == [8, 256 * bits / 32])
    let back = dequantized(q.packed, scales: q.scales, biases: q.biases, groupSize: 64, bits: bits)
    let minmax = MLX.quantized(x, groupSize: 64, bits: bits)
    let reference = dequantized(minmax.wq, scales: minmax.scales, biases: minmax.biases!, groupSize: 64, bits: bits)
    let mse = Self.relative(x, back), edge = Self.relative(x, reference)
    #expect(mse <= edge * 1.02, "MSE rule \(mse) vs min/max \(edge) at \(bits) bits")
  }

  @Test(arguments: [2, 3]) func packedExpertMatmulPreservesAffineGroups(bits: Int) {
    let levels = (1 << bits) - 1
    // Independent affine grids with unequal code frequencies and a small off-grid residual.
    let data = (0..<(2 * 32 * 256)).map { i -> Float in
      let row = i / 256, group = i / 64 % 4, column = i % 64
      let bias = Float(row % 5 - 3) * 0.09 - Float(group) * 0.03
      let scale = Float(1 + (group + row) % 7) * 0.008
      let code = column % 3 == 0 ? 0 : (column + row) % (levels + 1)
      return bias + scale * Float(code) + Float(i % 3 - 1) * 0.0001
    }
    let w = MLXArray(data).reshaped(2, 32, 256)
    let x = MLXRandom.normal([2, 3, 256], key: MLXRandom.key(42))
    let q = FlintMSEGroupQuantizer.quantize(w, groupSize: 64, bits: bits)
    let back = dequantized(q.packed, scales: q.scales, biases: q.biases, groupSize: 64, bits: bits)
    let projected = quantizedMatmul(x, q.packed, scales: q.scales, biases: q.biases,
      transpose: true, groupSize: 64, bits: bits)
    let expected = matmul(x, w.swappedAxes(-1, -2))
    let decodedProjection = matmul(x, back.swappedAxes(-1, -2))
    // The historical min/max converter shifts an off-zero affine grid, even on these near-grid weights.
    let edge = MLX.quantized(w, groupSize: 64, bits: bits)
    let edgeBack = dequantized(edge.wq, scales: edge.scales, biases: edge.biases, groupSize: 64, bits: bits)
    let groups = w.reshaped(-1, 64)
    let low = groups.min(axis: -1, keepDims: true)
    let step = (groups.max(axis: -1, keepDims: true) - low) / Float(levels)
    let endpoint = low + round((groups - low) / step) * step
    let mse = square(back.reshaped(-1, 64) - groups).mean(axis: -1)
    let referenceMSE = square(endpoint - groups).mean(axis: -1)
    #expect(MLX.all(mse .<= referenceMSE + 1e-12).item(Bool.self))
    #expect(abs(edgeBack - w).max().item(Float.self) > 0.001)
    #expect(abs(back - w).max().item(Float.self) < 0.00025)
    #expect(abs(projected - decodedProjection).max().item(Float.self) < Self.quantizedMatmulTolerance)
    #expect(abs(projected - expected).max().item(Float.self) < 0.01)
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"] != nil),
    arguments: [2, 3])
  func publishedExpertSliceObeysPerGroupErrorBound(bits: Int) throws {
    let path = try #require(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"])
    let shard = URL(fileURLWithPath: path).appendingPathComponent("model-00000.safetensors")
    let tensors = try MLX.loadArrays(url: shard)
    let prefix = "model.layers.10.mlp.switch_mlp.down_proj"
    let weight = try #require(tensors[prefix + ".weight"])
    let words = weight.dtype == .uint8 ? weight.view(dtype: .uint32) : weight
    try #require(words.dtype == .uint32)
    let w = words[..<2, ..<32, ..<32]
    let scales = try #require(tensors[prefix + ".scales"])[..<2, ..<32, ..<4]
    let biases = try #require(tensors[prefix + ".biases"])[..<2, ..<32, ..<4]
    let source = dequantized(w, scales: scales, biases: biases, groupSize: 64, bits: 4, dtype: .float32)
    let x = MLXRandom.normal([2, 8, 256], key: MLXRandom.key(12))
    let q = FlintMSEGroupQuantizer.quantize(source, groupSize: 64, bits: bits)
    let stored = dequantized(q.packed, scales: q.scales, biases: q.biases, groupSize: 64, bits: bits)
    let actual = quantizedMatmul(x, q.packed, scales: q.scales, biases: q.biases, transpose: true,
      groupSize: 64, bits: bits)
    let reference = matmul(x, source.swappedAxes(-1, -2))
    let groups = source.reshaped(-1, 64)
    let step = (groups.max(axis: -1) - groups.min(axis: -1)) / Float((1 << bits) - 1)
    let groupMSE = square(stored.reshaped(-1, 64) - groups).mean(axis: -1)
    // Every full-range nearest-grid residual is at most half a step. The MSE refit can clip
    // individual outliers but must improve or match the group's squared-error bound.
    #expect(MLX.all(groupMSE .<= square(step / 2) + 1e-12).item(Bool.self))
    #expect(abs(actual - matmul(x, stored.swappedAxes(-1, -2))).max().item(Float.self) < Self.quantizedMatmulTolerance)
    let relativeRMS = sqrt(square(actual - reference).mean() / square(reference).mean()).item(Float.self)
    print("Flint real expert slice \(bits)-bit projection relative RMS \(relativeRMS)")
    #expect(relativeRMS < (bits == 2 ? 0.60 : 0.35))
  }

  @Test func requantizingAtTheSameWidthIsLossless() {
    let x = Self.sample()
    let first = FlintMSEGroupQuantizer.quantize(x, groupSize: 64, bits: 4)
    let once = dequantized(first.packed, scales: first.scales, biases: first.biases, groupSize: 64, bits: 4)
    let again = FlintMSEGroupQuantizer.quantize(once.asType(.float32), groupSize: 64, bits: 4)
    let twice = dequantized(again.packed, scales: again.scales, biases: again.biases, groupSize: 64, bits: 4)
    #expect(Self.relative(once, twice) < 0.005, "an MSE-quantized tensor survives 4-to-4")
    let minmax = MLX.quantized(once.asType(.float32), groupSize: 64, bits: 4)
    let drifted = dequantized(minmax.wq, scales: minmax.scales, biases: minmax.biases!, groupSize: 64, bits: 4)
    #expect(Self.relative(once, drifted) > Self.relative(once, twice) * 5, "MLX min/max drifts on the same input")
  }

  @Test(arguments: [2, 3, 4]) func tinyScaleAndConstantGroupsStayFiniteAndMatchEndpointBoundOnCPU(bits: Int) {
    Device.withDefaultDevice(.cpu) {
      // Rows 2124/2220: published Flint INT4 contains 3,014 routed-expert groups with scales below 1e-12
      // (minimum 5.66e-16 in layer 48 up_proj). The legacy 1e-12 scale floor collapsed them to code 0
      // (45.4% relative RMS even at 4-bit). Verify tiny-scale, all-zero, constant, and outlier groups.
      let levels = Float((1 << bits) - 1)
      var raw: [Float] = []
      raw.reserveCapacity(4 * 256)
      for row in 0..<4 {
        for group in 0..<4 {
          let baseScale: Float = switch (row, group) {
          case (0, 0): 5.6e-16  // smallest real Flint scale (layer 48 up_proj)
          case (0, 1): 1.3e-14  // layer 46 gate/up_proj tiny scale
          case (0, 2): 0.0      // exact all-zero group
          case (0, 3): 0.0      // constant non-zero group (added via bias below)
          case (1, _): 1e-13 * Float(group + 1)
          default: 0.004 * Float(group + 1)
          }
          let baseBias: Float = (row == 0 && group == 3) ? -0.0125 : -baseScale * 7.5
          for col in 0..<64 {
            let code = Float((col * 7 + row * 3 + group) % 16)
            raw.append(baseBias + baseScale * code)
          }
        }
      }
      let w = MLXArray(raw).reshaped(4, 256)
      let q = FlintMSEGroupQuantizer.quantize(w, groupSize: 64, bits: bits)
      let back = dequantized(q.packed, scales: q.scales, biases: q.biases, groupSize: 64, bits: bits)
      eval(q.packed, q.scales, q.biases, back)
      #expect(isFinite(q.scales).all().item(Bool.self))
      #expect(isFinite(q.biases).all().item(Bool.self))
      #expect(isFinite(back).all().item(Bool.self))
      #expect((q.scales .> 0).all().item(Bool.self))
      // Every group must achieve squared error at most full-range endpoint rounding.
      let groups = w.reshaped(-1, 64)
      let low = groups.min(axis: -1, keepDims: true)
      let step = maximum((groups.max(axis: -1, keepDims: true) - low) / levels, MLXArray(FlintMSEGroupQuantizer.scaleFloor))
      let endpoint = low + clip(round((groups - low) / step), min: 0, max: levels) * step
      let mse = square(back.reshaped(-1, 64) - groups).mean(axis: -1)
      let endpointMSE = square(endpoint - groups).mean(axis: -1)
      #expect(MLX.all(mse .<= endpointMSE * 1.0001 + 1e-36).item(Bool.self))
      // Tiny-scale groups (row 0 groups 0..1) must recover accurately instead of collapsing to 45% error.
      let tinyOrig = w[0, ..<128]
      let tinyBack = back[0, ..<128]
      let tinyRelRMS = sqrt(square(tinyBack - tinyOrig).mean() / square(tinyOrig).mean()).item(Float.self)
      #expect(tinyRelRMS < (bits == 4 ? 1e-4 : bits == 3 ? 0.25 : 0.45), "tiny-scale \(bits)-bit relRMS \(tinyRelRMS)")
    }
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"] != nil),
    arguments: [2, 3, 4])
  func publishedLayer48TinyScaleGroupsSurviveRequantizationOnCPU(bits: Int) throws {
    try Device.withDefaultDevice(.cpu) {
      let path = try #require(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"])
      let shard = URL(fileURLWithPath: path).appendingPathComponent("model-00004.safetensors")
      let prefix = "model.layers.48.mlp.switch_mlp.up_proj"
      let tensors = try MLX.loadArrays(url: shard)
      let weight = try #require(tensors[prefix + ".weight"])
      let scalesAll = try #require(tensors[prefix + ".scales"])
      let biasesAll = try #require(tensors[prefix + ".biases"])
      let words = weight.dtype == .uint8 ? weight.view(dtype: .uint32) : weight
      // Locate rows across the expert bank that contain real scales below 1e-12 (e.g. expert 100 row 168).
      let sampleScales = scalesAll.asType(.float32)
      let minPerRow = sampleScales.min(axis: -1)
      eval(minPerRow)
      let flatMins = minPerRow.asArray(Float.self)
      let cols = sampleScales.dim(1)
      var pickedRows: [(Int, Int)] = []
      for idx in 0..<flatMins.count where flatMins[idx] < 1e-12 {
        pickedRows.append((idx / cols, idx % cols))
        if pickedRows.count == 16 { break }
      }
      try #require(!pickedRows.isEmpty, "expected real tiny-scale rows in layer 48 up_proj")
      var slices: [MLXArray] = []
      for (expert, row) in pickedRows {
        let wRow = words[expert, row, 0...].reshaped(1, -1)
        let sRow = scalesAll[expert, row, 0...].reshaped(1, -1)
        let bRow = biasesAll[expert, row, 0...].reshaped(1, -1)
        slices.append(dequantized(wRow, scales: sRow, biases: bRow, groupSize: 64, bits: 4, dtype: .float32))
      }
      let source = concatenated(slices, axis: 0)
      let q = FlintMSEGroupQuantizer.quantize(source, groupSize: 64, bits: bits, parameterDType: .bfloat16)
      let restored = dequantized(q.packed, scales: q.scales, biases: q.biases, groupSize: 64, bits: bits, dtype: .float32)
      eval(q.packed, q.scales, q.biases, restored)
      #expect(isFinite(q.scales).all().item(Bool.self))
      #expect(isFinite(q.biases).all().item(Bool.self))
      #expect(isFinite(restored).all().item(Bool.self))
      // Check specifically the tiny-scale groups (max - min < 15e-12) inside those real rows.
      let groups = source.reshaped(-1, 64)
      let recGroups = restored.reshaped(-1, 64)
      let spans = groups.max(axis: -1) - groups.min(axis: -1)
      eval(spans)
      let spanArray = spans.asArray(Float.self)
      let tinyIndices = spanArray.indices.filter { spanArray[$0] > 0 && spanArray[$0] < 15e-12 }
      try #require(!tinyIndices.isEmpty)
      let idxArray = MLXArray(tinyIndices.map(Int32.init))
      let gTiny = groups[idxArray]
      let rTiny = recGroups[idxArray]
      let relRMS = sqrt(square(rTiny - gTiny).mean() / square(gTiny).mean()).item(Float.self)
      print("Flint real layer48 tiny-scale groups \(bits)-bit relRMS \(relRMS) (groups=\(tinyIndices.count))")
      #expect(relRMS < (bits == 4 ? 0.01 : bits == 3 ? 0.25 : 0.45))
    }
  }
}
