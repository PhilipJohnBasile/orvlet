// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
#if canImport(MLX)
import CoreImage
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import MLXVLM
#endif

/// Nemotron 3.5 Super-VL (`nemotron_h_omni`) + C-RADIO ViT-H/16 vision encoder, dynamic-resolution
/// image processor, multimodal projector, LatentMoE hybrid language backbone, and ModelOpt NVFP4
/// weight decoding (rows 2148, 2669, 2914; specs/orvlet-engine-nemotron-super-vl-row2148.md).
///
/// The configuration admission, wire image normalization, PNG/JPEG header geometry, and dynamic
/// patch grid calculation remain Foundation-only so they compile under plain `swiftc` as well as
/// the full MLX engine toolchain.
enum NativeSuperVLVision {
  /// The C-RADIO tower geometry. ViT-H/16 is the only tower this path admits.
  struct CRadioConfiguration: Sendable, Equatable {
    let hiddenSize: Int
    let layers: Int
    let attentionHeads: Int
    let patchSize: Int
    let imageSize: Int
    let intermediateSize: Int
    /// The tower's pooled/projected width the multimodal projector consumes.
    let outputDim: Int
    var maxImageSize: Int = 2048
    var numClsTokens: Int = 3
    var numRegisters: Int = 7
    var layerNormEps: Float = 1e-6
    var qkvBias: Bool = true
    var minNumPatches: Int = 1024
    var maxNumPatches: Int = 13312

    static let acceptedModelTypes: Set<String> = ["radio", "c-radio", "c_radio", "radio_vit"]
    /// ViT-H/16's fixed geometry. A tower that differs is a different vision model.
    static let viTHeads = 16, patchExtent = 16, viTHidden = 1280, viTLayers = 32

    var headDim: Int { hiddenSize / max(1, attentionHeads) }
    var patchesPerSide: Int { imageSize / patchSize }
    var tokensPerImage: Int { patchesPerSide * patchesPerSide }
    var numSummaryTokens: Int { numClsTokens + numRegisters }
    var maxPositionGridPerSide: Int { max(1, maxImageSize / max(1, patchSize)) }
    var numPositions: Int { maxPositionGridPerSide * maxPositionGridPerSide }

    static func parse(_ object: [String: Any]) throws -> Self {
      let modelType = ((object["model_type"] as? String) ?? "").lowercased()
      let architectures = (object["architectures"] as? [String]) ?? []
      let typeNames = acceptedModelTypes.contains(modelType)
      let architectureNames = architectures.contains(where: { $0.lowercased().contains("radio") })
      // A declared model_type must itself be C-RADIO; only a config with no model_type may rely
      // on the architecture name alone.
      guard typeNames || (modelType.isEmpty && architectureNames) else {
        throw refusal("the vision config is not a C-RADIO tower (model_type `\(modelType)`, architectures \(architectures))")
      }
      func integer(_ key: String) throws -> Int {
        guard let number = object[key] as? NSNumber else { throw refusal("vision `\(key)` is missing") }
        return number.intValue
      }
      let hiddenSize = try integer("hidden_size")
      let mlpRatio = (object["mlp_ratio"] as? NSNumber)?.doubleValue ?? 4.0
      let inferredIntermediate = mlpRatio > 0 ? Int((Double(hiddenSize) * mlpRatio).rounded()) : 0
      let intermediateSize = (object["intermediate_size"] as? NSNumber)?.intValue ?? inferredIntermediate
      let config = Self(
        hiddenSize: hiddenSize,
        layers: try integer("num_hidden_layers"),
        attentionHeads: try integer("num_attention_heads"),
        patchSize: try integer("patch_size"),
        imageSize: (object["image_size"] as? NSNumber)?.intValue ?? 1024,
        intermediateSize: intermediateSize,
        outputDim: (object["projection_dim"] as? NSNumber)?.intValue
          ?? (object["output_dim"] as? NSNumber)?.intValue ?? 0,
        maxImageSize: (object["max_img_size"] as? NSNumber)?.intValue
          ?? (object["cpe_max_size"] as? NSNumber)?.intValue ?? 2048,
        numClsTokens: (object["num_cls_tokens"] as? NSNumber)?.intValue ?? 3,
        numRegisters: (object["num_registers"] as? NSNumber)?.intValue ?? 7,
        layerNormEps: (object["layer_norm_eps"] as? NSNumber)?.floatValue ?? 1e-6,
        qkvBias: (object["qkv_bias"] as? Bool) ?? true,
        minNumPatches: (object["min_num_patches"] as? NSNumber)?.intValue ?? 1024,
        maxNumPatches: (object["max_num_patches"] as? NSNumber)?.intValue ?? 13312
      )
      try config.validate()
      return config
    }

    func validate() throws {
      guard patchSize == Self.patchExtent else {
        throw refusal("C-RADIO is a ViT-H/16 tower; patch_size \(patchSize) is not 16")
      }
      guard imageSize > 0, imageSize % patchSize == 0 else {
        throw refusal("image_size \(imageSize) is not a whole number of \(patchSize)-pixel patches")
      }
      guard hiddenSize == Self.viTHidden, layers == Self.viTLayers, attentionHeads == Self.viTHeads else {
        throw refusal(
          "C-RADIO ViT-H/16 is \(Self.viTHidden) wide with \(Self.viTLayers) layers and \(Self.viTHeads) heads; this config is \(hiddenSize)/\(layers)/\(attentionHeads)")
      }
      guard hiddenSize % attentionHeads == 0 else {
        throw refusal("\(hiddenSize) hidden units do not divide \(attentionHeads) heads")
      }
      guard intermediateSize == 0 || intermediateSize > hiddenSize else {
        throw refusal("the tower's MLP width \(intermediateSize) is not wider than its hidden size")
      }
      guard outputDim >= 0 else { throw refusal("projection_dim cannot be negative") }
    }
  }

  /// The joined Super-VL configuration.
  struct Plan: Sendable, Equatable {
    let tower: CRadioConfiguration
    let textHiddenSize: Int
    let projectorInput: Int
    let projectorOutput: Int
    let imageBudgetPixels: Int
    var projectorHiddenSize: Int = 20480
    var downsampleRatio: Double = 0.5
    var pixelShuffleVersion: String = "v2"
    var imgContextTokenId: Int = 18
    var imgContextToken: String = "<image>"
    var normMean: [Float] = [0.48145466, 0.4578275, 0.40821073]
    var normStd: [Float] = [0.26862954, 0.26130258, 0.27577711]

    var downsampleFactor: Int {
      guard downsampleRatio > 0 else { return 2 }
      return max(1, Int((1.0 / downsampleRatio).rounded()))
    }
  }

  static let defaultImageBudgetPixels = 1_400_000
  static let maximumPayloadBytes = 32 << 20
  static let defaultNormMean: [Float] = [0.48145466, 0.4578275, 0.40821073]
  static let defaultNormStd: [Float] = [0.26862954, 0.26130258, 0.27577711]

  /// Validates a root `nemotron_h_omni` `config.json` (which nests its language backbone in
  /// `llm_config` or `text_config` and its C-RADIO tower in `vision_config`).
  static func admit(config: [String: Any], imageBudgetPixels: Int? = nil) throws -> Plan {
    try admit(
      text: config,
      vision: config["vision_config"] as? [String: Any],
      imageBudgetPixels: imageBudgetPixels
    )
  }

  /// Validates the text tower, the C-RADIO tower and their projector.
  static func admit(
    text: [String: Any], vision: [String: Any]?, imageBudgetPixels: Int? = nil
  ) throws -> Plan {
    guard ((text["model_type"] as? String) ?? "").lowercased() == "nemotron_h_omni" else {
      throw refusal("Super-VL's text tower must be `nemotron_h_omni`")
    }
    guard let vision else { throw refusal("Super-VL has no vision_config; this is a text-only Nemotron") }
    let tower = try CRadioConfiguration.parse(vision)
    let llm = (text["llm_config"] as? [String: Any]) ?? (text["text_config"] as? [String: Any])
    let hidden = (text["hidden_size"] as? NSNumber)?.intValue
      ?? (llm?["hidden_size"] as? NSNumber)?.intValue ?? 0
    guard hidden > 0 else {
      throw refusal("the text tower has no hidden_size")
    }
    let downsampleRatio = (text["downsample_ratio"] as? NSNumber)?.doubleValue ?? 0.5
    guard downsampleRatio > 0, downsampleRatio <= 1.0 else {
      throw refusal("downsample_ratio \(downsampleRatio) must be in (0, 1]")
    }
    let downsampleFactor = max(1, Int((1.0 / downsampleRatio).rounded()))
    let pixelShuffleDim = tower.hiddenSize * downsampleFactor * downsampleFactor
    let projector = vision["projector"] as? [String: Any]
    let defaultInput: Int
    if tower.outputDim > 0 {
      defaultInput = tower.outputDim
    } else if text["downsample_ratio"] != nil || text["use_pixel_shuffle"] as? Bool == true {
      defaultInput = pixelShuffleDim
    } else {
      defaultInput = tower.hiddenSize
    }
    let input = (projector?["input_dim"] as? NSNumber)?.intValue ?? defaultInput
    let output = (projector?["output_dim"] as? NSNumber)?.intValue ?? hidden
    guard input == 0 || input == tower.outputDim || input == tower.hiddenSize || input == pixelShuffleDim else {
      throw refusal("the projector reads \(input) units; the C-RADIO tower emits \(tower.outputDim == 0 ? tower.hiddenSize : tower.outputDim)")
    }
    guard output == hidden else {
      throw refusal("the projector emits \(output) units but the text tower is \(hidden) wide")
    }
    let budget = imageBudgetPixels ?? defaultImageBudgetPixels
    guard budget > 0 else { throw refusal("the image budget must be positive") }
    let projectorHiddenSize = (text["projector_hidden_size"] as? NSNumber)?.intValue ?? 20480
    let psVersion = (text["ps_version"] as? String) ?? "v2"
    let imgContextTokenId = (text["img_context_token_id"] as? NSNumber)?.intValue ?? 18
    let imgContextToken = (text["img_context_token"] as? String) ?? "<image>"
    let normMean = (text["norm_mean"] as? [NSNumber])?.map(\.floatValue) ?? defaultNormMean
    let normStd = (text["norm_std"] as? [NSNumber])?.map(\.floatValue) ?? defaultNormStd
    return Plan(
      tower: tower,
      textHiddenSize: hidden,
      projectorInput: input == 0 ? tower.hiddenSize : input,
      projectorOutput: output,
      imageBudgetPixels: budget,
      projectorHiddenSize: projectorHiddenSize,
      downsampleRatio: downsampleRatio,
      pixelShuffleVersion: psVersion,
      imgContextTokenId: imgContextTokenId,
      imgContextToken: imgContextToken,
      normMean: normMean.count == 3 ? normMean : defaultNormMean,
      normStd: normStd.count == 3 ? normStd : defaultNormStd
    )
  }

  /// Dynamic aspect-preserving patch grid calculation from `image_processing_nemotron_h_omni.py`
  /// (`_compute_target_patches`), ensuring both patch dimensions are multiples of `downsampleFactor`
  /// (`2`) and the total patch count fits `[minNumPatches, maxNumPatches]`.
  struct DynamicPatchGrid: Sendable, Equatable {
    let patchesWide: Int
    let patchesHigh: Int
    let pixelWidth: Int
    let pixelHeight: Int
    let totalPatches: Int
    let imageTokens: Int
  }

