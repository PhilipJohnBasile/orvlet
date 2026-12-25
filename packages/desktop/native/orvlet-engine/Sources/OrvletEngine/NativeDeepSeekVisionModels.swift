// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Architectures follow DeepSeek-OCR (`mlx_vlm/models/deepseekocr`) and
// DeepSeek-VL2 (`mlx_vlm/models/deepseek_vl_v2`).

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import MLXVLM

// MARK: - Configurations

struct NativeDeepSeekVisionTextConfiguration: Codable, Sendable {
  struct RopeScaling: Codable, Sendable {
    let type: String?
    let factor: Float?
    let originalMaxPositionEmbeddings: Int?
    let betaFast: Float?
    let betaSlow: Float?
    let mscale: Float?
    let mscaleAllDim: Float?

    enum CodingKeys: String, CodingKey {
      case type, factor, mscale
      case originalMaxPositionEmbeddings = "original_max_position_embeddings"
      case betaFast = "beta_fast"
      case betaSlow = "beta_slow"
      case mscaleAllDim = "mscale_all_dim"
    }
  }

  let modelType: String
  let vocabSize: Int
  let hiddenSize: Int
  let intermediateSize: Int
  let moeIntermediateSize: Int
  let numHiddenLayers: Int
  let numAttentionHeads: Int
  let numKeyValueHeads: Int
  let explicitHeadDim: Int?
  let nSharedExperts: Int?
  let nRoutedExperts: Int?
  let routedScalingFactor: Float
  let kvLoraRank: Int?
  let qLoraRank: Int?
  let qkRopeHeadDim: Int
  let vHeadDim: Int
  let qkNopeHeadDim: Int
  let topkMethod: String
  let nGroup: Int
  let topkGroup: Int
  let numExpertsPerTok: Int
  let moeLayerFreq: Int
  let firstKDenseReplace: Int
  let maxPositionEmbeddings: Int
  let rmsNormEps: Float
  let ropeTheta: Float
  let ropeTraditional: Bool
  let ropeScaling: RopeScaling?
  let attentionBias: Bool
  let scoringFunc: String
  let useMla: Bool?
  let tieWordEmbeddings: Bool

  var isMLA: Bool {
    useMla != false && qkNopeHeadDim > 0 && (kvLoraRank ?? 0) > 0
  }

  var llamaHeadDim: Int {
    if let explicitHeadDim, explicitHeadDim > 0 { return explicitHeadDim }
    return max(1, hiddenSize / numAttentionHeads)
  }

  fileprivate init(from decoder: Decoder, topContainer top: KeyedDecodingContainer<AnyCodingKey>) throws {
    let c = try decoder.container(keyedBy: AnyCodingKey.self)

    func decodeOptFloat(_ key: String, fallback: Float? = nil) throws -> Float? {
      let codingKey = AnyCodingKey(key)
      if c.contains(codingKey) {
        if let v = try c.decodeIfPresent(Float.self, forKey: codingKey) { return v }
        if let v = try c.decodeIfPresent(Int.self, forKey: codingKey) { return Float(v) }
      }
      if top.contains(codingKey) {
        if let v = try top.decodeIfPresent(Float.self, forKey: codingKey) { return v }
        if let v = try top.decodeIfPresent(Int.self, forKey: codingKey) { return Float(v) }
      }
      return fallback
    }

    func decodeOptInt(_ key: String) throws -> Int? {
      let codingKey = AnyCodingKey(key)
      if let v = try c.decodeIfPresent(Int.self, forKey: codingKey) { return v }
      if let v = try top.decodeIfPresent(Int.self, forKey: codingKey) { return v }
      return nil
    }

    func decodeOptBool(_ key: String) throws -> Bool? {
      let codingKey = AnyCodingKey(key)
      if let v = try c.decodeIfPresent(Bool.self, forKey: codingKey) { return v }
      if let v = try top.decodeIfPresent(Bool.self, forKey: codingKey) { return v }
      return nil
    }

    func decodeOptString(_ key: String) throws -> String? {
      let codingKey = AnyCodingKey(key)
      if let v = try c.decodeIfPresent(String.self, forKey: codingKey) { return v }
      if let v = try top.decodeIfPresent(String.self, forKey: codingKey) { return v }
      return nil
    }

    modelType = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("model_type")) ?? "deepseek_v2"
    vocabSize = try decodeOptInt("vocab_size") ?? 102_400
    hiddenSize = try decodeOptInt("hidden_size") ?? 1280
    intermediateSize = try decodeOptInt("intermediate_size") ?? 6848
    moeIntermediateSize = try decodeOptInt("moe_intermediate_size") ?? 896
    numHiddenLayers = try decodeOptInt("num_hidden_layers") ?? 30
    numAttentionHeads = try decodeOptInt("num_attention_heads") ?? 32
    numKeyValueHeads = try decodeOptInt("num_key_value_heads") ?? numAttentionHeads
    explicitHeadDim = try decodeOptInt("head_dim")
    nSharedExperts = try decodeOptInt("n_shared_experts")
    nRoutedExperts = try decodeOptInt("n_routed_experts")
    routedScalingFactor = try decodeOptFloat("routed_scaling_factor", fallback: 1.0) ?? 1.0
    kvLoraRank = try decodeOptInt("kv_lora_rank")
    qLoraRank = try decodeOptInt("q_lora_rank")
    qkRopeHeadDim = try decodeOptInt("qk_rope_head_dim") ?? 0
    vHeadDim = try decodeOptInt("v_head_dim") ?? 128
    qkNopeHeadDim = try decodeOptInt("qk_nope_head_dim") ?? 0
    topkMethod = try decodeOptString("topk_method") ?? "greedy"
    nGroup = try decodeOptInt("n_group") ?? 1
    topkGroup = try decodeOptInt("topk_group") ?? 1
    numExpertsPerTok = try decodeOptInt("num_experts_per_tok") ?? 6
    moeLayerFreq = try decodeOptInt("moe_layer_freq") ?? 1
    firstKDenseReplace = try decodeOptInt("first_k_dense_replace") ?? 0
    maxPositionEmbeddings = try decodeOptInt("max_position_embeddings") ?? 2048
    rmsNormEps = try decodeOptFloat("rms_norm_eps", fallback: 1e-6) ?? 1e-6
    ropeTheta = try decodeOptFloat("rope_theta", fallback: 10_000.0) ?? 10_000.0
    ropeTraditional = try decodeOptBool("rope_traditional") ?? false
    ropeScaling = try c.decodeIfPresent(RopeScaling.self, forKey: AnyCodingKey("rope_scaling"))
      ?? (try top.decodeIfPresent(RopeScaling.self, forKey: AnyCodingKey("rope_scaling")))
    attentionBias = try decodeOptBool("attention_bias") ?? false
    scoringFunc = try decodeOptString("scoring_func") ?? "softmax"
    useMla = try decodeOptBool("use_mla")
    tieWordEmbeddings = try decodeOptBool("tie_word_embeddings") ?? false

    guard vocabSize > 0, hiddenSize > 0, numHiddenLayers > 0, numAttentionHeads > 0, numKeyValueHeads > 0,
      rmsNormEps > 0, ropeTheta > 0, moeLayerFreq > 0, firstKDenseReplace >= 0
    else {
      throw CoreFailure(code: "invalid_input", message: "DeepSeek vision language configuration is invalid.")
    }
    if isMLA {
      guard qkRopeHeadDim >= 0, vHeadDim > 0, (kvLoraRank ?? 0) > 0 else {
        throw CoreFailure(code: "invalid_input", message: "DeepSeek MLA configuration has invalid latent dims.")
      }
    }
    if let routed = nRoutedExperts, numHiddenLayers > firstKDenseReplace {
      guard routed > 0, numExpertsPerTok > 0, numExpertsPerTok <= routed,
        nGroup > 0, routed.isMultiple(of: nGroup), topkGroup > 0, topkGroup <= nGroup,
        ["softmax", "sigmoid"].contains(scoringFunc), ["greedy", "noaux_tc"].contains(topkMethod)
      else {
        throw CoreFailure(code: "invalid_input", message: "DeepSeek MoE routing configuration is invalid.")
      }
    }
  }
}

struct NativeDeepSeekProjectorConfiguration: Codable, Sendable {
  let projectorType: String
  let inputDim: Int
  let nEmbed: Int
  let depth: Int
  let mlpRatio: Int
  let downsampleRatio: Int
  let tokenPooling: Bool

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: AnyCodingKey.self)
    projectorType = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("projector_type")) ?? "linear"
    inputDim = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("input_dim")) ?? 2048
    nEmbed = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("n_embed")) ?? 1280
    depth = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("depth")) ?? 2
    mlpRatio = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("mlp_ratio")) ?? 1
    downsampleRatio = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("downsample_ratio")) ?? 2
    tokenPooling = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("token_pooling")) ?? false
    guard inputDim > 0, nEmbed > 0, depth > 0, mlpRatio > 0, downsampleRatio > 0 else {
      throw CoreFailure(code: "invalid_input", message: "DeepSeek projector configuration is invalid.")
    }
  }
}

struct NativeDeepSeekSAMConfiguration: Codable, Sendable {
  let imageSize: Int
  let width: Int
  let layers: Int
  let heads: Int
  let patchSize: Int
  let windowSize: Int
  let promptEmbedDim: Int
  let globalAttnIndexes: Set<Int>
  let downsampleChannels: [Int]

  init(
    imageSize: Int = 1024,
    width: Int = 768,
    layers: Int = 12,
    heads: Int = 12,
    patchSize: Int = 16,
    windowSize: Int = 14,
    promptEmbedDim: Int = 256,
    globalAttnIndexes: [Int] = [2, 5, 8, 11],
    downsampleChannels: [Int] = [512, 1024]
  ) throws {
    guard imageSize > 0, width > 0, layers > 0, heads > 0, width.isMultiple(of: heads),
      patchSize > 0, promptEmbedDim > 0, downsampleChannels.count == 2,
      downsampleChannels[0] > 0, downsampleChannels[1] > 0
    else {
      throw CoreFailure(code: "invalid_input", message: "DeepSeek-OCR SAM encoder geometry is invalid.")
    }
    self.imageSize = imageSize
    self.width = width
    self.layers = layers
    self.heads = heads
    self.patchSize = patchSize
    self.windowSize = windowSize
    self.promptEmbedDim = promptEmbedDim
    self.globalAttnIndexes = Set(globalAttnIndexes)
    self.downsampleChannels = downsampleChannels
  }
}

