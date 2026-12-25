// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon

/// `gpuLayers` for MLX text models of the Qwen3 and Llama families
/// (specs/orvlet-engine-safetensors-loading-v153-row-1194.md, "Per-layer placement").
/// It has the GGUF meaning: the last `gpuLayers` decoder layers run on Metal and the earlier
/// ones on the CPU. Embeddings, the final norm and the output projection stay on Metal.
/// Apple Silicon shares memory between the two, so no weight bytes move and the memory
/// reservation does not change; this is a compute-device choice, not memory offload.
enum NativeMLXLayerDevices {
  static func plan(gpuLayers: Int, layerCount: Int) -> [Device?] {
    let firstGPU = max(0, layerCount - gpuLayers)
    return (0..<layerCount).map { $0 < firstGPU ? Device.cpu : Device.gpu }
  }

  /// Applies (or clears, for nil) the placement and returns the model's decoder layer count.
  @discardableResult
  static func apply(gpuLayers: Int?, to model: any LanguageModel) throws -> Int? {
    precondition(orvletLayerDevicePlacementRevision == 1)
    guard let placing = model as? any OrvletLayerDevicePlacing else {
      guard gpuLayers == nil else {
        throw CoreFailure(code: "unavailable_capability",
          message: "GPU layers for MLX models are available for the Qwen3 and Llama families; other MLX models run every layer on Metal.")
      }
      return nil
    }
    placing.orvletLayerDevices = gpuLayers.map { plan(gpuLayers: $0, layerCount: placing.orvletLayerCount) }
    return placing.orvletLayerCount
  }
}
