// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Native Swift MLX implementation of InternVL (`internvl_chat`: InternViT + pixel shuffle +
// mlp1 projector + Qwen2/Llama language backbone) and its dynamic-tiling image processor
// (`specs/orvlet-engine-glm4v-deepseek-vision-row2989.md`).

import CoreGraphics
import CoreImage
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import MLXVLM

// MARK: - Configurations

struct NativeInternVLVisionConfiguration: Codable, Sendable {
  let hiddenSize: Int
  let intermediateSize: Int
  let numHiddenLayers: Int
  let numAttentionHeads: Int
  let numChannels: Int
  let patchSize: Int
  let imageSize: Int
  let layerNormEps: Float
  let normType: String
  let qkvBias: Bool
  let qkNormalization: Bool

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: AnyCodingKey.self)
    hiddenSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("hidden_size")) ?? 1024
    intermediateSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("intermediate_size")) ?? 4096
    numHiddenLayers = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_hidden_layers")) ?? 24
    numAttentionHeads = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_attention_heads")) ?? 16
    numChannels = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_channels")) ?? 3
    patchSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("patch_size")) ?? 14
    imageSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("image_size")) ?? 448
    layerNormEps = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("layer_norm_eps")) ?? 1e-6
    normType = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("norm_type")) ?? "layer_norm"
    qkvBias = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("qkv_bias")) ?? true
    qkNormalization = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("qk_normalization")) ?? false

    guard hiddenSize > 0, intermediateSize > 0, numHiddenLayers > 0, numAttentionHeads > 0,
      hiddenSize.isMultiple(of: numAttentionHeads), numChannels > 0, patchSize > 0, imageSize > 0,
      imageSize.isMultiple(of: patchSize), layerNormEps > 0
    else {
      throw CoreFailure(code: "invalid_input", message: "InternVL vision configuration is invalid.")
    }
  }
}

struct NativeInternVLTextConfiguration: Codable, Sendable {
  let modelType: String
  let vocabSize: Int
  let hiddenSize: Int
  let intermediateSize: Int
  let numHiddenLayers: Int
  let numAttentionHeads: Int
  let numKeyValueHeads: Int
  let headDim: Int
  let maxPositionEmbeddings: Int
  let rmsNormEps: Float
  let ropeTheta: Float
  let ropeTraditional: Bool
  let ropeScaling: [String: StringOrNumber]?
  let qkvBias: Bool
  let oBias: Bool
  let tieWordEmbeddings: Bool

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: AnyCodingKey.self)
    modelType = (try c.decodeIfPresent(String.self, forKey: AnyCodingKey("model_type")) ?? "qwen2").lowercased()
    let architectures = try c.decodeIfPresent([String].self, forKey: AnyCodingKey("architectures")) ?? []
    vocabSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("vocab_size")) ?? 151_674
    hiddenSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("hidden_size")) ?? 1536
    intermediateSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("intermediate_size")) ?? 8960
    numHiddenLayers = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_hidden_layers")) ?? 28
    numAttentionHeads = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_attention_heads")) ?? 12
    numKeyValueHeads = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_key_value_heads")) ?? numAttentionHeads
    headDim = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("head_dim")) ?? max(1, hiddenSize / numAttentionHeads)
    maxPositionEmbeddings = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("max_position_embeddings")) ?? 32_768
    rmsNormEps = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rms_norm_eps")) ?? 1e-6
    ropeTheta = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rope_theta")) ?? 1_000_000.0
    ropeTraditional = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("rope_traditional")) ?? false
    ropeScaling = try c.decodeIfPresent([String: StringOrNumber].self, forKey: AnyCodingKey("rope_scaling"))
    tieWordEmbeddings = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("tie_word_embeddings")) ?? false

    let isQwen2 = modelType.hasPrefix("qwen2") || architectures.contains(where: { $0.lowercased().contains("qwen2") })
    let explicitAttnBias = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("attention_bias"))
    qkvBias = explicitAttnBias ?? isQwen2
    oBias = isQwen2 ? false : (explicitAttnBias ?? false)

    guard vocabSize > 0, hiddenSize > 0, intermediateSize > 0, numHiddenLayers > 0,
      numAttentionHeads > 0, numKeyValueHeads > 0, headDim > 0, rmsNormEps > 0, ropeTheta > 0
    else {
      throw CoreFailure(code: "invalid_input", message: "InternVL language configuration is invalid.")
    }
  }
}

struct NativeInternVLModelConfiguration: Codable, Sendable {
  let modelType: String
  let visionConfiguration: NativeInternVLVisionConfiguration
  let textConfiguration: NativeInternVLTextConfiguration
  let forceImageSize: Int
  let downsampleRatio: Float
  let psVersion: String
  let selectLayer: Int
  let minDynamicPatch: Int
  let maxDynamicPatch: Int
  let useThumbnail: Bool
  let imgContextTokenId: Int

  init(from decoder: Decoder) throws {
    let top = try decoder.container(keyedBy: AnyCodingKey.self)
    modelType = try top.decodeIfPresent(String.self, forKey: AnyCodingKey("model_type")) ?? "internvl_chat"
    visionConfiguration = try top.decode(
      NativeInternVLVisionConfiguration.self, forKey: AnyCodingKey("vision_config"))
    if top.contains(AnyCodingKey("text_config")) {
      textConfiguration = try top.decode(NativeInternVLTextConfiguration.self, forKey: AnyCodingKey("text_config"))
    } else if top.contains(AnyCodingKey("llm_config")) {
      textConfiguration = try top.decode(NativeInternVLTextConfiguration.self, forKey: AnyCodingKey("llm_config"))
    } else {
      textConfiguration = try NativeInternVLTextConfiguration(from: decoder)
    }
    forceImageSize = try top.decodeIfPresent(Int.self, forKey: AnyCodingKey("force_image_size"))
      ?? visionConfiguration.imageSize
    downsampleRatio = try top.decodeIfPresent(Float.self, forKey: AnyCodingKey("downsample_ratio")) ?? 0.5
    psVersion = try top.decodeIfPresent(String.self, forKey: AnyCodingKey("ps_version")) ?? "v2"
    selectLayer = try top.decodeIfPresent(Int.self, forKey: AnyCodingKey("select_layer")) ?? -1
    minDynamicPatch = try top.decodeIfPresent(Int.self, forKey: AnyCodingKey("min_dynamic_patch")) ?? 1
    maxDynamicPatch = try top.decodeIfPresent(Int.self, forKey: AnyCodingKey("max_dynamic_patch")) ?? 12
    useThumbnail = try top.decodeIfPresent(Bool.self, forKey: AnyCodingKey("use_thumbnail")) ?? true
    imgContextTokenId = try top.decodeIfPresent(Int.self, forKey: AnyCodingKey("img_context_token_id"))
      ?? (try top.decodeIfPresent(Int.self, forKey: AnyCodingKey("image_token_index")))
      ?? 151_667

    let invRatio = Int((1.0 / Double(downsampleRatio)).rounded())
    guard forceImageSize > 0, downsampleRatio > 0, downsampleRatio <= 1.0, invRatio > 0,
      abs(Double(invRatio) * Double(downsampleRatio) - 1.0) < 1e-4,
      minDynamicPatch >= 1, maxDynamicPatch >= minDynamicPatch
    else {
      throw CoreFailure(code: "invalid_input", message: "InternVL model geometry configuration is invalid.")
    }
  }
}