struct NativeDeepSeekCLIPConfiguration: Codable, Sendable {
  let layers: Int
  let heads: Int
  let width: Int
  let intermediateSize: Int
  let imageSize: Int
  let patchSize: Int
  let numChannels: Int
  let layerNormEps: Float

  init(
    layers: Int = 24,
    heads: Int = 16,
    width: Int = 1024,
    intermediateSize: Int? = nil,
    imageSize: Int = 224,
    patchSize: Int = 14,
    numChannels: Int = 3,
    layerNormEps: Float = 1e-6
  ) throws {
    let resolvedIntermediate = intermediateSize ?? (width * 4)
    guard layers > 0, heads > 0, width > 0, width.isMultiple(of: heads),
      resolvedIntermediate > 0, imageSize > 0, patchSize > 0, numChannels > 0, layerNormEps > 0
    else {
      throw CoreFailure(code: "invalid_input", message: "DeepSeek-OCR CLIP vision geometry is invalid.")
    }
    self.layers = layers
    self.heads = heads
    self.width = width
    self.intermediateSize = resolvedIntermediate
    self.imageSize = imageSize
    self.patchSize = patchSize
    self.numChannels = numChannels
    self.layerNormEps = layerNormEps
  }
}

struct NativeDeepSeekOCRModelConfiguration: Codable, Sendable {
  struct RawVisionConfig: Codable, Sendable {
    struct WidthMap: Codable, Sendable {
      struct CLIPSpec: Codable, Sendable {
        let heads: Int?
        let imageSize: Int?
        let layers: Int?
        let patchSize: Int?
        let width: Int?
        let intermediateSize: Int?

        enum CodingKeys: String, CodingKey {
          case heads, layers, width
          case imageSize = "image_size"
          case patchSize = "patch_size"
          case intermediateSize = "intermediate_size"
        }
      }

      struct SAMSpec: Codable, Sendable {
        let downsampleChannels: [Int]?
        let globalAttnIndexes: [Int]?
        let heads: Int?
        let layers: Int?
        let width: Int?
        let patchSize: Int?
        let windowSize: Int?
        let promptEmbedDim: Int?
        let imageSize: Int?

        enum CodingKeys: String, CodingKey {
          case heads, layers, width
          case downsampleChannels = "downsample_channels"
          case globalAttnIndexes = "global_attn_indexes"
          case patchSize = "patch_size"
          case windowSize = "window_size"
          case promptEmbedDim = "prompt_embed_dim"
          case imageSize = "image_size"
        }
      }

      let clipL: CLIPSpec?
      let samVitB: SAMSpec?

      enum CodingKeys: String, CodingKey {
        case clipL = "clip-l-14-224"
        case samVitB = "sam_vit_b"
      }
    }

    let modelType: String
    let imageSize: Int
    let layers: Int?
    let widthScalar: Int?
    let widthMap: WidthMap?
    let intermediateSize: Int?
    let numAttentionHeads: Int?
    let patchSize: Int?
    let numChannels: Int
    let layerNormEps: Float

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: AnyCodingKey.self)
      modelType = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("model_type")) ?? "vision"
      imageSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("image_size")) ?? 1024
      layers = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("layers"))
      if let scalar = try? c.decodeIfPresent(Int.self, forKey: AnyCodingKey("width")) {
        widthScalar = scalar
        widthMap = nil
      } else {
        widthScalar = nil
        widthMap = try c.decodeIfPresent(WidthMap.self, forKey: AnyCodingKey("width"))
      }
      intermediateSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("intermediate_size"))
      numAttentionHeads = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_attention_heads"))
      patchSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("patch_size"))
      numChannels = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_channels")) ?? 3
      layerNormEps = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("layer_norm_eps")) ?? 1e-6
    }
  }

  let modelType: String
  let textConfiguration: NativeDeepSeekVisionTextConfiguration
  let projectorConfiguration: NativeDeepSeekProjectorConfiguration
  let samConfiguration: NativeDeepSeekSAMConfiguration
  let clipConfiguration: NativeDeepSeekCLIPConfiguration
  let tileTag: String
  let globalViewPos: String
  let imageTokenIndex: Int

  init(from decoder: Decoder) throws {
    let top = try decoder.container(keyedBy: AnyCodingKey.self)
    modelType = try top.decodeIfPresent(String.self, forKey: AnyCodingKey("model_type")) ?? "deepseekocr"

    let textDecoder: Decoder
    if top.contains(AnyCodingKey("language_config")) {
      textDecoder = try top.superDecoder(forKey: AnyCodingKey("language_config"))
    } else if top.contains(AnyCodingKey("text_config")) {
      textDecoder = try top.superDecoder(forKey: AnyCodingKey("text_config"))
    } else {
      textDecoder = decoder
    }
    textConfiguration = try NativeDeepSeekVisionTextConfiguration(from: textDecoder, topContainer: top)

    if top.contains(AnyCodingKey("projector_config")) {
      projectorConfiguration = try top.decode(
        NativeDeepSeekProjectorConfiguration.self, forKey: AnyCodingKey("projector_config"))
    } else {
      projectorConfiguration = try JSONDecoder().decode(
        NativeDeepSeekProjectorConfiguration.self, from: Data("{}".utf8))
    }

    let rawVision: RawVisionConfig
    if top.contains(AnyCodingKey("vision_config")) {
      rawVision = try top.decode(RawVisionConfig.self, forKey: AnyCodingKey("vision_config"))
    } else {
      rawVision = try JSONDecoder().decode(RawVisionConfig.self, from: Data("{}".utf8))
    }

    let samSpec = rawVision.widthMap?.samVitB
    let clipSpec = rawVision.widthMap?.clipL
    let samDownsample = samSpec?.downsampleChannels ?? [512, clipSpec?.width ?? 1024]
    let promptDim = samSpec?.promptEmbedDim ?? max(1, samDownsample[0] / 2)
    samConfiguration = try NativeDeepSeekSAMConfiguration(
      imageSize: samSpec?.imageSize ?? rawVision.imageSize,
      width: samSpec?.width ?? 768,
      layers: samSpec?.layers ?? 12,
      heads: samSpec?.heads ?? 12,
      patchSize: samSpec?.patchSize ?? 16,
      windowSize: samSpec?.windowSize ?? 14,
      promptEmbedDim: promptDim,
      globalAttnIndexes: samSpec?.globalAttnIndexes ?? [2, 5, 8, 11],
      downsampleChannels: samDownsample
    )
    clipConfiguration = try NativeDeepSeekCLIPConfiguration(
      layers: clipSpec?.layers ?? rawVision.layers ?? 24,
      heads: clipSpec?.heads ?? rawVision.numAttentionHeads ?? 16,
      width: clipSpec?.width ?? rawVision.widthScalar ?? 1024,
      intermediateSize: clipSpec?.intermediateSize ?? rawVision.intermediateSize,
      imageSize: clipSpec?.imageSize ?? 224,
      patchSize: clipSpec?.patchSize ?? rawVision.patchSize ?? 14,
      numChannels: rawVision.numChannels,
      layerNormEps: rawVision.layerNormEps
    )
    tileTag = try top.decodeIfPresent(String.self, forKey: AnyCodingKey("tile_tag")) ?? "2D"
    globalViewPos = try top.decodeIfPresent(String.self, forKey: AnyCodingKey("global_view_pos")) ?? "head"
    // `mlx-community/DeepSeek-OCR-4bit` omits `image_token_index` from `config.json` and uses `<image>` = 128815.
    imageTokenIndex = try top.decodeIfPresent(Int.self, forKey: AnyCodingKey("image_token_index"))
      ?? (try top.decodeIfPresent(Int.self, forKey: AnyCodingKey("image_token_id")))
      ?? 128_815

    guard tileTag == "2D" else {
      throw CoreFailure(code: "invalid_input", message: "DeepSeek-OCR only supports tile_tag == \"2D\", got \(tileTag).")
    }
  }
}

struct NativeDeepSeekSigLIPConfiguration: Codable, Sendable {
  let modelType: String
  let layers: Int
  let width: Int
  let intermediateSize: Int
  let numAttentionHeads: Int
  let imageSize: Int
  let patchSize: Int
  let numChannels: Int
  let layerNormEps: Float
  let mlpRatio: Float

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: AnyCodingKey.self)
    modelType = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("model_type")) ?? "vision"
    layers = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("layers")) ?? 27
    width = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("width")) ?? 1152
    intermediateSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("intermediate_size")) ?? 4304
    numAttentionHeads = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_attention_heads")) ?? 16
    imageSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("image_size")) ?? 384
    patchSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("patch_size")) ?? 16
    numChannels = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_channels")) ?? 3
    layerNormEps = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("layer_norm_eps")) ?? 1e-6
    mlpRatio = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("mlp_ratio")) ?? 3.7362
    guard layers > 0, width > 0, intermediateSize > 0, numAttentionHeads > 0,
      width.isMultiple(of: numAttentionHeads), imageSize > 0, patchSize > 0, imageSize.isMultiple(of: patchSize),
      numChannels > 0, layerNormEps > 0
    else {
      throw CoreFailure(code: "invalid_input", message: "DeepSeek-VL2 vision configuration is invalid.")
    }
  }
}

struct NativeDeepSeekVLV2ModelConfiguration: Codable, Sendable {
  let modelType: String
  let textConfiguration: NativeDeepSeekVisionTextConfiguration
  let visionConfiguration: NativeDeepSeekSigLIPConfiguration
  let projectorConfiguration: NativeDeepSeekProjectorConfiguration
  let tileTag: String
  let globalViewPos: String
  let candidateResolutions: [[Int]]
  let imageTokenIndex: Int

