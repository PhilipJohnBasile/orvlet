// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Adapted from Osaurus vmlx-swift Glm5Next (MIT); see THIRD-PARTY-NOTICES.md.
// Modified by Orvlet: strict vision contract, config-checked conv layouts, exact-GELU merger.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// The reviewed `vision_config` subset of glm5_next plus the media token ids
/// (specs/glm5-next-architecture.md, "Vision"). Anything else is refused.
struct NativeGlm5NextVisionContract: Sendable, Equatable {
  let depth: Int
  let hiddenSize: Int
  let intermediateSize: Int
  let outHiddenSize: Int
  let heads: Int
  let inChannels: Int
  let patchSize: Int
  let spatialMergeSize: Int
  let temporalPatchSize: Int
  let rmsNormEps: Float
  let projectionIntermediateSize: Int
  let swigluLimit: Float?
  let imageTokenId: Int
  let videoTokenId: Int?

  var headDim: Int { hiddenSize / heads }

  static let modelType = "glm5_next_vision"

  static func invalid(_ message: String) -> CoreFailure {
    .init(code: "invalid_model", message: message)
  }

  /// Nil when the configuration declares no vision tower (no `vision_config`
  /// or no `image_token_id`); a declared but unreviewed tower is an error.
  static func declared(in data: Data, textHiddenSize: Int) throws -> Self? {
    guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw invalid("This glm5_next config.json is not a JSON object.")
    }
    guard let vision = root["vision_config"] as? [String: Any], root["image_token_id"] is NSNumber
    else { return nil }
    return try Self(vision: vision, root: root, textHiddenSize: textHiddenSize)
  }

  init(vision v: [String: Any], root: [String: Any], textHiddenSize: Int) throws {
    func int(_ name: String, in object: [String: Any], limit: Int = 1 << 20) throws -> Int {
      guard let number = object[name] as? NSNumber, CFNumberIsFloatType(number) == false,
        number.intValue > 0, number.intValue <= limit
      else { throw Self.invalid("glm5_next vision_config requires a positive \(name).") }
      return number.intValue
    }
    func float(_ name: String) throws -> Float? {
      guard let value = v[name] else { return nil }
      guard let number = value as? NSNumber, number.doubleValue.isFinite, number.doubleValue > 0 else {
        throw Self.invalid("glm5_next vision_config declares an invalid \(name).")
      }
      return Float(number.doubleValue)
    }
    if let type = v["model_type"] as? String, type != Self.modelType {
      throw Self.invalid("glm5_next vision_config declares an unreviewed model_type.")
    }
    guard (v["hidden_act"] as? String ?? "silu") == "silu",
      (v["attention_bias"] as? Bool ?? true) == true
    else { throw Self.invalid("unsupported glm5_next vision tower variant.") }
    depth = try int("depth", in: v, limit: 256)
    hiddenSize = try int("hidden_size", in: v)
    intermediateSize = try int("intermediate_size", in: v)
    outHiddenSize = try int("out_hidden_size", in: v)
    heads = try int("num_heads", in: v, limit: 1024)
    inChannels = try int("in_channels", in: v, limit: 4)
    patchSize = try int("patch_size", in: v, limit: 64)
    spatialMergeSize = try int("spatial_merge_size", in: v, limit: 8)
    temporalPatchSize = try int("temporal_patch_size", in: v, limit: 8)
    rmsNormEps = try float("rms_norm_eps") ?? 1e-5
    projectionIntermediateSize =
      v["projection_intermediate_size"] == nil
      ? outHiddenSize : try int("projection_intermediate_size", in: v)
    swigluLimit = try float("swiglu_limit")
    imageTokenId = try int("image_token_id", in: root, limit: 1 << 24)
    videoTokenId = root["video_token_id"] == nil ? nil : try int("video_token_id", in: root, limit: 1 << 24)
    // The 2-D rotary splits each head in four (two axes, half rotation).
    guard hiddenSize.isMultiple(of: heads), (hiddenSize / heads).isMultiple(of: 4),
      outHiddenSize == textHiddenSize
    else { throw Self.invalid("glm5_next vision geometry is not admitted.") }
  }
}