// MARK: - Math Helpers (Bicubic Resize, Dynamic NTK RoPE, Feature Splicing)

private enum NativeInternVLMath {
  /// Separable 2D bicubic resize over `(B, H, W, C)` tensors (`a = -0.75`, align_corners=false).
  static func resizeBicubic(_ x: MLXArray, toHeight outH: Int, width outW: Int) -> MLXArray {
    func weights(input inSize: Int, output outSize: Int) -> MLXArray {
      let a = -0.75
      func cubic(_ t: Double) -> Double {
        let ax = abs(t)
        if ax <= 1.0 { return ((a + 2.0) * ax - (a + 3.0)) * ax * ax + 1.0 }
        if ax < 2.0 { return (((ax - 5.0) * ax + 8.0) * ax - 4.0) * a }
        return 0.0
      }
      var matrix = [Float](repeating: 0, count: outSize * inSize)
      for i in 0..<outSize {
        let yOut = (Double(i) + 0.5) / Double(outSize) * Double(inSize) - 0.5
        let base = Int(floor(yOut))
        let t = yOut - Double(base)
        let taps = [cubic(t + 1.0), cubic(t), cubic(1.0 - t), cubic(2.0 - t)]
        for (tapIdx, w) in taps.enumerated() {
          let clamped = min(max(base - 1 + tapIdx, 0), inSize - 1)
          matrix[i * inSize + clamped] += Float(w)
        }
      }
      return MLXArray(matrix, [outSize, inSize])
    }

    let (b, inH, inW, c) = (x.dim(0), x.dim(1), x.dim(2), x.dim(3))
    let wy = weights(input: inH, output: outH)
    let wx = weights(input: inW, output: outW)
    var h = x.asType(.float32)
    if outH != inH {
      h = matmul(wy, h.reshaped(b, inH, inW * c)).reshaped(b, outH, inW, c)
    }
    if outW != inW {
      let trans = h.transposed(0, 1, 3, 2).reshaped(b * outH * c, inW)
      h = matmul(trans, wx.transposed()).reshaped(b, outH, c, outW).transposed(0, 1, 3, 2)
    }
    return h
  }

  /// Replaces contiguous runs of `imageTokenId` in `[1, seqLen, hidden]` with `imageFeatures` rows.
  static func spliceImageFeatures(
    ids: [Int], embeddings: MLXArray, imageFeatures: MLXArray, imageTokenId: Int
  ) throws -> MLXArray {
    let totalExpected = ids.reduce(0) { $0 + ($1 == imageTokenId ? 1 : 0) }
    guard totalExpected == imageFeatures.dim(0) else {
      throw CoreFailure(
        code: "invalid_input",
        message: "InternVL image placeholder count (\(totalExpected)) does not match feature count (\(imageFeatures.dim(0))).")
    }
    guard totalExpected > 0 else { return embeddings }
    let feat = imageFeatures.asType(embeddings.dtype)
    var segments = [MLXArray]()
    var seqCursor = 0
    var featCursor = 0
    let count = ids.count
    while seqCursor < count {
      if ids[seqCursor] == imageTokenId {
        let start = seqCursor
        while seqCursor < count && ids[seqCursor] == imageTokenId { seqCursor += 1 }
        let runLen = seqCursor - start
        segments.append(feat[featCursor..<(featCursor + runLen), 0...].expandedDimensions(axis: 0))
        featCursor += runLen
      } else {
        let start = seqCursor
        while seqCursor < count && ids[seqCursor] != imageTokenId { seqCursor += 1 }
        segments.append(embeddings[0..., start..<seqCursor, 0...])
      }
    }
    return segments.count == 1 ? segments[0] : concatenated(segments, axis: 1)
  }
}

/// Dynamic NTK scaling RoPE (`rope_type == "dynamic"`), matching Qwen2/InternVL checkpoints whose
/// `rope_scaling` declares `{"type": "dynamic", "factor": 2.0}` which `mlx-swift-lm`'s
/// `initializeRope` does not accept directly.
private final class NativeDynamicNTKScalingRoPE: Module, OffsetLayer, ArrayOffsetLayer {
  let dims: Int
  let maxPositionEmbeddings: Int
  let traditional: Bool
  let base: Float
  let factor: Float

  init(dims: Int, maxPositionEmbeddings: Int, traditional: Bool, base: Float, factor: Float) {
    self.dims = dims
    self.maxPositionEmbeddings = max(1, maxPositionEmbeddings)
    self.traditional = traditional
    self.base = base
    self.factor = factor
  }

  private func effectiveBase(seqEnd: Int) -> Float {
    let effectiveLen = max(seqEnd, maxPositionEmbeddings)
    guard effectiveLen > maxPositionEmbeddings, dims > 2 else { return base }
    let scale = (factor * Float(effectiveLen) / Float(maxPositionEmbeddings)) - (factor - 1.0)
    return base * pow(scale, Float(dims) / Float(dims - 2))
  }

  func callAsFunction(_ x: MLXArray, offset: Int = 0) -> MLXArray {
    let adjustedBase = effectiveBase(seqEnd: x.dim(-2) + offset)
    return MLXFast.RoPE(
      x, dimensions: dims, traditional: traditional, base: adjustedBase, scale: 1.0, offset: offset)
  }

