// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// FLUX.2 Klein's rectified-flow transformer in MLX channels-last layout. The module names match
// the diffusers Flux2Transformer2DModel safetensors structure.

import Foundation
import MLX
import MLXNN

private func flux2KleinLayerNorm(_ values: MLXArray, epsilon: Float) -> MLXArray {
  MLXFast.layerNorm(values, eps: epsilon)
}

private final class Flux2KleinTimeEmbeddingRow1414: Module {
  @ModuleInfo(key: "linear_1") var linear1: Linear
  @ModuleInfo(key: "linear_2") var linear2: Linear

  init(channels: Int) {
    _linear1.wrappedValue = Linear(256, channels, bias: false)
    _linear2.wrappedValue = Linear(channels, channels, bias: false)
  }

  func callAsFunction(_ timestep: MLXArray, dtype: DType) -> MLXArray {
    let features = diffusionTimestepEmbedding(timestep, dimensions: 256, flipSinToCos: true, downscaleFreqShift: 0)
      .asType(dtype)
    return linear2(silu(linear1(features)))
  }
}

private final class Flux2KleinTimeGuidanceRow1414: Module {
  @ModuleInfo(key: "timestep_embedder") var timestepEmbedder: Flux2KleinTimeEmbeddingRow1414

  init(channels: Int) {
    _timestepEmbedder.wrappedValue = Flux2KleinTimeEmbeddingRow1414(channels: channels)
  }

  func callAsFunction(_ timestep: MLXArray, dtype: DType) -> MLXArray {
    timestepEmbedder(timestep, dtype: dtype)
  }
}

private final class Flux2KleinModulationRow1414: Module {
  let groups: Int
  @ModuleInfo(key: "linear") var projection: Linear

  init(channels: Int, groups: Int) {
    self.groups = groups
    _projection.wrappedValue = Linear(channels, channels * 3 * groups, bias: false)
  }

  func values(_ embedding: MLXArray) -> [MLXArray] {
    split(projection(silu(embedding)), parts: groups * 3, axis: -1)
      .map { $0.expandedDimensions(axis: 1) }
  }
}

private final class Flux2KleinFeedForwardRow1414: Module {
  @ModuleInfo(key: "linear_in") var linearIn: Linear
  @ModuleInfo(key: "linear_out") var linearOut: Linear
  let channels: Int

  init(channels: Int, hiddenChannels: Int) {
    self.channels = channels
    _linearIn.wrappedValue = ComputeLinear(channels, hiddenChannels * 2, bias: false)
    _linearOut.wrappedValue = ComputeLinear(hiddenChannels, channels, bias: false)
  }

  func callAsFunction(_ values: MLXArray) -> MLXArray {
    let projected = linearIn(values)
    let gate = projected[0..., 0..., ..<(channels * 3)]
    let value = projected[0..., 0..., (channels * 3)...]
    return linearOut(silu(gate) * value)
  }
}

private final class Flux2KleinJointAttentionRow1414: Module {
  let heads: Int
  let headDimension: Int
  let channels: Int

  @ModuleInfo(key: "to_q") var query: Linear
  @ModuleInfo(key: "to_k") var key: Linear
  @ModuleInfo(key: "to_v") var value: Linear
  @ModuleInfo(key: "norm_q") var queryNorm: RMSNorm
  @ModuleInfo(key: "norm_k") var keyNorm: RMSNorm
  @ModuleInfo(key: "to_out") var imageOutput: Linear
  @ModuleInfo(key: "add_q_proj") var contextQuery: Linear
  @ModuleInfo(key: "add_k_proj") var contextKey: Linear
  @ModuleInfo(key: "add_v_proj") var contextValue: Linear
  @ModuleInfo(key: "norm_added_q") var contextQueryNorm: RMSNorm
  @ModuleInfo(key: "norm_added_k") var contextKeyNorm: RMSNorm
  @ModuleInfo(key: "to_add_out") var contextOutput: Linear