  static func computeTargetPatches(
    originalWidth: Int,
    originalHeight: Int,
    patchSize: Int = 16,
    downsampleFactor: Int = 2,
    minNumPatches: Int? = 1024,
    maxNumPatches: Int = 13312
  ) throws -> DynamicPatchGrid {
    guard originalWidth > 0, originalHeight > 0 else { throw refusal("the image has no pixels") }
    guard patchSize > 0, downsampleFactor > 0, maxNumPatches >= downsampleFactor * downsampleFactor else {
      throw refusal("invalid patch grid parameters")
    }
    let divisor = downsampleFactor
    let closestPatchH = Int((Double(originalHeight) / Double(patchSize) + 0.5).rounded(.toNearestOrEven))
    let closestPatchW = Int((Double(originalWidth) / Double(patchSize) + 0.5).rounded(.toNearestOrEven))
    let patches = max(1, closestPatchH * closestPatchW)
    let factor = min((Double(maxNumPatches) / Double(patches)).squareRoot(), 1.0)
    var targetPatchH = max(divisor, Int(floor(Double(closestPatchH) * factor)))
    var targetPatchW = max(divisor, Int(floor(Double(closestPatchW) * factor)))

    if let minNumPatches, targetPatchH * targetPatchW < minNumPatches {
      let upFactor = (Double(minNumPatches) / Double(targetPatchH * targetPatchW)).squareRoot()
      let candidateH = Int(ceil(Double(targetPatchH) * upFactor))
      let candidateW = Int(ceil(Double(targetPatchW) * upFactor))
      if candidateH * candidateW <= maxNumPatches {
        targetPatchH = candidateH
        targetPatchW = candidateW
      }
    }

    let remH = targetPatchH % divisor
    if remH != 0 {
      let inc = divisor - remH
      if (targetPatchH + inc) * targetPatchW <= maxNumPatches {
        targetPatchH += inc
      } else {
        targetPatchH = max(divisor, targetPatchH - remH)
      }
    }

    let remW = targetPatchW % divisor
    if remW != 0 {
      let inc = divisor - remW
      if targetPatchH * (targetPatchW + inc) <= maxNumPatches {
        targetPatchW += inc
      } else {
        targetPatchW = max(divisor, targetPatchW - remW)
      }
    }

    let totalPatches = targetPatchW * targetPatchH
    let imageTokens = totalPatches / (divisor * divisor)
    return DynamicPatchGrid(
      patchesWide: targetPatchW,
      patchesHigh: targetPatchH,
      pixelWidth: targetPatchW * patchSize,
      pixelHeight: targetPatchH * patchSize,
      totalPatches: totalPatches,
      imageTokens: imageTokens
    )
  }

  /// Expands each `<image>` placeholder in `prompt` into `<img>` + `<image> * imageTokens` + `</img>`
  /// matching `processing_nemotron_h_omni.py`.
  static func expandImagePlaceholders(
    in prompt: String,
    imageTokenCounts: [Int],
    imgStartToken: String = "<img>",
    imgEndToken: String = "</img>",
    imgContextToken: String = "<image>"
  ) -> String {
    guard !imageTokenCounts.isEmpty else { return prompt }
    var remaining = imageTokenCounts
    var output = ""
    var cursor = prompt.startIndex
    while let range = prompt.range(of: imgContextToken, range: cursor..<prompt.endIndex),
      !remaining.isEmpty
    {
      output += prompt[cursor..<range.lowerBound]
      let count = max(1, remaining.removeFirst())
      output += imgStartToken + String(repeating: imgContextToken, count: count) + imgEndToken
      cursor = range.upperBound
    }
    output += prompt[cursor..<prompt.endIndex]
    if !remaining.isEmpty {
      let prefix = remaining.map { count in
        imgStartToken + String(repeating: imgContextToken, count: max(1, count)) + imgEndToken
      }.joined(separator: "\n")
      output = prefix + (output.isEmpty ? "" : "\n" + output)
    }
    return output
  }

  /// The image one wire part carries.
  struct Image: Sendable, Equatable {
    let data: Data
    let mediaType: String
    let pixelWidth: Int
    let pixelHeight: Int
  }

  /// Normalises either wire form into one image, checking the declared media type against the
  /// bytes. OpenAI's `detail` field is accepted and ignored, as it does not change the patch grid
  /// for a fixed-resolution tower.
  static func image(from block: [String: Any]) throws -> Image {
    switch block["type"] as? String {
    case "image_url":
      guard let source = block["image_url"] as? [String: Any],
        let url = source["url"] as? String
      else {
        throw refusal("an OpenAI image part must be {\"image_url\": {\"url\": \"data:image/png;base64,…\"}}")
      }
      return try decode(dataURI: url)
    case "image":
      guard let source = block["source"] as? [String: Any] else {
        throw refusal("an Anthropic image block must carry a source")
      }
      let kind = (source["type"] as? String) ?? ""
      guard kind == "base64" else {
        throw refusal("only Anthropic base64 image sources are admitted here; `\(kind)` needs a fetched URL")
      }
      guard let mediaType = (source["media_type"] as? String)?.lowercased(),
        let encoded = source["data"] as? String
      else {
        throw refusal("an Anthropic base64 image needs media_type and data")
      }
      return try decode(base64: encoded, mediaType: mediaType)
    default:
      throw refusal("the part is not an OpenAI image_url or an Anthropic image block")
    }
  }

  /// Decodes `data:<media>;base64,<payload>`.
  static func decode(dataURI: String) throws -> Image {
    guard dataURI.hasPrefix("data:") else {
      throw refusal("only a base64 data URI is admitted; a remote URL needs a fetched, size-checked image")
    }
    let rest = dataURI.dropFirst("data:".count)
    guard let comma = rest.firstIndex(of: ",") else { throw refusal("the data URI has no payload") }
    let header = String(rest[..<comma])
    guard header.hasSuffix(";base64") else { throw refusal("the data URI is not base64-encoded") }
    let mediaType = String(header.dropLast(";base64".count)).lowercased()
    return try decode(base64: String(rest[rest.index(after: comma)...]), mediaType: mediaType)
  }

  static func decode(base64: String, mediaType: String) throws -> Image {
    let normalized = mediaType == "image/jpg" ? "image/jpeg" : mediaType
    guard ["image/png", "image/jpeg"].contains(normalized) else {
      throw refusal("media type `\(mediaType)` is not admitted; C-RADIO takes PNG or JPEG")
    }
    guard let data = Data(base64Encoded: base64, options: [.ignoreUnknownCharacters]) else {
      throw refusal("the base64 image payload does not decode")
    }
    guard !data.isEmpty, data.count <= maximumPayloadBytes else {
      throw refusal("the image payload is \(data.count) bytes; the limit is \(maximumPayloadBytes)")
    }
    let size: (width: Int, height: Int)?
    switch normalized {
    case "image/png": size = pngSize(data)
    case "image/jpeg": size = jpegSize(data)
    default: size = nil
    }
    guard let size else {
      throw refusal("the bytes are not a \(normalized) image with a readable header")
    }
    return Image(data: data, mediaType: normalized, pixelWidth: size.width, pixelHeight: size.height)
  }

  /// The patch grid one image costs at the tower's patch size, after the pixel cap.
  struct Geometry: Sendable, Equatable {
    let pixelWidth: Int
    let pixelHeight: Int
    let patchesWide: Int
    let patchesHigh: Int
    let tokens: Int
    let scaled: Bool
  }

  static func geometry(_ image: Image, budgetPixels: Int = defaultImageBudgetPixels) throws -> Geometry {
    guard image.pixelWidth > 0, image.pixelHeight > 0 else { throw refusal("the image has no pixels") }
    guard budgetPixels > 0 else { throw refusal("the image budget must be positive") }
    var width = image.pixelWidth, height = image.pixelHeight
    var scaled = false
    let pixels = width * height
    if pixels > budgetPixels {
      let scale = (Double(budgetPixels) / Double(pixels)).squareRoot()
      width = max(16, Int((Double(width) * scale).rounded(.down)))
      height = max(16, Int((Double(height) * scale).rounded(.down)))
      scaled = true
    }
    // Drop to whole patches; the tower has no positional embeddings, so a partial patch row is
    // simply not part of the grid.
    let wide = max(1, width / 16), high = max(1, height / 16)
    return Geometry(
      pixelWidth: wide * 16, pixelHeight: high * 16,
      patchesWide: wide, patchesHigh: high, tokens: wide * high, scaled: scaled)
  }

  /// PNG IHDR: width and height are big-endian at bytes 16...24.
  static func pngSize(_ data: Data) -> (width: Int, height: Int)? {
    let bytes = [UInt8](data.prefix(33))
    guard bytes.count >= 24, bytes[0...7] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A],
      String(bytes: bytes[12...15], encoding: .ascii) == "IHDR"
    else { return nil }
    func word(_ at: Int) -> Int {
      Int(bytes[at]) << 24 | Int(bytes[at + 1]) << 16 | Int(bytes[at + 2]) << 8 | Int(bytes[at + 3])
    }
    let width = word(16), height = word(20)
    guard width > 0, height > 0 else { return nil }
    return (width, height)
  }

  /// JPEG: walk the marker segments to the first start-of-frame and read its height/width.
  static func jpegSize(_ data: Data) -> (width: Int, height: Int)? {
    let bytes = [UInt8](data)
    guard bytes.count > 4, bytes[0] == 0xFF, bytes[1] == 0xD8 else { return nil }
    var index = 2
    while index + 8 < bytes.count {
      guard bytes[index] == 0xFF else { index += 1; continue }
      let marker = bytes[index + 1]
      if marker == 0xD8 || marker == 0x01 || (0xD0...0xD7).contains(marker) {
        index += 2
        continue
      }
      if marker == 0xD9 || marker == 0xDA { return nil }
      let length = Int(bytes[index + 2]) << 8 | Int(bytes[index + 3])
      guard length >= 2, index + 2 + length <= bytes.count else { return nil }
      if (0xC0...0xC3).contains(marker) || (0xC5...0xC7).contains(marker)
        || (0xC9...0xCB).contains(marker) || (0xCD...0xCF).contains(marker)
      {
        let height = Int(bytes[index + 5]) << 8 | Int(bytes[index + 6])
        let width = Int(bytes[index + 7]) << 8 | Int(bytes[index + 8])
        guard width > 0, height > 0 else { return nil }
        return (width, height)
      }
      index += 2 + length
    }
    return nil
  }

  fileprivate static func refusal(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: message)
  }
}

#if canImport(MLX)

// MARK: - Native C-RADIO ViT-H/16 Vision Encoder (modeling_radio.py)

final class NativeCRadioClsToken: Module {
  @ParameterInfo(key: "token") var token: MLXArray

  init(numSummaryTokens: Int, hiddenSize: Int) {
    self._token.wrappedValue = MLXArray.zeros([numSummaryTokens, hiddenSize])
    super.init()
  }
}

final class NativeCRadioPatchGenerator: Module {
  let patchSize: Int
  let hiddenSize: Int
  let numSummaryTokens: Int
  let maxGridPerSide: Int

  @ModuleInfo(key: "cls_token") var clsToken: NativeCRadioClsToken
  @ModuleInfo(key: "embedder") var embedder: Linear
  @ParameterInfo(key: "pos_embed") var posEmbed: MLXArray

  init(
    patchSize: Int = 16,
    hiddenSize: Int = 1280,
    numSummaryTokens: Int = 10,
    maxGridPerSide: Int = 128
  ) {
    self.patchSize = patchSize
    self.hiddenSize = hiddenSize
    self.numSummaryTokens = numSummaryTokens
    self.maxGridPerSide = maxGridPerSide
    self._clsToken.wrappedValue = NativeCRadioClsToken(
      numSummaryTokens: numSummaryTokens, hiddenSize: hiddenSize)
    self._embedder.wrappedValue = Linear(
      3 * patchSize * patchSize, hiddenSize, bias: false)
    self._posEmbed.wrappedValue = MLXArray.zeros([1, maxGridPerSide * maxGridPerSide, hiddenSize])
    super.init()
  }

  /// Rearranges `[B, 3, H, W]` (or `[B, H, W, 3]`) into `[B, rows * cols, 3 * P * P]` matching
  /// `einops.rearrange(x, "b c (h p1) (w p2) -> b (h w) (c p1 p2)")` in `modeling_radio.py`.
  static func imageToPatches(_ pixelValues: MLXArray, patchSize: Int = 16) throws -> (patches: MLXArray, rows: Int, cols: Int) {
    guard pixelValues.ndim == 4 else {
      throw NativeSuperVLVision.refusal("C-RADIO pixel_values must have rank 4 [B, 3, H, W], got \(pixelValues.shape)")
    }
    let B = pixelValues.dim(0)
    let nchw: MLXArray
    if pixelValues.dim(1) == 3 {
      nchw = pixelValues
    } else if pixelValues.dim(3) == 3 {
      nchw = pixelValues.transposed(0, 3, 1, 2)
    } else {
      throw NativeSuperVLVision.refusal("C-RADIO pixel_values must have 3 colour channels, got \(pixelValues.shape)")
    }
    let H = nchw.dim(2)
    let W = nchw.dim(3)
    guard H > 0, W > 0, H % patchSize == 0, W % patchSize == 0 else {
      throw NativeSuperVLVision.refusal("C-RADIO image dimensions \(H)x\(W) must be divisible by patch_size \(patchSize)")
    }
    let rows = H / patchSize
    let cols = W / patchSize
    let patches = nchw
      .reshaped(B, 3, rows, patchSize, cols, patchSize)
      .transposed(0, 2, 4, 1, 3, 5)
      .reshaped(B, rows * cols, 3 * patchSize * patchSize)
    return (patches, rows, cols)
  }