  func callAsFunction(_ x: MLXArray, offset: MLXArray) -> MLXArray {
    let maxOffset = offset.max().item(Int.self)
    let adjustedBase = effectiveBase(seqEnd: x.dim(-2) + maxOffset)
    return MLXFast.RoPE(
      x, dimensions: dims, traditional: traditional, base: adjustedBase, scale: 1.0, offset: offset)
  }
}

// MARK: - InternViT Vision Tower

private final class NativeInternVisionEmbeddings: Module {
  let embedDim: Int
  let patchSize: Int
  let imageSize: Int
  @ParameterInfo(key: "class_embedding") var classEmbedding: MLXArray
  @ModuleInfo(key: "patch_embedding") var patchEmbedding: Conv2d
  @ParameterInfo(key: "position_embedding") var positionEmbedding: MLXArray

  init(_ config: NativeInternVLVisionConfiguration) {
    embedDim = config.hiddenSize
    patchSize = config.patchSize
    imageSize = config.imageSize
    let grid = config.imageSize / config.patchSize
    _classEmbedding.wrappedValue = zeros([1, 1, embedDim])
    _patchEmbedding.wrappedValue = Conv2d(
      inputChannels: config.numChannels,
      outputChannels: embedDim,
      kernelSize: IntOrPair(patchSize),
      stride: IntOrPair(patchSize),
      bias: true)
    _positionEmbedding.wrappedValue = zeros([1, grid * grid + 1, embedDim])
  }

  private func resizedPositionalEmbedding(height: Int, width: Int) -> MLXArray {
    let baseGrid = imageSize / patchSize
    if height == baseGrid && width == baseGrid {
      return positionEmbedding
    }
    let clsPos = positionEmbedding[0..., ..<1, 0...]
    let patchPos = positionEmbedding[0..., 1..., 0...].reshaped(1, baseGrid, baseGrid, embedDim)
    let resized = NativeInternVLMath.resizeBicubic(patchPos, toHeight: height, width: width)
      .asType(positionEmbedding.dtype)
      .reshaped(1, height * width, embedDim)
    return concatenated([clsPos, resized], axis: 1)
  }

  func callAsFunction(_ pixelValues: MLXArray) -> MLXArray {
    let targetDType = patchEmbedding.weight.dtype
    let patches = patchEmbedding(pixelValues.asType(targetDType))  // [B, H, W, C]
    let (batch, h, w) = (patches.dim(0), patches.dim(1), patches.dim(2))
    let flatPatches = patches.reshaped(batch, h * w, embedDim)
    let cls = broadcast(classEmbedding.asType(targetDType), to: [batch, 1, embedDim])
    let combined = concatenated([cls, flatPatches], axis: 1)
    let pos = resizedPositionalEmbedding(height: h, width: w).asType(targetDType)
    return combined + pos
  }
}

private final class NativeInternVisionAttention: Module {
  let embedDim: Int
  let numHeads: Int
  let headDim: Int
  let scale: Float
  let qkNormalization: Bool

  @ModuleInfo(key: "qkv") var qkv: Linear
  @ModuleInfo(key: "q_norm") var qNorm: RMSNorm?
  @ModuleInfo(key: "k_norm") var kNorm: RMSNorm?
  @ModuleInfo(key: "proj") var proj: Linear

  init(_ config: NativeInternVLVisionConfiguration) {
    embedDim = config.hiddenSize
    numHeads = config.numAttentionHeads
    headDim = embedDim / numHeads
    scale = pow(Float(headDim), -0.5)
    qkNormalization = config.qkNormalization
    _qkv.wrappedValue = Linear(embedDim, embedDim * 3, bias: config.qkvBias)
    if config.qkNormalization {
      _qNorm.wrappedValue = RMSNorm(dimensions: embedDim, eps: config.layerNormEps)
      _kNorm.wrappedValue = RMSNorm(dimensions: embedDim, eps: config.layerNormEps)
    }
    _proj.wrappedValue = Linear(embedDim, embedDim, bias: true)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let (b, n, c) = (x.dim(0), x.dim(1), x.dim(2))
    let qkvTensor = qkv(x)
      .reshaped(b, n, 3, numHeads, headDim)
      .transposed(2, 0, 3, 1, 4)  // [3, B, H, N, D]
    var q = qkvTensor[0]
    var k = qkvTensor[1]
    let v = qkvTensor[2]
    if qkNormalization, let qNorm, let kNorm {
      q = qNorm(q.transposed(0, 2, 1, 3).reshaped(b, n, c))
        .reshaped(b, n, numHeads, headDim).transposed(0, 2, 1, 3)
      k = kNorm(k.transposed(0, 2, 1, 3).reshaped(b, n, c))
        .reshaped(b, n, numHeads, headDim).transposed(0, 2, 1, 3)
    }
    let attnOut = MLXFast.scaledDotProductAttention(
      queries: q, keys: k, values: v, scale: scale, mask: .none)
    return proj(attnOut.transposed(0, 2, 1, 3).reshaped(b, n, c))
  }
}

private final class NativeInternVisionMLP: Module, UnaryLayer {
  @ModuleInfo(key: "fc1") var fc1: Linear
  @ModuleInfo(key: "fc2") var fc2: Linear

  init(_ config: NativeInternVLVisionConfiguration) {
    _fc1.wrappedValue = Linear(config.hiddenSize, config.intermediateSize, bias: true)
    _fc2.wrappedValue = Linear(config.intermediateSize, config.hiddenSize, bias: true)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    fc2(gelu(fc1(x)))
  }
}

private final class NativeInternVisionEncoderLayer: Module {
  @ModuleInfo(key: "attn") var attn: NativeInternVisionAttention
  @ModuleInfo(key: "mlp") var mlp: NativeInternVisionMLP
  @ModuleInfo(key: "norm1") var norm1: Module
  @ModuleInfo(key: "norm2") var norm2: Module
  @ParameterInfo(key: "ls1") var ls1: MLXArray
  @ParameterInfo(key: "ls2") var ls2: MLXArray

