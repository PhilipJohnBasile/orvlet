// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Vision tower adapted from mlx-swift-lm `Qwen3VLVision` (Copyright © 2024 Apple Inc., MIT) and the
// media prefill of Osaurus vmlx-swift `Qwen4Exp` (MIT); see THIRD-PARTY-NOTICES.md.
// Modified by Orvlet: module-internal port without DeepStack mergers, strict config contract,
// CPU M-RoPE index and batch-one media scatter.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import MLXVLM

// MARK: - Contract

/// The reviewed Qwen3.8-Flash-Next vision configuration (`vision_config`,
/// media token ids and the text model's interleaved M-RoPE sections). Media
/// token ids are required rather than defaulted: the published Qwen3.5
/// defaults differ from this checkpoint's.
struct NativeQwen4ExpVisionContract: Sendable, Equatable {
  let depth: Int
  let hiddenDimensions: Int
  let intermediateDimensions: Int
  let outputDimensions: Int
  let heads: Int
  let patchSize: Int
  let mergeSize: Int
  let temporalPatchSize: Int
  let positionEmbeddings: Int
  let inputChannels: Int
  let approximation: GELU.Approximation
  let imageToken: Int
  let videoToken: Int?
  let mropeSections: [Int]
  let rotaryDimensions: Int
  let ropeTheta: Double
  /// The text rotary spectrum (default or YaRN) the M-RoPE tables use.
  let textRotary: NativeQwen4ExpContract.Rotary

  var headDimensions: Int { hiddenDimensions / heads }
  var gridPerSide: Int { Int(Double(positionEmbeddings).squareRoot()) }

  static func invalid(_ message: String) -> CoreFailure {
    NativeQwen4ExpContract.invalid("vision: " + message)
  }

  init(data: Data, text: NativeQwen4ExpContract) throws {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw Self.invalid("config.json is not an object.")
    }
    guard let v = root["vision_config"] as? [String: Any] else {
      throw Self.invalid("vision_config is missing; load this model with the text loader.")
    }
    func integer(_ object: [String: Any], _ name: String, default fallback: Int? = nil) throws -> Int {
      guard let raw = object[name] ?? fallback, !(raw is NSNull) else { throw Self.invalid("\(name) is required.") }
      guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        let value = Int(exactly: number.doubleValue), (1...1_048_576).contains(value)
      else { throw Self.invalid("\(name) must be a positive integer.") }
      return value
    }
    depth = try integer(v, "depth")
    hiddenDimensions = try integer(v, "hidden_size")
    intermediateDimensions = try integer(v, "intermediate_size")
    outputDimensions = try integer(v, "out_hidden_size")
    heads = try integer(v, "num_heads")
    patchSize = try integer(v, "patch_size")
    mergeSize = try integer(v, "spatial_merge_size")
    temporalPatchSize = try integer(v, "temporal_patch_size")
    positionEmbeddings = try integer(v, "num_position_embeddings")
    inputChannels = try integer(v, "in_channels", default: 3)
    guard outputDimensions == text.hiddenDimensions else {
      throw Self.invalid("out_hidden_size must equal the text hidden size.")
    }
    guard hiddenDimensions.isMultiple(of: heads), (hiddenDimensions / heads).isMultiple(of: 4) else {
      throw Self.invalid("the vision head width must be a multiple of four.")
    }
    let side = Int(Double(positionEmbeddings).squareRoot())
    guard side * side == positionEmbeddings else {
      throw Self.invalid("num_position_embeddings must be a square grid.")
    }
    switch (v["hidden_act"] as? String) ?? "gelu_pytorch_tanh" {
    case "gelu_pytorch_tanh", "gelu_new": approximation = .tanh
    case "gelu_fast": approximation = .fast
    case "gelu": approximation = .none
    default: throw Self.invalid("unreviewed hidden_act.")
    }
    if let deepstack = v["deepstack_visual_indexes"], !(deepstack is NSNull) {
      guard let list = deepstack as? [Any], list.isEmpty else {
        throw Self.invalid("DeepStack visual features are not implemented for this family.")
      }
    }
    imageToken = try integer(root, "image_token_id")
    videoToken = root["video_token_id"] == nil ? nil : try integer(root, "video_token_id")