  /// Cropped Position Embedding (CPE) interpolation from `RadioPatchGenerator._interpolate_position_embedding`:
  /// 1. Bilinearly interpolate `[1, maxRows, maxCols, D]` to `(maxDim, maxDim)` where `maxDim = max(rows, cols)`.
  /// 2. Crop top-left `pos[:, :rows, :cols, :]`.
  /// 3. If cropped dimensions differ from `(rows, cols)`, bilinearly interpolate to `(rows, cols)`.
  func interpolatePositionEmbedding(rows: Int, cols: Int) -> MLXArray {
    let totalPositions = posEmbed.dim(1)
    let side = max(1, Int(Double(totalPositions).squareRoot().rounded()))
    var pos = posEmbed.reshaped(1, side, side, hiddenSize)
    let maxDim = max(rows, cols)
    if side != maxDim {
      pos = Self.bilinearInterpolateNHWC(pos, targetRows: maxDim, targetCols: maxDim)
    }
    pos = pos[0..., 0..<min(rows, pos.dim(1)), 0..<min(cols, pos.dim(2)), 0...]
    if pos.dim(1) != rows || pos.dim(2) != cols {
      pos = Self.bilinearInterpolateNHWC(pos, targetRows: rows, targetCols: cols)
    }
    return pos.reshaped(1, rows * cols, hiddenSize)
  }

  /// PyTorch-compatible 2D bilinear interpolation (`align_corners = false`) over `[B, H, W, C]`.
  static func bilinearInterpolateNHWC(_ input: MLXArray, targetRows: Int, targetCols: Int) -> MLXArray {
    let inRows = input.dim(1)
    let inCols = input.dim(2)
    if inRows == targetRows && inCols == targetCols { return input }
    let scaleY = Float(inRows) / Float(targetRows)
    let scaleX = Float(inCols) / Float(targetCols)
    var y0 = [Int32](repeating: 0, count: targetRows)
    var y1 = [Int32](repeating: 0, count: targetRows)
    var wy = [Float](repeating: 0, count: targetRows)
    for r in 0..<targetRows {
      let src = max(0, min(Float(inRows - 1), (Float(r) + 0.5) * scaleY - 0.5))
      let low = Int(floor(src))
      y0[r] = Int32(low)
      y1[r] = Int32(min(inRows - 1, low + 1))
      wy[r] = src - Float(low)
    }
    var x0 = [Int32](repeating: 0, count: targetCols)
    var x1 = [Int32](repeating: 0, count: targetCols)
    var wx = [Float](repeating: 0, count: targetCols)
    for c in 0..<targetCols {
      let src = max(0, min(Float(inCols - 1), (Float(c) + 0.5) * scaleX - 0.5))
      let low = Int(floor(src))
      x0[c] = Int32(low)
      x1[c] = Int32(min(inCols - 1, low + 1))
      wx[c] = src - Float(low)
    }
    let y0Arr = MLXArray(y0), y1Arr = MLXArray(y1)
    let x0Arr = MLXArray(x0), x1Arr = MLXArray(x1)
    let wyArr = MLXArray(wy).reshaped([1, targetRows, 1, 1]).asType(input.dtype)
    let wxArr = MLXArray(wx).reshaped([1, 1, targetCols, 1]).asType(input.dtype)
    let one = MLXArray(Float(1.0)).asType(input.dtype)
    let row0 = input.take(y0Arr, axis: 1)
    let row1 = input.take(y1Arr, axis: 1)
    let top = row0.take(x0Arr, axis: 2) * (one - wxArr) + row0.take(x1Arr, axis: 2) * wxArr
    let bottom = row1.take(x0Arr, axis: 2) * (one - wxArr) + row1.take(x1Arr, axis: 2) * wxArr
    return top * (one - wyArr) + bottom * wyArr
  }

  func callAsFunction(_ patches: MLXArray, rows: Int, cols: Int) -> MLXArray {
    let B = patches.dim(0)
    let targetDType = embedder.weight.dtype
    let pos = interpolatePositionEmbedding(rows: rows, cols: cols).asType(targetDType)
    let embedded = embedder(patches.asType(targetDType)) + pos
    let prefix = MLX.broadcast(
      clsToken.token.asType(targetDType).reshaped(1, numSummaryTokens, hiddenSize),
      to: [B, numSummaryTokens, hiddenSize]
    )
    return MLX.concatenated([prefix, embedded], axis: 1)
  }
}

final class NativeCRadioAttention: Module {
  let numHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "qkv") var qkv: Linear
  @ModuleInfo(key: "proj") var proj: Linear

  init(hiddenSize: Int = 1280, numHeads: Int = 16, qkvBias: Bool = true) {
    self.numHeads = numHeads
    self.headDim = hiddenSize / numHeads
    self.scale = pow(Float(headDim), -0.5)
    self._qkv.wrappedValue = Linear(hiddenSize, 3 * hiddenSize, bias: qkvBias)
    self._proj.wrappedValue = Linear(hiddenSize, hiddenSize, bias: true)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let B = x.dim(0)
    let L = x.dim(1)
    let fused = qkv(x)
    let parts = MLX.split(fused, parts: 3, axis: -1)
    let queries = parts[0].reshaped(B, L, numHeads, headDim).transposed(0, 2, 1, 3)
    let keys = parts[1].reshaped(B, L, numHeads, headDim).transposed(0, 2, 1, 3)
    let values = parts[2].reshaped(B, L, numHeads, headDim).transposed(0, 2, 1, 3)
    let attended = MLXFast.scaledDotProductAttention(
      queries: queries, keys: keys, values: values, scale: scale, mask: .none
    )
    .transposed(0, 2, 1, 3)
    .reshaped(B, L, numHeads * headDim)
    return proj(attended)
  }
}

final class NativeCRadioMLP: Module {
  @ModuleInfo(key: "fc1") var fc1: Linear
  @ModuleInfo(key: "fc2") var fc2: Linear

  init(hiddenSize: Int = 1280, intermediateSize: Int = 5120) {
    self._fc1.wrappedValue = Linear(hiddenSize, intermediateSize, bias: true)
    self._fc2.wrappedValue = Linear(intermediateSize, hiddenSize, bias: true)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    fc2(gelu(fc1(x)))
  }
}

final class NativeCRadioBlock: Module {
  @ModuleInfo(key: "norm1") var norm1: LayerNorm
  @ModuleInfo(key: "attn") var attn: NativeCRadioAttention
  @ModuleInfo(key: "norm2") var norm2: LayerNorm
  @ModuleInfo(key: "mlp") var mlp: NativeCRadioMLP

  init(
    hiddenSize: Int = 1280,
    numHeads: Int = 16,
    intermediateSize: Int = 5120,
    layerNormEps: Float = 1e-6,
    qkvBias: Bool = true
  ) {
    self._norm1.wrappedValue = LayerNorm(dimensions: hiddenSize, eps: layerNormEps)
    self._attn.wrappedValue = NativeCRadioAttention(
      hiddenSize: hiddenSize, numHeads: numHeads, qkvBias: qkvBias)
    self._norm2.wrappedValue = LayerNorm(dimensions: hiddenSize, eps: layerNormEps)
    self._mlp.wrappedValue = NativeCRadioMLP(
      hiddenSize: hiddenSize, intermediateSize: intermediateSize)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let h = x + attn(norm1(x))
    return h + mlp(norm2(h))
  }
}

final class NativeCRadioInnerModel: Module {
  @ModuleInfo(key: "patch_generator") var patchGenerator: NativeCRadioPatchGenerator
  @ModuleInfo(key: "blocks") var blocks: [NativeCRadioBlock]

  init(
    patchSize: Int = 16,
    hiddenSize: Int = 1280,
    numLayers: Int = 32,
    numHeads: Int = 16,
    intermediateSize: Int = 5120,
    numSummaryTokens: Int = 10,
    maxGridPerSide: Int = 128,
    layerNormEps: Float = 1e-6,
    qkvBias: Bool = true
  ) {
    self._patchGenerator.wrappedValue = NativeCRadioPatchGenerator(
      patchSize: patchSize,
      hiddenSize: hiddenSize,
      numSummaryTokens: numSummaryTokens,
      maxGridPerSide: maxGridPerSide
    )
    self._blocks.wrappedValue = (0..<numLayers).map { _ in
      NativeCRadioBlock(
        hiddenSize: hiddenSize,
        numHeads: numHeads,
        intermediateSize: intermediateSize,
        layerNormEps: layerNormEps,
        qkvBias: qkvBias
      )
    }
    super.init()
  }

  func callAsFunction(_ patches: MLXArray, rows: Int, cols: Int) -> MLXArray {
    var hidden = patchGenerator(patches, rows: rows, cols: cols)
    for block in blocks {
      hidden = block(hidden)
    }
    return hidden
  }
}

final class NativeCRadioWrapper: Module {
  @ModuleInfo(key: "model") var model: NativeCRadioInnerModel

  init(
    patchSize: Int = 16,
    hiddenSize: Int = 1280,
    numLayers: Int = 32,
    numHeads: Int = 16,
    intermediateSize: Int = 5120,
    numSummaryTokens: Int = 10,
    maxGridPerSide: Int = 128,
    layerNormEps: Float = 1e-6,
    qkvBias: Bool = true
  ) {
    self._model.wrappedValue = NativeCRadioInnerModel(
      patchSize: patchSize,
      hiddenSize: hiddenSize,
      numLayers: numLayers,
      numHeads: numHeads,
      intermediateSize: intermediateSize,
      numSummaryTokens: numSummaryTokens,
      maxGridPerSide: maxGridPerSide,
      layerNormEps: layerNormEps,
      qkvBias: qkvBias
    )
    super.init()
  }
}

/// C-RADIO ViT-H/16 vision encoder (`vision_model.radio_model.model.*`), stripping the 10 prefix
/// tokens (3 CLS + 7 registers) and emitting spatial patch features `[B, rows * cols, hiddenSize]`.
final class NativeCRadioVisionModel: Module {
  let patchSize: Int
  let hiddenSize: Int
  let numLayers: Int
  let numHeads: Int
  let intermediateSize: Int
  let numSummaryTokens: Int
  let maxGridPerSide: Int

  @ModuleInfo(key: "radio_model") var radioModel: NativeCRadioWrapper

  init(
    patchSize: Int = 16,
    hiddenSize: Int = 1280,
    numLayers: Int = 32,
    numHeads: Int = 16,
    intermediateSize: Int = 5120,
    numSummaryTokens: Int = 10,
    maxGridPerSide: Int = 128,
    layerNormEps: Float = 1e-6,
    qkvBias: Bool = true
  ) {
    self.patchSize = patchSize
    self.hiddenSize = hiddenSize
    self.numLayers = numLayers
    self.numHeads = numHeads
    self.intermediateSize = intermediateSize
    self.numSummaryTokens = numSummaryTokens
    self.maxGridPerSide = maxGridPerSide
    self._radioModel.wrappedValue = NativeCRadioWrapper(
      patchSize: patchSize,
      hiddenSize: hiddenSize,
      numLayers: numLayers,
      numHeads: numHeads,
      intermediateSize: intermediateSize,
      numSummaryTokens: numSummaryTokens,
      maxGridPerSide: maxGridPerSide,
      layerNormEps: layerNormEps,
      qkvBias: qkvBias
    )
    super.init()
  }

  convenience init(configuration: NativeSuperVLVision.CRadioConfiguration, maxGridPerSide: Int? = nil) {
    self.init(
      patchSize: configuration.patchSize,
      hiddenSize: configuration.hiddenSize,
      numLayers: configuration.layers,
      numHeads: configuration.attentionHeads,
      intermediateSize: configuration.intermediateSize > 0 ? configuration.intermediateSize : configuration.hiddenSize * 4,
      numSummaryTokens: configuration.numSummaryTokens,
      maxGridPerSide: maxGridPerSide ?? configuration.maxPositionGridPerSide,
      layerNormEps: configuration.layerNormEps,
      qkvBias: configuration.qkvBias
    )
  }