  init(from decoder: Decoder) throws {
    let top = try decoder.container(keyedBy: AnyCodingKey.self)
    modelType = try top.decodeIfPresent(String.self, forKey: AnyCodingKey("model_type")) ?? "deepseek_vl_v2"

    let textDecoder: Decoder
    if top.contains(AnyCodingKey("language_config")) {
      textDecoder = try top.superDecoder(forKey: AnyCodingKey("language_config"))
    } else if top.contains(AnyCodingKey("text_config")) {
      textDecoder = try top.superDecoder(forKey: AnyCodingKey("text_config"))
    } else {
      textDecoder = decoder
    }
    textConfiguration = try NativeDeepSeekVisionTextConfiguration(from: textDecoder, topContainer: top)
    visionConfiguration = try top.decode(
      NativeDeepSeekSigLIPConfiguration.self, forKey: AnyCodingKey("vision_config"))
    projectorConfiguration = try top.decode(
      NativeDeepSeekProjectorConfiguration.self, forKey: AnyCodingKey("projector_config"))
    tileTag = try top.decodeIfPresent(String.self, forKey: AnyCodingKey("tile_tag")) ?? "2D"
    globalViewPos = try top.decodeIfPresent(String.self, forKey: AnyCodingKey("global_view_pos")) ?? "head"
    candidateResolutions = try top.decodeIfPresent([[Int]].self, forKey: AnyCodingKey("candidate_resolutions"))
      ?? [[visionConfiguration.imageSize, visionConfiguration.imageSize]]
    imageTokenIndex = try top.decodeIfPresent(Int.self, forKey: AnyCodingKey("image_token_index"))
      ?? (try top.decodeIfPresent(Int.self, forKey: AnyCodingKey("image_token_id")))
      ?? 100_015

    guard ["1D", "2D"].contains(tileTag) else {
      throw CoreFailure(code: "invalid_input", message: "DeepSeek-VL2 tile_tag must be 1D or 2D, got \(tileTag).")
    }
    if tileTag == "1D" && candidateResolutions.isEmpty {
      throw CoreFailure(code: "invalid_input", message: "DeepSeek-VL2 1D tiling requires candidate_resolutions.")
    }
  }
}

// MARK: - Shared Image Interpolation Helpers

private enum NativeDeepSeekVisionMath {
  /// Separable 2D bicubic resize over `(B, H, W, C)` tensors matching `mlx_vlm/models/kernels.py`
  /// (`a = -0.5` with support expansion on downsampling when `antialias == true`, `a = -0.75` otherwise).
  static func resizeBicubic(_ x: MLXArray, toHeight outH: Int, width outW: Int, antialias: Bool) -> MLXArray {
    func weights(input inSize: Int, output outSize: Int) -> MLXArray {
      let scale = Double(outSize) / Double(inSize)
      let fs = (antialias && scale < 1.0) ? (1.0 / scale) : 1.0
      let support = 2.0 * fs
      let a = antialias ? -0.5 : -0.75

      func cubic(_ t: Double) -> Double {
        let ax = abs(t)
        if ax <= 1.0 { return ((a + 2.0) * ax - (a + 3.0)) * ax * ax + 1.0 }
        if ax < 2.0 { return (((ax - 5.0) * ax + 8.0) * ax - 4.0) * a }
        return 0.0
      }

      var matrix = [Float](repeating: 0, count: outSize * inSize)
      for i in 0..<outSize {
        let yOut = (Double(i) + 0.5) / Double(outSize) * Double(inSize) - 0.5
        if antialias {
          let low = max(Int(floor(yOut - support)) + 1, 0)
          let high = min(Int(floor(yOut + support)) + 1, inSize)
          var sum = 0.0
          var row = [Double]()
          row.reserveCapacity(max(0, high - low))
          for j in low..<high {
            let w = cubic((yOut - Double(j)) / fs)
            row.append(w)
            sum += w
          }
          let norm = sum + 1e-8
          for (idx, w) in row.enumerated() {
            matrix[i * inSize + low + idx] = Float(w / norm)
          }
        } else {
          let base = Int(floor(yOut))
          let t = yOut - Double(base)
          let wRow = [cubic(t + 1.0), cubic(t), cubic(1.0 - t), cubic(2.0 - t)]
          for (tap, w) in wRow.enumerated() {
            let clamped = min(max(base - 1 + tap, 0), inSize - 1)
            matrix[i * inSize + clamped] += Float(w)
          }
        }
      }
      return MLXArray(matrix, [outSize, inSize])
    }

    let origDType = x.dtype
    let (inH, inW) = (x.dim(1), x.dim(2))
    var y = x.asType(.float32)
    if inH != outH {
      y = einsum("oh,bhwc->bowc", weights(input: inH, output: outH), y)
    }
    if inW != outW {
      y = einsum("ow,bhwc->bhoc", weights(input: inW, output: outW), y)
    }
    return y.asType(origDType)
  }

  static func isMLXConv2D(_ weight: MLXArray, expectedOut: Int, expectedIn: Int, kernel: Int) -> Bool {
    guard weight.ndim == 4 else { return true }
    if weight.dim(0) == expectedOut && weight.dim(1) == kernel && weight.dim(2) == kernel && weight.dim(3) == expectedIn {
      return true
    }
    if weight.dim(0) == expectedOut && weight.dim(1) == expectedIn && weight.dim(2) == kernel && weight.dim(3) == kernel {
      return false
    }
    return weight.dim(1) == kernel && weight.dim(2) == kernel
  }

  static func spliceImageFeatures(
    ids: [Int],
    embeddings: MLXArray,
    imageFeatures: MLXArray,
    imageTokenId: Int
  ) throws -> MLXArray {
    let positions = ids.indices.filter { ids[$0] == imageTokenId }
    let rows = imageFeatures.dim(0)
    guard positions.count == rows else {
      throw CoreFailure(
        code: "invalid_input",
        message: "Image placeholder token count (\(positions.count)) does not match encoded vision feature rows (\(rows)).")
    }
    guard !positions.isEmpty else { return embeddings }
    let result = embeddings.ndim == 2 ? embeddings[.newAxis, 0..., 0...] : embeddings
    result[0..., MLXArray(positions.map(Int32.init)), 0...] = imageFeatures.asType(result.dtype)[.newAxis]
    return result
  }
}

// MARK: - DeepSeek-OCR Vision Towers (SAM ViT-B + CLIP-L)

fileprivate final class DeepSeekSAMAttention: Module {
  let heads: Int
  let scale: Float
  @ModuleInfo(key: "qkv") var qkv: Linear
  @ModuleInfo(key: "proj") var proj: Linear
  @ParameterInfo(key: "rel_pos_h") var relPosH: MLXArray
  @ParameterInfo(key: "rel_pos_w") var relPosW: MLXArray

  init(dim: Int, heads: Int, inputSize: Int) {
    self.heads = heads
    let headDim = dim / heads
    scale = pow(Float(headDim), -0.5)
    _qkv.wrappedValue = Linear(dim, dim * 3, bias: true)
    _proj.wrappedValue = Linear(dim, dim, bias: true)
    _relPosH.wrappedValue = zeros([2 * inputSize - 1, headDim])
    _relPosW.wrappedValue = zeros([2 * inputSize - 1, headDim])
  }

  private func getRelPos(qSize: Int, kSize: Int, relPos: MLXArray) -> MLXArray {
    let maxRelDist = 2 * max(qSize, kSize) - 1
    var table = relPos
    if relPos.dim(0) != maxRelDist {
      let dtype = relPos.dtype
      let source = relPos.asType(.float32).transposed(1, 0)
      let ratio = Float(source.dim(1)) / Float(maxRelDist)
      let coords = MLX.maximum(
        (MLXArray(0..<maxRelDist).asType(.float32) + 0.5) * ratio - 0.5,
        MLXArray(Float(0)))
      let low = floor(coords).asType(.int32)
      let high = MLX.minimum(low + 1, source.dim(1) - 1)
      let frac = coords - low.asType(.float32)
      table = (source.take(low, axis: 1) * (1 - frac) + source.take(high, axis: 1) * frac)
        .transposed(1, 0)
        .asType(dtype)
    }
    let qScale = max(Float(kSize) / Float(qSize), 1)
    let kScale = max(Float(qSize) / Float(kSize), 1)
    let q = MLXArray(0..<qSize).asType(.float32).reshaped(qSize, 1) * qScale
    let k = MLXArray(0..<kSize).asType(.float32).reshaped(1, kSize) * kScale
    let relCoords = (q - k) + Float(kSize - 1) * kScale
    return table[relCoords.asType(.int32)]
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let (batch, h, w) = (x.dim(0), x.dim(1), x.dim(2))
    let qkvOut = qkv(x).reshaped(batch, h * w, 3, heads, -1).transposed(2, 0, 3, 1, 4)
    let q = qkvOut[0]
    let k = qkvOut[1]
    let v = qkvOut[2]
    let headDim = q.dim(-1)

    let rh = getRelPos(qSize: h, kSize: h, relPos: relPosH)
    let rw = getRelPos(qSize: w, kSize: w, relPos: relPosW)
    let rq = q.reshaped(batch * heads, h, w, headDim)
    let relH = matmul(rq, rh.transposed(0, 2, 1))
    let relW = matmul(rq.transposed(0, 2, 1, 3), rw.transposed(0, 2, 1)).transposed(0, 2, 1, 3)
    let attnBias = (relH.reshaped(batch * heads, h * w, h, 1) + relW.reshaped(batch * heads, h * w, 1, w))
      .reshaped(batch, heads, h * w, h * w)
      .asType(q.dtype)

    let out = MLXFast.scaledDotProductAttention(
      queries: q, keys: k, values: v, scale: scale, mask: .array(attnBias))
    return proj(out.reshaped(batch, heads, h, w, headDim).transposed(0, 2, 3, 1, 4).reshaped(batch, h, w, -1))
  }
}

fileprivate final class DeepSeekSAMMLPBlock: Module {
  @ModuleInfo var lin1: Linear
  @ModuleInfo var lin2: Linear

  init(embeddingDim: Int, mlpDim: Int) {
    _lin1.wrappedValue = Linear(embeddingDim, mlpDim)
    _lin2.wrappedValue = Linear(mlpDim, embeddingDim)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    lin2(gelu(lin1(x)))
  }
}

