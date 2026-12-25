// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Native PE-Lang 23-layer Vision Tower (`inkling2_vision`) and multimodal VLM wrapper for Thinking
// Machines Lab Inkling-2 checkpoints (`specs/orvlet-engine-inkling-family.md`):
// - Exact `-1.0` border padding in `0..255` pixel space aligned to `native_patch_size * adapter_merge_size`
//   (`20 * 2 = 40`), followed by fused `(x - mean * 255) / (std * 255)` normalization.
// - Bilinearly resized learned 2D position embeddings + CLS token + pre-LayerNorm.
// - 23-layer ViT with axial 2D RoPE (`theta = 10000`), LayerScale (`ls_1`/`ls_2`), and exact GELU.
// - Drop CLS -> `2x2` spatial merge (`1024 * 4 = 4096`) -> exact-GELU MLP projector (`4096 -> 4096 -> 2304`).
// - Parity Gotcha #7: text token embeddings pass through `embed_norm` BEFORE projected vision
//   features are scattered into image placeholder slots (vision features bypass `embed_norm`).

import CoreImage
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import MLXVLM

// MARK: - Vision Configuration

struct Inkling2VisionConfiguration: Equatable, Sendable {
  let hiddenSize: Int
  let numHiddenLayers: Int
  let numAttentionHeads: Int
  let intermediateSize: Int
  let nativePatchSize: Int
  let adapterMergeSize: Int
  let posembGridSize: Int
  let layerNormEps: Float
  let ropeTheta: Float
  let outHiddenSize: Int
  let projectorBias: Bool
  let imageTokenId: Int
  let imageMean: [Float]
  let imageStd: [Float]
  let maxPixels: Int?

  var headDim: Int { hiddenSize / max(1, numAttentionHeads) }
  var mergeAlignPixels: Int { nativePatchSize * adapterMergeSize }
  var projectorInputDim: Int { hiddenSize * adapterMergeSize * adapterMergeSize }

  static func decode(from data: Data) throws -> Self {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw CoreFailure(code: "invalid_model", message: "Inkling-2 vision config.json is not a JSON object.")
    }
    return try decode(root: root)
  }

  static func decode(root: [String: Any]) throws -> Self {
    guard let v = root["vision_config"] as? [String: Any] else {
      throw CoreFailure(code: "invalid_model", message: "Inkling-2 vision_config is missing.")
    }
    let text = (root["text_config"] as? [String: Any]) ?? root

    func intVal(_ obj: [String: Any], _ keys: [String]) -> Int? {
      for k in keys {
        if let n = obj[k] as? Int { return n }
        if let n = obj[k] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.intValue }
      }
      return nil
    }
    func floatVal(_ obj: [String: Any], _ keys: [String]) -> Float? {
      for k in keys {
        if let n = obj[k] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.floatValue }
      }
      return nil
    }

    let hiddenSize = intVal(v, ["hidden_size"]) ?? 1024
    let numLayers = intVal(v, ["num_hidden_layers", "depth"]) ?? 23
    let numHeads = intVal(v, ["num_attention_heads", "num_heads"]) ?? 16
    let mlpRatio = floatVal(v, ["mlp_ratio"]) ?? 4.0
    let intermediateSize = intVal(v, ["intermediate_size"]) ?? Int((Float(hiddenSize) * mlpRatio).rounded())
    let patchSize = intVal(v, ["native_patch_size", "patch_size"]) ?? 20
    let mergeSize = intVal(v, ["adapter_merge_size", "spatial_merge_size"]) ?? 2
    let gridSize = intVal(v, ["posemb_grid_size"]) ?? 16
    let eps = floatVal(v, ["layer_norm_eps", "rms_norm_eps"]) ?? 1e-5
    let ropeParams = v["rope_parameters"] as? [String: Any]
    let ropeTheta = (ropeParams.flatMap { floatVal($0, ["rope_theta"]) }) ?? floatVal(v, ["rope_theta"]) ?? 10_000.0
    let outHidden = intVal(v, ["out_hidden_size", "text_hidden_size"]) ?? intVal(text, ["hidden_size"]) ?? 2304
    let projectorBias = (v["projector_bias"] as? Bool) ?? true
    let imageTokenId = intVal(root, ["image_token_id", "media_token_id"])
      ?? intVal(text, ["image_token_id", "media_token_id"])
      ?? 200_054
    let maxPixels = intVal(v, ["max_pixels", "image_max_pixels"])
    let mean = (v["image_mean"] as? [NSNumber])?.map(\.floatValue) ?? [0.5, 0.5, 0.5]
    let std = (v["image_std"] as? [NSNumber])?.map(\.floatValue) ?? [0.5, 0.5, 0.5]

    let cfg = Self(
      hiddenSize: hiddenSize,
      numHiddenLayers: numLayers,
      numAttentionHeads: numHeads,
      intermediateSize: intermediateSize,
      nativePatchSize: patchSize,
      adapterMergeSize: mergeSize,
      posembGridSize: gridSize,
      layerNormEps: eps,
      ropeTheta: ropeTheta,
      outHiddenSize: outHidden,
      projectorBias: projectorBias,
      imageTokenId: imageTokenId,
      imageMean: mean.count == 3 ? mean : [0.5, 0.5, 0.5],
      imageStd: std.count == 3 ? std : [0.5, 0.5, 0.5],
      maxPixels: maxPixels
    )
    try cfg.validate()
    return cfg
  }

  func validate() throws {
    guard hiddenSize > 0, numHiddenLayers > 0, numAttentionHeads > 0,
      hiddenSize.isMultiple(of: numAttentionHeads),
      (hiddenSize / numAttentionHeads).isMultiple(of: 4),
      intermediateSize > 0, nativePatchSize > 0, adapterMergeSize > 0,
      posembGridSize > 0, outHiddenSize > 0, layerNormEps > 0, ropeTheta > 0
    else {
      throw CoreFailure(code: "invalid_model", message: "Inkling-2 vision configuration dimensions are invalid.")
    }
  }
}