  init(channels: Int, heads: Int, headDimension: Int, epsilon: Float) {
    self.channels = channels
    self.heads = heads
    self.headDimension = headDimension
    _query.wrappedValue = ComputeLinear(channels, channels, bias: false)
    _key.wrappedValue = ComputeLinear(channels, channels, bias: false)
    _value.wrappedValue = ComputeLinear(channels, channels, bias: false)
    _queryNorm.wrappedValue = RMSNorm(dimensions: headDimension, eps: epsilon)
    _keyNorm.wrappedValue = RMSNorm(dimensions: headDimension, eps: epsilon)
    _imageOutput.wrappedValue = ComputeLinear(channels, channels, bias: false)
    _contextQuery.wrappedValue = ComputeLinear(channels, channels, bias: false)
    _contextKey.wrappedValue = ComputeLinear(channels, channels, bias: false)
    _contextValue.wrappedValue = ComputeLinear(channels, channels, bias: false)
    _contextQueryNorm.wrappedValue = RMSNorm(dimensions: headDimension, eps: epsilon)
    _contextKeyNorm.wrappedValue = RMSNorm(dimensions: headDimension, eps: epsilon)
    _contextOutput.wrappedValue = ComputeLinear(channels, channels, bias: false)
  }

  func callAsFunction(
    image: MLXArray,
    context: MLXArray,
    rope: (cos: MLXArray, sin: MLXArray)
  ) -> (image: MLXArray, context: MLXArray) {
    let (batch, contextLength) = (image.dim(0), context.dim(1))
    func heads(_ projected: MLXArray) -> MLXArray {
      projected.reshaped(batch, projected.dim(1), self.heads, headDimension)
    }
    let q = concatenated([
      contextQueryNorm(heads(contextQuery(context))),
      queryNorm(heads(query(image))),
    ], axis: 1)
    let k = concatenated([
      contextKeyNorm(heads(contextKey(context))),
      keyNorm(heads(key(image))),
    ], axis: 1)
    let v = concatenated([heads(contextValue(context)), heads(value(image))], axis: 1)
    let attended = fluxAttention(q: q, k: k, v: v, rope: rope, headChannels: headDimension)
    return (
      imageOutput(attended[0..., contextLength..., 0...]),
      contextOutput(attended[0..., ..<contextLength, 0...])
    )
  }
}

private final class Flux2KleinDoubleBlockRow1414: Module {
  @ModuleInfo(key: "norm1") var imageAttentionNorm: LayerNorm
  @ModuleInfo(key: "norm1_context") var contextAttentionNorm: LayerNorm
  @ModuleInfo(key: "attn") var attention: Flux2KleinJointAttentionRow1414
  @ModuleInfo(key: "norm2") var imageFeedForwardNorm: LayerNorm
  @ModuleInfo(key: "ff") var imageFeedForward: Flux2KleinFeedForwardRow1414
  @ModuleInfo(key: "norm2_context") var contextFeedForwardNorm: LayerNorm
  @ModuleInfo(key: "ff_context") var contextFeedForward: Flux2KleinFeedForwardRow1414
  let epsilon: Float

  init(channels: Int, heads: Int, headDimension: Int, epsilon: Float, mlpRatio: Double) {
    self.epsilon = epsilon
    let hidden = Int(Double(channels) * mlpRatio)
    _imageAttentionNorm.wrappedValue = LayerNorm(dimensions: channels, eps: epsilon, affine: false)
    _contextAttentionNorm.wrappedValue = LayerNorm(dimensions: channels, eps: epsilon, affine: false)
    _attention.wrappedValue = Flux2KleinJointAttentionRow1414(
      channels: channels, heads: heads, headDimension: headDimension, epsilon: epsilon)
    _imageFeedForwardNorm.wrappedValue = LayerNorm(dimensions: channels, eps: epsilon, affine: false)
    _imageFeedForward.wrappedValue = Flux2KleinFeedForwardRow1414(channels: channels, hiddenChannels: hidden)
    _contextFeedForwardNorm.wrappedValue = LayerNorm(dimensions: channels, eps: epsilon, affine: false)
    _contextFeedForward.wrappedValue = Flux2KleinFeedForwardRow1414(channels: channels, hiddenChannels: hidden)
  }

