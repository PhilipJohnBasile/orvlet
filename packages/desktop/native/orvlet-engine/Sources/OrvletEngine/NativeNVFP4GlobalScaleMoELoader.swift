// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// MLX-native global-scale NVFP4 expert projection (`SwitchLinear` subclass, row #2549).
///
/// Pinned `mlx-swift-lm`'s `QuantizedSwitchLinear` omits `global_scale`, whereas pinned `mlx-swift`
/// (`MLX 0.32.4`) supports `MLX.gatherQuantizedMM(..., mode: .nvfp4, globalScale:)` directly.
/// This module stores `@ParameterInfo(key: "scales")` and `@ParameterInfo(key: "global_scale")`
/// alongside `SwitchLinear`'s `weight`/`bias`, keeping experts packed in E2M1+E4M3 with MLX's
/// per-expert `float32` amax `global_scale` convention (`multiplier = global_scale / (448 * 6)`).
final class NativeGlobalScaleNVFP4SwitchLinear: SwitchLinear, Quantized {
  @ParameterInfo(key: "scales") var scales: MLXArray
  @ParameterInfo(key: "global_scale") var globalScale: MLXArray

  public let groupSize: Int
  public let bits: Int
  public let mode: QuantizationMode = .nvfp4

  private let expertCount: Int
  private var storedWeight: MLXArray
  private var storedBias: MLXArray?

  init(
    inputDims: Int,
    outputDims: Int,
    numExperts: Int,
    weight: MLXArray,
    scales: MLXArray,
    globalScale: MLXArray,
    bias: MLXArray? = nil,
    groupSize: Int = 16,
    bits: Int = 4
  ) {
    self.groupSize = groupSize
    self.bits = bits
    self.expertCount = numExperts
    self.storedWeight = weight
    self.storedBias = bias
    self._scales.wrappedValue = scales
    self._globalScale.wrappedValue = globalScale
    super.init(
      inputDims: inputDims,
      outputDims: outputDims,
      numExperts: numExperts,
      weight: weight,
      bias: bias
    )
    self.freeze()
  }

  /// Synchronizes cached `weight`/`bias` references after `Module.update(parameters:)` runs,
  /// keeping the forward pass free of parameter-tree reflection overhead.
  func syncParametersFromTree() {
    for (key, value) in parameters().flattened() {
      if key == "weight" { storedWeight = value }
      else if key == "bias" { storedBias = value }
    }
  }

  static func normalizeGlobalScale(_ globalScale: MLXArray, expertCount: Int) -> MLXArray {
    if globalScale.shape == [expertCount] && globalScale.dtype == .float32 {
      return globalScale
    }
    let f32 = globalScale.asType(.float32)
    if f32.size == 1 {
      return MLX.broadcast(f32.reshaped([1]), to: [expertCount])
    }
    return f32.reshaped([expertCount])
  }

  override func callAsFunction(
    _ x: MLXArray, _ indices: MLXArray, sortedIndices: Bool = false
  ) -> MLXArray {
    let perExpertScale = Self.normalizeGlobalScale(globalScale, expertCount: expertCount)
    var result = MLX.gatherQuantizedMM(
      x,
      storedWeight,
      scales: scales,
      biases: nil,
      rhsIndices: indices,
      transpose: true,
      groupSize: groupSize,
      bits: bits,
      mode: .nvfp4,
      globalScale: perExpertScale,
      sortedIndices: sortedIndices
    )
    if let bias = storedBias {
      result = result + MLX.expandedDimensions(bias[indices], axis: -2)
    }
    return result
  }
}