fileprivate final class DeepSeekSAMBlock: Module {
  let windowSize: Int
  var norm1: LayerNorm
  var attn: DeepSeekSAMAttention
  var norm2: LayerNorm
  var mlp: DeepSeekSAMMLPBlock

  init(dim: Int, heads: Int, windowSize: Int, gridSize: Int) {
    self.windowSize = windowSize
    norm1 = LayerNorm(dimensions: dim, eps: 1e-6)
    attn = DeepSeekSAMAttention(dim: dim, heads: heads, inputSize: windowSize == 0 ? gridSize : windowSize)
    norm2 = LayerNorm(dimensions: dim, eps: 1e-6)
    mlp = DeepSeekSAMMLPBlock(embeddingDim: dim, mlpDim: dim * 4)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let shortcut = x
    var h = norm1(x)
    let (height, width) = (h.dim(1), h.dim(2))
    var padH = height
    var padW = width
    if windowSize > 0 {
      let ph = (windowSize - height % windowSize) % windowSize
      let pw = (windowSize - width % windowSize) % windowSize
      if ph > 0 || pw > 0 {
        h = MLX.padded(h, widths: [[0, 0], [0, ph], [0, pw], [0, 0]])
      }
      padH = height + ph
      padW = width + pw
      let channels = h.dim(3)
      h = h.reshaped(h.dim(0), padH / windowSize, windowSize, padW / windowSize, windowSize, channels)
        .transposed(0, 1, 3, 2, 4, 5)
        .reshaped(-1, windowSize, windowSize, channels)
    }
    h = attn(h)
    if windowSize > 0 {
      let channels = h.dim(3)
      let batch = h.dim(0) / (padH * padW / windowSize / windowSize)
      h = h.reshaped(batch, padH / windowSize, padW / windowSize, windowSize, windowSize, channels)
        .transposed(0, 1, 3, 2, 4, 5)
        .reshaped(batch, padH, padW, channels)
      if padH > height || padW > width {
        h = h[0..., ..<height, ..<width, 0...]
      }
    }
    let residual = shortcut + h
    return residual + mlp(norm2(residual))
  }
}

fileprivate final class DeepSeekSAMPatchEmbed: Module {
  var proj: Conv2d

  init(inChannels: Int = 3, embedDim: Int, patchSize: Int) {
    proj = Conv2d(
      inputChannels: inChannels, outputChannels: embedDim,
      kernelSize: IntOrPair(patchSize), stride: IntOrPair(patchSize))
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray { proj(x) }
}

final class NativeDeepSeekSAMEncoder: Module {
  @ModuleInfo(key: "patch_embed") fileprivate var patchEmbed: DeepSeekSAMPatchEmbed
  @ParameterInfo(key: "pos_embed") var posEmbed: MLXArray
  fileprivate var blocks: [DeepSeekSAMBlock]
  var neck: [UnaryLayer]
  @ModuleInfo(key: "net_2") var net2: Conv2d
  @ModuleInfo(key: "net_3") var net3: Conv2d
  let config: NativeDeepSeekSAMConfiguration

  init(_ config: NativeDeepSeekSAMConfiguration) {
    self.config = config
    let grid = config.imageSize / config.patchSize
    _patchEmbed.wrappedValue = DeepSeekSAMPatchEmbed(embedDim: config.width, patchSize: config.patchSize)
    _posEmbed.wrappedValue = zeros([1, grid, grid, config.width])
    blocks = (0..<config.layers).map { idx in
      DeepSeekSAMBlock(
        dim: config.width,
        heads: config.heads,
        windowSize: config.globalAttnIndexes.contains(idx) ? 0 : config.windowSize,
        gridSize: grid)
    }
    neck = [
      Conv2d(inputChannels: config.width, outputChannels: config.promptEmbedDim, kernelSize: 1, bias: false),
      LayerNorm(dimensions: config.promptEmbedDim, eps: 1e-6),
      Conv2d(inputChannels: config.promptEmbedDim, outputChannels: config.promptEmbedDim, kernelSize: 3, padding: 1, bias: false),
      LayerNorm(dimensions: config.promptEmbedDim, eps: 1e-6),
    ]
    _net2.wrappedValue = Conv2d(
      inputChannels: config.promptEmbedDim, outputChannels: config.downsampleChannels[0],
      kernelSize: 3, stride: 2, padding: 1, bias: false)
    _net3.wrappedValue = Conv2d(
      inputChannels: config.downsampleChannels[0], outputChannels: config.downsampleChannels[1],
      kernelSize: 3, stride: 2, padding: 1, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    var h = patchEmbed(x)
    if h.dim(1) != posEmbed.dim(1) || h.dim(2) != posEmbed.dim(2) {
      h = h + NativeDeepSeekVisionMath.resizeBicubic(
        posEmbed, toHeight: h.dim(1), width: h.dim(2), antialias: true).asType(h.dtype)
    } else {
      h = h + posEmbed.asType(h.dtype)
    }
    for block in blocks { h = block(h) }
    for layer in neck { h = layer(h) }
    h = net2(h)
    return net3(h)
  }
}

private final class DeepSeekCLIPAttention: Module {
  let numHeads: Int
  let scale: Float
  @ModuleInfo(key: "qkv_proj") var qkvProj: Linear
  @ModuleInfo(key: "out_proj") var outProj: Linear

  init(dims: Int, numHeads: Int) {
    self.numHeads = numHeads
    scale = pow(Float(dims / numHeads), -0.5)
    _qkvProj.wrappedValue = Linear(dims, dims * 3, bias: true)
    _outProj.wrappedValue = Linear(dims, dims, bias: true)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let (batch, length) = (x.dim(0), x.dim(1))
    let qkv = qkvProj(x)
    let parts = split(qkv, parts: 3, axis: -1)
    let q = parts[0].reshaped(batch, length, numHeads, -1).transposed(0, 2, 1, 3)
    let k = parts[1].reshaped(batch, length, numHeads, -1).transposed(0, 2, 1, 3)
    let v = parts[2].reshaped(batch, length, numHeads, -1).transposed(0, 2, 1, 3)
    let out = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: .none)
    return outProj(out.transposed(0, 2, 1, 3).reshaped(batch, length, -1))
  }
}

private final class DeepSeekCLIPMLP: Module {
  @ModuleInfo var fc1: Linear
  @ModuleInfo var fc2: Linear

  init(width: Int, intermediateSize: Int) {
    _fc1.wrappedValue = Linear(width, intermediateSize, bias: true)
    _fc2.wrappedValue = Linear(intermediateSize, width, bias: true)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let h = fc1(x)
    // `deepseekocr/vision.py` uses CLIP quick_gelu: x * sigmoid(1.702 * x).
    let activated = h * sigmoid(1.702 * h)
    return fc2(activated)
  }
}

private final class DeepSeekCLIPEncoderLayer: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: DeepSeekCLIPAttention
  @ModuleInfo(key: "layer_norm1") var layerNorm1: LayerNorm
  var mlp: DeepSeekCLIPMLP
  @ModuleInfo(key: "layer_norm2") var layerNorm2: LayerNorm

  init(_ config: NativeDeepSeekCLIPConfiguration) {
    _selfAttn.wrappedValue = DeepSeekCLIPAttention(dims: config.width, numHeads: config.heads)
    _layerNorm1.wrappedValue = LayerNorm(dimensions: config.width, eps: config.layerNormEps)
    mlp = DeepSeekCLIPMLP(width: config.width, intermediateSize: config.intermediateSize)
    _layerNorm2.wrappedValue = LayerNorm(dimensions: config.width, eps: config.layerNormEps)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let h = x + selfAttn(layerNorm1(x))
    return h + mlp(layerNorm2(h))
  }
}

private final class DeepSeekCLIPVisionEmbeddings: Module {
  let embedDim: Int
  let numPositions: Int
  @ParameterInfo(key: "class_embedding") var classEmbedding: MLXArray
  @ModuleInfo(key: "patch_embedding") var patchEmbedding: Conv2d
  @ModuleInfo(key: "position_embedding") var positionEmbedding: Embedding

  init(_ config: NativeDeepSeekCLIPConfiguration) {
    embedDim = config.width
    let side = max(1, config.imageSize / config.patchSize)
    numPositions = side * side + 1
    _classEmbedding.wrappedValue = zeros([embedDim])
    _patchEmbedding.wrappedValue = Conv2d(
      inputChannels: config.numChannels,
      outputChannels: embedDim,
      kernelSize: IntOrPair(config.patchSize),
      stride: IntOrPair(config.patchSize),
      bias: false
    )
    _positionEmbedding.wrappedValue = Embedding(embeddingCount: numPositions, dimensions: embedDim)
  }

  private func resizedPositionalEmbedding(targetPatches: Int) -> MLXArray {
    let full = positionEmbedding.weight.reshaped(1, numPositions, embedDim)
    let clsTok = full[0..., ..<1, 0...]
    let srcPatches = numPositions - 1
    if srcPatches == targetPatches { return full }
    let srcSide = Int(Double(srcPatches).squareRoot())
    let tgtSide = Int(Double(targetPatches).squareRoot())
    let grid = full[0..., 1..., 0...].reshaped(1, srcSide, srcSide, embedDim)
    let resized = NativeDeepSeekVisionMath.resizeBicubic(
      grid, toHeight: tgtSide, width: tgtSide, antialias: true
    ).asType(full.dtype).reshaped(1, tgtSide * tgtSide, embedDim)
    return concatenated([clsTok, resized], axis: 1)
  }

  func callAsFunction(_ x: MLXArray, patchEmbeds: MLXArray? = nil) -> MLXArray {
    let targetDType = positionEmbedding.weight.dtype
    let batch = x.dim(0)
    let patchGrid = patchEmbeds ?? patchEmbedding(x)
    let flatPatches = patchGrid.reshaped(batch, -1, embedDim).asType(targetDType)
    let clsTokens = broadcast(classEmbedding.asType(targetDType), to: [batch, 1, embedDim])
    let combined = concatenated([clsTokens, flatPatches], axis: 1)
    let pos = resizedPositionalEmbedding(targetPatches: flatPatches.dim(1)).asType(targetDType)
    return combined + pos
  }
}

private final class DeepSeekCLIPTransformer: Module {
  var layers: [DeepSeekCLIPEncoderLayer]

  init(_ config: NativeDeepSeekCLIPConfiguration) {
    layers = (0..<config.layers).map { _ in DeepSeekCLIPEncoderLayer(config) }
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    var h = x
    for layer in layers { h = layer(h) }
    return h
  }
}

final class NativeDeepSeekCLIPVisionModel: Module {
  fileprivate var embeddings: DeepSeekCLIPVisionEmbeddings
  @ModuleInfo(key: "pre_layrnorm") var preLayrnorm: LayerNorm
  fileprivate var transformer: DeepSeekCLIPTransformer

  init(_ config: NativeDeepSeekCLIPConfiguration) {
    embeddings = DeepSeekCLIPVisionEmbeddings(config)
    _preLayrnorm.wrappedValue = LayerNorm(dimensions: config.width)
    transformer = DeepSeekCLIPTransformer(config)
  }

  func callAsFunction(_ x: MLXArray, patchEmbeds: MLXArray? = nil) -> MLXArray {
    var h = embeddings(x, patchEmbeds: patchEmbeds)
    h = preLayrnorm(h)
    return transformer(h)
  }
}

// MARK: - DeepSeek-VL2 SigLIP Vision Tower