  func callAsFunction(
    image: MLXArray,
    context: MLXArray,
    imageModulation: [MLXArray],
    contextModulation: [MLXArray],
    rope: (cos: MLXArray, sin: MLXArray)
  ) -> (image: MLXArray, context: MLXArray) {
    let imageAttention = imageAttentionNorm(image) * (1 + imageModulation[1]) + imageModulation[0]
    let contextAttention = contextAttentionNorm(context) * (1 + contextModulation[1]) + contextModulation[0]
    let attentionOutputs = attention(image: imageAttention, context: contextAttention, rope: rope)
    var image = image + imageModulation[2] * attentionOutputs.image
    var context = context + contextModulation[2] * attentionOutputs.context

    let imageFFInput = imageFeedForwardNorm(image) * (1 + imageModulation[4]) + imageModulation[3]
    image = image + imageModulation[5] * imageFeedForward(imageFFInput)
    let contextFFInput = contextFeedForwardNorm(context) * (1 + contextModulation[4]) + contextModulation[3]
    context = context + contextModulation[5] * contextFeedForward(contextFFInput)
    return (image, context)
  }
}

private final class Flux2KleinSingleAttentionRow1414: Module {
  let heads: Int
  let headDimension: Int
  let channels: Int
  let mlpChannels: Int
  @ModuleInfo(key: "to_qkv_mlp_proj") var qkvAndMLP: Linear
  @ModuleInfo(key: "norm_q") var queryNorm: RMSNorm
  @ModuleInfo(key: "norm_k") var keyNorm: RMSNorm
  @ModuleInfo(key: "to_out") var output: Linear

  init(channels: Int, heads: Int, headDimension: Int, epsilon: Float, mlpRatio: Double) {
    self.channels = channels
    self.heads = heads
    self.headDimension = headDimension
    mlpChannels = Int(Double(channels) * mlpRatio)
    _qkvAndMLP.wrappedValue = ComputeLinear(channels, channels * 3 + mlpChannels * 2, bias: false)
    _queryNorm.wrappedValue = RMSNorm(dimensions: headDimension, eps: epsilon)
    _keyNorm.wrappedValue = RMSNorm(dimensions: headDimension, eps: epsilon)
    _output.wrappedValue = ComputeLinear(channels + mlpChannels, channels, bias: false)
  }

  func callAsFunction(_ hiddenStates: MLXArray, rope: (cos: MLXArray, sin: MLXArray)) -> MLXArray {
    let batch = hiddenStates.dim(0), sequence = hiddenStates.dim(1)
    let projected = qkvAndMLP(hiddenStates)
    let qkv = projected[0..., 0..., ..<(channels * 3)]
    let mlpParts = projected[0..., 0..., (channels * 3)...]
    let queryValues = qkv[0..., 0..., ..<channels]
    let keyValues = qkv[0..., 0..., channels ..< channels * 2]
    let valueValues = qkv[0..., 0..., (channels * 2)...]
    let query = queryNorm(queryValues.reshaped(batch, sequence, heads, headDimension))
    let key = keyNorm(keyValues.reshaped(batch, sequence, heads, headDimension))
    let value = valueValues.reshaped(batch, sequence, heads, headDimension)
    let attended = fluxAttention(q: query, k: key, v: value, rope: rope, headChannels: headDimension)
    let mlpGate = mlpParts[0..., 0..., ..<mlpChannels]
    let mlpValue = mlpParts[0..., 0..., mlpChannels...]
    return output(concatenated([attended, silu(mlpGate) * mlpValue], axis: -1))
  }
}

private final class Flux2KleinSingleBlockRow1414: Module {
  @ModuleInfo(key: "norm") var normalization: LayerNorm
  @ModuleInfo(key: "attn") var attention: Flux2KleinSingleAttentionRow1414

  init(channels: Int, heads: Int, headDimension: Int, epsilon: Float, mlpRatio: Double) {
    _normalization.wrappedValue = LayerNorm(dimensions: channels, eps: epsilon, affine: false)
    _attention.wrappedValue = Flux2KleinSingleAttentionRow1414(
      channels: channels, heads: heads, headDimension: headDimension, epsilon: epsilon, mlpRatio: mlpRatio)
  }