  init(_ config: NativeInternVLVisionConfiguration) {
    _attn.wrappedValue = NativeInternVisionAttention(config)
    _mlp.wrappedValue = NativeInternVisionMLP(config)
    if config.normType == "rms_norm" {
      _norm1.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.layerNormEps)
      _norm2.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.layerNormEps)
    } else {
      _norm1.wrappedValue = LayerNorm(dimensions: config.hiddenSize, eps: config.layerNormEps)
      _norm2.wrappedValue = LayerNorm(dimensions: config.hiddenSize, eps: config.layerNormEps)
    }
    _ls1.wrappedValue = ones([config.hiddenSize])
    _ls2.wrappedValue = ones([config.hiddenSize])
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let n1 = (norm1 as! UnaryLayer)(x)
    let h = x + attn(n1) * ls1.asType(x.dtype)
    let n2 = (norm2 as! UnaryLayer)(h)
    return h + mlp(n2) * ls2.asType(x.dtype)
  }
}

private final class NativeInternVisionEncoder: Module {
  var layers: [NativeInternVisionEncoderLayer]

  init(_ config: NativeInternVLVisionConfiguration) {
    layers = (0..<config.numHiddenLayers).map { _ in NativeInternVisionEncoderLayer(config) }
  }

  func callAsFunction(_ x: MLXArray, selectLayer: Int) -> MLXArray {
    var hidden = x
    if selectLayer == -1 {
      for layer in layers { hidden = layer(hidden) }
      return hidden
    }
    var states = [hidden]
    states.reserveCapacity(layers.count + 1)
    for layer in layers {
      hidden = layer(hidden)
      states.append(hidden)
    }
    let idx = selectLayer < 0 ? max(0, states.count + selectLayer) : min(states.count - 1, selectLayer)
    return states[idx]
  }
}

final class NativeInternVisionModel: Module {
  @ModuleInfo(key: "embeddings") fileprivate var embeddings: NativeInternVisionEmbeddings
  @ModuleInfo(key: "encoder") fileprivate var encoder: NativeInternVisionEncoder

  init(_ config: NativeInternVLVisionConfiguration) {
    _embeddings.wrappedValue = NativeInternVisionEmbeddings(config)
    _encoder.wrappedValue = NativeInternVisionEncoder(config)
  }

  func callAsFunction(_ pixelValues: MLXArray, selectLayer: Int = -1) -> MLXArray {
    encoder(embeddings(pixelValues), selectLayer: selectLayer)
  }
}

// MARK: - Multimodal Projector (`mlp1`)

private final class NativeInternVLProjector: Module, UnaryLayer {
  @ModuleInfo(key: "norm") var norm: LayerNorm
  @ModuleInfo(key: "fc1") var fc1: Linear
  @ModuleInfo(key: "fc2") var fc2: Linear

  init(inputDims: Int, outputDims: Int) {
    _norm.wrappedValue = LayerNorm(dimensions: inputDims)
    _fc1.wrappedValue = Linear(inputDims, outputDims, bias: true)
    _fc2.wrappedValue = Linear(outputDims, outputDims, bias: true)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    fc2(gelu(fc1(norm(x))))
  }
}

// MARK: - Language Backbone (Qwen2 / Llama)

private final class NativeInternVLTextAttention: Module {
  let numHeads: Int
  let numKVHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  let rope: RoPELayer

  init(_ config: NativeInternVLTextConfiguration) {
    numHeads = config.numAttentionHeads
    numKVHeads = config.numKeyValueHeads
    headDim = config.headDim
    scale = pow(Float(headDim), -0.5)
    _qProj.wrappedValue = Linear(config.hiddenSize, numHeads * headDim, bias: config.qkvBias)
    _kProj.wrappedValue = Linear(config.hiddenSize, numKVHeads * headDim, bias: config.qkvBias)
    _vProj.wrappedValue = Linear(config.hiddenSize, numKVHeads * headDim, bias: config.qkvBias)
    _oProj.wrappedValue = Linear(numHeads * headDim, config.hiddenSize, bias: config.oBias)

    let ropeType: String? = {
      guard let val = config.ropeScaling?["type"] ?? config.ropeScaling?["rope_type"],
        case .string(let s) = val
      else { return nil }
      return s
    }()
    if ropeType == "dynamic" {
      let factor = config.ropeScaling?["factor"]?.asFloat() ?? 1.0
      rope = NativeDynamicNTKScalingRoPE(
        dims: headDim,
        maxPositionEmbeddings: config.maxPositionEmbeddings,
        traditional: config.ropeTraditional,
        base: config.ropeTheta,
        factor: factor)
    } else {
      rope = initializeRope(
        dims: headDim,
        base: config.ropeTheta,
        traditional: config.ropeTraditional,
        scalingConfig: config.ropeScaling,
        maxPositionEmbeddings: config.maxPositionEmbeddings)
    }
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let (b, l) = (x.dim(0), x.dim(1))
    var q = qProj(x).reshaped(b, l, numHeads, headDim).transposed(0, 2, 1, 3)
    var k = kProj(x).reshaped(b, l, numKVHeads, headDim).transposed(0, 2, 1, 3)
    let v = vProj(x).reshaped(b, l, numKVHeads, headDim).transposed(0, 2, 1, 3)
    let offset = cache?.ropeOffset
    q = applyRotaryPosition(rope, to: q, offset: offset)
    k = applyRotaryPosition(rope, to: k, offset: offset)
    let out = attentionWithCacheUpdate(
      queries: q, keys: k, values: v, cache: cache, scale: scale, mask: mask
    )
    .transposed(0, 2, 1, 3)
    .reshaped(b, l, -1)
    return oProj(out)
  }
}

private final class NativeInternVLTextMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "up_proj") var upProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear

  init(_ config: NativeInternVLTextConfiguration) {
    _gateProj.wrappedValue = Linear(config.hiddenSize, config.intermediateSize, bias: false)
    _upProj.wrappedValue = Linear(config.hiddenSize, config.intermediateSize, bias: false)
    _downProj.wrappedValue = Linear(config.intermediateSize, config.hiddenSize, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    downProj(silu(gateProj(x)) * upProj(x))
  }
}

private final class NativeInternVLTextDecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeInternVLTextAttention
  @ModuleInfo(key: "mlp") var mlp: NativeInternVLTextMLP
  @ModuleInfo(key: "input_layernorm") var inputLayernorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayernorm: RMSNorm

  init(_ config: NativeInternVLTextConfiguration) {
    _selfAttn.wrappedValue = NativeInternVLTextAttention(config)
    _mlp.wrappedValue = NativeInternVLTextMLP(config)
    _inputLayernorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    _postAttentionLayernorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let h = x + selfAttn(inputLayernorm(x), mask: mask, cache: cache)
    return h + mlp(postAttentionLayernorm(h))
  }
}