fileprivate final class DeepSeekSigLIPAttention: Module {
  let numHeads: Int
  let scale: Float
  @ModuleInfo var qkv: Linear
  @ModuleInfo var proj: Linear

  init(dims: Int, numHeads: Int) {
    self.numHeads = numHeads
    scale = pow(Float(dims / numHeads), -0.5)
    _qkv.wrappedValue = Linear(dims, dims * 3, bias: true)
    _proj.wrappedValue = Linear(dims, dims, bias: true)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let (batch, length) = (x.dim(0), x.dim(1))
    let parts = split(qkv(x), parts: 3, axis: -1)
    let q = parts[0].reshaped(batch, length, numHeads, -1).transposed(0, 2, 1, 3)
    let k = parts[1].reshaped(batch, length, numHeads, -1).transposed(0, 2, 1, 3)
    let v = parts[2].reshaped(batch, length, numHeads, -1).transposed(0, 2, 1, 3)
    let out = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: .none)
    return proj(out.transposed(0, 2, 1, 3).reshaped(batch, length, -1))
  }
}

fileprivate final class DeepSeekSigLIPMLP: Module {
  @ModuleInfo var fc1: Linear
  @ModuleInfo var fc2: Linear

  init(width: Int, intermediateSize: Int) {
    _fc1.wrappedValue = Linear(width, intermediateSize, bias: true)
    _fc2.wrappedValue = Linear(intermediateSize, width, bias: true)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    fc2(geluApproximate(fc1(x)))
  }
}

fileprivate final class DeepSeekSigLIPEncoderLayer: Module {
  var attn: DeepSeekSigLIPAttention
  var norm1: LayerNorm
  var mlp: DeepSeekSigLIPMLP
  var norm2: LayerNorm

  init(_ config: NativeDeepSeekSigLIPConfiguration) {
    attn = DeepSeekSigLIPAttention(dims: config.width, numHeads: config.numAttentionHeads)
    norm1 = LayerNorm(dimensions: config.width, eps: config.layerNormEps)
    mlp = DeepSeekSigLIPMLP(width: config.width, intermediateSize: config.intermediateSize)
    norm2 = LayerNorm(dimensions: config.width, eps: config.layerNormEps)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let h = x + attn(norm1(x))
    return h + mlp(norm2(h))
  }
}

fileprivate final class DeepSeekSigLIPVisionEmbeddings: Module {
  var proj: Conv2d
  let numPatches: Int

  init(_ config: NativeDeepSeekSigLIPConfiguration) {
    proj = Conv2d(
      inputChannels: config.numChannels,
      outputChannels: config.width,
      kernelSize: IntOrPair(config.patchSize),
      stride: IntOrPair(config.patchSize)
    )
    let side = config.imageSize / config.patchSize
    numPatches = side * side
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let patched = proj(x)
    return patched.reshaped(patched.dim(0), -1, patched.dim(-1))
  }
}

final class NativeDeepSeekSigLIPVisionTower: Module {
  @ModuleInfo(key: "patch_embed") fileprivate var patchEmbed: DeepSeekSigLIPVisionEmbeddings
  fileprivate var blocks: [DeepSeekSigLIPEncoderLayer]
  var norm: LayerNorm
  @ParameterInfo(key: "pos_embed") var posEmbed: MLXArray

  init(_ config: NativeDeepSeekSigLIPConfiguration) {
    let embed = DeepSeekSigLIPVisionEmbeddings(config)
    _patchEmbed.wrappedValue = embed
    blocks = (0..<config.layers).map { _ in DeepSeekSigLIPEncoderLayer(config) }
    norm = LayerNorm(dimensions: config.width)
    _posEmbed.wrappedValue = zeros([1, embed.numPatches, config.width])
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    var h = patchEmbed(x)
    if h.dim(1) == posEmbed.dim(1) {
      h = h + posEmbed.asType(h.dtype)
    } else {
      let srcSide = Int(Double(posEmbed.dim(1)).squareRoot())
      let tgtSide = Int(Double(h.dim(1)).squareRoot())
      let grid = posEmbed.reshaped(1, srcSide, srcSide, posEmbed.dim(-1))
      let resized = NativeDeepSeekVisionMath.resizeBicubic(
        grid, toHeight: tgtSide, width: tgtSide, antialias: true
      ).reshaped(1, tgtSide * tgtSide, posEmbed.dim(-1)).asType(h.dtype)
      h = h + resized
    }
    for block in blocks { h = block(h) }
    return norm(h)
  }
}

final class NativeDeepSeekSigLIPVisionModel: Module {
  @ModuleInfo(key: "vision_tower") var visionTower: NativeDeepSeekSigLIPVisionTower

  init(_ config: NativeDeepSeekSigLIPConfiguration) {
    _visionTower.wrappedValue = NativeDeepSeekSigLIPVisionTower(config)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray { visionTower(x) }
}

// MARK: - Multimodal Projectors

protocol NativeDeepSeekProjectorBase: Module {
  func callAsFunction(_ x: MLXArray) -> MLXArray
}

final class NativeDeepSeekIdentityProjector: Module, NativeDeepSeekProjectorBase {
  func callAsFunction(_ x: MLXArray) -> MLXArray { x }
}

final class NativeDeepSeekLinearProjector: Module, NativeDeepSeekProjectorBase {
  @ModuleInfo(key: "layers") var layers: Linear

  init(_ config: NativeDeepSeekProjectorConfiguration) {
    _layers.wrappedValue = Linear(config.inputDim, config.nEmbed)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray { layers(x) }
}

final class NativeDeepSeekStackProjector: Module, NativeDeepSeekProjectorBase {
  @ModuleInfo(key: "layers") var layers: [UnaryLayer]
  @ModuleInfo(key: "token_pooling_layer") var tokenPoolingLayer: Linear?
  let config: NativeDeepSeekProjectorConfiguration

  init(_ config: NativeDeepSeekProjectorConfiguration) {
    self.config = config
    var stack: [UnaryLayer] = []
    if config.projectorType == "mlp_gelu" {
      stack.append(Linear(config.inputDim, config.nEmbed))
      for _ in 1..<config.depth {
        stack.append(GELU())
        stack.append(Linear(config.nEmbed, config.nEmbed))
      }
    } else if config.projectorType == "downsample_mlp_gelu" {
      let ds = config.downsampleRatio
      let hidden = config.nEmbed * config.mlpRatio
      stack.append(Linear(config.inputDim * ds * ds, hidden))
      for _ in 1..<max(1, config.depth - 1) {
        stack.append(GELU())
        stack.append(Linear(hidden, hidden))
      }
      stack.append(GELU())
      stack.append(Linear(hidden, config.nEmbed))
    } else {
      stack.append(Linear(config.inputDim, config.nEmbed))
    }
    _layers.wrappedValue = stack
    if config.tokenPooling {
      _tokenPoolingLayer.wrappedValue = Linear(config.inputDim * 4, config.inputDim)
    }
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    var h = x
    if let tokenPoolingLayer {
      h = Self.downsample2DUnfold(h, factor: 2)
      h = tokenPoolingLayer(h)
    } else if config.projectorType == "downsample_mlp_gelu" {
      h = Self.downsample2DUnfold(h, factor: config.downsampleRatio)
    }
    for layer in layers { h = layer(h) }
    return h
  }

  private static func downsample2DUnfold(_ x: MLXArray, factor ds: Int) -> MLXArray {
    let (batch, hw, channels) = (x.dim(0), x.dim(1), x.dim(2))
    let side = Int(Double(hw).squareRoot())
    let pad = (ds - side % ds) % ds
    var grid = x.reshaped(batch, side, side, channels)
    if pad > 0 {
      grid = MLX.padded(grid, widths: [[0, 0], [0, pad], [0, pad], [0, 0]], value: MLXArray(0))
    }
    // Transpose (B, H_p, W_p, C) -> (B, C, H_p, W_p) so patch flattening matches PyTorch/MLX ordering:
    // within each `ds x ds` block, channel outer then row-major spatial inside the block.
    let nchw = grid.transposed(0, 3, 1, 2)
    let hPad = nchw.dim(2)
    let wPad = nchw.dim(3)
    var patches = [MLXArray]()
    for row in stride(from: 0, through: hPad - ds, by: ds) {
      for col in stride(from: 0, through: wPad - ds, by: ds) {
        patches.append(nchw[0..., 0..., row..<(row + ds), col..<(col + ds)].reshaped(batch, -1))
      }
    }
    return stacked(patches, axis: 1)
  }
}

private func makeDeepSeekProjector(_ config: NativeDeepSeekProjectorConfiguration) -> any NativeDeepSeekProjectorBase {
  switch config.projectorType {
  case "identity" where !config.tokenPooling:
    return NativeDeepSeekIdentityProjector()
  case "linear" where !config.tokenPooling:
    return NativeDeepSeekLinearProjector(config)
  default:
    return NativeDeepSeekStackProjector(config)
  }
}

// MARK: - Shared DeepSeek-V2 Text Backbone (MLA + GQA/LlamaAttention + MoE)

private final class DeepSeekYarnRotaryEmbedding {
  private let mscale: Float
  private let freqs: MLXArray

  init(
    dim: Int,
    maxPositionEmbeddings: Int,
    base: Float,
    scalingFactor: Float,
    originalMaxPositionEmbeddings: Int,
    betaFast: Float,
    betaSlow: Float,
    mscale: Float,
    mscaleAllDim: Float
  ) {
    func getMscale(_ scale: Float, _ m: Float) -> Float {
      scale <= 1 ? 1.0 : (0.1 * m * log(scale) + 1.0)
    }
    func findCorrectionDim(_ numRot: Float) -> Float {
      (Float(dim) * log(Float(originalMaxPositionEmbeddings) / (numRot * 2 * .pi))) / (2 * log(base))
    }

    self.mscale = getMscale(scalingFactor, mscale) / getMscale(scalingFactor, mscaleAllDim)
    let idx = MLXArray(stride(from: 0, to: dim, by: 2)).asType(.float32) / Float(dim)
    let freqExtra = pow(base, idx)
    let freqInter = scalingFactor * pow(base, idx)
    let low = max(Int(floor(findCorrectionDim(betaFast))), 0)
    let high = min(Int(ceil(findCorrectionDim(betaSlow))), dim - 1)
    let maxV = high == low ? Float(high) + 0.001 : Float(high)
    let ramp = clip((MLXArray(0..<(dim / 2)).asType(.float32) - Float(low)) / (maxV - Float(low)), min: 0, max: 1)
    let mask = 1.0 - ramp
    self.freqs = (freqInter * freqExtra) / (freqInter * mask + freqExtra * (1.0 - mask))
  }