  func callAsFunction(
    _ hiddenStates: MLXArray,
    modulation: [MLXArray],
    rope: (cos: MLXArray, sin: MLXArray)
  ) -> MLXArray {
    let normalized = normalization(hiddenStates) * (1 + modulation[1]) + modulation[0]
    return hiddenStates + modulation[2] * attention(normalized, rope: rope)
  }
}

private final class Flux2KleinOutputNormRow1414: Module {
  @ModuleInfo(key: "linear") var linear: Linear
  let epsilon: Float

  init(channels: Int, epsilon: Float) {
    self.epsilon = epsilon
    _linear.wrappedValue = Linear(channels, channels * 2, bias: false)
  }

  func callAsFunction(_ values: MLXArray, embedding: MLXArray) -> MLXArray {
    let parts = split(linear(silu(embedding)), parts: 2, axis: -1)
    return flux2KleinLayerNorm(values, epsilon: epsilon) * (1 + parts[0].expandedDimensions(axis: 1))
      + parts[1].expandedDimensions(axis: 1)
  }
}

struct Flux2KleinReferenceLatentRow1414 {
  let latents: MLXArray
  let gridHeight: Int
  let gridWidth: Int
}

final class Flux2KleinTransformerRow1414: Module {
  let configuration: Flux2KleinArchitectureRow1414
  let channels: Int
  let dtype: DType
  @ModuleInfo(key: "time_guidance_embed") private var timestepEmbedding: Flux2KleinTimeGuidanceRow1414
  @ModuleInfo(key: "double_stream_modulation_img") private var imageModulation: Flux2KleinModulationRow1414
  @ModuleInfo(key: "double_stream_modulation_txt") private var contextModulation: Flux2KleinModulationRow1414
  @ModuleInfo(key: "single_stream_modulation") private var singleModulation: Flux2KleinModulationRow1414
  @ModuleInfo(key: "x_embedder") private var imageEmbedder: Linear
  @ModuleInfo(key: "context_embedder") private var contextEmbedder: Linear
  @ModuleInfo(key: "transformer_blocks") private var doubleBlocks: [Flux2KleinDoubleBlockRow1414]
  @ModuleInfo(key: "single_transformer_blocks") private var singleBlocks: [Flux2KleinSingleBlockRow1414]
  @ModuleInfo(key: "norm_out") private var outputNorm: Flux2KleinOutputNormRow1414
  @ModuleInfo(key: "proj_out") private var outputProjection: Linear

  init(configuration: Flux2KleinArchitectureRow1414, dtype: DType = .bfloat16) {
    self.configuration = configuration
    self.dtype = dtype
    let channels = configuration.transformerHeads * configuration.transformerHeadDimension
    self.channels = channels
    let headDimension = configuration.transformerHeadDimension
    let heads = configuration.transformerHeads
    let epsilon = configuration.transformerEpsilon
    let ratio = configuration.mlpRatio
    _timestepEmbedding.wrappedValue = Flux2KleinTimeGuidanceRow1414(channels: channels)
    _imageModulation.wrappedValue = Flux2KleinModulationRow1414(channels: channels, groups: 2)
    _contextModulation.wrappedValue = Flux2KleinModulationRow1414(channels: channels, groups: 2)
    _singleModulation.wrappedValue = Flux2KleinModulationRow1414(channels: channels, groups: 1)
    _imageEmbedder.wrappedValue = Linear(configuration.imageChannels, channels, bias: false)
    _contextEmbedder.wrappedValue = Linear(configuration.jointAttentionDimension, channels, bias: false)
    _doubleBlocks.wrappedValue = (0 ..< configuration.transformerLayers).map { _ in
      Flux2KleinDoubleBlockRow1414(channels: channels, heads: heads, headDimension: headDimension,
        epsilon: epsilon, mlpRatio: ratio)
    }
    _singleBlocks.wrappedValue = (0 ..< configuration.singleTransformerLayers).map { _ in
      Flux2KleinSingleBlockRow1414(channels: channels, heads: heads, headDimension: headDimension,
        epsilon: epsilon, mlpRatio: ratio)
    }
    _outputNorm.wrappedValue = Flux2KleinOutputNormRow1414(channels: channels, epsilon: epsilon)
    _outputProjection.wrappedValue = Linear(channels, configuration.imageOutputChannels, bias: false)
  }