    let textConfig = root["text_config"] as? [String: Any] ?? root
    guard let rope = textConfig["rope_parameters"] as? [String: Any],
      let sections = rope["mrope_section"] as? [Any], sections.count == 3
    else { throw Self.invalid("text_config.rope_parameters.mrope_section is required for media positions.") }
    mropeSections = try sections.enumerated().map { index, value in
      guard let n = value as? NSNumber, let i = Int(exactly: n.doubleValue), i >= 0 else {
        throw Self.invalid("invalid mrope_section[\(index)].")
      }
      return i
    }
    guard (rope["mrope_interleaved"] as? Bool) == true else {
      throw Self.invalid("only interleaved M-RoPE (mrope_interleaved: true) is implemented.")
    }
    guard mropeSections.reduce(0, +) * 2 == text.rotaryDimensions else {
      throw Self.invalid("mrope_section does not cover the rotary dimensions.")
    }
    rotaryDimensions = text.rotaryDimensions
    ropeTheta = text.ropeTheta
    textRotary = text.rotary

    // Quantization entries must name the module tree this model builds.
    for name in ["quantization", "quantization_config"] {
      guard let map = root[name] as? [String: Any] else { continue }
      for key in map.keys
      where ["model.visual.", "vision_tower.", "model.vision_tower."].contains(where: key.hasPrefix) {
        throw Self.invalid("quantization entry '\(key)' does not name this model's visual.* modules.")
      }
    }
  }
}

// MARK: - Vision tower

final class NativeQwen4ExpVisionPatchEmbed: Module, UnaryLayer {
  let c: NativeQwen4ExpVisionContract
  @ModuleInfo(key: "proj") var proj: Conv3d

  init(_ c: NativeQwen4ExpVisionContract) {
    self.c = c
    let kernel = IntOrTriple([c.temporalPatchSize, c.patchSize, c.patchSize])
    _proj.wrappedValue = Conv3d(
      inputChannels: c.inputChannels, outputChannels: c.hiddenDimensions, kernelSize: kernel,
      stride: kernel, bias: true)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let patches = x.reshaped(-1, c.inputChannels, c.temporalPatchSize, c.patchSize, c.patchSize)
      .movedAxis(source: 1, destination: 4)
    return proj(patches).reshaped(-1, c.hiddenDimensions)
  }
}

final class NativeQwen4ExpVisionAttention: Module {
  let heads: Int
  let headDimensions: Int
  let scale: Float
  @ModuleInfo(key: "qkv") var qkv: Linear
  @ModuleInfo(key: "proj") var proj: Linear

  init(dimensions: Int, heads: Int) {
    self.heads = heads
    headDimensions = dimensions / heads
    scale = pow(Float(headDimensions), -0.5)
    _qkv.wrappedValue = Linear(dimensions, 3 * dimensions, bias: true)
    _proj.wrappedValue = Linear(dimensions, dimensions)
    super.init()
  }

  static func rotate(_ x: MLXArray, cos: MLXArray, sin: MLXArray) -> MLXArray {
    let half = x.dim(-1) / 2
    let turned = concatenated([-x[.ellipsis, half...], x[.ellipsis, ..<half]], axis: -1)
    return (x * cos + turned * sin).asType(x.dtype)
  }