// MARK: - Image Preprocessing (-1.0 Border Padding in 0..255 Space)

struct Inkling2PreparedImage: @unchecked Sendable {
  /// Normalized HWC image tensor `[paddedH, paddedW, 3]` (Float32).
  let pixels: MLXArray
  let paddedHeight: Int
  let paddedWidth: Int
  let gridH: Int
  let gridW: Int
  let mergedTokenCount: Int
}

enum Inkling2ImagePreprocessor {
  /// Pads an RGB image `[H, W, 3]` (values in `0..255`) with **`-1.0`** along right/bottom borders
  /// up to multiples of `align = nativePatchSize * adapterMergeSize` (`40`), then applies fused
  /// `(x - mean * 255.0) / (std * 255.0)` normalization (exact match with `mtmd-image.cpp`).
  static func preprocessRGB255(
    rgbBytes: [UInt8],
    width: Int,
    height: Int,
    config: Inkling2VisionConfiguration
  ) throws -> Inkling2PreparedImage {
    guard width > 0, height > 0, rgbBytes.count == width * height * 3 else {
      throw CoreFailure(code: "invalid_input", message: "Inkling-2 vision image RGB buffer size mismatch.")
    }
    let align = config.mergeAlignPixels
    let paddedW = ((width + align - 1) / align) * align
    let paddedH = ((height + align - 1) / align) * align

    // Initialize entire padded canvas to `-1.0` in 0..255 pixel space.
    var buffer = [Float](repeating: -1.0, count: paddedH * paddedW * 3)
    for y in 0 ..< height {
      let srcRow = y * width * 3
      let dstRow = y * paddedW * 3
      for x in 0 ..< (width * 3) {
        buffer[dstRow + x] = Float(rgbBytes[srcRow + x])
      }
    }

    // Fused rescale + normalize including negative `-1.0` padding.
    let m0 = config.imageMean[0] * 255.0, m1 = config.imageMean[1] * 255.0, m2 = config.imageMean[2] * 255.0
    let invS0 = 1.0 / (config.imageStd[0] * 255.0)
    let invS1 = 1.0 / (config.imageStd[1] * 255.0)
    let invS2 = 1.0 / (config.imageStd[2] * 255.0)
    let pixelCount = paddedH * paddedW
    for p in 0 ..< pixelCount {
      let base = p * 3
      buffer[base + 0] = (buffer[base + 0] - m0) * invS0
      buffer[base + 1] = (buffer[base + 1] - m1) * invS1
      buffer[base + 2] = (buffer[base + 2] - m2) * invS2
    }

    let gridH = paddedH / config.nativePatchSize
    let gridW = paddedW / config.nativePatchSize
    let mergedTokens = (gridH / config.adapterMergeSize) * (gridW / config.adapterMergeSize)
    let tensor = MLXArray(buffer).reshaped([paddedH, paddedW, 3])
    return Inkling2PreparedImage(
      pixels: tensor,
      paddedHeight: paddedH,
      paddedWidth: paddedW,
      gridH: gridH,
      gridW: gridW,
      mergedTokenCount: mergedTokens
    )
  }

  /// Renders a `CIImage` into top-left RGB bytes and runs `preprocessRGB255`.
  static func preprocessCIImage(_ ciImage: CIImage, config: Inkling2VisionConfiguration) throws -> Inkling2PreparedImage {
    let extent = ciImage.extent
    let width = max(1, Int(extent.width.rounded()))
    let height = max(1, Int(extent.height.rounded()))
    var rgba = [UInt8](repeating: 0, count: width * height * 4)
    let context = CIContext(options: [.useSoftwareRenderer: false])
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    context.render(
      ciImage,
      toBitmap: &rgba,
      rowBytes: width * 4,
      bounds: CGRect(x: extent.origin.x, y: extent.origin.y, width: CGFloat(width), height: CGFloat(height)),
      format: .RGBA8,
      colorSpace: colorSpace
    )
    var rgb = [UInt8](repeating: 0, count: width * height * 3)
    for i in 0 ..< (width * height) {
      rgb[i * 3 + 0] = rgba[i * 4 + 0]
      rgb[i * 3 + 1] = rgba[i * 4 + 1]
      rgb[i * 3 + 2] = rgba[i * 4 + 2]
    }
    return try preprocessRGB255(rgbBytes: rgb, width: width, height: height, config: config)
  }
}

// MARK: - Axial 2D RoPE & Bilinear Position Interpolation