final class NativeInternVLTextModelInner: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  fileprivate let layers: [NativeInternVLTextDecoderLayer]
  @ModuleInfo(key: "norm") var norm: RMSNorm

  init(_ config: NativeInternVLTextConfiguration) {
    _embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    layers = (0..<config.numHiddenLayers).map { _ in NativeInternVLTextDecoderLayer(config) }
    _norm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
  }

  func callAsFunction(_ inputs: MLXArray?, cache: [KVCache]? = nil, inputEmbedding: MLXArray? = nil) -> MLXArray {
    var h = inputEmbedding ?? embedTokens(inputs!)
    let mask = createAttentionMask(h: h, cache: cache?.first)
    for (idx, layer) in layers.enumerated() {
      h = layer(h, mask: mask, cache: cache?[idx])
    }
    return norm(h)
  }
}

final class NativeInternVLLanguageModel: Module {
  let config: NativeInternVLTextConfiguration
  @ModuleInfo(key: "model") var model: NativeInternVLTextModelInner
  @ModuleInfo(key: "lm_head") var lmHead: Linear?
  var kvHeads: [Int] { Array(repeating: config.numKeyValueHeads, count: config.numHiddenLayers) }

  init(_ config: NativeInternVLTextConfiguration) {
    self.config = config
    _model.wrappedValue = NativeInternVLTextModelInner(config)
    if !config.tieWordEmbeddings {
      _lmHead.wrappedValue = Linear(config.hiddenSize, config.vocabSize, bias: false)
    }
  }

  func callAsFunction(_ inputs: MLXArray?, cache: [KVCache]? = nil, inputEmbedding: MLXArray? = nil) -> LMOutput {
    let out = model(inputs, cache: cache, inputEmbedding: inputEmbedding)
    let logits = lmHead.map { $0(out) } ?? model.embedTokens.asLinear(out)
    return LMOutput(logits: logits)
  }
}

// MARK: - Top-level InternVL Model (`internvl_chat`)

final class NativeInternVLModel: Module, VLMModel, KVCacheDimensionProvider, LoRAModel {
  @ModuleInfo(key: "vision_model") var visionModel: NativeInternVisionModel
  @ModuleInfo(key: "mlp1") fileprivate var mlp1: NativeInternVLProjector
  @ModuleInfo(key: "language_model") var languageModel: NativeInternVLLanguageModel

  let config: NativeInternVLModelConfiguration
  var vocabularySize: Int { config.textConfiguration.vocabSize }
  var kvHeads: [Int] { languageModel.kvHeads }
  var loraLayers: [Module] { languageModel.model.layers }

  init(_ config: NativeInternVLModelConfiguration) {
    self.config = config
    let invRatio = Int((1.0 / Double(config.downsampleRatio)).rounded())
    let projectorIn = config.visionConfiguration.hiddenSize * invRatio * invRatio
    let llmHidden = config.textConfiguration.hiddenSize
    _visionModel.wrappedValue = NativeInternVisionModel(config.visionConfiguration)
    _mlp1.wrappedValue = NativeInternVLProjector(inputDims: projectorIn, outputDims: llmHidden)
    _languageModel.wrappedValue = NativeInternVLLanguageModel(config.textConfiguration)
  }

  func pixelShuffle(_ x: MLXArray, scaleFactor: Float) -> MLXArray {
    let (n, d1, d2, c) = (x.dim(0), x.dim(1), x.dim(2), x.dim(3))
    let hScaled = Int((Double(d2) * Double(scaleFactor)).rounded())
    let wScaled = Int((Double(d1) * Double(scaleFactor)).rounded())
    let cMid = Int((Double(c) / Double(scaleFactor)).rounded())
    let cOut = Int((Double(c) / Double(scaleFactor * scaleFactor)).rounded())
    var out = x.reshaped(n, d1, hScaled, cMid)
    out = out.transposed(0, 2, 1, 3)
    out = out.reshaped(n, hScaled, wScaled, cOut)
    if config.psVersion != "v1" {
      out = out.transposed(0, 2, 1, 3)
    }
    return out
  }

  func extractFeature(_ pixelValues: MLXArray) -> MLXArray {
    let vitOut = visionModel(pixelValues, selectLayer: config.selectLayer)
    let patches = vitOut[0..., 1..., 0...]  // drop CLS token -> [N, H*W, C]
    let side = Int(Double(patches.dim(1)).squareRoot())
    let grid = patches.reshaped(patches.dim(0), side, side, patches.dim(2))
    let shuffled = pixelShuffle(grid, scaleFactor: config.downsampleRatio)
    let flat = shuffled.reshaped(shuffled.dim(0), -1, shuffled.dim(-1))
    return mlp1(flat)
  }

  private func mergedImageEmbeddings(inputIds: MLXArray, image: LMInput.ProcessedImage?) throws -> MLXArray {
    let baseEmbeds = languageModel.model.embedTokens(inputIds)
    guard let image else { return baseEmbeds }

    var tileBatches = [MLXArray]()
    var contextTokenId = config.imgContextTokenId
    if let tileStorage = image.positionIds, let frames = image.frames, !frames.isEmpty {
      if let firstTok = frames.first?.h, firstTok > 0 {
        contextTokenId = firstTok
      }
      for (idx, frame) in frames.enumerated() where frame.t > 0 {
        tileBatches.append(tileStorage[idx, ..<frame.t])
      }
    } else {
      tileBatches.append(image.pixels)
    }
    guard !tileBatches.isEmpty else { return baseEmbeds }

    let allTiles = tileBatches.count == 1 ? tileBatches[0] : concatenated(tileBatches, axis: 0)
    let encoded = extractFeature(allTiles)  // [totalTiles, tokensPerTile, hiddenSize]
    let flatFeatures = encoded.reshaped(-1, encoded.dim(-1))
    return try NativeInternVLMath.spliceImageFeatures(
      ids: inputIds.reshaped(-1).asArray(Int.self),
      embeddings: baseEmbeds,
      imageFeatures: flatFeatures,
      imageTokenId: contextTokenId)
  }