  /// Block-diagonal attention over each image or frame in `segments`.
  func callAsFunction(_ x: MLXArray, segments: [Int], cos: MLXArray, sin: MLXArray) -> MLXArray {
    let length = x.dim(0)
    let parts = qkv(x).reshaped(length, 3, heads, headDimensions).transposed(1, 0, 2, 3)
    let queries = Self.rotate(parts[0], cos: cos, sin: sin)
      .reshaped(1, length, heads, headDimensions).transposed(0, 2, 1, 3)
    let keys = Self.rotate(parts[1], cos: cos, sin: sin)
      .reshaped(1, length, heads, headDimensions).transposed(0, 2, 1, 3)
    let values = parts[2].reshaped(1, length, heads, headDimensions).transposed(0, 2, 1, 3)
    // Zero-padding to a fused width preserves the math (scale is explicit).
    let target = [64, 80, 128].first { headDimensions <= $0 } ?? headDimensions
    let widths: [IntOrPair] = [0, 0, 0, .init((0, target - headDimensions))]
    var attended: [MLXArray] = []
    for (start, end) in zip(segments, segments.dropFirst()) where end > start {
      var q = queries[0..., 0..., start..<end, 0...], k = keys[0..., 0..., start..<end, 0...]
      var v = values[0..., 0..., start..<end, 0...]
      if target != headDimensions {
        q = padded(q, widths: widths); k = padded(k, widths: widths); v = padded(v, widths: widths)
      }
      attended.append(
        MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: .none)[
          .ellipsis, ..<headDimensions])
    }
    return proj(concatenated(attended, axis: 2).transposed(0, 2, 1, 3).reshaped(length, -1))
  }
}

final class NativeQwen4ExpVisionMLP: Module, UnaryLayer {
  @ModuleInfo(key: "linear_fc1") var fc1: Linear
  @ModuleInfo(key: "linear_fc2") var fc2: Linear
  @ModuleInfo(key: "act") var activation: GELU

  init(dimensions: Int, hidden: Int, approximation: GELU.Approximation) {
    _fc1.wrappedValue = Linear(dimensions, hidden, bias: true)
    _fc2.wrappedValue = Linear(hidden, dimensions, bias: true)
    _activation.wrappedValue = GELU(approximation: approximation)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray { fc2(activation(fc1(x))) }
}

final class NativeQwen4ExpVisionBlock: Module {
  @ModuleInfo(key: "norm1") var norm1: LayerNorm
  @ModuleInfo(key: "norm2") var norm2: LayerNorm
  @ModuleInfo(key: "attn") var attention: NativeQwen4ExpVisionAttention
  @ModuleInfo(key: "mlp") var mlp: NativeQwen4ExpVisionMLP

  init(_ c: NativeQwen4ExpVisionContract) {
    _norm1.wrappedValue = LayerNorm(dimensions: c.hiddenDimensions, eps: 1e-6)
    _norm2.wrappedValue = LayerNorm(dimensions: c.hiddenDimensions, eps: 1e-6)
    _attention.wrappedValue = NativeQwen4ExpVisionAttention(dimensions: c.hiddenDimensions, heads: c.heads)
    _mlp.wrappedValue = NativeQwen4ExpVisionMLP(
      dimensions: c.hiddenDimensions, hidden: c.intermediateDimensions, approximation: c.approximation)
    super.init()
  }

  func callAsFunction(_ x: MLXArray, segments: [Int], cos: MLXArray, sin: MLXArray) -> MLXArray {
    let h = x + attention(norm1(x), segments: segments, cos: cos, sin: sin)
    return h + mlp(norm2(h))
  }
}

final class NativeQwen4ExpVisionMerger: Module, UnaryLayer {
  let width: Int
  @ModuleInfo(key: "norm") var norm: LayerNorm
  @ModuleInfo(key: "linear_fc1") var fc1: Linear
  @ModuleInfo(key: "linear_fc2") var fc2: Linear
  @ModuleInfo(key: "act") var activation: GELU

  init(_ c: NativeQwen4ExpVisionContract) {
    width = c.hiddenDimensions * c.mergeSize * c.mergeSize
    _norm.wrappedValue = LayerNorm(dimensions: c.hiddenDimensions, eps: 1e-6)
    _fc1.wrappedValue = Linear(width, width)
    _fc2.wrappedValue = Linear(width, c.outputDimensions)
    _activation.wrappedValue = GELU()
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    fc2(activation(fc1(norm(x).reshaped(-1, width))))
  }
}

/// Qwen3-VL vision tower as Qwen3.8-Flash-Next ships it (`visual.*`): Conv3d
/// patch embedding, bilinearly interpolated learned positions, 2-D rotary
/// block attention per image or frame, and a 2×2 patch merger into the text
/// hidden width. DeepStack mergers are refused by the contract.
final class NativeQwen4ExpVisionTower: Module {
  let c: NativeQwen4ExpVisionContract
  @ModuleInfo(key: "patch_embed") var patchEmbed: NativeQwen4ExpVisionPatchEmbed
  @ModuleInfo(key: "pos_embed") var positionEmbedding: Embedding
  @ModuleInfo(key: "blocks") var blocks: [NativeQwen4ExpVisionBlock]
  @ModuleInfo(key: "merger") var merger: NativeQwen4ExpVisionMerger