enum Inkling2VisionGeometry {
  /// Builds `(cos, sin)` tables of shape `[1, 1, 1 + gridH * gridW, headDim]` for axial 2D RoPE
  /// (`theta = 10000.0`): first `headDim / 2` encodes `pos_h` (row), second `headDim / 2` encodes
  /// `pos_w` (column); CLS at index 0 sits at `(0, 0)`.
  static func axial2DRoPECosSin(gridH: Int, gridW: Int, headDim: Int, theta: Float) -> (cos: MLXArray, sin: MLXArray) {
    let half = headDim / 2
    let quarter = half / 2
    let invFreqs: [Float] = (0 ..< quarter).map { k in
      pow(theta, -Float(2 * k) / Float(half))
    }

    let nPos = 1 + gridH * gridW
    var posH = [Float](repeating: 0, count: nPos)
    var posW = [Float](repeating: 0, count: nPos)
    for y in 0 ..< gridH {
      for x in 0 ..< gridW {
        let idx = 1 + y * gridW + x
        posH[idx] = Float(y)
        posW[idx] = Float(x)
      }
    }

    var cosArr = [Float](repeating: 1, count: nPos * headDim)
    var sinArr = [Float](repeating: 0, count: nPos * headDim)
    for p in 0 ..< nPos {
      let base = p * headDim
      // First half: vertical axis (pos_h), split-half layout [c0..c_{q-1}, c0..c_{q-1}]
      for k in 0 ..< quarter {
        let angH = posH[p] * invFreqs[k]
        let cH = cos(angH), sH = sin(angH)
        cosArr[base + k] = cH
        cosArr[base + quarter + k] = cH
        sinArr[base + k] = sH
        sinArr[base + quarter + k] = sH

        let angW = posW[p] * invFreqs[k]
        let cW = cos(angW), sW = sin(angW)
        cosArr[base + half + k] = cW
        cosArr[base + half + quarter + k] = cW
        sinArr[base + half + k] = sW
        sinArr[base + half + quarter + k] = sW
      }
    }

    return (
      MLXArray(cosArr).reshaped([1, 1, nPos, headDim]),
      MLXArray(sinArr).reshaped([1, 1, nPos, headDim])
    )
  }

  /// Applies axial 2D RoPE to `[B, H, N, headDim]` where each `headDim / 2` axial block uses
  /// split-half NeoX rotation.
  static func applyAxial2DRoPE(_ x: MLXArray, cos: MLXArray, sin: MLXArray) -> MLXArray {
    let headDim = x.dim(-1)
    let half = headDim / 2
    let quarter = half / 2
    let xH = x[.ellipsis, ..<half]
    let xW = x[.ellipsis, half...]
    let rotH = concatenated([-xH[.ellipsis, quarter...], xH[.ellipsis, ..<quarter]], axis: -1)
    let rotW = concatenated([-xW[.ellipsis, quarter...], xW[.ellipsis, ..<quarter]], axis: -1)
    let rotated = concatenated([rotH, rotW], axis: -1)
    return (x.asType(.float32) * cos + rotated.asType(.float32) * sin).asType(x.dtype)
  }

  /// Bilinearly resizes a `[srcGrid * srcGrid, D]` learned 2D position embedding table to
  /// `[targetH * targetW, D]`.
  static func resizePositionEmbeddings(
    _ table: MLXArray,
    sourceGrid: Int,
    targetH: Int,
    targetW: Int
  ) -> MLXArray {
    let D = table.dim(-1)
    if sourceGrid == targetH && sourceGrid == targetW {
      return table.reshaped([targetH * targetW, D])
    }
    let grid = table.asType(.float32).reshaped([sourceGrid, sourceGrid, D])

    func axisWeights(src: Int, dst: Int) -> (lo: [Int32], hi: [Int32], frac: [Float]) {
      var lo: [Int32] = [], hi: [Int32] = [], frac: [Float] = []
      lo.reserveCapacity(dst); hi.reserveCapacity(dst); frac.reserveCapacity(dst)
      let scale = Float(src) / Float(dst)
      for i in 0 ..< dst {
        let coord = (Float(i) + 0.5) * scale - 0.5
        let clamped = min(max(coord, 0), Float(src - 1))
        let l = Int(floor(clamped))
        let h = min(src - 1, l + 1)
        lo.append(Int32(l))
        hi.append(Int32(h))
        frac.append(clamped - Float(l))
      }
      return (lo, hi, frac)
    }

    let yw = axisWeights(src: sourceGrid, dst: targetH)
    let xw = axisWeights(src: sourceGrid, dst: targetW)
    let yLo = MLXArray(yw.lo), yHi = MLXArray(yw.hi), wy = MLXArray(yw.frac).reshaped([targetH, 1, 1])
    let xLo = MLXArray(xw.lo), xHi = MLXArray(xw.hi), wx = MLXArray(xw.frac).reshaped([1, targetW, 1])

    // Interpolate along H first -> [targetH, sourceGrid, D], then along W -> [targetH, targetW, D].
    let rowInterp = (1.0 - wy) * take(grid, yLo, axis: 0) + wy * take(grid, yHi, axis: 0)
    let out = (1.0 - wx) * take(rowInterp, xLo, axis: 1) + wx * take(rowInterp, xHi, axis: 1)
    return out.reshaped([targetH * targetW, D]).asType(table.dtype)
  }
}

// MARK: - PE-Lang 23-Layer Vision Encoder & Projector