// MARK: - Tower

/// 2-D rotary over (h, w) patch coordinates; `dimensions` is `head_dim / 2`.
struct NativeGlm5NextVisionRotary {
  let inverseFrequencies: MLXArray

  init(dimensions: Int, theta: Float = 10_000) {
    let exponents = MLXArray(stride(from: 0, to: dimensions, by: 2).map { Float($0) / Float(dimensions) })
    inverseFrequencies = 1 / pow(MLXArray(theta), exponents)
  }

  /// `positions` `[N, 2]` to cos/sin `[N, head_dim]`.
  func callAsFunction(_ positions: MLXArray) -> (cos: MLXArray, sin: MLXArray) {
    let frequencies = positions.asType(.float32).expandedDimensions(axis: -1) * inverseFrequencies
    let flat = frequencies.reshaped(positions.dim(0), -1)
    let embedding = concatenated([flat, flat], axis: -1)
    return (cos(embedding), sin(embedding))
  }

  /// (h, w) per patch in the processor's block-major order.
  static func positionIds(grid: THW, mergeSize m: Int) -> MLXArray {
    let h = grid.h, w = grid.w
    let rows = broadcast(MLXArray(Int32(0)..<Int32(h)).reshaped(h, 1), to: [h, w])
    let columns = broadcast(MLXArray(Int32(0)..<Int32(w)).reshaped(1, w), to: [h, w])
    func blockMajor(_ x: MLXArray) -> MLXArray {
      x.reshaped(h / m, m, w / m, m).transposed(0, 2, 1, 3).reshaped(-1)
    }
    let single = stacked([blockMajor(rows), blockMajor(columns)], axis: -1)
    return grid.t == 1 ? single : tiled(single, repetitions: [grid.t, 1])
  }
}

final class NativeGlm5NextVisionAttention: Module {
  let heads: Int
  let headDim: Int
  let scale: Float
  @ModuleInfo(key: "qkv") var qkv: Linear
  @ModuleInfo(key: "q_norm") var qNorm: RMSNorm
  @ModuleInfo(key: "k_norm") var kNorm: RMSNorm
  @ModuleInfo(key: "proj") var proj: Linear

  init(_ c: NativeGlm5NextVisionContract) {
    heads = c.heads
    headDim = c.headDim
    scale = pow(Float(c.headDim), -0.5)
    _qkv.wrappedValue = Linear(c.hiddenSize, 3 * c.hiddenSize, bias: true)
    _qNorm.wrappedValue = RMSNorm(dimensions: c.headDim, eps: c.rmsNormEps)
    _kNorm.wrappedValue = RMSNorm(dimensions: c.headDim, eps: c.rmsNormEps)
    _proj.wrappedValue = Linear(c.hiddenSize, c.hiddenSize, bias: true)
    super.init()
  }

  func callAsFunction(_ x: MLXArray, rotary: (cos: MLXArray, sin: MLXArray)) -> MLXArray {
    let b = x.dim(0), t = x.dim(1)
    let fused = qkv(x).reshaped(b, t, 3, heads, headDim).transposed(2, 0, 3, 1, 4)
    // Per-head norms, then the rotary (the reference order).
    var q = qNorm(fused[0]), k = kNorm(fused[1])
    let v = fused[2]
    func rotateHalf(_ x: MLXArray) -> MLXArray {
      let half = x.dim(-1) / 2
      return concatenated([-x[.ellipsis, half...], x[.ellipsis, ..<half]], axis: -1)
    }
    let cosine = rotary.cos[.newAxis, .newAxis], sine = rotary.sin[.newAxis, .newAxis]
    let qF = q.asType(.float32), kF = k.asType(.float32)
    q = (qF * cosine + rotateHalf(qF) * sine).asType(q.dtype)
    k = (kF * cosine + rotateHalf(kF) * sine).asType(k.dtype)
    let out = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: .none)
    return proj(out.transposed(0, 2, 1, 3).reshaped(b, t, heads * headDim))
  }
}