  init(_ c: NativeQwen4ExpVisionContract) {
    self.c = c
    _patchEmbed.wrappedValue = NativeQwen4ExpVisionPatchEmbed(c)
    _positionEmbedding.wrappedValue = Embedding(embeddingCount: c.positionEmbeddings, dimensions: c.hiddenDimensions)
    _blocks.wrappedValue = (0..<c.depth).map { _ in NativeQwen4ExpVisionBlock(c) }
    _merger.wrappedValue = NativeQwen4ExpVisionMerger(c)
    super.init()
  }

  /// Checkpoint name (after the `visual.` family prefix) and tensor this
  /// module tree loads: HF Conv3d `[out, in, t, h, w]` becomes channels-last.
  static func sanitize(_ name: String, _ value: MLXArray, _ c: NativeQwen4ExpVisionContract) -> (String, MLXArray)? {
    if name.contains("position_ids") { return nil }
    if name == "patch_embed.proj.weight", value.ndim == 5, value.dim(-1) != c.inputChannels {
      return (name, value.transposed(0, 2, 3, 4, 1))
    }
    return (name, value)
  }

  /// Merge-block order (h, w) coordinates of every patch, frames repeated.
  private func rotaryFactors(_ grids: [THW]) -> (MLXArray, MLXArray) {
    let quarter = c.headDimensions / 2
    let inverse = (0..<(quarter / 2)).map { 1 / Float(pow(10_000, Double(2 * $0) / Double(quarter))) }
    let m = c.mergeSize
    var rows: [Float] = [], cols: [Float] = []
    for grid in grids {
      var hs: [Float] = [], ws: [Float] = []
      for bh in 0..<(grid.h / m) {
        for bw in 0..<(grid.w / m) {
          for ih in 0..<m {
            for iw in 0..<m {
              hs.append(Float(bh * m + ih)); ws.append(Float(bw * m + iw))
            }
          }
        }
      }
      for _ in 0..<grid.t { rows += hs; cols += ws }
    }
    let freq = MLXArray(inverse).reshaped(1, -1)
    let n = rows.count
    let angles = concatenated(
      [MLXArray(rows).reshaped(n, 1) * freq, MLXArray(cols).reshaped(n, 1) * freq], axis: -1)
    // [N, head/2] tiled to [N, 1, head] against [N, heads, head].
    let full = tiled(angles.expandedDimensions(axis: 1), repetitions: [1, 1, 2])
    return (MLX.cos(full), MLX.sin(full))
  }