final class Inkling2VisionAttention: Module {
  let numHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "out_proj") var outProj: Linear

  init(_ c: Inkling2VisionConfiguration) {
    self.numHeads = c.numAttentionHeads
    self.headDim = c.headDim
    self.scale = Float(1.0 / sqrt(Double(c.headDim)))
    self._qProj.wrappedValue = Linear(c.hiddenSize, c.hiddenSize, bias: true)
    self._kProj.wrappedValue = Linear(c.hiddenSize, c.hiddenSize, bias: true)
    self._vProj.wrappedValue = Linear(c.hiddenSize, c.hiddenSize, bias: true)
    self._outProj.wrappedValue = Linear(c.hiddenSize, c.hiddenSize, bias: true)
  }

  func callAsFunction(_ x: MLXArray, cos: MLXArray, sin: MLXArray) -> MLXArray {
    let B = x.dim(0), N = x.dim(1)
    var q = qProj(x).reshaped([B, N, numHeads, headDim]).transposed(0, 2, 1, 3)
    var k = kProj(x).reshaped([B, N, numHeads, headDim]).transposed(0, 2, 1, 3)
    let v = vProj(x).reshaped([B, N, numHeads, headDim]).transposed(0, 2, 1, 3)
    q = Inkling2VisionGeometry.applyAxial2DRoPE(q, cos: cos, sin: sin)
    k = Inkling2VisionGeometry.applyAxial2DRoPE(k, cos: cos, sin: sin)
    let attended = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: .none)
      .transposed(0, 2, 1, 3)
      .reshaped([B, N, numHeads * headDim])
    return outProj(attended)
  }
}

final class Inkling2VisionMLP: Module, UnaryLayer {
  @ModuleInfo(key: "c_fc") var fc1: Linear
  @ModuleInfo(key: "c_proj") var fc2: Linear
  private let act = GELU(approximation: .none)

  init(_ c: Inkling2VisionConfiguration) {
    self._fc1.wrappedValue = Linear(c.hiddenSize, c.intermediateSize, bias: true)
    self._fc2.wrappedValue = Linear(c.intermediateSize, c.hiddenSize, bias: true)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    fc2(act(fc1(x)))
  }
}

final class Inkling2VisionLayer: Module {
  @ModuleInfo(key: "ln_1") var ln1: LayerNorm
  @ModuleInfo(key: "self_attn") var selfAttn: Inkling2VisionAttention
  @ModuleInfo(key: "ls_1") var ls1: MLXArray
  @ModuleInfo(key: "ln_2") var ln2: LayerNorm
  @ModuleInfo(key: "mlp") var mlp: Inkling2VisionMLP
  @ModuleInfo(key: "ls_2") var ls2: MLXArray

  init(_ c: Inkling2VisionConfiguration) {
    self._ln1.wrappedValue = LayerNorm(dimensions: c.hiddenSize, eps: c.layerNormEps)
    self._selfAttn.wrappedValue = Inkling2VisionAttention(c)
    self._ls1.wrappedValue = MLXArray.ones([c.hiddenSize], dtype: .float32)
    self._ln2.wrappedValue = LayerNorm(dimensions: c.hiddenSize, eps: c.layerNormEps)
    self._mlp.wrappedValue = Inkling2VisionMLP(c)
    self._ls2.wrappedValue = MLXArray.ones([c.hiddenSize], dtype: .float32)
  }

  func callAsFunction(_ x: MLXArray, cos: MLXArray, sin: MLXArray) -> MLXArray {
    let attn = selfAttn(ln1(x), cos: cos, sin: sin)
    let h = x + attn * ls1.asType(x.dtype)
    let ff = mlp(ln2(h))
    return h + ff * ls2.asType(x.dtype)
  }
}

final class Inkling2VisionEmbeddings: Module {
  let config: Inkling2VisionConfiguration
  @ModuleInfo(key: "patch_embedding") var patchEmbedding: Linear
  @ModuleInfo(key: "class_embedding") var classEmbedding: MLXArray
  @ModuleInfo(key: "cls_position_embedding") var clsPositionEmbedding: MLXArray
  @ModuleInfo(key: "position_embedding") var positionEmbedding: MLXArray

  init(_ c: Inkling2VisionConfiguration) {
    self.config = c
    let patchDim = c.nativePatchSize * c.nativePatchSize * 3
    self._patchEmbedding.wrappedValue = Linear(patchDim, c.hiddenSize, bias: false)
    self._classEmbedding.wrappedValue = MLXArray.zeros([1, c.hiddenSize], dtype: .float32)
    self._clsPositionEmbedding.wrappedValue = MLXArray.zeros([1, c.hiddenSize], dtype: .float32)
    self._positionEmbedding.wrappedValue = MLXArray.zeros([c.posembGridSize * c.posembGridSize, c.hiddenSize], dtype: .float32)
  }

  /// Extracts non-overlapping `patchSize x patchSize x 3` HWC patches from `[paddedH, paddedW, 3]`,
  /// projects them, adds bilinearly resized learned 2D position embeddings, and prepends CLS.
  func callAsFunction(_ pixelsHWC: MLXArray, gridH: Int, gridW: Int) -> MLXArray {
    let ps = config.nativePatchSize
    let patches = pixelsHWC
      .reshaped([gridH, ps, gridW, ps, 3])
      .transposed(0, 2, 1, 3, 4)
      .reshaped([gridH * gridW, ps * ps * 3])
      .asType(patchEmbedding.weight.dtype)
    let patchEmb = patchEmbedding(patches)
    let posEmb = Inkling2VisionGeometry.resizePositionEmbeddings(
      positionEmbedding, sourceGrid: config.posembGridSize, targetH: gridH, targetW: gridW)
    let spatial = patchEmb + posEmb.asType(patchEmb.dtype)
    let cls = (classEmbedding.reshaped([1, config.hiddenSize]) + clsPositionEmbedding.reshaped([1, config.hiddenSize]))
      .asType(patchEmb.dtype)
    return concatenated([cls, spatial], axis: 0).expandedDimensions(axis: 0) // [1, 1 + gridH*gridW, D]
  }
}