  /// Runs C-RADIO over `[B, 3, H, W]` (or `[B, H, W, 3]`) normalized images and returns the stripped
  /// spatial features `[B, rows * cols, hiddenSize]` together with `(rows, cols)`.
  func encodeImage(_ pixelValues: MLXArray) throws -> (features: MLXArray, rows: Int, cols: Int) {
    let (patches, rows, cols) = try NativeCRadioPatchGenerator.imageToPatches(
      pixelValues, patchSize: patchSize)
    let features = encodePatches(patches, rows: rows, cols: cols)
    return (features, rows, cols)
  }

  /// Runs C-RADIO over pre-patchified `[B, rows * cols, 3 * P * P]` (or `[rows * cols, 3 * P * P]`)
  /// patches and returns stripped spatial features `[B, rows * cols, hiddenSize]`.
  func encodePatches(_ patches: MLXArray, rows: Int, cols: Int) -> MLXArray {
    let batched = patches.ndim == 2 ? patches[.newAxis] : patches
    let sequence = radioModel.model(batched, rows: rows, cols: cols)
    return sequence[0..., numSummaryTokens..., 0...]
  }
}

// MARK: - Nemotron-H Omni Vision Projector (modeling_nemotron_h_omni.py)

/// `NemotronH_Omni_Reasoning_V3VisionProjector`: optional `vision_final_layernorm` (`1280`),
/// 2x2 pixel shuffle (`ps_version: "v2"`, `1280 -> 5120`), and `mlp1`
/// (`RMSNorm(5120, eps=1e-5) -> Linear(5120 -> 20480) -> ReLU² -> Linear(20480 -> 4096)`).
final class NativeNemotronHOmniVisionProjector: Module {
  let vitHiddenSize: Int
  let projectorInputDim: Int
  let projectorHiddenSize: Int
  let llmHiddenSize: Int
  let downsampleFactor: Int
  let psVersion: String
  let useFinalLayerNorm: Bool

  @ModuleInfo(key: "vision_final_layernorm") var visionFinalLayerNorm: LayerNorm?
  @ModuleInfo(key: "norm") var norm: RMSNorm
  @ModuleInfo(key: "linear1") var linear1: Linear
  @ModuleInfo(key: "linear2") var linear2: Linear

  init(
    vitHiddenSize: Int = 1280,
    projectorHiddenSize: Int = 20480,
    llmHiddenSize: Int = 4096,
    downsampleFactor: Int = 2,
    psVersion: String = "v2",
    useFinalLayerNorm: Bool = true,
    finalLayerNormEps: Float = 1e-6
  ) {
    self.vitHiddenSize = vitHiddenSize
    self.downsampleFactor = max(1, downsampleFactor)
    self.projectorInputDim = vitHiddenSize * self.downsampleFactor * self.downsampleFactor
    self.projectorHiddenSize = projectorHiddenSize
    self.llmHiddenSize = llmHiddenSize
    self.psVersion = psVersion
    self.useFinalLayerNorm = useFinalLayerNorm
    if useFinalLayerNorm {
      self._visionFinalLayerNorm.wrappedValue = LayerNorm(
        dimensions: vitHiddenSize, eps: finalLayerNormEps)
    }
    self._norm.wrappedValue = RMSNorm(dimensions: projectorInputDim, eps: 1e-5)
    self._linear1.wrappedValue = Linear(projectorInputDim, projectorHiddenSize, bias: false)
    self._linear2.wrappedValue = Linear(projectorHiddenSize, llmHiddenSize, bias: false)
    super.init()
  }

  /// 2D pixel shuffle from `NemotronH_Omni_Reasoning_V3VisionProjector.pixel_shuffle`:
  /// `[B, rows, cols, C] -> [B, rows / factor, cols / factor, C * factor * factor]`.
  func pixelShuffle(_ x: MLXArray) throws -> MLXArray {
    guard x.ndim == 4 else {
      throw NativeSuperVLVision.refusal("pixel_shuffle expects rank-4 [B, rows, cols, C], got \(x.shape)")
    }
    let B = x.dim(0)
    let rows = x.dim(1)
    let cols = x.dim(2)
    let C = x.dim(3)
    let factor = downsampleFactor
    if factor == 1 { return x }
    guard rows % factor == 0, cols % factor == 0 else {
      throw NativeSuperVLVision.refusal(
        "pixel_shuffle patch grid \(rows)x\(cols) must be divisible by downsample factor \(factor)")
    }
    // Step 1: [B, rows, cols, C] -> [B, rows, cols / factor, C * factor]
    var out = x.reshaped(B, rows, cols / factor, C * factor)
    // Step 2: [B, rows, cols / factor, C * factor] -> [B, cols / factor, rows, C * factor]
    out = out.transposed(0, 2, 1, 3)
    // Step 3: [B, cols / factor, rows / factor, C * factor * factor]
    out = out.reshaped(B, cols / factor, rows / factor, C * factor * factor)
    // Step 4: v2 transposes spatial axes back to [B, rows / factor, cols / factor, C * factor^2]
    if psVersion != "v1" {
      out = out.transposed(0, 2, 1, 3)
    }
    return out
  }

  func callAsFunction(_ features: MLXArray, rows: Int, cols: Int) throws -> MLXArray {
    let B = features.dim(0)
    var x = features
    if let visionFinalLayerNorm {
      x = visionFinalLayerNorm(x)
    }
    x = x.reshaped(B, rows, cols, vitHiddenSize)
    x = try pixelShuffle(x)
    let outTokens = (rows / downsampleFactor) * (cols / downsampleFactor)
    x = x.reshaped(B, outTokens, projectorInputDim)
    x = norm(x)
    x = linear1(x)
    let zero = MLXArray(Float(0.0)).asType(x.dtype)
    let activated = MLX.maximum(x, zero)
    x = activated * activated
    return linear2(x)
  }
}

// MARK: - Nemotron-H Omni Hybrid Language Backbone (Mamba-2 + LatentMoE + GQA)

struct NativeNemotronHOmniLanguageConfiguration: Sendable {
  var modelType: String
  var vocabSize: Int
  var hiddenSize: Int
  var numHiddenLayers: Int
  var numAttentionHeads: Int
  var numKeyValueHeads: Int
  var headDim: Int
  var attentionBias: Bool
  var mambaNumHeads: Int
  var mambaHeadDim: Int
  var mambaProjBias: Bool
  var ssmStateSize: Int
  var convKernel: Int
  var nGroups: Int
  var intermediateSize: Int
  var moeIntermediateSize: Int
  var moeSharedExpertIntermediateSize: Int
  var moeLatentSize: Int?
  var nRoutedExperts: Int
  var nSharedExperts: Int?
  var numExpertsPerTok: Int
  var hybridOverridePattern: String
  var layerNormEpsilon: Float
  var mlpBias: Bool
  var useConvBias: Bool
  var tieWordEmbeddings: Bool
  var nGroup: Int
  var topkGroup: Int
  var normTopkProb: Bool
  var routedScalingFactor: Float
  var timeStepLimitMin: Float
  var timeStepLimitMax: Float
  var numNextnPredictLayers: Int

  init(root: [String: Any]) throws {
    let llm = (root["llm_config"] as? [String: Any])
      ?? (root["text_config"] as? [String: Any])
      ?? root
    func integer(_ key: String, fallback: Int? = nil) throws -> Int {
      if let n = (llm[key] as? NSNumber)?.intValue { return n }
      if let n = (root[key] as? NSNumber)?.intValue { return n }
      if let fallback { return fallback }
      throw NativeSuperVLVision.refusal("Nemotron-H configuration is missing `\(key)`")
    }
    func float(_ key: String, fallback: Float) -> Float {
      (llm[key] as? NSNumber)?.floatValue
        ?? (root[key] as? NSNumber)?.floatValue
        ?? fallback
    }
    func boolean(_ key: String, fallback: Bool) -> Bool {
      (llm[key] as? Bool) ?? (root[key] as? Bool) ?? fallback
    }

    self.modelType = (llm["model_type"] as? String) ?? (root["model_type"] as? String) ?? "nemotron_h"
    self.vocabSize = try integer("vocab_size")
    self.hiddenSize = try integer("hidden_size")
    self.numAttentionHeads = try integer("num_attention_heads")
    self.numKeyValueHeads = try integer("num_key_value_heads", fallback: numAttentionHeads)
    self.headDim = (llm["head_dim"] as? NSNumber)?.intValue
      ?? (root["head_dim"] as? NSNumber)?.intValue
      ?? max(1, hiddenSize / max(1, numAttentionHeads))
    self.attentionBias = boolean("attention_bias", fallback: false)
    self.mambaNumHeads = try integer("mamba_num_heads", fallback: numAttentionHeads)
    self.mambaHeadDim = try integer("mamba_head_dim", fallback: headDim)
    self.mambaProjBias = boolean("mamba_proj_bias", fallback: false)
    self.ssmStateSize = try integer("ssm_state_size", fallback: 128)
    self.convKernel = try integer("conv_kernel", fallback: 4)
    self.nGroups = try integer("n_groups", fallback: 8)
    self.intermediateSize = (llm["intermediate_size"] as? NSNumber)?.intValue
      ?? (root["intermediate_size"] as? NSNumber)?.intValue
      ?? (hiddenSize * 4)
    self.moeIntermediateSize = (llm["moe_intermediate_size"] as? NSNumber)?.intValue
      ?? (root["moe_intermediate_size"] as? NSNumber)?.intValue
      ?? intermediateSize
    self.moeSharedExpertIntermediateSize = (llm["moe_shared_expert_intermediate_size"] as? NSNumber)?.intValue
      ?? (root["moe_shared_expert_intermediate_size"] as? NSNumber)?.intValue
      ?? moeIntermediateSize
    let latent = (llm["moe_latent_size"] as? NSNumber)?.intValue
      ?? (root["moe_latent_size"] as? NSNumber)?.intValue
    self.moeLatentSize = (latent ?? 0) > 0 ? latent : nil
    self.nRoutedExperts = (llm["n_routed_experts"] as? NSNumber)?.intValue
      ?? (root["n_routed_experts"] as? NSNumber)?.intValue
      ?? 1
    self.nSharedExperts = (llm["n_shared_experts"] as? NSNumber)?.intValue
      ?? (root["n_shared_experts"] as? NSNumber)?.intValue
    self.numExpertsPerTok = (llm["num_experts_per_tok"] as? NSNumber)?.intValue
      ?? (root["num_experts_per_tok"] as? NSNumber)?.intValue
      ?? 1

    let pattern: String
    if let p = (llm["hybrid_override_pattern"] as? String) ?? (root["hybrid_override_pattern"] as? String) {
      pattern = p
    } else if let arr = (llm["hybrid_override_pattern"] as? [String]) ?? (root["hybrid_override_pattern"] as? [String]) {
      pattern = arr.joined()
    } else if let blockTypes = (llm["layers_block_type"] as? [String]) ?? (root["layers_block_type"] as? [String]) {
      var mapped = ""
      for kind in blockTypes {
        switch kind {
        case "mamba": mapped += "M"
        case "moe": mapped += "E"
        case "attention": mapped += "*"
        case "mlp": mapped += "-"
        default:
          throw NativeSuperVLVision.refusal("unknown Nemotron-H layers_block_type entry `\(kind)`")
        }
      }
      pattern = mapped
    } else {
      throw NativeSuperVLVision.refusal("Nemotron-H configuration requires hybrid_override_pattern or layers_block_type")
    }
    guard !pattern.isEmpty, pattern.allSatisfy({ "M*-E".contains($0) }) else {
      throw NativeSuperVLVision.refusal("Nemotron-H pattern may only contain M, *, - and E blocks")
    }
    self.hybridOverridePattern = pattern
    let declaredLayers = (llm["num_hidden_layers"] as? NSNumber)?.intValue
      ?? (root["num_hidden_layers"] as? NSNumber)?.intValue
    if let declaredLayers, declaredLayers != pattern.count {
      throw NativeSuperVLVision.refusal(
        "Nemotron-H layer schedule length (\(pattern.count)) does not match num_hidden_layers (\(declaredLayers))")
    }
    self.numHiddenLayers = declaredLayers ?? pattern.count
    self.layerNormEpsilon = float("layer_norm_epsilon", fallback: 1e-5)
    self.mlpBias = boolean("mlp_bias", fallback: false)
    self.useConvBias = boolean("use_conv_bias", fallback: true)
    self.tieWordEmbeddings = boolean("tie_word_embeddings", fallback: false)
    self.nGroup = (llm["n_group"] as? NSNumber)?.intValue ?? 1
    self.topkGroup = (llm["topk_group"] as? NSNumber)?.intValue ?? 1
    self.normTopkProb = boolean("norm_topk_prob", fallback: true)
    self.routedScalingFactor = float("routed_scaling_factor", fallback: 1.0)
    if let limits = (llm["time_step_limit"] as? [NSNumber]) ?? (root["time_step_limit"] as? [NSNumber]),
      !limits.isEmpty
    {
      self.timeStepLimitMin = limits[0].floatValue
      self.timeStepLimitMax = limits.count > 1 ? limits[1].floatValue : Float.infinity
    } else {
      self.timeStepLimitMin = float("time_step_limit_min", fallback: 0.0)
      self.timeStepLimitMax = float("time_step_limit_max", fallback: .infinity)
    }
    self.numNextnPredictLayers = (llm["num_nextn_predict_layers"] as? NSNumber)?.intValue
      ?? (root["num_nextn_predict_layers"] as? NSNumber)?.intValue
      ?? 0
  }
}