  /// Bilinear interpolation of the learned square position grid, weights in
  /// `dtype` (the patch dtype; the table itself may be stored quantized).
  private func positions(_ grids: [THW], dtype: DType) -> MLXArray {
    let side = c.gridPerSide, maxIndex = Float(side - 1)
    var corners: [[Int32]] = Array(repeating: [], count: 4)
    var weights: [[Float]] = Array(repeating: [], count: 4)
    var sizes: [Int] = []
    for grid in grids {
      sizes.append(grid.h * grid.w)
      let hs = (0..<grid.h).map { Float($0) * maxIndex / Float(max(1, grid.h - 1)) }
      let ws = (0..<grid.w).map { Float($0) * maxIndex / Float(max(1, grid.w - 1)) }
      for h in hs {
        let h0 = Int(h), h1 = min(h0 + 1, side - 1), dh = h - Float(h0)
        for w in ws {
          let w0 = Int(w), w1 = min(w0 + 1, side - 1), dw = w - Float(w0)
          corners[0].append(Int32(h0 * side + w0)); weights[0].append((1 - dh) * (1 - dw))
          corners[1].append(Int32(h0 * side + w1)); weights[1].append((1 - dh) * dw)
          corners[2].append(Int32(h1 * side + w0)); weights[2].append(dh * (1 - dw))
          corners[3].append(Int32(h1 * side + w1)); weights[3].append(dh * dw)
        }
      }
    }
    var embedded: MLXArray?
    for corner in 0..<4 {
      let term = positionEmbedding(MLXArray(corners[corner]))
        * MLXArray(weights[corner]).asType(dtype).expandedDimensions(axis: -1)
      embedded = embedded.map { $0 + term } ?? term
    }
    var offset = 0, result: [MLXArray] = []
    let m = c.mergeSize, width = c.hiddenDimensions
    for (grid, size) in zip(grids, sizes) {
      let rows = embedded![offset..<(offset + size), 0...]
      offset += size
      result.append(
        tiled(rows, repetitions: [grid.t, 1])
          .reshaped(grid.t, grid.h / m, m, grid.w / m, m, width)
          .transposed(0, 1, 3, 2, 4, 5).reshaped(-1, width))
    }
    return concatenated(result, axis: 0)
  }

  /// Merged features `[Σ t·h·w / merge², out_hidden_size]` for `pixels`
  /// laid out as the Qwen VL processors patchify them.
  func callAsFunction(_ pixels: MLXArray, grids: [THW]) -> MLXArray {
    var hidden = patchEmbed(pixels)
    hidden = hidden + positions(grids, dtype: hidden.dtype).asType(hidden.dtype)
    let (cos, sin) = rotaryFactors(grids)
    var segments = [0]
    for grid in grids { for _ in 0..<grid.t { segments.append(segments.last! + grid.h * grid.w) } }
    for block in blocks { hidden = block(hidden, segments: segments, cos: cos, sin: sin) }
    return merger(hidden)
  }
}

// MARK: - M-RoPE

/// Qwen3-VL multimodal rotary positions (mlx-swift-lm `getRopeIndex`) for one
/// sequence, and the interleaved section factors (`Qwen35Language.RotaryEmbedding`).
enum NativeQwen4ExpMRoPE {
  /// `[3][T]` temporal/height/width positions and the delta later text
  /// continues with (`max + 1 - T`). Each media block must be a contiguous
  /// run of its placeholder token of the grid's merged size.
  static func positions(
    tokens: [Int], images: [THW], videos: [THW], merge: Int, imageToken: Int, videoToken: Int?
  ) throws -> (positions: [[Int32]], delta: Int) {
    var out: [[Int32]] = [[], [], []]
    var next = 0, cursor = 0, imageIndex = 0, videoIndex = 0
    func appendText(_ count: Int) {
      for i in 0..<count { for axis in 0..<3 { out[axis].append(Int32(next + i)) } }
      next += count
    }
    while cursor < tokens.count {
      let token = tokens[cursor]
      let grid: THW
      if token == imageToken, imageIndex < images.count {
        grid = images[imageIndex]; imageIndex += 1
      } else if let videoToken, token == videoToken, videoIndex < videos.count {
        grid = videos[videoIndex]; videoIndex += 1
      } else if token == imageToken || token == videoToken {
        throw CoreFailure(code: "invalid_input", message: "More media placeholders than media in the prompt.")
      } else {
        appendText(1); cursor += 1; continue
      }
      let h = grid.h / merge, w = grid.w / merge, count = grid.t * h * w
      guard cursor + count <= tokens.count, tokens[cursor..<(cursor + count)].allSatisfy({ $0 == token }) else {
        throw CoreFailure(code: "invalid_input", message: "Media placeholders do not match the media grid.")
      }
      for t in 0..<grid.t {
        for y in 0..<h {
          for x in 0..<w {
            out[0].append(Int32(next + t)); out[1].append(Int32(next + y)); out[2].append(Int32(next + x))
          }
        }
      }
      next += max(grid.t, h, w)
      cursor += count
    }
    guard imageIndex == images.count, videoIndex == videos.count else {
      throw CoreFailure(code: "invalid_input", message: "The prompt has fewer media placeholders than media.")
    }
    return (out, next - tokens.count)
  }