  func callAsFunction(_ x: MLXArray, offset: Int = 0) -> MLXArray {
    let scaled = mscale != 1.0 ? (x * mscale) : x
    return MLXFast.RoPE(
      scaled,
      dimensions: x.dim(-1),
      traditional: true,
      base: nil,
      scale: 1.0,
      offset: offset,
      freqs: freqs
    )
  }
}

private enum DeepSeekRoPE {
  case standard(RoPE)
  case yarn(DeepSeekYarnRotaryEmbedding)

  func callAsFunction(_ x: MLXArray, offset: Int) -> MLXArray {
    switch self {
    case .standard(let rope): return rope(x, offset: offset)
    case .yarn(let yarn): return yarn(x, offset: offset)
    }
  }
}

protocol NativeDeepSeekAttentionLayer: Module {
  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray
}

final class NativeDeepSeekV2Attention: Module, NativeDeepSeekAttentionLayer {
  let numHeads: Int
  let qkNopeHeadDim: Int
  let qkRopeHeadDim: Int
  let qHeadDim: Int
  let kvLoraRank: Int
  let vHeadDim: Int
  let qLoraRank: Int?
  let scale: Float
  private let rope: DeepSeekRoPE

  @ModuleInfo(key: "q_proj") var qProj: Linear?
  @ModuleInfo(key: "q_a_proj") var qAProj: Linear?
  @ModuleInfo(key: "q_a_layernorm") var qALayerNorm: RMSNorm?
  @ModuleInfo(key: "q_b_proj") var qBProj: Linear?
  @ModuleInfo(key: "kv_a_proj_with_mqa") var kvAProjWithMQA: Linear
  @ModuleInfo(key: "kv_a_layernorm") var kvALayerNorm: RMSNorm
  @ModuleInfo(key: "kv_b_proj") var kvBProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear

  init(_ config: NativeDeepSeekVisionTextConfiguration) {
    numHeads = config.numAttentionHeads
    qkNopeHeadDim = config.qkNopeHeadDim
    qkRopeHeadDim = config.qkRopeHeadDim
    qHeadDim = qkNopeHeadDim + qkRopeHeadDim
    kvLoraRank = config.kvLoraRank ?? 1
    vHeadDim = config.vHeadDim
    qLoraRank = config.qLoraRank

    var computedScale = pow(Float(qHeadDim), -0.5)
    if let qLoraRank, qLoraRank > 0 {
      _qAProj.wrappedValue = Linear(config.hiddenSize, qLoraRank, bias: config.attentionBias)
      _qALayerNorm.wrappedValue = RMSNorm(dimensions: qLoraRank)
      _qBProj.wrappedValue = Linear(qLoraRank, numHeads * qHeadDim, bias: false)
    } else {
      _qProj.wrappedValue = Linear(config.hiddenSize, numHeads * qHeadDim, bias: false)
    }

    _kvAProjWithMQA.wrappedValue = Linear(
      config.hiddenSize, kvLoraRank + qkRopeHeadDim, bias: config.attentionBias)
    _kvALayerNorm.wrappedValue = RMSNorm(dimensions: kvLoraRank)
    _kvBProj.wrappedValue = Linear(
      kvLoraRank, numHeads * (qHeadDim - qkRopeHeadDim + vHeadDim), bias: false)
    _oProj.wrappedValue = Linear(numHeads * vHeadDim, config.hiddenSize, bias: config.attentionBias)

    if let rs = config.ropeScaling, let mscaleAllDim = rs.mscaleAllDim, mscaleAllDim != 0 {
      let factor = rs.factor ?? 1.0
      let ms = factor <= 1.0 ? 1.0 : (0.1 * mscaleAllDim * log(factor) + 1.0)
      computedScale = computedScale * ms * ms
      rope = .yarn(
        DeepSeekYarnRotaryEmbedding(
          dim: qkRopeHeadDim,
          maxPositionEmbeddings: config.maxPositionEmbeddings,
          base: config.ropeTheta,
          scalingFactor: factor,
          originalMaxPositionEmbeddings: rs.originalMaxPositionEmbeddings ?? 4096,
          betaFast: rs.betaFast ?? 32,
          betaSlow: rs.betaSlow ?? 1,
          mscale: rs.mscale ?? 1,
          mscaleAllDim: mscaleAllDim))
    } else {
      rope = .standard(
        RoPE(dimensions: qkRopeHeadDim, traditional: config.ropeTraditional, base: config.ropeTheta))
    }
    scale = computedScale
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let (batch, length) = (x.dim(0), x.dim(1))
    let qRaw: MLXArray
    if let qAProj, let qALayerNorm, let qBProj {
      qRaw = qBProj(qALayerNorm(qAProj(x)))
    } else {
      qRaw = qProj!(x)
    }
    let q = qRaw.reshaped(batch, length, numHeads, qHeadDim).transposed(0, 2, 1, 3)
    let qNope = q[.ellipsis, ..<qkNopeHeadDim]
    var qPe = q[.ellipsis, qkNopeHeadDim...]

    let compRaw = kvAProjWithMQA(x)
    let compressedKV = compRaw[.ellipsis, ..<kvLoraRank]
    var kPe = compRaw[.ellipsis, kvLoraRank...].reshaped(batch, length, 1, qkRopeHeadDim).transposed(0, 2, 1, 3)

    let kv = kvBProj(kvALayerNorm(compressedKV)).reshaped(batch, length, numHeads, -1).transposed(0, 2, 1, 3)
    let kNope = kv[.ellipsis, ..<qkNopeHeadDim]
    var values = kv[.ellipsis, qkNopeHeadDim...]

    let offset = cache?.offset ?? 0
    qPe = rope(qPe, offset: offset)
    kPe = rope(kPe, offset: offset)
    kPe = repeated(kPe, count: numHeads, axis: 1)

    var keys = concatenated([kNope, kPe], axis: -1)
    if let cache {
      (keys, values) = cache.update(keys: keys, values: values)
    }
    let queries = concatenated([qNope, qPe], axis: -1)
    let out = MLXFast.scaledDotProductAttention(
      queries: queries, keys: keys, values: values, scale: scale, mask: mask)
    return oProj(out.transposed(0, 2, 1, 3).reshaped(batch, length, -1))
  }
}

final class NativeDeepSeekLlamaAttention: Module, NativeDeepSeekAttentionLayer {
  let heads: Int
  let kvHeads: Int
  let headDim: Int
  let scale: Float
  let rope: RoPE

  @ModuleInfo(key: "q_proj") var wq: Linear
  @ModuleInfo(key: "k_proj") var wk: Linear
  @ModuleInfo(key: "v_proj") var wv: Linear
  @ModuleInfo(key: "o_proj") var wo: Linear

  init(_ config: NativeDeepSeekVisionTextConfiguration) {
    heads = config.numAttentionHeads
    kvHeads = config.numKeyValueHeads
    headDim = config.llamaHeadDim
    scale = pow(Float(headDim), -0.5)
    let bias = config.attentionBias
    _wq.wrappedValue = Linear(config.hiddenSize, heads * headDim, bias: bias)
    _wk.wrappedValue = Linear(config.hiddenSize, kvHeads * headDim, bias: bias)
    _wv.wrappedValue = Linear(config.hiddenSize, kvHeads * headDim, bias: bias)
    _wo.wrappedValue = Linear(heads * headDim, config.hiddenSize, bias: bias)

    let linearScale: Float =
      (config.ropeScaling?.type == "linear" && (config.ropeScaling?.factor ?? 1.0) > 0)
      ? (1.0 / (config.ropeScaling?.factor ?? 1.0))
      : 1.0
    rope = RoPE(
      dimensions: headDim, traditional: config.ropeTraditional,
      base: config.ropeTheta, scale: linearScale)
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let (batch, length) = (x.dim(0), x.dim(1))
    var q = wq(x).reshaped(batch, length, heads, headDim).transposed(0, 2, 1, 3)
    var k = wk(x).reshaped(batch, length, kvHeads, headDim).transposed(0, 2, 1, 3)
    let v = wv(x).reshaped(batch, length, kvHeads, headDim).transposed(0, 2, 1, 3)

    let offset = cache?.ropeOffset
    q = applyRotaryPosition(rope, to: q, offset: offset)
    k = applyRotaryPosition(rope, to: k, offset: offset)

    let output = attentionWithCacheUpdate(
      queries: q, keys: k, values: v, cache: cache, scale: scale, mask: mask)
    return wo(output.transposed(0, 2, 1, 3).reshaped(batch, length, -1))
  }
}

private final class NativeDeepSeekMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear

  init(hiddenSize: Int, intermediateSize: Int) {
    _gate.wrappedValue = Linear(hiddenSize, intermediateSize, bias: false)
    _up.wrappedValue = Linear(hiddenSize, intermediateSize, bias: false)
    _down.wrappedValue = Linear(intermediateSize, hiddenSize, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    down(silu(gate(x)) * up(x))
  }
}

private final class NativeDeepSeekMoEGate: Module {
  let scoringFunc: String
  let topK: Int
  let nRoutedExperts: Int
  let routedScalingFactor: Float
  let topkMethod: String
  let nGroup: Int
  let topkGroup: Int

  @ParameterInfo(key: "weight") var weight: MLXArray
  @ParameterInfo(key: "e_score_correction_bias") var eScoreCorrectionBias: MLXArray?