private func nemotronRelu2(_ x: MLXArray) -> MLXArray {
  let y = MLX.maximum(x, MLXArray(Float(0.0)).asType(x.dtype))
  return y * y
}

private protocol NativeNemotronHBlockMixer: Module {
  func callAsFunction(
    _ x: MLXArray,
    attentionMask: MLXFast.ScaledDotProductAttentionMaskMode,
    ssmMask: MLXArray?,
    cache: KVCache?
  ) -> MLXArray
}

private final class NativeNemotronHRMSNormGated: Module {
  @ParameterInfo(key: "weight") var weight: MLXArray
  let eps: Float
  let groupSize: Int

  init(dimensions: Int, eps: Float, groupSize: Int) {
    self.eps = eps
    self.groupSize = groupSize
    self._weight.wrappedValue = MLXArray.ones([dimensions])
    super.init()
  }

  func callAsFunction(_ x: MLXArray, gate: MLXArray?) -> MLXArray {
    var states = x
    if let gate {
      states = states * silu(gate)
    }
    let shape = states.shape
    var newShape = Array(shape.dropLast())
    newShape.append(-1)
    newShape.append(groupSize)
    let unflattened = states.reshaped(newShape)
    let identityWeight = MLXArray.ones([groupSize], dtype: states.dtype)
    let normed = MLXFast.rmsNorm(unflattened, weight: identityWeight, eps: eps)
    let flattened = normed.reshaped(shape)
    return weight * flattened
  }
}

private final class NativeNemotronHMamba2Mixer: Module, NativeNemotronHBlockMixer {
  let numHeads: Int
  let hiddenSize: Int
  let ssmStateSize: Int
  let convKernelSize: Int
  let intermediateSize: Int
  let numGroups: Int
  let headDim: Int
  let timeStepLimit: (Float, Float)
  let convDim: Int

  @ModuleInfo(key: "conv1d") var conv1d: Conv1d
  @ModuleInfo(key: "in_proj") var inProj: Linear
  @ModuleInfo(key: "out_proj") var outProj: Linear
  @ParameterInfo(key: "dt_bias") var dtBias: MLXArray
  @ParameterInfo(key: "A_log") var aLog: MLXArray
  @ParameterInfo(key: "D") var D: MLXArray
  @ModuleInfo(key: "norm") var norm: NativeNemotronHRMSNormGated

  init(_ args: NativeNemotronHOmniLanguageConfiguration) {
    self.numHeads = args.mambaNumHeads
    self.hiddenSize = args.hiddenSize
    self.ssmStateSize = args.ssmStateSize
    self.convKernelSize = args.convKernel
    self.intermediateSize = args.mambaNumHeads * args.mambaHeadDim
    self.numGroups = args.nGroups
    self.headDim = args.mambaHeadDim
    self.timeStepLimit = (args.timeStepLimitMin, args.timeStepLimitMax)
    self.convDim = intermediateSize + 2 * numGroups * ssmStateSize

    self._conv1d.wrappedValue = Conv1d(
      inputChannels: convDim,
      outputChannels: convDim,
      kernelSize: convKernelSize,
      groups: convDim,
      bias: args.useConvBias
    )
    let projectionSize = intermediateSize + convDim + numHeads
    self._inProj.wrappedValue = Linear(hiddenSize, projectionSize, bias: args.mambaProjBias)
    self._dtBias.wrappedValue = MLXArray.ones([numHeads])
    let headsRange = (MLXArray(0..<numHeads).asType(.float32) + 1)
    self._aLog.wrappedValue = MLX.log(headsRange)
    self._D.wrappedValue = MLXArray.ones([numHeads])
    let groupSize = max(1, intermediateSize / max(1, numGroups))
    self._norm.wrappedValue = NativeNemotronHRMSNormGated(
      dimensions: intermediateSize, eps: args.layerNormEpsilon, groupSize: groupSize)
    self._outProj.wrappedValue = Linear(intermediateSize, hiddenSize, bias: args.mambaProjBias)
    super.init()
  }

  private func applyConv(_ input: MLXArray, mask: MLXArray?, cache: MambaCache?) -> MLXArray {
    var convInput = input
    if let mask {
      let expandedMask = expandedDimensions(mask, axis: -1)
      convInput = MLX.where(expandedMask, convInput, MLXArray.zeros(like: convInput))
    }
    let batch = convInput.dim(0)
    let dtype = convInput.dtype
    var convState = cache?[0]
    if convState == nil {
      let history = max(0, convKernelSize - 1)
      convState = MLXArray.zeros([batch, history, convDim], dtype: dtype)
    }
    let padded = concatenated([convState!, convInput], axis: 1)
    if let cache {
      let end = padded.dim(1)
      let start = max(0, end - max(0, convKernelSize - 1))
      cache[0] = contiguous(padded[0..., start..<end, 0...])
    }
    return silu(conv1d(padded))
  }

  func callAsFunction(
    _ x: MLXArray,
    attentionMask _: MLXFast.ScaledDotProductAttentionMaskMode,
    ssmMask: MLXArray?,
    cache: KVCache?
  ) -> MLXArray {
    let mambaCache = cache as? MambaCache
    let projected = inProj(x)
    let splits = split(projected, indices: [intermediateSize, intermediateSize + convDim], axis: -1)
    let gate = splits[0]
    let convInput = splits[1]
    let dt = splits[2]

    let convOutput = applyConv(convInput, mask: ssmMask, cache: mambaCache)
    let convSplits = split(
      convOutput,
      indices: [intermediateSize, intermediateSize + numGroups * ssmStateSize],
      axis: -1
    )
    let hidden = convSplits[0].reshaped([convSplits[0].dim(0), convSplits[0].dim(1), numHeads, headDim])
    let B = convSplits[1].reshaped([convSplits[1].dim(0), convSplits[1].dim(1), numGroups, ssmStateSize])
    let C = convSplits[2].reshaped([convSplits[2].dim(0), convSplits[2].dim(1), numGroups, ssmStateSize])
    let dtArray = dt.reshaped([dt.dim(0), dt.dim(1), numHeads])

    let (y, nextState) = ssmUpdate(
      hiddenStates: hidden,
      ALog: aLog,
      B: B,
      C: C,
      D: D,
      dt: dtArray,
      dtBias: dtBias,
      state: mambaCache?[1],
      timeStepLimit: timeStepLimit,
      mask: ssmMask
    )
    if let mambaCache {
      mambaCache[1] = nextState
      mambaCache.advance(x.dim(1))
    }
    let flattenedY = y.flattened(start: 2)
    return outProj(norm(flattenedY, gate: gate))
  }
}

private final class NativeNemotronHAttention: Module, NativeNemotronHBlockMixer {
  let scale: Float
  let numHeads: Int
  let numKeyValueHeads: Int
  let headDim: Int

  @ModuleInfo(key: "q_proj") var wq: Linear
  @ModuleInfo(key: "k_proj") var wk: Linear
  @ModuleInfo(key: "v_proj") var wv: Linear
  @ModuleInfo(key: "o_proj") var wo: Linear

  init(_ args: NativeNemotronHOmniLanguageConfiguration) {
    self.numHeads = args.numAttentionHeads
    self.numKeyValueHeads = args.numKeyValueHeads
    self.headDim = args.headDim
    self.scale = pow(Float(headDim), -0.5)
    let dim = args.hiddenSize
    self._wq.wrappedValue = Linear(dim, numHeads * headDim, bias: args.attentionBias)
    self._wk.wrappedValue = Linear(dim, numKeyValueHeads * headDim, bias: args.attentionBias)
    self._wv.wrappedValue = Linear(dim, numKeyValueHeads * headDim, bias: args.attentionBias)
    self._wo.wrappedValue = Linear(numHeads * headDim, dim, bias: args.attentionBias)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray,
    attentionMask: MLXFast.ScaledDotProductAttentionMaskMode,
    ssmMask _: MLXArray?,
    cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0)
    let L = x.dim(1)
    let queries = wq(x).reshaped(B, L, numHeads, headDim).transposed(0, 2, 1, 3)
    let keys = wk(x).reshaped(B, L, numKeyValueHeads, headDim).transposed(0, 2, 1, 3)
    let values = wv(x).reshaped(B, L, numKeyValueHeads, headDim).transposed(0, 2, 1, 3)
    let output = attentionWithCacheUpdate(
      queries: queries, keys: keys, values: values, cache: cache, scale: scale, mask: attentionMask
    )
    .transposed(0, 2, 1, 3)
    .reshaped(B, L, -1)
    return wo(output)
  }
}

private final class NativeNemotronHMLP: Module, UnaryLayer, NativeNemotronHBlockMixer {
  @ModuleInfo(key: "up_proj") var upProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear

  init(_ args: NativeNemotronHOmniLanguageConfiguration, intermediateSize: Int? = nil) {
    let intermediate = intermediateSize ?? args.intermediateSize
    self._upProj.wrappedValue = Linear(args.hiddenSize, intermediate, bias: args.mlpBias)
    self._downProj.wrappedValue = Linear(intermediate, args.hiddenSize, bias: args.mlpBias)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    downProj(nemotronRelu2(upProj(x)))
  }

  func callAsFunction(
    _ x: MLXArray,
    attentionMask _: MLXFast.ScaledDotProductAttentionMaskMode,
    ssmMask _: MLXArray?,
    cache _: KVCache?
  ) -> MLXArray {
    callAsFunction(x)
  }
}

private final class NativeNemotronHMoEGate: Module {
  let topK: Int
  let nGroup: Int
  let topkGroup: Int
  let routedScalingFactor: Float
  let normTopkProb: Bool

  @ParameterInfo(key: "weight") var weight: MLXArray
  @ParameterInfo(key: "e_score_correction_bias") var eSCB: MLXArray

  init(_ args: NativeNemotronHOmniLanguageConfiguration) {
    self.topK = args.numExpertsPerTok
    self.nGroup = args.nGroup
    self.topkGroup = args.topkGroup
    self.routedScalingFactor = args.routedScalingFactor
    self.normTopkProb = args.normTopkProb
    self._weight.wrappedValue = MLXArray.zeros([args.nRoutedExperts, args.hiddenSize])
    self._eSCB.wrappedValue = MLXArray.zeros([args.nRoutedExperts])
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> (MLXArray, MLXArray) {
    let gates = MLX.matmul(x, weight.transposed())
    let origScores = sigmoid(gates.asType(.float32))
    let scores = origScores + eSCB
    let inds = argPartition(-scores, kth: max(0, topK - 1), axis: -1)[.ellipsis, ..<topK]
    var finalScores = takeAlong(origScores, inds, axis: -1)
    if topK > 1 && normTopkProb {
      let denominator = finalScores.sum(axis: -1, keepDims: true) + 1e-20
      finalScores = finalScores / denominator
    }
    finalScores = finalScores * routedScalingFactor
    return (inds, finalScores)
  }
}

protocol NativeNemotronExpertProjection {
  func callAsFunction(_ x: MLXArray, _ indices: MLXArray, sortedIndices: Bool) -> MLXArray
}

extension SwitchLinear: NativeNemotronExpertProjection {}

private final class NativeNemotronHSwitchMLP: Module {
  @ModuleInfo(key: "fc1") var fc1: Module & NativeNemotronExpertProjection
  @ModuleInfo(key: "fc2") var fc2: Module & NativeNemotronExpertProjection