final class Inkling2VisionBackbone: Module {
  let config: Inkling2VisionConfiguration
  @ModuleInfo(key: "embeddings") var embeddings: Inkling2VisionEmbeddings
  @ModuleInfo(key: "ln_pre") var lnPre: LayerNorm
  @ModuleInfo(key: "layers") var layers: [Inkling2VisionLayer]

  init(_ c: Inkling2VisionConfiguration) {
    self.config = c
    self._embeddings.wrappedValue = Inkling2VisionEmbeddings(c)
    self._lnPre.wrappedValue = LayerNorm(dimensions: c.hiddenSize, eps: c.layerNormEps)
    self._layers.wrappedValue = (0 ..< c.numHiddenLayers).map { _ in Inkling2VisionLayer(c) }
  }

  func callAsFunction(_ pixelsHWC: MLXArray, gridH: Int, gridW: Int) -> MLXArray {
    var h = lnPre(embeddings(pixelsHWC, gridH: gridH, gridW: gridW))
    let (cos, sin) = Inkling2VisionGeometry.axial2DRoPECosSin(
      gridH: gridH, gridW: gridW, headDim: config.headDim, theta: config.ropeTheta)
    for layer in layers {
      h = layer(h, cos: cos, sin: sin)
    }
    return h // [1, 1 + gridH*gridW, hiddenSize]
  }
}

/// Complete PE-Lang 23-layer Vision Tower + `2x2` spatial merge + exact-GELU MLP projector
/// (`4096 -> 4096 -> 2304`).
final class Inkling2VisionTower: Module {
  let config: Inkling2VisionConfiguration
  @ModuleInfo(key: "backbone") var backbone: Inkling2VisionBackbone
  @ModuleInfo(key: "proj_in") var projIn: Linear
  @ModuleInfo(key: "proj_out") var projOut: Linear
  private let projAct = GELU(approximation: .none)

  init(_ c: Inkling2VisionConfiguration) {
    self.config = c
    let mergedDim = c.projectorInputDim // 1024 * 2 * 2 = 4096
    self._backbone.wrappedValue = Inkling2VisionBackbone(c)
    self._projIn.wrappedValue = Linear(mergedDim, mergedDim, bias: c.projectorBias)
    self._projOut.wrappedValue = Linear(mergedDim, c.outHiddenSize, bias: c.projectorBias)
  }

  /// Encodes one normalized HWC image `[paddedH, paddedW, 3]` into
  /// `[(gridH / merge) * (gridW / merge), outHiddenSize]` projected multimodal tokens.
  func callAsFunction(_ pixelsHWC: MLXArray, gridH: Int, gridW: Int) -> MLXArray {
    let encoded = backbone(pixelsHWC, gridH: gridH, gridW: gridW) // [1, 1 + gridH*gridW, D]
    // Drop CLS token at index 0.
    let patchTokens = encoded[0, 1..., 0...] // [gridH * gridW, D]
    let m = config.adapterMergeSize
    let outH = gridH / m
    let outW = gridW / m
    let D = config.hiddenSize
    // 2x2 spatial merge: [outH, m, outW, m, D] -> [outH, outW, m, m, D] -> [outH*outW, m*m*D]
    let merged = patchTokens
      .reshaped([outH, m, outW, m, D])
      .transposed(0, 2, 1, 3, 4)
      .reshaped([outH * outW, m * m * D])
    return projOut(projAct(projIn(merged))) // [N_merged, outHiddenSize]
  }
}

// MARK: - Complete Inkling-2 Multimodal VLM (embed_norm BEFORE Vision Scatter!)

final class Inkling2VLM: Module, VLMModel, KVCacheDimensionProvider {
  let textConfig: InklingConfiguration
  let visionConfig: Inkling2VisionConfiguration
  let kvHeads: [Int]

  @ModuleInfo(key: "visual") var visual: Inkling2VisionTower
  @ModuleInfo(key: "language") var language: InklingModel

  init(textConfig: InklingConfiguration, visionConfig: Inkling2VisionConfiguration) {
    self.textConfig = textConfig
    self.visionConfig = visionConfig
    self.kvHeads = textConfig.layerVisitIndices().map {
      textConfig.localLayerIDs.contains($0) ? textConfig.swaKvHeads : textConfig.kvHeads
    }
    self._visual.wrappedValue = Inkling2VisionTower(visionConfig)
    self._language.wrappedValue = InklingModel(textConfig)
  }

  var loraLayers: [Module] { language.loraLayers }

  func newCache(parameters: GenerateParameters?) -> [KVCache] {
    language.newCache(parameters: parameters)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    language(inputs, cache: cache)
  }