  init(_ config: NativeDeepSeekVisionTextConfiguration) {
    let routed = config.nRoutedExperts ?? 1
    scoringFunc = config.scoringFunc
    topK = config.numExpertsPerTok
    nRoutedExperts = routed
    routedScalingFactor = config.routedScalingFactor
    topkMethod = config.topkMethod
    nGroup = config.nGroup
    topkGroup = config.topkGroup
    _weight.wrappedValue = zeros([routed, config.hiddenSize])
    if topkMethod == "noaux_tc" {
      _eScoreCorrectionBias.wrappedValue = zeros([routed])
    }
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> (MLXArray, MLXArray) {
    let gates = matmul(x, weight.T)
    let rawScores =
      scoringFunc == "sigmoid"
      ? sigmoid(gates.asType(.float32))
      : softmax(gates, axis: -1, precise: true)

    var selectionScores = rawScores
    if topkMethod == "noaux_tc", let bias = eScoreCorrectionBias {
      selectionScores = rawScores + bias.asType(.float32)
    }

    if nGroup > 1 && topkGroup < nGroup {
      let grouped = unflatten(selectionScores, axis: -1, shape: [nGroup, -1])
      let groupScores: MLXArray
      if topkMethod == "noaux_tc" {
        groupScores = top(grouped, k: 2, axis: -1).sum(axis: -1, keepDims: true)
      } else {
        groupScores = grouped.max(axis: -1, keepDims: true)
      }
      let dropGroups = nGroup - topkGroup
      let dropIdx = argPartition(groupScores, kth: dropGroups - 1, axis: -2)[.ellipsis, ..<dropGroups, 0...]
      let masked = putAlong(grouped, stopGradient(dropIdx), values: MLXArray(Float(0.0)), axis: -2)
      selectionScores = flattened(masked, start: -2, end: -1)
    }

    let inds = argPartition(-selectionScores, kth: topK - 1, axis: -1)[.ellipsis, ..<topK]
    let chosen = takeAlong(rawScores, inds, axis: -1) * routedScalingFactor
    return (inds, chosen)
  }
}

private final class NativeDeepSeekMoE: Module, UnaryLayer {
  let gate: NativeDeepSeekMoEGate
  @ModuleInfo(key: "switch_mlp") var switchMLP: SwitchGLU
  @ModuleInfo(key: "shared_experts") var sharedExperts: NativeDeepSeekMLP?

  init(_ config: NativeDeepSeekVisionTextConfiguration) {
    let routed = config.nRoutedExperts ?? 1
    gate = NativeDeepSeekMoEGate(config)
    _switchMLP.wrappedValue = SwitchGLU(
      inputDims: config.hiddenSize,
      hiddenDims: config.moeIntermediateSize,
      numExperts: routed
    )
    if let shared = config.nSharedExperts, shared > 0 {
      _sharedExperts.wrappedValue = NativeDeepSeekMLP(
        hiddenSize: config.hiddenSize,
        intermediateSize: config.moeIntermediateSize * shared
      )
    }
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let (inds, scores) = gate(x)
    var y = switchMLP(x, inds)
    y = weightedExpertSum(y, scores).asType(y.dtype)
    if let sharedExperts {
      y = y + sharedExperts(x)
    }
    return y
  }
}

final class NativeDeepSeekDecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: any NativeDeepSeekAttentionLayer
  @ModuleInfo var mlp: UnaryLayer
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ config: NativeDeepSeekVisionTextConfiguration, layerIndex: Int) {
    if config.isMLA {
      _selfAttn.wrappedValue = NativeDeepSeekV2Attention(config)
    } else {
      _selfAttn.wrappedValue = NativeDeepSeekLlamaAttention(config)
    }
    if config.nRoutedExperts != nil && layerIndex >= config.firstKDenseReplace
      && layerIndex.isMultiple(of: config.moeLayerFreq)
    {
      _mlp.wrappedValue = NativeDeepSeekMoE(config)
    } else {
      _mlp.wrappedValue = NativeDeepSeekMLP(hiddenSize: config.hiddenSize, intermediateSize: config.intermediateSize)
    }
    _inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    _postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let h = x + selfAttn(inputLayerNorm(x), mask: mask, cache: cache)
    return h + mlp(postAttentionLayerNorm(h))
  }
}

final class NativeDeepSeekV2InnerModel: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  let layers: [NativeDeepSeekDecoderLayer]
  @ModuleInfo var norm: RMSNorm

  init(_ config: NativeDeepSeekVisionTextConfiguration) {
    _embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    layers = (0..<config.numHiddenLayers).map { NativeDeepSeekDecoderLayer(config, layerIndex: $0) }
    norm = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
  }

  func callAsFunction(
    _ inputs: MLXArray?,
    mask providedMask: MLXFast.ScaledDotProductAttentionMaskMode? = nil,
    inputEmbedding: MLXArray? = nil,
    cache: [KVCache]? = nil
  ) -> MLXArray {
    var h = inputEmbedding ?? embedTokens(inputs!)
    let mask = providedMask ?? createAttentionMask(h: h, cache: cache?.first)
    for (i, layer) in layers.enumerated() {
      h = layer(h, mask: mask, cache: cache?[i])
    }
    return norm(h)
  }
}

final class NativeDeepSeekV2LanguageModel: Module, KVCacheDimensionProvider {
  @ModuleInfo var model: NativeDeepSeekV2InnerModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear
  let config: NativeDeepSeekVisionTextConfiguration
  var kvHeads: [Int]

  init(_ config: NativeDeepSeekVisionTextConfiguration) {
    self.config = config
    model = NativeDeepSeekV2InnerModel(config)
    _lmHead.wrappedValue = Linear(config.hiddenSize, config.vocabSize, bias: false)
    kvHeads = Array(
      repeating: config.isMLA ? config.numAttentionHeads : config.numKeyValueHeads,
      count: config.numHiddenLayers)
  }

  func callAsFunction(
    _ inputs: MLXArray?,
    cache: [KVCache]? = nil,
    inputEmbedding: MLXArray? = nil
  ) -> LMOutput {
    let hidden = model(inputs, inputEmbedding: inputEmbedding, cache: cache)
    return LMOutput(logits: lmHead(hidden))
  }

  fileprivate func stackExperts(in weights: inout [String: MLXArray]) {
    guard let routed = config.nRoutedExperts, routed > 0 else { return }
    for layerIndex in 0..<config.numHiddenLayers {
      let prefix = "language_model.model.layers.\(layerIndex)"
      for proj in ["gate_proj", "down_proj", "up_proj"] {
        for suffix in ["weight", "scales", "biases", "weight_global_scale"] {
          let probe = "\(prefix).mlp.experts.0.\(proj).\(suffix)"
          guard weights[probe] != nil else { continue }
          var parts = [MLXArray]()
          parts.reserveCapacity(routed)
          var complete = true
          for e in 0..<routed {
            guard let t = weights["\(prefix).mlp.experts.\(e).\(proj).\(suffix)"] else {
              complete = false
              break
            }
            parts.append(t)
          }
          guard complete else { continue }
          for e in 0..<routed {
            weights.removeValue(forKey: "\(prefix).mlp.experts.\(e).\(proj).\(suffix)")
          }
          weights["\(prefix).mlp.switch_mlp.\(proj).\(suffix)"] = stacked(parts)
        }
      }
    }
  }
}

// MARK: - Top-level DeepSeek-OCR Model

final class NativeDeepSeekOCRModel: Module, VLMModel, KVCacheDimensionProvider, LoRAModel {
  @ModuleInfo(key: "vision_model") var visionModel: NativeDeepSeekCLIPVisionModel
  @ModuleInfo(key: "sam_model") var samModel: NativeDeepSeekSAMEncoder
  @ModuleInfo(key: "language_model") var languageModel: NativeDeepSeekV2LanguageModel
  let projector: any NativeDeepSeekProjectorBase
  @ParameterInfo(key: "image_newline") var imageNewline: MLXArray
  @ParameterInfo(key: "view_separator") var viewSeparator: MLXArray

  let config: NativeDeepSeekOCRModelConfiguration
  var vocabularySize: Int { config.textConfiguration.vocabSize }
  var kvHeads: [Int] { languageModel.kvHeads }
  var loraLayers: [Module] { languageModel.model.layers }
  var toolCallFormat: ToolCallFormat? { nil }
  var reasoningConfig: ReasoningConfig? { nil }

  init(_ config: NativeDeepSeekOCRModelConfiguration) {
    self.config = config
    _visionModel.wrappedValue = NativeDeepSeekCLIPVisionModel(config.clipConfiguration)
    _samModel.wrappedValue = NativeDeepSeekSAMEncoder(config.samConfiguration)
    _languageModel.wrappedValue = NativeDeepSeekV2LanguageModel(config.textConfiguration)
    projector = makeDeepSeekProjector(config.projectorConfiguration)
    _imageNewline.wrappedValue = zeros([config.projectorConfiguration.nEmbed])
    _viewSeparator.wrappedValue = zeros([config.projectorConfiguration.nEmbed])
  }

  private func encodeViewBatch(_ views: MLXArray) -> MLXArray {
    let dtype = samModel.patchEmbed.proj.weight.dtype
    let hwc = views.asType(dtype)
    let samOut = samModel(hwc)
    let clipOut = visionModel(hwc, patchEmbeds: samOut)
    let joined = concatenated(
      [clipOut[0..., 1..., 0...], samOut.reshaped(samOut.dim(0), -1, samOut.dim(-1))],
      axis: -1)
    return projector(joined)
  }