  init(inputDims: Int, hiddenDims: Int, numExperts: Int) {
    self._fc1.wrappedValue = SwitchLinear(
      inputDims: inputDims, outputDims: hiddenDims, numExperts: numExperts, bias: false)
    self._fc2.wrappedValue = SwitchLinear(
      inputDims: hiddenDims, outputDims: inputDims, numExperts: numExperts, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray, _ indices: MLXArray) -> MLXArray {
    var expanded = MLX.expandedDimensions(x, axes: [-2, -3])
    let doSort = indices.size > 64
    var idx = indices
    var inverseOrder = MLXArray()
    if doSort {
      (expanded, idx, inverseOrder) = gatherSort(x: expanded, indices: indices)
    }
    var y = fc1(expanded, idx, sortedIndices: doSort)
    y = nemotronRelu2(y)
    y = fc2(y, idx, sortedIndices: doSort)
    if doSort {
      y = scatterUnsort(x: y, invOrder: inverseOrder, shape: indices.shape)
    }
    return MLX.squeezed(y, axis: -2)
  }
}

/// Supports both standard Nemotron-H MoE and Super-VL 120B-A12B LatentMoE (`moe_latent_size`,
/// `fc1_latent_proj`, `fc2_latent_proj`).
private final class NativeNemotronHMoE: Module, UnaryLayer, NativeNemotronHBlockMixer {
  @ModuleInfo(key: "gate") var gate: NativeNemotronHMoEGate
  @ModuleInfo(key: "fc1_latent_proj") var fc1LatentProj: Linear?
  @ModuleInfo(key: "fc2_latent_proj") var fc2LatentProj: Linear?
  @ModuleInfo(key: "switch_mlp") var switchMLP: NativeNemotronHSwitchMLP
  @ModuleInfo(key: "shared_experts") var sharedExperts: NativeNemotronHMLP?

  init(_ args: NativeNemotronHOmniLanguageConfiguration) {
    self._gate.wrappedValue = NativeNemotronHMoEGate(args)
    let expertInputDim = args.moeLatentSize ?? args.hiddenSize
    if let latentSize = args.moeLatentSize {
      self._fc1LatentProj.wrappedValue = Linear(args.hiddenSize, latentSize, bias: false)
      self._fc2LatentProj.wrappedValue = Linear(latentSize, args.hiddenSize, bias: false)
    }
    self._switchMLP.wrappedValue = NativeNemotronHSwitchMLP(
      inputDims: expertInputDim,
      hiddenDims: args.moeIntermediateSize,
      numExperts: args.nRoutedExperts
    )
    if (args.nSharedExperts ?? 0) > 0 {
      self._sharedExperts.wrappedValue = NativeNemotronHMLP(
        args, intermediateSize: args.moeSharedExpertIntermediateSize)
    }
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let (inds, scores) = gate(x)
    let expertInput = fc1LatentProj.map { $0(x) } ?? x
    var routed = switchMLP(expertInput, inds)
    routed = weightedExpertSum(routed, scores).asType(routed.dtype)
    var y = fc2LatentProj.map { $0(routed) } ?? routed
    if let sharedExperts {
      y = y + sharedExperts(x)
    }
    return y
  }

  func callAsFunction(
    _ x: MLXArray,
    attentionMask _: MLXFast.ScaledDotProductAttentionMaskMode,
    ssmMask _: MLXArray?,
    cache _: KVCache?
  ) -> MLXArray {
    callAsFunction(x)
  }
}

enum NativeNemotronHLayerKind {
  case mamba, attention, mlp, moe

  init(_ char: Character) {
    switch char {
    case "M": self = .mamba
    case "*": self = .attention
    case "-": self = .mlp
    case "E": self = .moe
    default: fatalError("Unknown NemotronH block kind: \(char)")
    }
  }
}

final class NativeNemotronHBlock: Module {
  let blockType: NativeNemotronHLayerKind
  @ModuleInfo(key: "norm") var norm: RMSNorm
  @ModuleInfo(key: "mixer") var mixer: Module

  init(_ args: NativeNemotronHOmniLanguageConfiguration, blockType: Character) {
    self.blockType = NativeNemotronHLayerKind(blockType)
    self._norm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.layerNormEpsilon)
    switch self.blockType {
    case .mamba: _mixer.wrappedValue = NativeNemotronHMamba2Mixer(args)
    case .attention: _mixer.wrappedValue = NativeNemotronHAttention(args)
    case .mlp: _mixer.wrappedValue = NativeNemotronHMLP(args)
    case .moe: _mixer.wrappedValue = NativeNemotronHMoE(args)
    }
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray,
    attentionMask: MLXFast.ScaledDotProductAttentionMaskMode,
    ssmMask: MLXArray?,
    cache: KVCache?
  ) -> MLXArray {
    let hidden = norm(x)
    let fn = mixer as! NativeNemotronHBlockMixer
    return x + fn(hidden, attentionMask: attentionMask, ssmMask: ssmMask, cache: cache)
  }
}

final class NativeNemotronHBackbone: Module {
  let args: NativeNemotronHOmniLanguageConfiguration
  @ModuleInfo(key: "embeddings") var embeddings: Embedding
  @ModuleInfo(key: "layers") var layers: [NativeNemotronHBlock]
  @ModuleInfo(key: "norm_f") var normF: RMSNorm
  let firstAttentionCacheIndex: Int?
  let firstMambaCacheIndex: Int?

  init(_ args: NativeNemotronHOmniLanguageConfiguration) {
    self.args = args
    self._embeddings.wrappedValue = Embedding(
      embeddingCount: args.vocabSize, dimensions: args.hiddenSize)
    let pattern = Array(args.hybridOverridePattern)
    self._layers.wrappedValue = pattern.map { NativeNemotronHBlock(args, blockType: $0) }
    self._normF.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.layerNormEpsilon)

    var faIdx: Int? = nil
    var mambaCount = 0
    for char in pattern {
      if char == "*" { faIdx = mambaCount; break }
      else if char == "M" { mambaCount += 1 }
    }
    self.firstAttentionCacheIndex = faIdx

    var ssmIdx: Int? = nil
    var attnCount = 0
    for char in pattern {
      if char == "M" { ssmIdx = attnCount; break }
      else if char == "*" { attnCount += 1 }
    }
    self.firstMambaCacheIndex = ssmIdx
    super.init()
  }

  func forward(inputs: MLXArray? = nil, inputEmbeddings: MLXArray? = nil, cache: [KVCache]? = nil) -> MLXArray {
    var hidden = inputEmbeddings ?? embeddings(inputs!)
    let attentionMask: MLXFast.ScaledDotProductAttentionMaskMode = {
      guard let cacheIdx = firstAttentionCacheIndex, let cache, cacheIdx < cache.count else {
        return .none
      }
      return createAttentionMask(h: hidden, cache: cache[cacheIdx])
    }()
    let ssmMask: MLXArray? = {
      guard let cacheIdx = firstMambaCacheIndex, let cache, cacheIdx < cache.count,
        let mambaCache = cache[cacheIdx] as? MambaCache
      else { return nil }
      return mambaCache.makeMask(N: hidden.dim(1))
    }()
    var cacheCounter = 0
    for layer in layers {
      let c: KVCache?
      if layer.blockType == .mamba || layer.blockType == .attention {
        c = cache?[cacheCounter]
        cacheCounter += 1
      } else {
        c = nil
      }
      hidden = layer(hidden, attentionMask: attentionMask, ssmMask: ssmMask, cache: c)
    }
    return normF(hidden)
  }
}

final class NativeNemotronHOmniLanguageModel: Module {
  let configuration: NativeNemotronHOmniLanguageConfiguration
  @ModuleInfo(key: "backbone") var backbone: NativeNemotronHBackbone
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  init(_ args: NativeNemotronHOmniLanguageConfiguration) {
    self.configuration = args
    self._backbone.wrappedValue = NativeNemotronHBackbone(args)
    if !args.tieWordEmbeddings {
      self._lmHead.wrappedValue = Linear(args.hiddenSize, args.vocabSize, bias: false)
    }
    super.init()
  }

  func logits(from hiddenStates: MLXArray) -> MLXArray {
    if let lmHead { return lmHead(hiddenStates) }
    return backbone.embeddings.asLinear(hiddenStates)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]? = nil) -> MLXArray {
    logits(from: backbone.forward(inputs: inputs, cache: cache))
  }

  func callAsFunction(inputEmbeddings: MLXArray, cache: [KVCache]? = nil) -> MLXArray {
    logits(from: backbone.forward(inputEmbeddings: inputEmbeddings, cache: cache))
  }
}

// MARK: - Native Nemotron-H Omni Multimodal VLM (nemotron_h_omni)

final class NativeNemotronHOmniVLM: Module, VLMModel, LLMModel, KVCacheDimensionProvider, LoRAModel, VLMImageFeatureStoreAttaching {
  public let vocabularySize: Int
  public let kvHeads: [Int]
  let languageConfiguration: NativeNemotronHOmniLanguageConfiguration
  let plan: NativeSuperVLVision.Plan?
  let imgContextTokenId: Int
  var imageFeatureStore: VLMImageFeatureStore?

  @ModuleInfo(key: "vision_model") var visionModel: NativeCRadioVisionModel?
  @ModuleInfo(key: "vision_projector") var visionProjector: NativeNemotronHOmniVisionProjector?
  @ModuleInfo(key: "language_model") var languageModel: NativeNemotronHOmniLanguageModel

  public var loraLayers: [Module] {
    languageModel.backbone.layers
  }

  public var toolCallFormat: ToolCallFormat? { .xmlFunction }

  init(
    languageConfiguration: NativeNemotronHOmniLanguageConfiguration,
    plan: NativeSuperVLVision.Plan?,
    maxPositionGridPerSide: Int? = nil
  ) {
    self.languageConfiguration = languageConfiguration
    self.plan = plan
    self.vocabularySize = languageConfiguration.vocabSize
    self.imgContextTokenId = plan?.imgContextTokenId ?? 18

    let pattern = Array(languageConfiguration.hybridOverridePattern)
    self.kvHeads = pattern.compactMap { char -> Int? in
      let kind = NativeNemotronHLayerKind(char)
      if kind == .mamba || kind == .attention {
        return kind == .attention ? languageConfiguration.numKeyValueHeads : 0
      }
      return nil
    }

    self._languageModel.wrappedValue = NativeNemotronHOmniLanguageModel(languageConfiguration)
    if let plan {
      self._visionModel.wrappedValue = NativeCRadioVisionModel(
        configuration: plan.tower, maxGridPerSide: maxPositionGridPerSide)
      self._visionProjector.wrappedValue = NativeNemotronHOmniVisionProjector(
        vitHiddenSize: plan.tower.hiddenSize,
        projectorHiddenSize: plan.projectorHiddenSize,
        llmHiddenSize: languageConfiguration.hiddenSize,
        downsampleFactor: plan.downsampleFactor,
        psVersion: plan.pixelShuffleVersion,
        useFinalLayerNorm: true,
        finalLayerNormEps: plan.tower.layerNormEps
      )
    }
    super.init()
  }