  /// Composes text + vision embeddings while strictly enforcing Parity Gotcha #7:
  /// 1. Text token IDs pass through `embed_norm(embed_tokens(inputIDs))` FIRST.
  /// 2. Projected vision features are scattered into positions where `inputIDs == imageTokenId`
  ///    AFTER `embed_norm` so vision features NEVER pass through `embed_norm`.
  func composeEmbeddings(
    inputIDs: MLXArray,
    images: [Inkling2PreparedImage]
  ) throws -> MLXArray {
    let ids = inputIDs.ndim == 1 ? inputIDs.expandedDimensions(axis: 0) : inputIDs
    let textEmbeddings = language.embedTextTokens(ids) // [1, L, D] — embed_norm applied!
    guard !images.isEmpty else { return textEmbeddings }

    var projectedBlocks: [MLXArray] = []
    projectedBlocks.reserveCapacity(images.count)
    for img in images {
      projectedBlocks.append(visual(img.pixels, gridH: img.gridH, gridW: img.gridW))
    }
    let allVision = concatenated(projectedBlocks, axis: 0).asType(textEmbeddings.dtype) // [N_vis, D]

    let tokenList = ids[0].asType(.int32).asArray(Int32.self).map(Int.init)
    var gatherIdx = [Int32](repeating: 0, count: tokenList.count)
    var isVision = [Bool](repeating: false, count: tokenList.count)
    var vCursor = 0
    for (i, tok) in tokenList.enumerated() where tok == visionConfig.imageTokenId {
      guard vCursor < allVision.dim(0) else {
        throw CoreFailure(code: "invalid_input", message: "Prompt carries more image placeholder tokens than projected vision features.")
      }
      gatherIdx[i] = Int32(vCursor)
      isVision[i] = true
      vCursor += 1
    }
    guard vCursor == allVision.dim(0) else {
      throw CoreFailure(
        code: "invalid_input",
        message: "Prompt image placeholder count (\(vCursor)) does not match projected vision token count (\(allVision.dim(0))).")
    }

    let gathered = take(allVision, MLXArray(gatherIdx), axis: 0).expandedDimensions(axis: 0)
    let mask = MLXArray(isVision).reshaped([1, tokenList.count, 1])
    return MLX.where(mask, gathered, textEmbeddings)
  }

  /// Multimodal forward pass for text + prepared images.
  func forwardMultimodal(
    inputIDs: MLXArray,
    images: [Inkling2PreparedImage],
    cache: [KVCache]?,
    lastTokenOnly: Bool = false
  ) throws -> MLXArray {
    let composed = try composeEmbeddings(inputIDs: inputIDs, images: images)
    return language.forwardWithEmbeddings(composed, cache: cache, lastTokenOnly: lastTokenOnly)
  }

  func prepare() throws {
    language.prepareFusedProjections()
  }

  func prepare(
    _ input: LMInput,
    cache: [KVCache],
    state: LMOutput.State? = nil,
    prefill: PrefillParameters = PrefillParameters()
  ) throws -> PrepareResult {
    guard let image = input.image else {
      return try language.prepare(input, cache: cache, state: state, prefill: prefill)
    }
    let pixels = image.pixels
    let frames = image.frames ?? []
    var preparedImages: [Inkling2PreparedImage] = []
    if !frames.isEmpty, pixels.ndim == 4 {
      for (idx, frame) in frames.enumerated() {
        let p = pixels[idx]
        let h = p.dim(0), w = p.dim(1)
        let gH = frame.h > 0 ? frame.h : (h / visionConfig.nativePatchSize)
        let gW = frame.w > 0 ? frame.w : (w / visionConfig.nativePatchSize)
        preparedImages.append(Inkling2PreparedImage(
          pixels: p, paddedHeight: h, paddedWidth: w, gridH: gH, gridW: gW,
          mergedTokenCount: (gH / visionConfig.adapterMergeSize) * (gW / visionConfig.adapterMergeSize)))
      }
    } else if pixels.ndim == 3 {
      let h = pixels.dim(0), w = pixels.dim(1)
      let gH = h / visionConfig.nativePatchSize
      let gW = w / visionConfig.nativePatchSize
      preparedImages.append(Inkling2PreparedImage(
        pixels: pixels, paddedHeight: h, paddedWidth: w, gridH: gH, gridW: gW,
        mergedTokenCount: (gH / visionConfig.adapterMergeSize) * (gW / visionConfig.adapterMergeSize)))
    }
    let logits = try forwardMultimodal(
      inputIDs: input.text.tokens, images: preparedImages, cache: cache, lastTokenOnly: true)
    let totalTokens = input.text.tokens.dim(-1)
    prefill.progress?(totalTokens, totalTokens)
    return .logits(LMOutput(logits: logits))
  }

  /// Sanitizes both Thinking Machines (`model.visual.*`, `model.llm.*`) and HF/transformers
  /// (`model.vision_tower.*`, `model.language_model.*`) vision + text weights while stripping `mtp.*`.
  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var textRaw: [String: MLXArray] = [:]
    var out: [String: MLXArray] = [:]