  func prepare(
    _ input: LMInput, cache: [any KVCache], state: LMOutput.State?, prefill: PrefillParameters
  ) throws -> PrepareResult {
    let ids2D = input.text.tokens.ndim == 1 ? input.text.tokens[.newAxis, 0...] : input.text.tokens
    let embeds = try mergedImageEmbeddings(inputIds: ids2D, image: input.image)
    let total = embeds.dim(1)
    let processed = try prefill.forEachChunk(total: total, reserving: 1) { range in
      _ = languageModel(nil, cache: cache, inputEmbedding: embeds[0..., range, 0...])
      asyncEval(cache)
    }
    if processed > 0 { eval(cache) }
    let last = languageModel(nil, cache: cache, inputEmbedding: embeds[0..., processed..., 0...])
    prefill.progress?(total, total)
    return .logits(last)
  }

  func callAsFunction(_ input: LMInput.Text, cache: [any KVCache]?, state: LMOutput.State?) -> LMOutput {
    languageModel(input.tokens, cache: cache)
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var result = [String: MLXArray]()
    let tie = config.textConfiguration.tieWordEmbeddings
    for (rawKey, rawValue) in weights {
      if rawKey.contains("rotary_emb.inv_freq") || rawKey.hasSuffix(".position_ids") {
        continue
      }
      if tie && (rawKey.hasPrefix("language_model.lm_head.") || rawKey.hasPrefix("lm_head.")) {
        continue
      }
      var k = rawKey
      if k.hasPrefix("mlp1.0.") {
        k = "mlp1.norm." + String(k.dropFirst("mlp1.0.".count))
      } else if k.hasPrefix("mlp1.1.") {
        k = "mlp1.fc1." + String(k.dropFirst("mlp1.1.".count))
      } else if k.hasPrefix("mlp1.3.") {
        k = "mlp1.fc2." + String(k.dropFirst("mlp1.3.".count))
      } else if k.hasPrefix("lm_head.") {
        k = "language_model." + k
      } else if k.hasPrefix("model.layers.") || k.hasPrefix("model.embed_tokens.") || k.hasPrefix("model.norm.") {
        k = "language_model." + k
      }
      var value = rawValue
      if k == "vision_model.embeddings.patch_embedding.weight", value.ndim == 4 {
        let vis = config.visionConfiguration
        let isMLX = value.dim(0) == vis.hiddenSize && value.dim(1) == vis.patchSize
          && value.dim(2) == vis.patchSize && value.dim(3) == vis.numChannels
        if !isMLX {
          value = value.transposed(0, 2, 3, 1)
        }
      } else if k == "vision_model.embeddings.class_embedding", value.ndim == 1 {
        value = value.reshaped(1, 1, -1)
      } else if k == "vision_model.embeddings.position_embedding", value.ndim == 2 {
        value = value.reshaped(1, value.dim(0), value.dim(1))
      }
      result[k] = value
    }
    return result
  }
}

// MARK: - InternVL Processor & Dynamic Tiling

struct NativeInternVLProcessorConfiguration: Codable, Sendable {
  let imageSize: Int
  let patchSize: Int
  let downsampleRatio: Float
  let minDynamicPatch: Int
  let maxDynamicPatch: Int
  let useThumbnail: Bool
  let imageMean: [Float]
  let imageStd: [Float]
  let imageToken: String
  let imgStartToken: String
  let imgEndToken: String
  let imgContextToken: String

  var tokensPerTile: Int {
    let grid = Double(imageSize) / Double(patchSize)
    return Int((grid * grid * Double(downsampleRatio) * Double(downsampleRatio)).rounded())
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: AnyCodingKey.self)
    var decodedSize: Int?
    if let scalar = try? c.decodeIfPresent(Int.self, forKey: AnyCodingKey("size")) {
      decodedSize = scalar
    } else if let dict = try? c.decodeIfPresent([String: Int].self, forKey: AnyCodingKey("size")) {
      decodedSize = dict["height"] ?? dict["width"] ?? dict["shortest_edge"]
    }
    if decodedSize == nil {
      decodedSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("force_image_size"))
        ?? (try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("crop_size")))
    }
    imageSize = decodedSize ?? 448
    patchSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("patch_size")) ?? 14
    downsampleRatio = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("downsample_ratio")) ?? 0.5
    minDynamicPatch = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("min_dynamic_patch")) ?? 1
    maxDynamicPatch = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("max_dynamic_patch")) ?? 12
    useThumbnail = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("use_thumbnail")) ?? true
    imageMean = try c.decodeIfPresent([Float].self, forKey: AnyCodingKey("image_mean")) ?? [0.485, 0.456, 0.406]
    imageStd = try c.decodeIfPresent([Float].self, forKey: AnyCodingKey("image_std")) ?? [0.229, 0.224, 0.225]
    imageToken = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("image_token")) ?? "<image>"
    imgStartToken = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("img_start_token")) ?? "<img>"
    imgEndToken = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("img_end_token")) ?? "</img>"
    imgContextToken = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("img_context_token")) ?? "<IMG_CONTEXT>"

    guard imageSize > 0, patchSize > 0, imageSize.isMultiple(of: patchSize),
      downsampleRatio > 0, downsampleRatio <= 1.0, minDynamicPatch >= 1, maxDynamicPatch >= minDynamicPatch
    else {
      throw CoreFailure(code: "invalid_input", message: "InternVL processor geometry is invalid.")
    }
  }
}

private struct NativeInternVLMessageGenerator: MessageGenerator {
  let imageToken: String
  let slotSentinel: String?

  func generate(message: Chat.Message) -> MLXLMCommon.Message {
    guard let slotSentinel, !message.images.isEmpty else {
      return ["role": message.role.rawValue, "content": message.content]
    }
    var content = message.content
    var replaced = 0
    while replaced < message.images.count, let range = content.range(of: imageToken) {
      let needsLeadSpace: Bool = {
        guard range.lowerBound > content.startIndex else { return false }
        let prev = content[content.index(before: range.lowerBound)]
        return prev.isLetter || prev.isNumber
      }()
      let needsTrailSpace: Bool = {
        guard range.upperBound < content.endIndex else { return false }
        let next = content[range.upperBound]
        return next.isLetter || next.isNumber
      }()
      let token = (needsLeadSpace ? " " : "") + slotSentinel + (needsTrailSpace ? " " : "")
      content.replaceSubrange(range, with: token)
      replaced += 1
    }
    let missingCount = max(0, message.images.count - replaced)
    let prefix = missingCount > 0
      ? Array(repeating: slotSentinel, count: missingCount).joined(separator: "\n") + "\n"
      : ""
    return ["role": message.role.rawValue, "content": prefix + content]
  }
}