  private func mergedImageEmbeddings(inputIds: MLXArray, image: LMInput.ProcessedImage?) throws -> MLXArray {
    let baseEmbeds = languageModel.model.embedTokens(inputIds)
    guard let image else { return baseEmbeds }
    let globalViews = image.pixels
    let frames = image.frames ?? (0..<globalViews.dim(0)).map { _ in THW(0, 1, 1) }
    guard frames.count == globalViews.dim(0) else {
      throw CoreFailure(code: "invalid_input", message: "DeepSeek-OCR frame metadata does not match image count.")
    }

    var allImageRows = [MLXArray]()
    for idx in 0..<frames.count {
      let frame = frames[idx]
      let cropCount = frame.t
      let (hCrops, wCrops) = (frame.h, frame.w)

      let gProj = encodeViewBatch(globalViews[idx..<(idx + 1)])[0]
      let gSide = Int(Double(gProj.dim(0)).squareRoot())
      let nEmbed = gProj.dim(1)
      let gNewline = broadcast(imageNewline.reshaped(1, 1, nEmbed).asType(gProj.dtype), to: [gSide, 1, nEmbed])
      let globalRows = concatenated([gProj.reshaped(gSide, gSide, nEmbed), gNewline], axis: 1)
        .reshaped(-1, nEmbed)

      if cropCount > 0, let localStorage = image.positionIds {
        let localProj = encodeViewBatch(localStorage[idx, ..<cropCount])
        let cSide = Int(Double(localProj.dim(1)).squareRoot())
        let localGrid = localProj
          .reshaped(hCrops, wCrops, cSide, cSide, nEmbed)
          .transposed(0, 2, 1, 3, 4)
          .reshaped(hCrops * cSide, wCrops * cSide, nEmbed)
        let lNewline = broadcast(
          imageNewline.reshaped(1, 1, nEmbed).asType(localProj.dtype),
          to: [hCrops * cSide, 1, nEmbed])
        let localRows = concatenated([localGrid, lNewline], axis: 1).reshaped(-1, nEmbed)
        allImageRows.append(localRows)
      }
      allImageRows.append(globalRows)
      allImageRows.append(viewSeparator.reshaped(1, nEmbed).asType(gProj.dtype))
    }

    let stackedFeatures = allImageRows.count == 1 ? allImageRows[0] : concatenated(allImageRows, axis: 0)
    return try NativeDeepSeekVisionMath.spliceImageFeatures(
      ids: inputIds.reshaped(-1).asArray(Int.self),
      embeddings: baseEmbeds,
      imageFeatures: stackedFeatures,
      imageTokenId: config.imageTokenIndex)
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
    for (rawKey, value) in weights {
      if rawKey.contains("rotary_emb.inv_freq") || rawKey.hasSuffix(".position_ids")
        || rawKey.contains(".self_attn.indexer.")
      {
        continue
      }
      var k = rawKey
      if k.hasPrefix("model.layers.") {
        k = "language_model.model.layers." + String(k.dropFirst("model.layers.".count))
      } else if k.hasPrefix("model.embed_tokens.") {
        k = "language_model.model.embed_tokens." + String(k.dropFirst("model.embed_tokens.".count))
      } else if k.hasPrefix("model.norm.") {
        k = "language_model.model.norm." + String(k.dropFirst("model.norm.".count))
      } else if k.hasPrefix("model.vision_model.") {
        k = "vision_model." + String(k.dropFirst("model.vision_model.".count))
      } else if k.hasPrefix("model.sam_model.") {
        k = "sam_model." + String(k.dropFirst("model.sam_model.".count))
      } else if k.hasPrefix("model.projector.") {
        k = "projector." + String(k.dropFirst("model.projector.".count))
      } else if k.hasPrefix("model.view_seperator") || k == "view_seperator" {
        k = "view_separator"
      } else if k == "model.image_newline" {
        k = "image_newline"
      } else if k.hasPrefix("lm_head.") {
        k = "language_model.lm_head." + String(k.dropFirst("lm_head.".count))
      }
      result[k] = value
    }

    languageModel.stackExperts(in: &result)

    let sam = config.samConfiguration
    let clip = config.clipConfiguration
    let convExpectations: [String: (out: Int, inCh: Int, k: Int)] = [
      "sam_model.patch_embed.proj.weight": (sam.width, 3, sam.patchSize),
      "sam_model.neck.0.weight": (sam.promptEmbedDim, sam.width, 1),
      "sam_model.neck.2.weight": (sam.promptEmbedDim, sam.promptEmbedDim, 3),
      "sam_model.net_2.weight": (sam.downsampleChannels[0], sam.promptEmbedDim, 3),
      "sam_model.net_3.weight": (sam.downsampleChannels[1], sam.downsampleChannels[0], 3),
      "vision_model.embeddings.patch_embedding.weight": (clip.width, clip.numChannels, clip.patchSize),
    ]
    for (convKey, shapeSpec) in convExpectations {
      if let v = result[convKey], v.ndim == 4,
        !NativeDeepSeekVisionMath.isMLXConv2D(
          v, expectedOut: shapeSpec.out, expectedIn: shapeSpec.inCh, kernel: shapeSpec.k)
      {
        result[convKey] = v.transposed(0, 2, 3, 1)
      }
    }
    return result
  }
}

// MARK: - Top-level DeepSeek-VL2 Model

final class NativeDeepSeekVLV2Model: Module, VLMModel, KVCacheDimensionProvider, LoRAModel {
  @ModuleInfo var vision: NativeDeepSeekSigLIPVisionModel
  @ModuleInfo(key: "language_model") var languageModel: NativeDeepSeekV2LanguageModel
  let projector: any NativeDeepSeekProjectorBase
  @ParameterInfo(key: "image_newline") var imageNewline: MLXArray?
  @ParameterInfo(key: "view_separator") var viewSeparator: MLXArray?
  @ParameterInfo(key: "tile_indicators") var tileIndicators: MLXArray?

  let config: NativeDeepSeekVLV2ModelConfiguration
  var vocabularySize: Int { config.textConfiguration.vocabSize }
  var kvHeads: [Int] { languageModel.kvHeads }
  var loraLayers: [Module] { languageModel.model.layers }

  init(_ config: NativeDeepSeekVLV2ModelConfiguration) {
    self.config = config
    vision = NativeDeepSeekSigLIPVisionModel(config.visionConfiguration)
    _languageModel.wrappedValue = NativeDeepSeekV2LanguageModel(config.textConfiguration)
    projector = makeDeepSeekProjector(config.projectorConfiguration)
    if config.tileTag == "2D" {
      _imageNewline.wrappedValue = zeros([config.projectorConfiguration.nEmbed])
      _viewSeparator.wrappedValue = zeros([config.projectorConfiguration.nEmbed])
    } else {
      _tileIndicators.wrappedValue = zeros([config.candidateResolutions.count + 1, config.projectorConfiguration.nEmbed])
    }
  }

  private func mergedImageEmbeddings(inputIds: MLXArray, image: LMInput.ProcessedImage?) throws -> MLXArray {
    let baseEmbeds = languageModel.model.embedTokens(inputIds)
    guard let image else { return baseEmbeds }
    let globalViews = image.pixels
    let frames = image.frames ?? (0..<globalViews.dim(0)).map { _ in THW(1, 1, 1) }
    guard frames.count == globalViews.dim(0) else {
      throw CoreFailure(code: "invalid_input", message: "DeepSeek-VL2 frame metadata does not match image count.")
    }

    let visionDType = vision.visionTower.patchEmbed.proj.weight.dtype
    var allImageRows = [MLXArray]()

    for idx in 0..<frames.count {
      let frame = frames[idx]
      let tileCount = max(0, frame.t)
      let (hTiles, wTiles) = (frame.h, frame.w)

      var viewStack = [globalViews[idx..<(idx + 1)].asType(visionDType)]
      if tileCount > 0, let localStorage = image.positionIds {
        viewStack.append(localStorage[idx, ..<tileCount].asType(visionDType))
      }
      let allViews = viewStack.count == 1 ? viewStack[0] : concatenated(viewStack, axis: 0)
      let encoded = projector(vision(allViews))
      let side = Int(Double(encoded.dim(1)).squareRoot())
      let nEmbed = encoded.dim(2)

      let globalRaw = encoded[0]
      let localRaw = tileCount > 0 ? encoded[1..<(1 + tileCount)] : nil

      if config.tileTag == "2D" {
        let newline = (imageNewline ?? zeros([nEmbed])).asType(encoded.dtype)
        let sep = (viewSeparator ?? zeros([nEmbed])).reshaped(1, nEmbed).asType(encoded.dtype)
        let gNewline = broadcast(newline.reshaped(1, 1, nEmbed), to: [side, 1, nEmbed])
        let globalRows = concatenated([globalRaw.reshaped(side, side, nEmbed), gNewline], axis: 1)
          .reshaped(-1, nEmbed)

        var localRows: MLXArray?
        if let localRaw, hTiles > 0, wTiles > 0 {
          let localGrid = localRaw
            .reshaped(hTiles, wTiles, side, side, nEmbed)
            .transposed(0, 2, 1, 3, 4)
            .reshaped(hTiles * side, wTiles * side, nEmbed)
          let lNewline = broadcast(newline.reshaped(1, 1, nEmbed), to: [hTiles * side, 1, nEmbed])
          localRows = concatenated([localGrid, lNewline], axis: 1).reshaped(-1, nEmbed)
        }

        if let localRows {
          if config.globalViewPos == "head" {
            allImageRows.append(concatenated([globalRows, sep, localRows], axis: 0))
          } else {
            allImageRows.append(concatenated([localRows, sep, globalRows], axis: 0))
          }
        } else {
          allImageRows.append(concatenated([globalRows, sep], axis: 0))
        }
      } else {
        let indicators = (tileIndicators ?? zeros([config.candidateResolutions.count + 1, nEmbed])).asType(encoded.dtype)
        let globalWithTag = concatenated([indicators[0..<1, 0...], globalRaw], axis: 0)
        if let localRaw, tileCount > 0 {
          let localTags = indicators[1..<(1 + tileCount), 0...].expandedDimensions(axis: 1)
          let localFlat = concatenated([localTags, localRaw], axis: 1).reshaped(-1, nEmbed)
          if config.globalViewPos == "head" {
            allImageRows.append(concatenated([globalWithTag, localFlat], axis: 0))
          } else {
            allImageRows.append(concatenated([localFlat, globalWithTag], axis: 0))
          }
        } else {
          allImageRows.append(globalWithTag)
        }
      }
    }

    let merged = allImageRows.count == 1 ? allImageRows[0] : concatenated(allImageRows, axis: 0)
    return try NativeDeepSeekVisionMath.spliceImageFeatures(
      ids: inputIds.reshaped(-1).asArray(Int.self),
      embeddings: baseEmbeds,
      imageFeatures: merged,
      imageTokenId: config.imageTokenIndex)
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
    for (rawKey, value) in weights {
      if rawKey.contains("rotary_emb.inv_freq")
        || rawKey.hasSuffix(".position_ids")
        || rawKey.contains(".attn_pool.")
      {
        continue
      }
      var k = rawKey
      if k.hasPrefix("language.model.") {
        k = "language_model.model." + String(k.dropFirst("language.model.".count))
      } else if k.hasPrefix("language.lm_head.") {
        k = "language_model.lm_head." + String(k.dropFirst("language.lm_head.".count))
      } else if k.hasPrefix("lm_head.") {
        k = "language_model.lm_head." + String(k.dropFirst("lm_head.".count))
      } else if k.hasPrefix("vision.") && !k.hasPrefix("vision.vision_tower.") {
        k = "vision.vision_tower." + String(k.dropFirst("vision.".count))
      } else if k == "view_seperator" || k == "model.view_seperator" {
        k = "view_separator"
      }
      result[k] = value
    }

    languageModel.stackExperts(in: &result)

    let vis = config.visionConfiguration
    let convKey = "vision.vision_tower.patch_embed.proj.weight"
    if let v = result[convKey], v.ndim == 4,
      !NativeDeepSeekVisionMath.isMLXConv2D(
        v, expectedOut: vis.width, expectedIn: vis.numChannels, kernel: vis.patchSize)
    {
      result[convKey] = v.transposed(0, 2, 3, 1)
    }
    return result
  }
}