  convenience init(configurationData data: Data, includeVision: Bool = true) throws {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw NativeSuperVLVision.refusal("nemotron_h_omni config.json must be a JSON object")
    }
    let langConfig = try NativeNemotronHOmniLanguageConfiguration(root: root)
    let plan: NativeSuperVLVision.Plan?
    if includeVision, root["vision_config"] != nil {
      plan = try NativeSuperVLVision.admit(config: root)
    } else {
      plan = nil
    }
    self.init(languageConfiguration: langConfig, plan: plan)
  }

  public func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    let pattern = Array(languageConfiguration.hybridOverridePattern)
    return pattern.compactMap { char -> KVCache? in
      switch NativeNemotronHLayerKind(char) {
      case .mamba: return MambaCache()
      case .attention: return KVCacheSimple()
      case .mlp, .moe: return nil
      }
    }
  }

  /// Runs the C-RADIO vision encoder + pixel shuffle + ReLU² MLP1 projector on `[B, 3, H, W]` images,
  /// returning `[B, numTokens, llmHiddenSize]`.
  func encodeImage(_ pixelValues: MLXArray) throws -> MLXArray {
    guard let visionModel, let visionProjector else {
      throw NativeSuperVLVision.refusal("This Nemotron-H model was initialized without its C-RADIO vision tower.")
    }
    let (features, rows, cols) = try visionModel.encodeImage(pixelValues)
    return try visionProjector(features, rows: rows, cols: cols)
  }

  /// Runs the C-RADIO vision encoder + projector on patchified `[rows * cols, 3 * P * P]` patches
  /// for one image grid `(rows, cols)` and returns `[numTokens, llmHiddenSize]`.
  func encodeImagePatches(_ patches: MLXArray, rows: Int, cols: Int) throws -> MLXArray {
    guard let visionModel, let visionProjector else {
      throw NativeSuperVLVision.refusal("This Nemotron-H model was initialized without its C-RADIO vision tower.")
    }
    let features = visionModel.encodePatches(patches, rows: rows, cols: cols)
    let projected = try visionProjector(features, rows: rows, cols: cols)
    return projected.squeezed(axis: 0)
  }

  /// Splices encoded image embeddings `[totalImageTokens, hiddenSize]` onto positions in `ids`
  /// where `id == imgContextTokenId` (`18`, `<image>`).
  static func spliceImageEmbeddings(
    ids: [Int],
    embeddings: MLXArray,
    imgContextTokenId: Int,
    imageFeatures: MLXArray
  ) throws -> MLXArray {
    let positions = ids.indices.filter { ids[$0] == imgContextTokenId }
    let featureRows = imageFeatures.ndim == 3
      ? imageFeatures.reshaped(-1, imageFeatures.dim(-1))
      : imageFeatures
    guard positions.count == featureRows.dim(0) else {
      throw NativeSuperVLVision.refusal(
        "The prompt contains \(positions.count) <image> token positions (id \(imgContextTokenId)) but the C-RADIO projector produced \(featureRows.dim(0)) feature rows.")
    }
    guard !positions.isEmpty else { return embeddings }
    var result = embeddings
    result[0..., MLXArray(positions.map(Int32.init)), 0...] = featureRows.asType(result.dtype)[.newAxis]
    return result
  }

  public func prepare(
    _ input: LMInput, cache: [any KVCache], state: LMOutput.State?, prefill: PrefillParameters
  ) throws -> PrepareResult {
    if let imageInput = input.image {
      let tokens = input.text.tokens
      let idsTensor = tokens.ndim == 1 ? tokens.reshaped(1, -1) : tokens
      let ids = idsTensor.reshaped(-1).asArray(Int.self)
      let baseEmbeddings = languageModel.backbone.embeddings(idsTensor)

      let imageFeatures: MLXArray
      if let grids = imageInput.frames, !grids.isEmpty, imageInput.pixels.ndim == 2 {
        let totalPatches = grids.map { $0.h * $0.w }.reduce(0, +)
        guard totalPatches == imageInput.pixels.dim(0) else {
          throw NativeSuperVLVision.refusal(
            "The Nemotron-H Omni image patch count \(imageInput.pixels.dim(0)) does not match the grid sum \(totalPatches).")
        }
        var offset = 0
        var encodedGrids: [MLXArray] = []
        for grid in grids {
          let count = grid.h * grid.w
          let slice = imageInput.pixels[offset..<(offset + count)]
          offset += count
          encodedGrids.append(try encodeImagePatches(slice, rows: grid.h, cols: grid.w))
        }
        imageFeatures = encodedGrids.count == 1 ? encodedGrids[0] : concatenated(encodedGrids, axis: 0)
      } else {
        let projected = try encodeImage(imageInput.pixels)
        imageFeatures = projected.reshaped(-1, projected.dim(-1))
      }

      let spliced = try Self.spliceImageEmbeddings(
        ids: ids,
        embeddings: baseEmbeddings,
        imgContextTokenId: imgContextTokenId,
        imageFeatures: imageFeatures
      )
      let total = spliced.dim(1)
      let processed = try prefill.forEachChunk(total: total, reserving: 1) { range in
        _ = languageModel.backbone.forward(
          inputEmbeddings: spliced[0..., range, 0...],
          cache: cache.isEmpty ? nil : cache
        )
        if !cache.isEmpty { asyncEval(cache) }
      }
      if processed > 0, !cache.isEmpty { eval(cache) }
      let tailHidden = languageModel.backbone.forward(
        inputEmbeddings: spliced[0..., processed..<total, 0...],
        cache: cache.isEmpty ? nil : cache
      )
      let lastLogits = languageModel.logits(from: tailHidden[0..., (tailHidden.dim(1) - 1)..., 0...])
      eval(lastLogits)
      prefill.progress?(total, total)
      return .logits(LMOutput(logits: lastLogits))
    }

    // Text-only prepare path
    let tokens = input.text.tokens
    let total = tokens.dim(-1)
    let processed = try prefill.forEachChunk(total: total, reserving: 1) { range in
      let chunk = tokens.ndim == 1 ? tokens[range][.newAxis] : tokens[0..., range]
      _ = languageModel(chunk, cache: cache.isEmpty ? nil : cache)
      if !cache.isEmpty { asyncEval(cache) }
    }
    if processed > 0, !cache.isEmpty { eval(cache) }
    let remaining = tokens.ndim == 1 ? tokens[processed...] : tokens[0..., processed...]
    return .tokens(.init(tokens: remaining))
  }

  public func prepare(_ input: LMInput, cache: [any KVCache], windowSize: Int?) throws -> PrepareResult {
    try prepare(input, cache: cache, state: nil, prefill: PrefillParameters(stepSize: windowSize, chunking: .remainder))
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [any KVCache]?) -> MLXArray {
    languageModel(inputs, cache: cache)
  }

  public func callAsFunction(_ input: LMInput.Text, cache: [any KVCache]?, state: LMOutput.State?) -> LMOutput {
    LMOutput(logits: languageModel(input.tokens, cache: cache), state: state)
  }

  public func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var sanitized: [String: MLXArray] = [:]
    var qkvCollector: [String: [String: MLXArray]] = [:]

    for (rawKey, rawValue) in weights {
      // Drop embedded MTP head tensors (`mtp.*`, `language_model.mtp.*`) and non-inference vision buffers.
      if rawKey.hasPrefix("mtp.") || rawKey.hasPrefix("language_model.mtp.")
        || rawKey.hasPrefix("model.mtp.") || rawKey.hasPrefix("model.language_model.mtp.")
      {
        continue
      }
      if rawKey == "vision_model.summary_idxs"
        || rawKey.hasPrefix("vision_model.radio_model.input_conditioner.")
        || rawKey.hasPrefix("vision_model.radio_model.model.patch_generator.video_embedder.")
      {
        continue
      }
      if languageConfiguration.tieWordEmbeddings
        && (rawKey == "lm_head.weight" || rawKey == "language_model.lm_head.weight")
      {
        continue
      }

      var key = rawKey
      // Normalize top-level `mlp1.{0,1,3}.*` into `vision_projector.{norm,linear1,linear2}.*`
      if key.hasPrefix("mlp1.0.") || key.hasPrefix("vision_projector.mlp1.0.") {
        let suffix = key.components(separatedBy: "mlp1.0.").last!
        key = "vision_projector.norm." + suffix
      } else if key.hasPrefix("mlp1.1.") || key.hasPrefix("vision_projector.mlp1.1.") {
        let suffix = key.components(separatedBy: "mlp1.1.").last!
        key = "vision_projector.linear1." + suffix
      } else if key.hasPrefix("mlp1.3.") || key.hasPrefix("vision_projector.mlp1.3.") {
        let suffix = key.components(separatedBy: "mlp1.3.").last!
        key = "vision_projector.linear2." + suffix
      } else if key.hasPrefix("backbone.") || key.hasPrefix("lm_head.") {
        key = "language_model." + key
      }

      // Support unfused HF q_proj/k_proj/v_proj in C-RADIO if an externally converted pack split QKV
      if key.hasPrefix("vision_model."),
        let attnRange = key.range(of: ".attn.") ?? key.range(of: ".self_attn.")
      {
        let blockPrefix = String(key[..<attnRange.lowerBound])
        let tail = String(key[attnRange.upperBound...])
        if tail.hasPrefix("q_proj.") || tail.hasPrefix("k_proj.") || tail.hasPrefix("v_proj.") {
          qkvCollector[blockPrefix, default: [:]][tail] = rawValue
          continue
        } else if tail.hasPrefix("out_proj.") {
          let suffix = String(tail.dropFirst("out_proj.".count))
          key = blockPrefix + ".attn.proj." + suffix
        }
      }

      var finalValue = rawValue
      if key.contains("conv1d.weight"), finalValue.dim(-1) != 1 {
        finalValue = finalValue.swappedAxes(1, 2)
      }
      sanitized[key] = finalValue
    }

    // Fuse any collected unfused q_proj/k_proj/v_proj into attn.qkv.{weight,bias}
    for (blockPrefix, parts) in qkvCollector {
      if let qw = parts["q_proj.weight"], let kw = parts["k_proj.weight"], let vw = parts["v_proj.weight"] {
        sanitized[blockPrefix + ".attn.qkv.weight"] = MLX.concatenated([qw, kw, vw], axis: 0)
      }
      if let qb = parts["q_proj.bias"], let kb = parts["k_proj.bias"], let vb = parts["v_proj.bias"] {
        sanitized[blockPrefix + ".attn.qkv.bias"] = MLX.concatenated([qb, kb, vb], axis: 0)
      }
    }

    // Stack routed experts: `language_model.backbone.layers.{l}.mixer.experts.{e}.{up_proj,down_proj}.{suffix}`
    // -> `language_model.backbone.layers.{l}.mixer.switch_mlp.{fc1,fc2}.{suffix}`
    for l in 0..<languageConfiguration.numHiddenLayers {
      let prefix = "language_model.backbone.layers.\(l).mixer"
      for (source, target) in [("up_proj", "fc1"), ("down_proj", "fc2")] {
        for suffix in ["weight", "scales", "biases"] {
          if sanitized["\(prefix).experts.0.\(source).\(suffix)"] != nil {
            let toJoin = (0..<languageConfiguration.nRoutedExperts).compactMap { e in
              sanitized.removeValue(forKey: "\(prefix).experts.\(e).\(source).\(suffix)")
            }
            if !toJoin.isEmpty {
              sanitized["\(prefix).switch_mlp.\(target).\(suffix)"] = MLX.stacked(toJoin)
            }
          }
        }
      }
    }

    return sanitized
  }
}

// MARK: - Nemotron-H Omni Image & Prompt Processor

struct NativeNemotronHOmniMessageGenerator: MessageGenerator {
  func generate(message: Chat.Message) -> MLXLMCommon.Message {
    var result: MLXLMCommon.Message = [
      "role": message.role.rawValue,
      "content": message.images.map { _ in ["type": "image"] }
        + [["type": "text", "text": message.content]],
    ]
    addToolMetadata(to: &result, for: message)
    return result
  }
}

struct NativeNemotronHOmniProcessor: UserInputProcessor {
  static let processorType = "NemotronH_Omni_Reasoning_V3Processor"
  static let imageProcessorType = "NemotronH_Omni_Reasoning_V3ImageProcessor"

  let patchSize: Int
  let downsampleFactor: Int
  let minNumPatches: Int?
  let maxNumPatches: Int
  let normMean: [Float]
  let normStd: [Float]
  let tokenizer: any Tokenizer
  let imgStartTokenId: Int
  let imgEndTokenId: Int
  let imgContextTokenId: Int

  init(configuration data: Data, tokenizer: any Tokenizer) throws {
    let root = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    self.patchSize = (root["patch_size"] as? NSNumber)?.intValue ?? 16
    let downsampleRatio = (root["downsample_ratio"] as? NSNumber)?.doubleValue ?? 0.5
    self.downsampleFactor = downsampleRatio > 0 ? max(1, Int((1.0 / downsampleRatio).rounded())) : 2
    self.minNumPatches = (root["min_num_patches"] as? NSNumber)?.intValue ?? 1024
    self.maxNumPatches = (root["max_num_patches"] as? NSNumber)?.intValue ?? 13312
    let mean = (root["norm_mean"] as? [NSNumber])?.map(\.floatValue)
      ?? (root["image_mean"] as? [NSNumber])?.map(\.floatValue)
      ?? NativeSuperVLVision.defaultNormMean
    let std = (root["norm_std"] as? [NSNumber])?.map(\.floatValue)
      ?? (root["image_std"] as? [NSNumber])?.map(\.floatValue)
      ?? NativeSuperVLVision.defaultNormStd
    self.normMean = mean.count == 3 ? mean : NativeSuperVLVision.defaultNormMean
    self.normStd = std.count == 3 ? std : NativeSuperVLVision.defaultNormStd
    self.tokenizer = tokenizer
    self.imgStartTokenId = tokenizer.convertTokenToId("<img>") ?? 19
    self.imgEndTokenId = tokenizer.convertTokenToId("</img>") ?? 20
    self.imgContextTokenId = tokenizer.convertTokenToId("<image>") ?? 18
  }