struct NativeInternVLProcessor: UserInputProcessor {
  static let processorType = "InternVLChatProcessor"
  let config: NativeInternVLProcessorConfiguration
  let tokenizer: any Tokenizer

  init(_ config: NativeInternVLProcessorConfiguration, tokenizer: any Tokenizer) {
    self.config = config
    self.tokenizer = tokenizer
  }

  private static func srgbColorSpace() -> CGColorSpace {
    CGColorSpace(name: CGColorSpace.sRGB)!
  }

  static func dynamicGrid(
    width: Int, height: Int, imageSize: Int, minNum: Int, maxNum: Int
  ) -> (Int, Int) {
    var seen = Set<Int>()
    var ratios = [(Int, Int)]()
    for n in minNum...maxNum {
      for i in 1...n {
        for j in 1...n where i * j >= minNum && i * j <= maxNum {
          let key = i * 1000 + j
          if seen.insert(key).inserted { ratios.append((i, j)) }
        }
      }
    }
    ratios.sort { ($0.0 * $0.1) < ($1.0 * $1.1) }
    let aspect = Double(width) / Double(max(1, height))
    let area = Double(width * height)
    var bestDiff = Double.infinity
    var best = (1, 1)
    for ratio in ratios {
      let targetAspect = Double(ratio.0) / Double(ratio.1)
      let diff = abs(aspect - targetAspect)
      if diff < bestDiff {
        bestDiff = diff
        best = ratio
      } else if diff == bestDiff && area > 0.5 * Double(imageSize * imageSize * ratio.0 * ratio.1) {
        best = ratio
      }
    }
    return best
  }

  private func toNormalizedHWC(_ image: CIImage, size: Int) -> MLXArray {
    let cropped = image.cropped(to: CGRect(x: 0, y: 0, width: size, height: size))
    let nchw = clip(cropped.asMLXArray(colorSpace: Self.srgbColorSpace()), min: 0.0, max: 1.0)
    let hwc = nchw.transposed(0, 2, 3, 1)
    let meanArr = MLXArray([
      config.imageMean.indices.contains(0) ? config.imageMean[0] : 0.485,
      config.imageMean.indices.contains(1) ? config.imageMean[1] : 0.456,
      config.imageMean.indices.contains(2) ? config.imageMean[2] : 0.406,
    ], [1, 1, 1, 3])
    let stdArr = MLXArray([
      config.imageStd.indices.contains(0) ? config.imageStd[0] : 0.229,
      config.imageStd.indices.contains(1) ? config.imageStd[1] : 0.224,
      config.imageStd.indices.contains(2) ? config.imageStd[2] : 0.225,
    ], [1, 1, 1, 3])
    return (hwc - meanArr) / stdArr
  }

  private func findSentinelSpan(
    in promptTokens: [Int], sentinel: String, expectedCount: Int
  ) -> [Int]? {
    var candidates = [[Int]]()
    let plain = tokenizer.encode(text: sentinel, addSpecialTokens: false)
    if !plain.isEmpty { candidates.append(plain) }
    let nlPrefix = tokenizer.encode(text: "\n", addSpecialTokens: false)
    let afterNl = tokenizer.encode(text: "\n" + sentinel, addSpecialTokens: false)
    if !nlPrefix.isEmpty, afterNl.starts(with: nlPrefix), afterNl.count > nlPrefix.count {
      candidates.append(Array(afterNl.dropFirst(nlPrefix.count)))
    }
    let leadSpace = tokenizer.encode(text: " " + sentinel, addSpecialTokens: false)
    if !leadSpace.isEmpty { candidates.append(leadSpace) }
    let bothSpace = tokenizer.encode(text: " " + sentinel + " ", addSpecialTokens: false)
    if !bothSpace.isEmpty { candidates.append(bothSpace) }

    var seen = Set<[Int]>()
    for cand in candidates where seen.insert(cand).inserted {
      if promptTokens.ranges(of: cand).count == expectedCount {
        return cand
      }
    }
    return nil
  }

  private static func stackTileGroups(_ groups: [[MLXArray]]) -> MLXArray? {
    guard let maxTiles = groups.map(\.count).max(), maxTiles > 0 else { return nil }
    let sample = groups.first(where: { !$0.isEmpty })![0]
    let (h, w, c) = (sample.dim(1), sample.dim(2), sample.dim(3))
    let padded: [MLXArray] = groups.map { tiles in
      let base = concatenated(tiles, axis: 0)
      if tiles.count < maxTiles {
        return concatenated([base, zeros([maxTiles - tiles.count, h, w, c], dtype: sample.dtype)], axis: 0)
      }
      return base
    }
    return stacked(padded, axis: 0)  // [N_images, maxTiles, H, W, 3]
  }