/// Installs `NativeGlobalScaleNVFP4SwitchLinear` on any NVFP4 `SwitchLinear` / `QuantizedSwitchLinear`
/// MoE module whose checkpoint carries a native MLX `<path>.global_scale` tensor (row #2549).
enum NativeNVFP4GlobalScaleMoELoader {
  /// Replaces eligible NVFP4 `SwitchLinear` modules in `model` before `model.update(parameters:)`.
  /// Returns the number of replaced expert banks.
  @discardableResult
  static func installGlobalScaleSwitchModules(
    in model: Module,
    weights: [String: MLXArray]
  ) throws -> Int {
    var replacements: [(String, Module)] = []
    for (path, module) in model.namedModules() {
      guard let switchModule = module as? SwitchLinear,
        let weight = weights["\(path).weight"],
        let scales = weights["\(path).scales"],
        let globalScale = weights["\(path).global_scale"]
      else { continue }

      if let quantized = switchModule as? QuantizedSwitchLinear, quantized.mode != .nvfp4 {
        continue
      }
      guard weight.ndim == 3, weight.dtype == .uint32, scales.ndim == 3, scales.dtype == .uint8 else {
        throw CoreFailure(
          code: "invalid_model",
          message: "Global-scale NVFP4 MoE layer \(path) requires 3D U32 weights and 3D U8 scales.")
      }
      let numExperts = weight.dim(0)
      let outputDims = weight.dim(1)
      let inputDims = weight.dim(2) * 8
      guard scales.shape == [numExperts, outputDims, inputDims / 16] else {
        throw CoreFailure(
          code: "invalid_model",
          message: "Global-scale NVFP4 MoE layer \(path) has mismatched scale shape \(scales.shape) for weight \(weight.shape).")
      }
      guard globalScale.size == 1 || globalScale.size == numExperts else {
        throw CoreFailure(
          code: "invalid_model",
          message: "Global-scale NVFP4 MoE layer \(path) global_scale has \(globalScale.size) elements; expected 1 or \(numExperts).")
      }
      let normalized = NativeGlobalScaleNVFP4SwitchLinear.normalizeGlobalScale(
        globalScale, expertCount: numExperts)
      eval(normalized)
      guard (isFinite(normalized) .&& (normalized .> 0)).all().item(Bool.self) else {
        throw CoreFailure(
          code: "invalid_model",
          message: "Global-scale NVFP4 MoE layer \(path) has non-finite or non-positive global_scale values.")
      }

      let replacement = NativeGlobalScaleNVFP4SwitchLinear(
        inputDims: inputDims,
        outputDims: outputDims,
        numExperts: numExperts,
        weight: weight,
        scales: scales,
        globalScale: globalScale,
        bias: weights["\(path).bias"],
        groupSize: 16,
        bits: 4
      )
      replacements.append((path, replacement))
    }
    guard !replacements.isEmpty else { return 0 }
    try EngineOQQuantizer.replaceModules(in: model, replacements)
    return replacements.count
  }

  /// Refreshes cached `weight`/`bias` references on all installed `NativeGlobalScaleNVFP4SwitchLinear`
  /// modules after `model.update(parameters:)` completes.
  static func syncInstalledModules(in model: Module) {
    for (_, module) in model.leafModules().flattened() {
      (module as? NativeGlobalScaleNVFP4SwitchLinear)?.syncParametersFromTree()
    }
  }

  /// Returns an `OrvletWeightLoading` override only when `directory` declares NVFP4 and its
  /// safetensors headers contain at least one 3D+ MoE `.global_scale` bank; returns `nil` otherwise
  /// so standard checkpoints stay on the unmodified stock loader.
  static func weightLoading(directory: URL, skipVision: Bool) -> OrvletWeightLoading? {
    guard NativeNVFP4Checkpoint.hasGlobalScaleMoETensor(directory: directory) else { return nil }
    return OrvletWeightLoading { model, weightURLs, perLayerQuantization in
      let existingSkip = OrvletSkippedWeights.predicate(for: directory)
      var weights: [String: MLXArray] = [:]
      var metadata: [String: String] = [:]
      for url in weightURLs {
        try Task.checkCancellation()
        let (arrays, fileMetadata) = try loadArraysAndMetadata(url: url, stream: .gpu)
        for (key, value) in arrays {
          if existingSkip?(key) == true { continue }
          if skipVision && NativeSafetensorsIndex.isVisionTensor(key) { continue }
          weights[key] = value
        }
        metadata.merge(fileMetadata) { _, new in new }
      }
      weights = model.sanitize(weights: weights, metadata: metadata)
      if let perLayerQuantization {
        quantize(model: model) { path, _ in
          if weights["\(path).scales"] != nil {
            return perLayerQuantization.quantization(layer: path)?.asTuple
          }
          return nil
        }
      }
      _ = try installGlobalScaleSwitchModules(in: model, weights: weights)
      try model.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
      syncInstalledModules(in: model)
      weights = [:]
      try model.prepare()
      eval(model)
    }
  }
}