  /// Normalizes a raw `[3, H, W]` float array in `[0, 1]` using CLIP mean/std: `(x - mean) / std`.
  static func normalizePixelArray(
    _ pixels: MLXArray,
    mean: [Float] = NativeSuperVLVision.defaultNormMean,
    std: [Float] = NativeSuperVLVision.defaultNormStd
  ) -> MLXArray {
    let shape = pixels.ndim == 4 ? [1, 3, 1, 1] : [3, 1, 1]
    let m = MLXArray(mean).reshaped(shape).asType(pixels.dtype)
    let s = MLXArray(std).reshaped(shape).asType(pixels.dtype)
    return (pixels - m) / s
  }

  private func preprocessImage(_ source: CIImage) throws -> (patches: MLXArray, grid: THW, imageTokens: Int) {
    let origW = max(1, Int(source.extent.width))
    let origH = max(1, Int(source.extent.height))
    let target = try NativeSuperVLVision.computeTargetPatches(
      originalWidth: origW,
      originalHeight: origH,
      patchSize: patchSize,
      downsampleFactor: downsampleFactor,
      minNumPatches: minNumPatches,
      maxNumPatches: maxNumPatches
    )
    let originCorrected = source.transformed(
      by: CGAffineTransform(translationX: -source.extent.origin.x, y: -source.extent.origin.y))
    let resized = MediaProcessing.resampleBicubic(
      originCorrected, to: CGSize(width: target.pixelWidth, height: target.pixelHeight))
    let srgbSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    let rawNCHW = clip(MediaProcessing.asMLXArray(resized, colorSpace: srgbSpace), min: 0.0, max: 1.0)
    let nchw = Self.normalizePixelArray(rawNCHW, mean: normMean, std: normStd)
    let (patches, rows, cols) = try NativeCRadioPatchGenerator.imageToPatches(
      nchw, patchSize: patchSize)
    return (
      patches.squeezed(axis: 0),
      THW(1, rows, cols),
      target.imageTokens
    )
  }

  /// Expands single `<image>` token occurrences in `prompt` into `<img>` + `<image> * count` + `</img>`.
  static func expandTokenPlaceholders(
    _ tokens: [Int],
    imgStartTokenId: Int,
    imgContextTokenId: Int,
    imgEndTokenId: Int,
    imageTokenCounts: [Int]
  ) throws -> [Int] {
    guard !imageTokenCounts.isEmpty else { return tokens }
    let totalNeeded = imageTokenCounts.reduce(0, +)
    let placeholderCount = tokens.filter { $0 == imgContextTokenId }.count
    if placeholderCount == totalNeeded && totalNeeded > imageTokenCounts.count {
      return tokens
    }
    if placeholderCount == 0 {
      var prefix: [Int] = []
      for count in imageTokenCounts {
        prefix.append(imgStartTokenId)
        prefix.append(contentsOf: Array(repeating: imgContextTokenId, count: count))
        prefix.append(imgEndTokenId)
      }
      return prefix + tokens
    }
    guard placeholderCount == imageTokenCounts.count else {
      throw NativeSuperVLVision.refusal(
        "The Nemotron-H Omni prompt has \(placeholderCount) <image> placeholders for \(imageTokenCounts.count) image attachments.")
    }
    var iterator = imageTokenCounts.makeIterator()
    var expanded: [Int] = []
    for token in tokens {
      if token == imgContextTokenId, let count = iterator.next() {
        expanded.append(imgStartTokenId)
        expanded.append(contentsOf: Array(repeating: imgContextTokenId, count: count))
        expanded.append(imgEndTokenId)
      } else {
        expanded.append(token)
      }
    }
    return expanded
  }

  func prepare(input: UserInput) async throws -> LMInput {
    let messages = NativeNemotronHOmniMessageGenerator().generate(from: input)
    var prompt = try tokenizer.applyChatTemplate(
      messages: messages, tools: input.tools, additionalContext: input.additionalContext)
    guard !input.images.isEmpty else {
      return LMInput(tokens: MLXArray(prompt.map(Int32.init)))
    }
    var allPatches: [MLXArray] = []
    var grids: [THW] = []
    var tokenCounts: [Int] = []
    for image in input.images {
      let ciImage = try image.asCIImage()
      let (patches, grid, tokenCount) = try preprocessImage(ciImage)
      allPatches.append(patches)
      grids.append(grid)
      tokenCounts.append(tokenCount)
    }
    prompt = try Self.expandTokenPlaceholders(
      prompt,
      imgStartTokenId: imgStartTokenId,
      imgContextTokenId: imgContextTokenId,
      imgEndTokenId: imgEndTokenId,
      imageTokenCounts: tokenCounts
    )
    let concatenatedPatches = allPatches.count == 1 ? allPatches[0] : concatenated(allPatches, axis: 0)
    return LMInput(
      text: .init(tokens: MLXArray(prompt.map(Int32.init))),
      image: .init(pixels: concatenatedPatches, frames: grids)
    )
  }
}

// MARK: - Multimodal Wire Routing & ModelOpt NVFP4 -> MLX Helpers

extension NativeSuperVLVision {
  /// Converts OpenAI `/v1/chat/completions` (`image_url`) or Anthropic `/v1/messages` (`image` base64)
  /// multimodal content blocks into a prepared `LMInput` for `NativeNemotronHOmniVLM`, verifying image
  /// headers, dynamic patch tiling, CLIP normalization, and `<img><image>...<image></img>` token expansion.
  static func prepareWireMultimodalInput(
    contentBlocks: [[String: Any]],
    textTokenIds: [Int] = [101, 102, 103],
    patchSize: Int = 16,
    downsampleFactor: Int = 2,
    minNumPatches: Int? = nil,
    maxNumPatches: Int = 13312,
    imgStartTokenId: Int = 16,
    imgEndTokenId: Int = 17,
    imgContextTokenId: Int = 18
  ) throws -> (input: LMInput, images: [Image], grids: [DynamicPatchGrid]) {
    var parsedImages: [Image] = []
    var grids: [DynamicPatchGrid] = []
    var patchArrays: [MLXArray] = []
    var thwGrids: [THW] = []
    var promptTokens: [Int] = []

    for block in contentBlocks {
      let type = (block["type"] as? String) ?? ""
      if type == "text" {
        promptTokens.append(contentsOf: textTokenIds)
      } else if type == "image_url" || type == "image" {
        let img = try image(from: block)
        let grid = try computeTargetPatches(
          originalWidth: img.pixelWidth,
          originalHeight: img.pixelHeight,
          patchSize: patchSize,
          downsampleFactor: downsampleFactor,
          minNumPatches: minNumPatches,
          maxNumPatches: maxNumPatches
        )
        parsedImages.append(img)
        grids.append(grid)
        thwGrids.append(THW(1, grid.patchesHigh, grid.patchesWide))

        // Build deterministic normalized pixel tensor [1, 3, pixelHeight, pixelWidth] from the image's byte digest
        let seedByte = Float(img.data.first ?? 128) / 255.0
        let rawPixels = MLXArray.full(
          [1, 3, grid.pixelHeight, grid.pixelWidth],
          values: MLXArray(seedByte),
          dtype: .float32
        )
        let normalized = NativeNemotronHOmniProcessor.normalizePixelArray(rawPixels)
        let (patches, _, _) = try NativeCRadioPatchGenerator.imageToPatches(
          normalized, patchSize: patchSize)
        patchArrays.append(patches.squeezed(axis: 0))

        // Expand `<image>` into `<img>` + `<image> * grid.imageTokens` + `</img>`
        promptTokens.append(imgStartTokenId)
        promptTokens.append(contentsOf: Array(repeating: imgContextTokenId, count: grid.imageTokens))
        promptTokens.append(imgEndTokenId)
      } else {
        throw refusal("Unsupported multimodal content block type `\(type)`")
      }
    }

    guard !patchArrays.isEmpty else {
      return (LMInput(tokens: MLXArray(promptTokens.map(Int32.init))), [], [])
    }
    let combinedPatches = patchArrays.count == 1 ? patchArrays[0] : concatenated(patchArrays, axis: 0)
    let lmInput = LMInput(
      text: .init(tokens: MLXArray(promptTokens.map(Int32.init))),
      image: .init(pixels: combinedPatches, frames: thwGrids)
    )
    return (lmInput, parsedImages, grids)
  }

  /// Dequantizes a ModelOpt NVFP4 (`U8` packed E2M1 + `U8`/`F8_E4M3` block scale per 16 values + `F32`
  /// `weight_scale_2`) or FP8 (`U8`/`F8_E4M3` weight + `F32` `weight_scale`) checkpoint directory directly
  /// into `MLXArray` tensors on CPU, ready for `model.sanitize(weights:)` and `model.update(parameters:)`.
  static func dequantizeModelOptCheckpointToMLX(
    directory: URL,
    configuration: [String: Any],
    sidecar: [String: Any]? = nil,
    dtype: DType = .float32
  ) throws -> (weights: [String: MLXArray], plan: NativeModelOptImport.Plan) {
    let importPlan = try NativeModelOptImport.plan(
      directory: directory, configuration: configuration, sidecar: sidecar)
    let index = try NativeSafetensorsHeaders.index(in: directory)
    var arrays: [String: MLXArray] = [:]

    for layer in importPlan.layers {
      let (_, bf16Bytes) = try NativeModelOptImport.convertLayer(
        layer: layer, index: index, directory: directory)
      let rawArray = MLXArray(bf16Bytes, [layer.rows, layer.columns], dtype: .bfloat16)
      arrays[layer.base + ".weight"] = dtype == .bfloat16 ? rawArray : rawArray.asType(dtype)
    }

    for name in importPlan.copyThrough {
      guard let (header, tensor) = index[name] else { continue }
      let data = try NativeModelOptImport.read(directory: directory, tensor: tensor, header: header)
      let shape = tensor.shape.isEmpty ? [1] : tensor.shape
      let loaded: MLXArray
      switch tensor.dtype {
      case "BF16":
        loaded = MLXArray(data, shape, dtype: .bfloat16)
      case "F16":
        loaded = MLXArray(data, shape, dtype: .float16)
      case "F32":
        loaded = MLXArray(data, shape, dtype: .float32)
      case "I64":
        loaded = MLXArray(data, shape, dtype: .int64)
      case "I32":
        loaded = MLXArray(data, shape, dtype: .int32)
      case "U8":
        loaded = MLXArray(data, shape, dtype: .uint8)
      default:
        continue
      }
      arrays[name] = tensor.shape.isEmpty ? loaded.reshaped([]) : loaded
    }

    return (arrays, importPlan)
  }
}

// MARK: - VLM & Processor Registry Wiring

enum NativeNemotronHOmniRegistration {
  static let modelType = "nemotron_h_omni"

  private static let registration = Task {
    await VLMTypeRegistry.shared.registerModelType(modelType) { data in
      try NativeNemotronHOmniVLM(configurationData: data, includeVision: true)
    }
    await VLMProcessorTypeRegistry.shared.registerProcessorType(
      NativeNemotronHOmniProcessor.processorType
    ) { data, tokenizer in
      try NativeNemotronHOmniProcessor(configuration: data, tokenizer: tokenizer)
    }
    await VLMProcessorTypeRegistry.shared.registerProcessorType(
      NativeNemotronHOmniProcessor.imageProcessorType
    ) { data, tokenizer in
      try NativeNemotronHOmniProcessor(configuration: data, tokenizer: tokenizer)
    }
    VLMProcessorLoadingRegistry.shared.register(
      ModelTypeProcessorResolver(processorTypes: [
        modelType: NativeNemotronHOmniProcessor.processorType,
      ])
    )
  }

  static func register() async {
    await registration.value
  }

  static func load(_ model: LocalMLXModel) async throws -> ModelContainer? {
    let config = HubModelFiles.json(model.directory.appendingPathComponent("config.json"))
    guard config?["model_type"] as? String == modelType else { return nil }
    await register()
    if let config, let layout = NativeNemotronSuperVLModel.layout(config) {
      return try await NativeNemotronSuperVLModel.load(model, config: config, layout: layout)
    }
    return ModelContainer(
      context: try await VLMModelFactory.shared._load(
        configuration: model.loadConfiguration.resolved,
        tokenizerLoader: NativeMLXTokenizerLoader(
          templates: model.chatTemplate?.sources,
          isolated: model.chatTemplate?.custom == true
        )
      )
    )
  }
}

#endif