  /// F32 cos/sin `[1, 1, T, rotary]` for positions `[3, 1, T]`: frequency
  /// `i` reads the height channel when `i % 3 == 1` and `i < 3·h`, the width
  /// channel when `i % 3 == 2` and `i < 3·w`, and time otherwise.
  static func rotary(positions: MLXArray, rotaryDimensions: Int, theta: Double, sections: [Int])
    -> NativeQwen4ExpRotary
  {
    rotary(
      positions: positions, spectrum: .init(dimensions: rotaryDimensions, theta: theta, yarn: nil),
      sections: sections)
  }

  /// YaRN changes the per-pair frequencies and scales cos and sin by its
  /// attention factor (transformers `_compute_yarn_parameters`).
  static func rotary(positions: MLXArray, spectrum: NativeQwen4ExpContract.Rotary, sections: [Int])
    -> NativeQwen4ExpRotary
  {
    let half = spectrum.dimensions / 2
    var channel = [Int32](repeating: 0, count: half)
    for (axis, start) in [(1, 1), (2, 2)] {
      for i in stride(from: start, to: min(sections[axis] * 3, half), by: 3) { channel[i] = Int32(axis) }
    }
    let inverse = spectrum.inverseFrequencies.map(Float.init)
    let chosen = take(positions.asType(.float32), MLXArray(channel), axis: 0)  // [half, B, T]
    let angles = chosen.transposed(1, 2, 0) * MLXArray(inverse)
    let full = concatenated([angles, angles], axis: -1).expandedDimensions(axis: 1)
    let factor = Float(spectrum.attentionFactor)
    guard factor != 1 else { return .init(cos: MLX.cos(full), sin: MLX.sin(full)) }
    return .init(cos: MLX.cos(full) * factor, sin: MLX.sin(full) * factor)
  }
}

// MARK: - Media prefill

extension NativeQwen4ExpModel {
  /// Encodes the media, scatters image rows onto image placeholders and video
  /// rows onto video placeholders, and prefills the prompt with M-RoPE
  /// positions continuing any cached prefix. Later text continues from the
  /// cache offset plus the accumulated delta.
  func prepareMedia(
    _ input: LMInput, vision: NativeQwen4ExpVisionContract, cache: [KVCache], prefill: PrefillParameters
  ) throws -> PrepareResult {
    guard let visual else { throw vision.missingTower }
    var ids = input.text.tokens
    if ids.ndim == 1 { ids = ids.expandedDimensions(axis: 0) }
    guard ids.ndim == 2, ids.dim(0) == 1 else {
      throw CoreFailure(code: "invalid_input", message: "Qwen3.8-Flash-Next media prompts are a single sequence.")
    }
    if input.video != nil, vision.videoToken == nil {
      throw CoreFailure(code: "unavailable_capability", message: "This checkpoint declares no video_token_id.")
    }
    let images = input.image.map { $0.frames ?? [] } ?? [], videos = input.video.map { $0.frames ?? [] } ?? []
    let grids = images + videos
    guard !grids.isEmpty, (input.image == nil || !images.isEmpty), (input.video == nil || !videos.isEmpty),
      grids.allSatisfy({ $0.t > 0 && $0.h.isMultiple(of: vision.mergeSize) && $0.w.isMultiple(of: vision.mergeSize) })
    else { throw CoreFailure(code: "invalid_input", message: "Media input carried no valid patch grid.") }
    let tokens = ids[0].asType(.int32).asArray(Int32.self).map(Int.init)
    let (positionRows, delta) = try NativeQwen4ExpMRoPE.positions(
      tokens: tokens, images: images, videos: videos, merge: vision.mergeSize,
      imageToken: vision.imageToken, videoToken: vision.videoToken)

    let towerType = visual.patchEmbed.proj.weight.dtype
    let pixels = concatenated([input.image?.pixels, input.video?.pixels].compactMap { $0?.asType(towerType) }, axis: 0)
    // The tower attends across the concatenated grids as one call, so the whole media set is one
    // entry; its grids are part of the key.
    let features = imageFeatureStore?.features(
      pixels: pixels, context: "qwen4_exp:" + grids.map { "\($0.t)x\($0.h)x\($0.w)" }.joined(separator: ","),
      featureDType: towerType) { visual(pixels, grids: grids) } ?? visual(pixels, grids: grids)
    let divisor = vision.mergeSize * vision.mergeSize
    let imageRows = images.reduce(0) { $0 + $1.product / divisor }
    var rowForToken = [Int32](repeating: 0, count: tokens.count)
    var isMedia = [Bool](repeating: false, count: tokens.count)
    var imageRow = 0, videoRow = imageRows
    for (index, token) in tokens.enumerated() {
      if token == vision.imageToken, !images.isEmpty {
        rowForToken[index] = Int32(imageRow); imageRow += 1; isMedia[index] = true
      } else if let video = vision.videoToken, token == video, !videos.isEmpty {
        rowForToken[index] = Int32(videoRow); videoRow += 1; isMedia[index] = true
      }
    }
    guard imageRow == imageRows, videoRow == features.dim(0) else {
      throw CoreFailure(code: "invalid_input", message: "Media features do not match the prompt's placeholders.")
    }
    var embeddings = text.embedding(ids)
    if let compute = contract.computeType?.dtype { embeddings = embeddings.asType(compute) }
    let gathered = take(features.asType(embeddings.dtype), MLXArray(rowForToken), axis: 0)
      .expandedDimensions(axis: 0)
    embeddings = MLX.where(MLXArray(isMedia).reshaped(1, tokens.count, 1), gathered, embeddings)

    let qsa = cache.compactMap { $0 as? NativeQwen4ExpQSACache }
    let shift = (qsa.first?.offset ?? cache.first?.offset ?? 0) + (qsa.first?.ropeDelta ?? 0)
    let positions = MLXArray(positionRows.flatMap { $0 }).reshaped(3, 1, tokens.count) + MLXArray(Int32(shift))
    let rotary = NativeQwen4ExpMRoPE.rotary(
      positions: positions, spectrum: vision.textRotary, sections: vision.mropeSections)
    let step = prefill.chunkLength(forChunking: tokens.count) ?? tokens.count
    var start = 0
    var logits = MLXArray.zeros([1, 0, contract.vocabularySize])
    while start < tokens.count {
      let end = min(tokens.count, start + step)
      logits = forward(
        ids[0..., start..<end], embeddings: embeddings[0..., start..<end, 0...],
        rotary: rotary.sliced(start..<end), cache: cache.isEmpty ? nil : cache)
      if end < tokens.count { eval(cache) }
      start = end
    }
    let accumulated = (qsa.first?.ropeDelta ?? 0) + delta
    for layer in qsa { layer.ropeDelta = accumulated }
    return .logits(LMOutput(logits: logits))
  }
}

extension NativeQwen4ExpVisionContract {
  var missingTower: CoreFailure {
    CoreFailure(code: "unavailable_capability", message: "This Qwen3.8-Flash-Next model has no vision tower loaded.")
  }
}

// MARK: - Vision loader

enum NativeQwen4ExpVisionRegistration {
  /// Loads a `qwen4_exp` folder with the vision loader, admitting its JANGH2
  /// banks and PLE tables for this load only; nil for other families.
  static func load(_ model: LocalMLXModel) async throws -> ModelContainer? {
    let config = HubModelFiles.json(model.directory.appendingPathComponent("config.json"))
    guard config?["model_type"] as? String == "qwen4_exp" else { return nil }
    await NativeQwen4ExpArchitectureRegistration.register()
    return try await NativeQwen4ExpPreflight.loading(directory: model.directory) {
      ModelContainer(context: try await VLMModelFactory.shared._load(
        configuration: model.loadConfiguration.resolved,
        tokenizerLoader: NativeMLXTokenizerLoader(
          templates: model.chatTemplate?.sources, isolated: model.chatTemplate?.custom == true)))
    }
  }
}

extension NativeQwen4ExpModel: VLMImageFeatureStoreAttaching {}