/// Biased clamped SwiGLU.
final class NativeGlm5NextVisionMLP: Module {
  let limit: Float?
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear

  init(_ c: NativeGlm5NextVisionContract) {
    limit = c.swigluLimit
    _gate.wrappedValue = Linear(c.hiddenSize, c.intermediateSize, bias: true)
    _up.wrappedValue = Linear(c.hiddenSize, c.intermediateSize, bias: true)
    _down.wrappedValue = Linear(c.intermediateSize, c.hiddenSize, bias: true)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    down(NativeGlm5NextActivation.clampedSwiGLU(gate: gate(x), up: up(x), limit: limit))
  }
}

final class NativeGlm5NextVisionBlock: Module {
  @ModuleInfo(key: "norm1") var norm1: RMSNorm
  @ModuleInfo(key: "norm2") var norm2: RMSNorm
  @ModuleInfo(key: "attn") var attention: NativeGlm5NextVisionAttention
  @ModuleInfo(key: "mlp") var mlp: NativeGlm5NextVisionMLP

  init(_ c: NativeGlm5NextVisionContract) {
    _norm1.wrappedValue = RMSNorm(dimensions: c.hiddenSize, eps: c.rmsNormEps)
    _norm2.wrappedValue = RMSNorm(dimensions: c.hiddenSize, eps: c.rmsNormEps)
    _attention.wrappedValue = NativeGlm5NextVisionAttention(c)
    _mlp.wrappedValue = NativeGlm5NextVisionMLP(c)
    super.init()
  }

  func callAsFunction(_ x: MLXArray, rotary: (cos: MLXArray, sin: MLXArray)) -> MLXArray {
    let h = x + attention(norm1(x), rotary: rotary)
    return h + mlp(norm2(h))
  }
}

/// Conv3d patchifier over `temporal_patch_size` frames.
final class NativeGlm5NextPatchEmbed: Module {
  let inChannels: Int
  let temporal: Int
  let patch: Int
  let hidden: Int
  @ModuleInfo(key: "proj") var proj: Conv3d

  init(_ c: NativeGlm5NextVisionContract) {
    inChannels = c.inChannels
    temporal = c.temporalPatchSize
    patch = c.patchSize
    hidden = c.hiddenSize
    let kernel = IntOrTriple((c.temporalPatchSize, c.patchSize, c.patchSize))
    _proj.wrappedValue = Conv3d(
      inputChannels: c.inChannels, outputChannels: c.hiddenSize, kernelSize: kernel, stride: kernel,
      bias: true)
    super.init()
  }

  /// Flat `[N, C * T * p * p]` rows to `[N, hidden]`.
  func callAsFunction(_ patches: MLXArray) -> MLXArray {
    let unfolded = patches.reshaped(-1, inChannels, temporal, patch, patch).movedAxis(source: 1, destination: 4)
    return proj(unfolded).reshaped(-1, hidden)
  }
}

/// Projection, LayerNorm, exact GELU (`nn.GELU()` in the Hugging Face GLM-4V
/// merger), then the clamped SwiGLU at `projection_intermediate_size`.
final class NativeGlm5NextPatchMerger: Module {
  let limit: Float?
  @ModuleInfo(key: "proj") var proj: Linear
  @ModuleInfo(key: "post_projection_norm") var norm: LayerNorm
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear

  init(_ c: NativeGlm5NextVisionContract) {
    let out = c.outHiddenSize, inner = c.projectionIntermediateSize
    limit = c.swigluLimit
    _proj.wrappedValue = Linear(out, out, bias: false)
    _norm.wrappedValue = LayerNorm(dimensions: out)
    _gate.wrappedValue = Linear(out, inner, bias: false)
    _up.wrappedValue = Linear(out, inner, bias: false)
    _down.wrappedValue = Linear(inner, out, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let h = gelu(norm(proj(x)))
    return down(NativeGlm5NextActivation.clampedSwiGLU(gate: gate(h), up: up(h), limit: limit))
  }
}

/// The `visual` tower: patch embed, rotary blocks, RMSNorm, a `merge x merge`
/// convolution over consecutive (block-major) rows that widens to the
/// language width, and the merger.
final class NativeGlm5NextVisionTower: Module {
  let contract: NativeGlm5NextVisionContract
  let rotary: NativeGlm5NextVisionRotary
  @ModuleInfo(key: "patch_embed") var patchEmbed: NativeGlm5NextPatchEmbed
  @ModuleInfo(key: "blocks") var blocks: [NativeGlm5NextVisionBlock]
  @ModuleInfo(key: "post_layernorm") var postNorm: RMSNorm
  @ModuleInfo(key: "downsample") var downsample: Conv2d
  @ModuleInfo(key: "merger") var merger: NativeGlm5NextPatchMerger

  init(_ c: NativeGlm5NextVisionContract) {
    contract = c
    rotary = NativeGlm5NextVisionRotary(dimensions: c.headDim / 2)
    _patchEmbed.wrappedValue = NativeGlm5NextPatchEmbed(c)
    _blocks.wrappedValue = (0..<c.depth).map { _ in NativeGlm5NextVisionBlock(c) }
    _postNorm.wrappedValue = RMSNorm(dimensions: c.hiddenSize, eps: c.rmsNormEps)
    _downsample.wrappedValue = Conv2d(
      inputChannels: c.hiddenSize, outputChannels: c.outHiddenSize,
      kernelSize: .init(c.spatialMergeSize), stride: .init(c.spatialMergeSize))
    _merger.wrappedValue = NativeGlm5NextPatchMerger(c)
    super.init()
  }

  /// One grid's rows `[t*h*w, C*T*p*p]` to `[t*h*w / merge^2, out_hidden]`.
  func callAsFunction(_ patches: MLXArray, grid: THW) throws -> MLXArray {
    let m = contract.spatialMergeSize
    let width = contract.inChannels * contract.temporalPatchSize * contract.patchSize * contract.patchSize
    guard grid.t > 0, grid.h > 0, grid.w > 0, grid.h.isMultiple(of: m), grid.w.isMultiple(of: m),
      patches.ndim == 2, patches.dim(0) == grid.product, patches.dim(1) == width
    else {
      throw CoreFailure(code: "invalid_input", message: "The GLM 5 image patches do not match their grid.")
    }
    let rotation = rotary(NativeGlm5NextVisionRotary.positionIds(grid: grid, mergeSize: m))
    var h = patchEmbed(patches).expandedDimensions(axis: 0)
    for block in blocks { h = block(h, rotary: rotation) }
    h = postNorm(h).squeezed(axis: 0)
    h = downsample(h.reshaped(-1, m, m, h.dim(-1)))
    return merger(h.reshaped(-1, h.dim(-1)))
  }

  // MARK: Checkpoint keys

  /// `visual.` for every tower spelling, or nil for a non-tower key.
  static func canonicalKey(_ key: String) -> String? {
    for prefix in ["", "model.", "language_model.", "model.language_model."] {
      for stem in ["visual.", "vision_model.", "vision_tower."] where key.hasPrefix(prefix + stem) {
        return "visual." + key.dropFirst(prefix.count + stem.count)
      }
    }
    return nil
  }

  /// Torch conv layouts move to MLX channels-last; the configured channel
  /// counts decide, so an already converted tensor is left alone.
  func sanitize(key: String, value: MLXArray) -> MLXArray {
    if key == "visual.patch_embed.proj.weight", value.ndim == 5,
      value.dim(1) == contract.inChannels, value.dim(4) != contract.inChannels
    {
      return value.transposed(0, 2, 3, 4, 1)
    }
    if key == "visual.downsample.weight", value.ndim == 4,
      value.dim(1) == contract.hiddenSize, value.dim(3) != contract.hiddenSize
    {
      return value.transposed(0, 2, 3, 1)
    }
    return value
  }
}