    for (rawKey, rawVal) in weights {
      if rawKey.hasPrefix("mtp.") || rawKey.hasPrefix("model.mtp.") || rawKey.hasPrefix("language_model.mtp.")
        || rawKey.contains("markov_head") || rawKey.contains("nextn_predict")
      {
        continue
      }
      if rawKey.hasPrefix("model.visual.") || rawKey.hasPrefix("model.vision_tower.")
        || rawKey.hasPrefix("visual.") || rawKey.hasPrefix("vision_tower.")
      {
        var k = rawKey
        var v = rawVal
        if k.hasPrefix("model.visual.") {
          k = "visual." + String(k.dropFirst("model.visual.".count))
        } else if k.hasPrefix("model.vision_tower.backbone.") || k.hasPrefix("model.vision_tower.proj_") {
          k = "visual." + String(k.dropFirst("model.vision_tower.".count))
        } else if k.hasPrefix("model.vision_tower.") {
          k = "visual.backbone." + String(k.dropFirst("model.vision_tower.".count))
        } else if k.hasPrefix("vision_tower.backbone.") || k.hasPrefix("vision_tower.proj_") {
          k = "visual." + String(k.dropFirst("vision_tower.".count))
        } else if k.hasPrefix("vision_tower.") {
          k = "visual.backbone." + String(k.dropFirst("vision_tower.".count))
        }

        // Normalize HF/transformers vision aliases onto `visual.*`.
        k = k.replacingOccurrences(of: "visual.backbone.merger.linear_1.", with: "visual.proj_in.")
        k = k.replacingOccurrences(of: "visual.backbone.merger.linear_2.", with: "visual.proj_out.")
        k = k.replacingOccurrences(of: ".pre_layernorm.", with: ".ln_pre.")
        k = k.replacingOccurrences(of: ".layernorm_before.", with: ".ln_1.")
        k = k.replacingOccurrences(of: ".layernorm_after.", with: ".ln_2.")
        k = k.replacingOccurrences(of: ".mlp.fc1.", with: ".mlp.c_fc.")
        k = k.replacingOccurrences(of: ".mlp.fc2.", with: ".mlp.c_proj.")
        k = k.replacingOccurrences(of: ".lambda_1", with: ".ls_1")
        k = k.replacingOccurrences(of: ".lambda_2", with: ".ls_2")
        if k.hasSuffix(".gamma") {
          k = String(k.dropLast(".gamma".count))
        }

        // Normalize Conv2d-shaped patch_embedding `[D, 3, ps, ps]` -> Linear `[D, ps*ps*3]` (HWC).
        if k.hasSuffix("patch_embedding.weight"), v.ndim == 4 {
          let D = v.dim(0), C = v.dim(1), pH = v.dim(2), pW = v.dim(3)
          if C == 3 {
            v = v.transposed(0, 2, 3, 1).reshaped([D, pH * pW * 3])
          } else {
            v = v.reshaped([D, -1])
          }
        }
        if (k.hasSuffix(".class_embedding") || k.hasSuffix(".cls_position_embedding")), v.ndim == 1 {
          v = v.expandedDimensions(axis: 0)
        }
        out[k] = v
      } else {
        textRaw[rawKey] = rawVal
      }
    }

    let sanitizedText = language.sanitize(weights: textRaw)
    for (k, v) in sanitizedText {
      out["language." + k] = v
    }
    return out
  }
}

// MARK: - VLM Processor & Registration

struct NativeInkling2VisionProcessor: UserInputProcessor {
  static let processorType = "Inkling2Processor"

  let visionConfig: Inkling2VisionConfiguration
  let tokenizer: Tokenizer

  init(configuration data: Data, tokenizer: Tokenizer) throws {
    self.visionConfig = try Inkling2VisionConfiguration.decode(from: data)
    self.tokenizer = tokenizer
  }

  func prepare(input: UserInput) async throws -> LMInput {
    let messages = DefaultMessageGenerator().generate(from: input)
    var promptTokens = try tokenizer.applyChatTemplate(
      messages: messages, tools: input.tools, additionalContext: input.additionalContext)

    guard !input.images.isEmpty else {
      return LMInput(tokens: MLXArray(promptTokens))
    }

    var prepared: [Inkling2PreparedImage] = []
    var frames: [THW] = []
    for image in input.images {
      let ci = try image.asCIImage()
      let prep = try Inkling2ImagePreprocessor.preprocessCIImage(ci, config: visionConfig)
      prepared.append(prep)
      frames.append(THW(1, prep.gridH, prep.gridW))
    }

    // Expand single image placeholder tokens (or prepend placeholders if absent) to match exact
    // merged visual token counts.
    var expanded: [Int] = []
    var imgIdx = 0
    for tok in promptTokens {
      if tok == visionConfig.imageTokenId, imgIdx < prepared.count {
        expanded.append(contentsOf: Array(repeating: visionConfig.imageTokenId, count: prepared[imgIdx].mergedTokenCount))
        imgIdx += 1
      } else {
        expanded.append(tok)
      }
    }
    while imgIdx < prepared.count {
      expanded.insert(contentsOf: Array(repeating: visionConfig.imageTokenId, count: prepared[imgIdx].mergedTokenCount), at: 0)
      imgIdx += 1
    }
    promptTokens = expanded

    let pixels: MLXArray = prepared.count == 1
      ? prepared[0].pixels
      : stacked(prepared.map(\.pixels), axis: 0)
    return LMInput(
      text: .init(tokens: MLXArray(promptTokens)),
      image: .init(pixels: pixels, frames: frames)
    )
  }
}

enum NativeInkling2VisionRegistration {
  static let supportedVisionTypes: [String] = ["inkling2_loop", "inkling2"]

  private static let registration = Task {
    for modelType in supportedVisionTypes {
      if await !VLMTypeRegistry.shared.contains(modelType) {
        await VLMTypeRegistry.shared.registerModelType(modelType) { data in
          let textCfg = try InklingConfiguration.decode(from: data)
          let visionCfg = try Inkling2VisionConfiguration.decode(from: data)
          return Inkling2VLM(textConfig: textCfg, visionConfig: visionCfg)
        }
      }
    }
    await VLMProcessorTypeRegistry.shared.registerProcessorType(NativeInkling2VisionProcessor.processorType) { data, tokenizer in
      try NativeInkling2VisionProcessor(configuration: data, tokenizer: tokenizer)
    }
    VLMProcessorLoadingRegistry.shared.register(
      ModelTypeProcessorResolver(processorTypes: Dictionary(uniqueKeysWithValues: supportedVisionTypes.map {
        ($0, NativeInkling2VisionProcessor.processorType)
      }))
    )
  }

