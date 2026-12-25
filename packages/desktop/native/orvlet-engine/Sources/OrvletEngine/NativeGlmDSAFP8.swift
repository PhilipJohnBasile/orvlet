// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLX
import MLXLMCommon
import MLXNN

/// The original DSA checkpoint stores E4M3 codes plus one float scale per 128 x 128 tile.
/// Keep the codes resident even for routed experts. Each SIMD group computes one output dot
/// product, reading only the selected expert and decoding bytes into registers.
enum NativeGlmDSAFP8 {
  private static let kernel = MLXFast.metalKernel(
    name: "orvlet_glm_dsa_block_fp8",
    inputNames: ["x", "ids", "weights", "scales"],
    outputNames: ["out"],
    source: """
      const uint lane = thread_position_in_grid.x;
      const uint col = thread_position_in_grid.y;
      const uint row = thread_position_in_grid.z;
      const size_t expert = ids[row];
      const size_t start = (expert * O + col) * I;
      const size_t scale_row = (expert * ((O + 127) / 128) + col / 128) * ((I + 127) / 128);
      float sum = 0.0f;
      for (uint k = lane; k < I; k += 32) {
        sum += float(x[size_t(row) * I + k]) * orvlet_fp8_e4m3fn_to_f32(weights[start + k]) * scales[scale_row + k / 128];
      }
      sum = simd_sum(sum);
      if (lane == 0) out[size_t(row) * O + col] = T(sum);
      """, header: NativeHybridFP8Attention.fp8MetalHeader)

  static func project(_ x: MLXArray, indices: MLXArray, weight: MLXArray, scales: MLXArray) -> MLXArray {
    let outputs = weight.dim(-2), inputs = weight.dim(-1)
    let result = kernel([x, indices.asType(.uint32), weight, scales],
      template: [("I", inputs), ("O", outputs), ("T", x.dtype)],
      grid: (32, outputs, indices.size), threadGroup: (32, min(4, outputs), 1),
      outputShapes: [[indices.size, outputs]], outputDTypes: [x.dtype])
    return result[0].reshaped(Array(x.shape.dropLast()) + [outputs])
  }

  static func install(weights: [String: MLXArray], model: Module) throws {
    let leaves = Dictionary(uniqueKeysWithValues: model.leafModules().flattened())
    var replacements: [(String, Module)] = []
    for (key, weight) in weights where key.hasSuffix(".weight") && weight.dtype == .uint8 {
      let path = String(key.dropLast(".weight".count))
      guard let original = leaves[path], let expected = original.parameters().flattened().first(where: { $0.0 == "weight" })?.1,
        expected.shape == weight.shape, [2, 3].contains(weight.ndim),
        let scales = weights[path + ".weight_scale_inv"], scales.dtype == .float32,
        scales.shape == Array(weight.shape.dropLast(2)) + [(weight.dim(-2) + 127) / 128, (weight.dim(-1) + 127) / 128]
      else { throw NativeGlm5NextContract.invalid("Invalid E4M3 weight or scale geometry at " + path) }
      if let linear = original as? Linear, weight.ndim == 2 {
        replacements.append((path, NativeGlmDSAFP8Linear(weight: weight, scale: scales, bias: linear.bias)))
      } else if original is SwitchLinear, weight.ndim == 3 {
        replacements.append((path, NativeGlmDSAFP8Switch(weight: weight, scale: scales)))
      } else { throw NativeGlm5NextContract.invalid("Unsupported E4M3 projection at " + path) }
    }
    try EnginePartialQuantization.replace(in: model, replacements)
  }
}

private final class NativeGlmDSAFP8Linear: Linear {
  @ParameterInfo(key: "weight_scale_inv") var tileScale: MLXArray
  init(weight: MLXArray, scale: MLXArray, bias: MLXArray?) {
    _tileScale.wrappedValue = scale
    super.init(weight: weight, bias: bias)
  }
  override func callAsFunction(_ x: MLXArray) -> MLXArray {
    let ids = MLXArray.zeros([x.size / x.dim(-1)], dtype: .uint32)
    let output = NativeGlmDSAFP8.project(x, indices: ids, weight: weight, scales: tileScale)
    return bias.map { output + $0 } ?? output
  }
}

private final class NativeGlmDSAFP8Switch: SwitchLinear {
  @ParameterInfo(key: "weight_scale_inv") var tileScale: MLXArray
  init(weight: MLXArray, scale: MLXArray) {
    _tileScale.wrappedValue = scale
    super.init(inputDims: weight.dim(2), outputDims: weight.dim(1), numExperts: weight.dim(0), weight: weight)
  }
  override func callAsFunction(_ x: MLXArray, _ indices: MLXArray, sortedIndices: Bool = false) -> MLXArray {
    guard case .value(let weight) = parameters()["weight"] else { preconditionFailure("Missing E4M3 expert bank") }
    let routed = broadcast(x, to: indices.shape + [1, x.dim(-1)])
    return NativeGlmDSAFP8.project(routed, indices: indices, weight: weight, scales: tileScale)
  }
}