  func prepare(input: UserInput) async throws -> LMInput {
    guard input.videos.isEmpty else {
      throw VLMError.processing("InternVL does not support video inputs in this native adapter.")
    }
    let cleanInput = NativeCheckpointImageProcessor.screeningImageLabels(input, tokenizer: tokenizer)
    if cleanInput.images.isEmpty {
      let messages = NativeInternVLMessageGenerator(imageToken: config.imageToken, slotSentinel: nil)
        .generate(from: cleanInput)
      let promptTokens = try tokenizer.applyChatTemplate(
        messages: messages, tools: cleanInput.tools, additionalContext: cleanInput.additionalContext)
      return LMInput(tokens: MLXArray(promptTokens))
    }

    let sentinel = "ORVLETIMGSLOT\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"
    let messages = NativeInternVLMessageGenerator(imageToken: config.imageToken, slotSentinel: sentinel)
      .generate(from: cleanInput)
    let rawPromptTokens = try tokenizer.applyChatTemplate(
      messages: messages, tools: cleanInput.tools, additionalContext: cleanInput.additionalContext)

    guard let placeholderSpan = findSentinelSpan(
      in: rawPromptTokens, sentinel: sentinel, expectedCount: cleanInput.images.count)
    else {
      throw VLMError.processing("InternVL processor could not locate image placeholder spans in rendered prompt.")
    }

    let imgStartId = tokenizer.convertTokenToId(config.imgStartToken)
      ?? tokenizer.encode(text: config.imgStartToken, addSpecialTokens: false).last ?? 151_665
    let imgEndId = tokenizer.convertTokenToId(config.imgEndToken)
      ?? tokenizer.encode(text: config.imgEndToken, addSpecialTokens: false).last ?? 151_666
    let imgContextId = tokenizer.convertTokenToId(config.imgContextToken)
      ?? tokenizer.encode(text: config.imgContextToken, addSpecialTokens: false).last ?? 151_667

    let tileSize = config.imageSize
    let tokensPerTile = config.tokensPerTile
    var primaryViews = [MLXArray]()
    var tileGroups = [[MLXArray]]()
    var frames = [THW]()
    var expandedSpans = [[Int]]()

    for imageInput in cleanInput.images {
      let rawCI = MediaProcessing.apply(try imageInput.asCIImage(), processing: cleanInput.processing)
      let srcW = max(1, Int(rawCI.extent.width.rounded()))
      let srcH = max(1, Int(rawCI.extent.height.rounded()))
      let originCorrected = rawCI.transformed(
        by: CGAffineTransform(translationX: -rawCI.extent.origin.x, y: -rawCI.extent.origin.y))

      let (cols, rows) = Self.dynamicGrid(
        width: srcW, height: srcH, imageSize: tileSize,
        minNum: config.minDynamicPatch, maxNum: config.maxDynamicPatch)
      let targetW = cols * tileSize
      let targetH = rows * tileSize
      let resized = originCorrected.resampled(to: CGSize(width: targetW, height: targetH), method: .bicubic)

      var tiles = [MLXArray]()
      tiles.reserveCapacity(cols * rows + 1)
      for row in 0..<rows {
        for col in 0..<cols {
          // CoreImage uses bottom-left Y origin; flip row indexing so tile 0 is top-left.
          let ciY = Double((rows - 1 - row) * tileSize)
          let rect = CGRect(x: Double(col * tileSize), y: ciY, width: Double(tileSize), height: Double(tileSize))
          let cropped = resized.cropped(to: rect)
            .transformed(by: CGAffineTransform(translationX: -rect.origin.x, y: -rect.origin.y))
          tiles.append(toNormalizedHWC(cropped, size: tileSize))
        }
      }
      if config.useThumbnail && tiles.count != 1 {
        let thumb = originCorrected.resampled(to: CGSize(width: tileSize, height: tileSize), method: .bicubic)
        tiles.append(toNormalizedHWC(thumb, size: tileSize))
      }

      primaryViews.append(tiles.last!)
      tileGroups.append(tiles)
      frames.append(THW(tiles.count, imgContextId, 0))

      var span = [Int]()
      span.reserveCapacity(tiles.count * tokensPerTile + 2)
      span.append(imgStartId)
      span.append(contentsOf: repeatElement(imgContextId, count: tiles.count * tokensPerTile))
      span.append(imgEndId)
      expandedSpans.append(span)
    }

    let ranges = rawPromptTokens.ranges(of: placeholderSpan)
    guard ranges.count == expandedSpans.count else {
      throw VLMError.processing("InternVL placeholder count (\(ranges.count)) does not match image count (\(expandedSpans.count)).")
    }
    var promptTokens = [Int]()
    var cursor = rawPromptTokens.startIndex
    for (range, span) in zip(ranges, expandedSpans) {
      promptTokens.append(contentsOf: rawPromptTokens[cursor..<range.lowerBound])
      promptTokens.append(contentsOf: span)
      cursor = range.upperBound
    }
    if cursor < rawPromptTokens.endIndex {
      promptTokens.append(contentsOf: rawPromptTokens[cursor...])
    }

    let tokenArray = MLXArray(promptTokens).expandedDimensions(axis: 0)
    let mask = ones(like: tokenArray).asType(.int8)
    let pixels = concatenated(primaryViews, axis: 0)
    let stackedTiles = Self.stackTileGroups(tileGroups)
    return LMInput(
      text: .init(tokens: tokenArray, mask: mask),
      image: .init(pixels: pixels, positionIds: stackedTiles, frames: frames))
  }
}

// MARK: - Registration & Processor Resolver

struct NativeInternVLProcessorResolver: VLMProcessorLoadingResolver {
  func fallbackProcessorConfiguration(for context: VLMProcessorLoadingContext) throws -> VLMProcessorConfiguration? {
    guard context.modelType == "internvl_chat" else { return nil }
    let root = (try? JSONSerialization.jsonObject(with: context.configurationData) as? [String: Any]) ?? [:]
    let vision = root["vision_config"] as? [String: Any] ?? [:]
    let imageSize = (root["force_image_size"] as? Int) ?? (vision["image_size"] as? Int) ?? 448
    let payload: [String: Any] = [
      "size": imageSize,
      "patch_size": (vision["patch_size"] as? Int) ?? 14,
      "downsample_ratio": (root["downsample_ratio"] as? Double) ?? 0.5,
      "min_dynamic_patch": (root["min_dynamic_patch"] as? Int) ?? 1,
      "max_dynamic_patch": (root["max_dynamic_patch"] as? Int) ?? 12,
      "use_thumbnail": (root["use_thumbnail"] as? Bool) ?? true,
      "image_mean": [0.485, 0.456, 0.406],
      "image_std": [0.229, 0.224, 0.225],
      "processor_class": NativeInternVLProcessor.processorType,
    ]
    return VLMProcessorConfiguration(
      data: try JSONSerialization.data(withJSONObject: payload),
      processorType: NativeInternVLProcessor.processorType)
  }

  func processorType(
    for context: VLMProcessorLoadingContext, declaredProcessorType: String?
  ) throws -> String? {
    context.modelType == "internvl_chat" ? NativeInternVLProcessor.processorType : nil
  }
}

enum NativeInternVLArchitectureRegistration {
  private static let registration = Task {
    if await !VLMTypeRegistry.shared.contains("internvl_chat") {
      await VLMTypeRegistry.shared.registerModelType("internvl_chat") { data in
        NativeInternVLModel(try JSONDecoder.json5().decode(NativeInternVLModelConfiguration.self, from: data))
      }
    }
    await VLMProcessorTypeRegistry.shared.registerProcessorType(NativeInternVLProcessor.processorType) {
      data, tokenizer in
      NativeInternVLProcessor(
        try JSONDecoder().decode(NativeInternVLProcessorConfiguration.self, from: data), tokenizer: tokenizer)
    }
    VLMProcessorLoadingRegistry.shared.register(NativeInternVLProcessorResolver())
  }

  static func register() async { await registration.value }
}