  static func register() async { await registration.value }

  /// Returns `.vision` readiness for an Inkling-2 checkpoint carrying both a valid `vision_config`
  /// and processor configuration; returns `nil` for text-only folders so they stay on `.language`.
  static func readiness(family: String, data: Data, hasProcessor: Bool) async -> NativeModelReadiness? {
    let lower = family.lowercased()
    guard supportedVisionTypes.contains(lower), hasProcessor,
      (try? InklingConfiguration.decode(from: data)) != nil,
      (try? Inkling2VisionConfiguration.decode(from: data)) != nil
    else { return nil }
    await register()
    return .init(
      loader: .vision,
      reason: "MLX vision model (Inkling-2 PE-Lang ViT): accepts images and text. Files and memory are checked when loading.")
  }

  /// Loads an Inkling-2 VLM container (supporting both standard BF16/oQ MLX shards AND official
  /// packed NVFP4/MXFP8 text expert banks alongside BF16 PE-Lang vision weights).
  static func load(_ model: LocalMLXModel) async throws -> ModelContainer? {
    let configURL = model.directory.appendingPathComponent("config.json")
    guard let data = try? Data(contentsOf: configURL),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let family = (root["model_type"] as? String)?.lowercased(),
      supportedVisionTypes.contains(family),
      root["vision_config"] != nil
    else { return nil }

    await register()
    let textConfig = try InklingConfiguration.decode(from: data)
    let visionConfig = try Inkling2VisionConfiguration.decode(root: root)

    // Check if the text trunk uses official packed NVFP4/MXFP8 OR mixed oQ4e-mtp quantized layout.
    let isOQ4E = NativeInklingOQ4ELoader.isOQ4ELayout(directory: model.directory, root: root)
    let packedPlans = (!isOQ4E && root["quantization"] == nil && (root["text_config"] as? [String: Any])?["quantization"] == nil)
      ? (try? NativeInklingPackedLoader.inspectPackedExperts(directory: model.directory, config: textConfig)) ?? []
      : []

    if isOQ4E || !packedPlans.isEmpty {
      let resolved = model.loadConfiguration.resolved
      let tokenizer = try await NativeMLXTokenizerLoader(
        templates: model.chatTemplate?.sources,
        isolated: model.chatTemplate?.custom == true
      ).load(from: resolved.tokenizerDirectory)
      let processor = try NativeInkling2VisionProcessor(configuration: data, tokenizer: tokenizer)
      let vlm = Inkling2VLM(textConfig: textConfig, visionConfig: visionConfig)

      let index = try NativeSafetensorsHeaders.index(in: model.directory)
      let shardNames = Set(index.values.map { $0.1.file })
        .filter { $0 != NativeInkling2ServingBridge.sidecarFilename }
        .sorted()
      var allRaw: [String: MLXArray] = [:]
      for shard in shardNames {
        try Task.checkCancellation()
        let loaded = try loadArrays(url: model.directory.appendingPathComponent(shard))
        for (k, v) in loaded where !k.hasPrefix("mtp.") && !k.hasPrefix("model.mtp.") {
          allRaw[k] = v
        }
      }

      // Split visual vs text weights; install packed/oQ text weights directly without BF16 expansion!
      var visualRaw: [String: MLXArray] = [:]
      var textRaw: [String: MLXArray] = [:]
      for (k, v) in allRaw {
        if k.hasPrefix("model.visual.") || k.hasPrefix("model.vision_tower.") || k.hasPrefix("visual.") || k.hasPrefix("vision_tower.") {
          visualRaw[k] = v
        } else {
          textRaw[k] = v
        }
      }
      if isOQ4E {
        let quantRoot = (root["quantization"] as? [String: Any])
          ?? ((root["text_config"] as? [String: Any])?["quantization"] as? [String: Any])
          ?? [:]
        try NativeInklingOQ4ELoader.install(rawWeights: textRaw, quantRoot: quantRoot, into: vlm.language)
      } else {
        try NativeInklingPackedLoader.install(rawWeights: textRaw, plans: packedPlans, into: vlm.language)
      }
      let sanitizedVisual = vlm.sanitize(weights: visualRaw).filter { $0.key.hasPrefix("visual.") }
      var visualOnly: [String: MLXArray] = [:]
      for (k, v) in sanitizedVisual {
        visualOnly[String(k.dropFirst("visual.".count))] = v
      }
      try vlm.visual.update(parameters: ModuleParameters.unflattened(visualOnly), verify: .all)
      eval(vlm)

      var eosIDs = resolved.eosTokenIds
      let textObj = (root["text_config"] as? [String: Any]) ?? root
      if let eos = textObj["eos_token_id"] as? Int { eosIDs.insert(eos) }
      if let eosArr = textObj["eos_token_id"] as? [Int] { eosIDs.formUnion(eosArr) }
      let configuration = ModelConfiguration(
        directory: model.directory,
        defaultPrompt: resolved.defaultPrompt,
        extraEOSTokens: resolved.extraEOSTokens,
        stopStrings: resolved.stopStrings,
        eosTokenIds: eosIDs,
        toolCallFormat: resolved.toolCallFormat,
        reasoningConfig: resolved.reasoningConfig,
        messageGenerator: resolved.messageGenerator
      )
      return ModelContainer(
        context: ModelContext(configuration: configuration, model: vlm, processor: processor, tokenizer: tokenizer))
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