  func callAsFunction(
    latents: MLXArray, context: MLXArray, sigma: Float, gridHeight: Int, gridWidth: Int,
    referenceTokens: [Flux2KleinReferenceLatentRow1414] = []
  ) throws -> MLXArray {
    try forward(
      latents: latents, context: context,
      sigmas: MLXArray([Float](repeating: sigma, count: latents.dim(0))),
      gridHeight: gridHeight, gridWidth: gridWidth,
      referenceTokens: referenceTokens,
      checkpoint: { try Task.checkCancellation() })
  }

  /// The forward pass with one sigma per batch row, used by adapter training. `checkpoint` runs before
  /// every block; training passes a no-op because its gradient closure cannot throw.
  func forward(
    latents: MLXArray, context: MLXArray, sigmas: MLXArray, gridHeight: Int, gridWidth: Int,
    referenceTokens: [Flux2KleinReferenceLatentRow1414] = [],
    checkpoint: () throws -> Void
  ) rethrows -> MLXArray {
    precondition(latents.ndim == 3 && context.ndim == 3)
    precondition(latents.dim(2) == configuration.imageChannels)
    precondition(context.dim(2) == configuration.jointAttentionDimension)
    precondition(latents.dim(0) == context.dim(0))
    precondition(latents.dim(1) == gridHeight * gridWidth)
    precondition(sigmas.ndim == 1 && sigmas.dim(0) == latents.dim(0))
    for reference in referenceTokens {
      precondition(reference.latents.ndim == 3)
      precondition(reference.latents.dim(0) == latents.dim(0))
      precondition(reference.latents.dim(1) == reference.gridHeight * reference.gridWidth)
      precondition(reference.latents.dim(2) == configuration.imageChannels)
    }
    let dtype = imageEmbedder.weight.dtype
    let timestep = (sigmas.asType(.float32) * 1000).asType(dtype)
    let embedding = timestepEmbedding(timestep, dtype: dtype)
    let imageMods = imageModulation.values(embedding)
    let contextMods = contextModulation.values(embedding)
    let singleMods = singleModulation.values(embedding)
    let targetLength = latents.dim(1)
    let packedImageTokens = referenceTokens.isEmpty
      ? latents
      : concatenated([latents] + referenceTokens.map(\.latents), axis: 1)
    let image = imageEmbedder(packedImageTokens.asType(dtype))
    var imageStates = image
    var contextStates = contextEmbedder(context.asType(dtype))
    let (cos, sin) = Self.positionEmbedding(
      textLength: context.dim(1), gridHeight: gridHeight, gridWidth: gridWidth,
      referenceGrids: referenceTokens.map { ($0.gridHeight, $0.gridWidth) },
      axes: configuration.rotaryAxes, theta: Float(configuration.transformerRopeTheta))
    let rope = (cos, sin)
    for block in doubleBlocks {
      try checkpoint()
      (imageStates, contextStates) = block(
        image: imageStates, context: contextStates,
        imageModulation: imageMods, contextModulation: contextMods, rope: rope)
    }
    var joint = concatenated([contextStates, imageStates], axis: 1)
    for block in singleBlocks {
      try checkpoint()
      joint = block(joint, modulation: singleMods, rope: rope)
    }
    let textLength = contextStates.dim(1)
    let finalImage = joint[0..., textLength ..< (textLength + targetLength), 0...]
    precondition(finalImage.dim(1) == targetLength)
    return outputProjection(outputNorm(finalImage, embedding: embedding))
  }

  static func rename(_ key: String) -> String {
    key.replacingOccurrences(of: ".to_out.0.", with: ".to_out.")
  }

  /// Four-axis `[T, H, W, L]` position IDs for FLUX.2 Klein text, target (`T = 0`), and reference
  /// images (`T = 10, 20, ...`, matching diffusers `Flux2KleinPipeline`).
  static func positionIDs(
    textLength: Int,
    gridHeight: Int,
    gridWidth: Int,
    referenceGrids: [(height: Int, width: Int)] = []
  ) -> [Float] {
    let refCount = referenceGrids.reduce(0) { $0 + $1.height * $1.width }
    var positions = [Float]()
    positions.reserveCapacity((textLength + gridHeight * gridWidth + refCount) * 4)
    for index in 0 ..< textLength { positions += [0, 0, 0, Float(index)] }
    for row in 0 ..< gridHeight {
      for column in 0 ..< gridWidth { positions += [0, Float(row), Float(column), 0] }
    }
    for (refIndex, grid) in referenceGrids.enumerated() {
      let t = Float(10 + 10 * refIndex)
      for row in 0 ..< grid.height {
        for column in 0 ..< grid.width { positions += [t, Float(row), Float(column), 0] }
      }
    }
    return positions
  }

  private static func positionEmbedding(
    textLength: Int,
    gridHeight: Int,
    gridWidth: Int,
    referenceGrids: [(height: Int, width: Int)] = [],
    axes: [Int],
    theta: Float
  ) -> (MLXArray, MLXArray) {
    let positions = positionIDs(
      textLength: textLength, gridHeight: gridHeight, gridWidth: gridWidth,
      referenceGrids: referenceGrids)
    return FluxRotaryEmbedding.tables(ids: MLXArray(positions).reshaped(-1, axes.count), axes: axes, theta: theta)
  }
}

// MARK: Adapter training (row 1559)

extension Flux2KleinTransformerRow1414 {
  /// Replaces the attention projections of every double and single block with a frozen projection plus
  /// a trainable low-rank update, and freezes all other parameters. Returns the layers by the module
  /// path a Diffusers loader names them (`transformer_blocks.0.attn.to_q`).
  func installAdapterLoRA(rank: Int, scale: Float, seed: UInt64)
    -> [(path: String, layer: DiffusionTrainableLoRALinearRow1559)] {
    var installed: [(String, DiffusionTrainableLoRALinearRow1559)] = []
    var counter: UInt64 = 0
    func wrap(_ base: Linear, _ path: String) -> DiffusionTrainableLoRALinearRow1559 {
      counter += 1
      let layer = DiffusionTrainableLoRALinearRow1559(
        base: base, rank: rank, scale: scale, key: MLXRandom.key(seed &* 1_000_003 &+ counter))
      installed.append((path, layer))
      return layer
    }
    for (index, block) in doubleBlocks.enumerated() {
      let attention = block.attention
      let prefix = "transformer_blocks.\(index).attn"
      let replacements: [(String, Module)] = [
        ("to_q", wrap(attention.query, prefix + ".to_q")),
        ("to_k", wrap(attention.key, prefix + ".to_k")),
        ("to_v", wrap(attention.value, prefix + ".to_v")),
        ("to_out", wrap(attention.imageOutput, prefix + ".to_out")),
        ("add_q_proj", wrap(attention.contextQuery, prefix + ".add_q_proj")),
        ("add_k_proj", wrap(attention.contextKey, prefix + ".add_k_proj")),
        ("add_v_proj", wrap(attention.contextValue, prefix + ".add_v_proj")),
        ("to_add_out", wrap(attention.contextOutput, prefix + ".to_add_out")),
      ]
      attention.update(modules: ModuleChildren.unflattened(replacements))
    }
    for (index, block) in singleBlocks.enumerated() {
      let attention = block.attention
      let prefix = "single_transformer_blocks.\(index).attn"
      let replacements: [(String, Module)] = [
        ("to_qkv_mlp_proj", wrap(attention.qkvAndMLP, prefix + ".to_qkv_mlp_proj")),
        ("to_out", wrap(attention.output, prefix + ".to_out")),
      ]
      attention.update(modules: ModuleChildren.unflattened(replacements))
    }
    freeze()
    for (_, layer) in installed { layer.unfreeze(recursive: false, keys: ["lora_a", "lora_b"]) }
    return installed
  }
}
