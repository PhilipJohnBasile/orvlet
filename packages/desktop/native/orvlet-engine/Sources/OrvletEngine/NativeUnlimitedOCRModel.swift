// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// Reviewed configuration of the Unlimited-OCR checkpoint (specs/native-ocr-unlimited-row2412.md).
/// Anything outside the reviewed shape is refused at load time.
struct NativeUnlimitedOCRConfig: Sendable, Equatable {
  var hiddenSize = 1280
  var intermediateSize = 6848
  var moeIntermediateSize = 896
  var layers = 12
  var heads = 10
  var routedExperts = 64
  var sharedExperts = 2
  var expertsPerToken = 6
  var firstKDenseReplace = 1
  var rmsNormEps: Float = 1e-6
  /// The reference runtime rotates with base 10000 although config.json lists 500000 for the language config;
  /// the engine follows the runtime that reproduces the reference output (specs/native-ocr-unlimited-row2412.md).
  var ropeTheta: Float = 10_000
  var vocabSize = 129_280
  var slidingWindow = 128
  var imageTokenId = 128_815
  var eosTokenId = 1
  var bosTokenId = 0
  var projectorInput = 2048
  var quantGroupSize = 32
  var quantBits = 8
  var quantMode: QuantizationMode = .mxfp8
  /// Unlimited-OCR-2 only: the DASH block-sparse attention settings. Nil for Unlimited-OCR 1 (ring window).
  var dash: NativeOCRDashConfig?

  static func load(directory: URL) throws -> Self {
    let url = directory.appendingPathComponent("config.json")
    guard let data = try? Data(contentsOf: url), data.count <= 4 << 20,
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { throw CoreFailure(code: "invalid_model", message: "The OCR model folder has no readable config.json.") }
    guard (root["model_type"] as? String) == "unlimited-ocr" else {
      throw CoreFailure(
        code: "unsupported_model",
        message: "The native OCR path loads model_type unlimited-ocr; this folder declares \(root["model_type"] as? String ?? "none").")
    }
    var config = Self()
    let text = (root["language_config"] as? [String: Any]) ?? root
    func int(_ key: String, _ source: [String: Any]) -> Int? { (source[key] as? NSNumber)?.intValue }
    config.hiddenSize = int("hidden_size", text) ?? config.hiddenSize
    config.intermediateSize = int("intermediate_size", text) ?? config.intermediateSize
    config.moeIntermediateSize = int("moe_intermediate_size", text) ?? config.moeIntermediateSize
    config.layers = int("num_hidden_layers", text) ?? config.layers
    config.heads = int("num_attention_heads", text) ?? config.heads
    config.routedExperts = int("n_routed_experts", text) ?? config.routedExperts
    config.sharedExperts = int("n_shared_experts", text) ?? config.sharedExperts
    config.expertsPerToken = int("num_experts_per_tok", text) ?? config.expertsPerToken
    config.firstKDenseReplace = int("first_k_dense_replace", text) ?? config.firstKDenseReplace
    config.vocabSize = int("vocab_size", text) ?? config.vocabSize
    config.slidingWindow = int("sliding_window_size", text) ?? config.slidingWindow
    if let eps = (text["rms_norm_eps"] as? NSNumber)?.floatValue { config.rmsNormEps = eps }
    if let projector = root["projector_config"] as? [String: Any] {
      config.projectorInput = int("input_dim", projector) ?? config.projectorInput
    }
    if let quantization = root["quantization"] as? [String: Any] {
      config.quantGroupSize = int("group_size", quantization) ?? config.quantGroupSize
      config.quantBits = int("bits", quantization) ?? config.quantBits
      if let mode = quantization["mode"] as? String {
        guard let parsed = QuantizationMode(rawValue: mode) else {
          throw CoreFailure(code: "unsupported_model", message: "Unknown quantization mode \(mode).")
        }
        config.quantMode = parsed
      }
    }
    // The reviewed architecture: plain multi-head attention with a 128-wide head, no MLA.
    guard config.hiddenSize % config.heads == 0, config.hiddenSize / config.heads == 128,
      (text["kv_lora_rank"] is NSNull || text["kv_lora_rank"] == nil), config.layers > config.firstKDenseReplace
    else { throw CoreFailure(code: "unsupported_model", message: "This unlimited-ocr configuration is outside the reviewed shape.") }
    config.dash = try NativeOCRDashConfig.parse(root, layers: config.layers, headDim: config.hiddenSize / config.heads)
    return config
  }
}

// MARK: - Language model

private func ocrRoPE(_ x: MLXArray, offset: Int, theta: Float) -> MLXArray {
  MLXFast.RoPE(x, dimensions: x.dim(-1), traditional: false, base: theta, scale: 1, offset: offset)
}

/// The R-SWA key/value cache: the whole prompt is kept, then a ring of `window` slots holds the
/// newest decoded tokens. Keys are stored after RoPE, so overwriting a slot is safe.
final class NativeUnlimitedOCRCache {
  let window: Int
  var keys: MLXArray?
  var values: MLXArray?
  var offset = 0
  var prefill: Int?
  var ringPosition = 0
  init(window: Int) { self.window = window }

  func update(_ k: MLXArray, _ v: MLXArray) -> (MLXArray, MLXArray) {
    let count = k.dim(2)
    if prefill == nil {
      if count > 1 {
        keys = k
        values = v
        offset = count
        return (k, v)
      }
      prefill = offset
    }
    let limit = prefill! + window
    if offset < limit, let existing = keys, let existingValues = values {
      keys = concatenated([existing, k], axis: 2)
      values = concatenated([existingValues, v], axis: 2)
      offset += count
      if offset >= limit { ringPosition = 0 }
      return (keys!, values!)
    }
    let slot = prefill! + ringPosition
    keys![0..., 0..., slot..<(slot + 1), 0...] = k
    values![0..., 0..., slot..<(slot + 1), 0...] = v
    ringPosition = (ringPosition + 1) % window
    offset += 1
    return (keys!, values!)
  }
}

final class NativeOCRAttention: Module {
  let heads: Int
  let headDim: Int
  let theta: Float
  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  @ModuleInfo(key: "dash_router") var dashRouter: NativeOCRDashRouter?
  let dash: NativeOCRDashConfig?
  let layer: Int
  /// Queries per attention call of a DASH prefill, so the (queries, keys) mask stays bounded.
  static let dashQueryChunk = 1024

  init(_ config: NativeUnlimitedOCRConfig, index: Int = 0) {
    dash = config.dash
    layer = index
    if let dash = config.dash {
      _dashRouter.wrappedValue = NativeOCRDashRouter(hidden: config.hiddenSize, indexDim: dash.indexDim, eps: config.rmsNormEps)
    }
    heads = config.heads
    headDim = config.hiddenSize / config.heads
    theta = config.ropeTheta
    _qProj.wrappedValue = Linear(config.hiddenSize, config.hiddenSize, bias: false)
    _kProj.wrappedValue = Linear(config.hiddenSize, config.hiddenSize, bias: false)
    _vProj.wrappedValue = Linear(config.hiddenSize, config.hiddenSize, bias: false)
    _oProj.wrappedValue = Linear(config.hiddenSize, config.hiddenSize, bias: false)
  }

  func callAsFunction(_ x: MLXArray, cache: NativeUnlimitedOCRCache) -> MLXArray {
    let (b, l) = (x.dim(0), x.dim(1))
    var q = qProj(x).reshaped(b, l, heads, headDim).transposed(0, 2, 1, 3)
    var k = kProj(x).reshaped(b, l, heads, headDim).transposed(0, 2, 1, 3)
    let v = vProj(x).reshaped(b, l, heads, headDim).transposed(0, 2, 1, 3)
    q = ocrRoPE(q, offset: cache.offset, theta: theta)
    k = ocrRoPE(k, offset: cache.offset, theta: theta)
    let (keys, values) = cache.update(k, v)
    let out = MLXFast.scaledDotProductAttention(
      queries: q, keys: keys, values: values, scale: pow(Float(headDim), -0.5), mask: l > 1 ? .causal : .none)
    return oProj(out.transposed(0, 2, 1, 3).reshaped(b, l, -1))
  }

  /// DASH attention (Unlimited-OCR-2): every query reads its local window plus the routed blocks.
  /// A call with several tokens is the prefill; a call with one token is a decode step.
  func callAsFunction(_ x: MLXArray, step: NativeOCRDashStep, cache: NativeOCRDashCache) -> MLXArray {
    guard let dash, let router = dashRouter else {
      NativeForwardFailureLatch.recordCurrent(
        code: "provider_failure",
        message: "Unlimited-OCR DASH attention invoked without an initialized router.")
      return MLXArray.zeros(like: x)
    }
    let (b, l) = (x.dim(0), x.dim(1))
    var q = qProj(x).reshaped(b, l, heads, headDim).transposed(0, 2, 1, 3)
    var k = kProj(x).reshaped(b, l, heads, headDim).transposed(0, 2, 1, 3)
    let v = vProj(x).reshaped(b, l, heads, headDim).transposed(0, 2, 1, 3)
    q = ocrApplyPageRotary(q, cos: step.cos, sin: step.sin)
    k = ocrApplyPageRotary(k, cos: step.cos, sin: step.sin)
    let routerQueries = ocrApplyPageRotary(router.qNorm(router.qProj(x)), cos: step.cos, sin: step.sin).asType(.float32)[0]
    let routerKeys = ocrApplyPageRotary(router.kNorm(router.kProj(x)), cos: step.cos, sin: step.sin).asType(.float32)[0]
    let scale = pow(Float(headDim), -0.5)
    let positions = MLXArray(Int32(step.position)..<Int32(step.position + l))
    var out: MLXArray
    if l > 1 {
      // Prefill: block summaries over the whole prompt, then routed attention in query chunks.
      let blocks = (l + dash.blockSize - 1) / dash.blockSize
      let summaries = NativeOCRDash.summaries(keys: routerKeys, headCls: router.headCls, blockSize: dash.blockSize).summary
      let scores = NativeOCRDash.scores(queries: routerQueries, summaries: summaries, positions: positions, blocks: blocks, config: dash)
      var parts = [MLXArray]()
      for start in stride(from: 0, to: l, by: Self.dashQueryChunk) {
        let end = min(start + Self.dashQueryChunk, l)
        let selection = NativeOCRDash.select(
          scores: scores[start..<end], candidates: step.candidates.map { $0[start..<end] }, layer: layer, config: dash)
        let mask = NativeOCRDash.mask(selection, positions: positions[start..<end], blocks: blocks, keys: l, config: dash)
        if layer == 0, ProcessInfo.processInfo.environment["ORVLET_OCR_LAYERS"] != nil {
          NativeOCRTextModel.debugLayers["blocks\(start)"] = selection.blocks.asType(.int32)
          NativeOCRTextModel.debugLayers["valid\(start)"] = selection.valid.asType(.int32)
          NativeOCRTextModel.debugLayers["bias\(start)"] = selection.bias
        }
        parts.append(
          MLXFast.scaledDotProductAttention(
            queries: q[0..., 0..., start..<end, 0...], keys: k, values: v, scale: scale, mask: .array(mask.asType(q.dtype))))
      }
      out = parts.count == 1 ? parts[0] : concatenated(parts, axis: 2)
      cache.append(keys: k, values: v, router: routerKeys, headCls: router.headCls, blockSize: dash.blockSize)
    } else {
      cache.append(keys: k, values: v, router: routerKeys, headCls: router.headCls, blockSize: dash.blockSize)
      let count = cache.count
      let blocks = (count + dash.blockSize - 1) / dash.blockSize
      let scores = NativeOCRDash.scores(
        queries: routerQueries, summaries: cache.summaries, positions: positions, blocks: blocks, config: dash)
      let selection = NativeOCRDash.select(
        scores: scores, candidates: step.candidates.map { $0.reshaped(1, blocks) }, layer: layer, config: dash)
      let mask = NativeOCRDash.mask(selection, positions: positions, blocks: blocks, keys: count, config: dash)
      let weights = softmax(matmul(q.asType(.float32), cache.storedKeys.transposed(0, 1, 3, 2)) * scale + mask, axis: -1)
      out = matmul(weights, cache.storedValues).asType(x.dtype)
    }
    return oProj(out.transposed(0, 2, 1, 3).reshaped(b, l, -1))
  }
}

final class NativeOCRMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear
  init(hidden: Int, intermediate: Int) {
    _gate.wrappedValue = Linear(hidden, intermediate, bias: false)
    _up.wrappedValue = Linear(hidden, intermediate, bias: false)
    _down.wrappedValue = Linear(intermediate, hidden, bias: false)
  }
  func callAsFunction(_ x: MLXArray) -> MLXArray { down(silu(gate(x)) * up(x)) }
}

final class NativeOCRMoE: Module, UnaryLayer {
  let topK: Int
  var gate: NativeOCRGate
  @ModuleInfo(key: "switch_mlp") var switchMLP: SwitchGLU
  @ModuleInfo(key: "shared_experts") var shared: NativeOCRMLP
  init(_ config: NativeUnlimitedOCRConfig) {
    topK = config.expertsPerToken
    gate = NativeOCRGate(hidden: config.hiddenSize, experts: config.routedExperts)
    _switchMLP.wrappedValue = SwitchGLU(
      inputDims: config.hiddenSize, hiddenDims: config.moeIntermediateSize, numExperts: config.routedExperts)
    _shared.wrappedValue = NativeOCRMLP(
      hidden: config.hiddenSize, intermediate: config.moeIntermediateSize * config.sharedExperts)
  }
  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let scores = softmax(matmul(x, gate.weight.T), axis: -1, precise: true)
    let indices = argPartition(-scores, kth: topK - 1, axis: -1)[.ellipsis, ..<topK]
    let chosen = takeAlong(scores, indices, axis: -1)
    let expertOutput = switchMLP(x, indices)
    let routed = (expertOutput * chosen[.ellipsis, .newAxis]).sum(axis: -2)
    return routed + shared(x)
  }
}

final class NativeOCRGate: Module {
  var weight: MLXArray
  init(hidden: Int, experts: Int) { weight = zeros([experts, hidden]) }
}

final class NativeOCRDecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var attention: NativeOCRAttention
  var mlp: UnaryLayer
  @ModuleInfo(key: "input_layernorm") var inputNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postNorm: RMSNorm
  init(_ config: NativeUnlimitedOCRConfig, index: Int) {
    _attention.wrappedValue = NativeOCRAttention(config, index: index)
    mlp =
      index >= config.firstKDenseReplace
      ? NativeOCRMoE(config) : NativeOCRMLP(hidden: config.hiddenSize, intermediate: config.intermediateSize)
    _inputNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    _postNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
  }
  func callAsFunction(_ x: MLXArray, cache: NativeUnlimitedOCRCache) -> MLXArray {
    let h = x + attention(inputNorm(x), cache: cache)
    return h + mlp(postNorm(h))
  }
  func callAsFunction(_ x: MLXArray, step: NativeOCRDashStep, cache: NativeOCRDashCache) -> MLXArray {
    let h = x + attention(inputNorm(x), step: step, cache: cache)
    return h + mlp(postNorm(h))
  }
}

final class NativeOCRTextModel: Module {
  nonisolated(unsafe) static var debugLayers = [String: MLXArray]()
  @ModuleInfo(key: "embed_tokens") var embed: Embedding
  var layers: [NativeOCRDecoderLayer]
  var norm: RMSNorm
  init(_ config: NativeUnlimitedOCRConfig) {
    _embed.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    layers = (0..<config.layers).map { NativeOCRDecoderLayer(config, index: $0) }
    norm = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
  }
  func callAsFunction(embeddings: MLXArray, caches: [NativeUnlimitedOCRCache]) -> MLXArray {
    var h = embeddings
    let collect = ProcessInfo.processInfo.environment["ORVLET_OCR_LAYERS"] != nil && embeddings.dim(1) > 1
    for (index, (layer, cache)) in zip(layers, caches).enumerated() {
      h = layer(h, cache: cache)
      if collect { eval(h); Self.debugLayers["layer\(index)"] = h.asType(.float32) }
    }
    return norm(h)
  }
  func callAsFunction(embeddings: MLXArray, step: NativeOCRDashStep, caches: [NativeOCRDashCache]) -> MLXArray {
    var h = embeddings
    let collect = ProcessInfo.processInfo.environment["ORVLET_OCR_LAYERS"] != nil && embeddings.dim(1) > 1
    for (index, (layer, cache)) in zip(layers, caches).enumerated() {
      h = layer(h, step: step, cache: cache)
      if collect { eval(h); Self.debugLayers["layer\(index)"] = h.asType(.float32) }
    }
    return norm(h)
  }
}

final class NativeOCRLanguageModel: Module {
  var model: NativeOCRTextModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear
  init(_ config: NativeUnlimitedOCRConfig) {
    model = NativeOCRTextModel(config)
    _lmHead.wrappedValue = Linear(config.hiddenSize, config.vocabSize, bias: false)
  }
}

// MARK: - Vision: SAM ViT-B + CLIP-L + projector

private func ocrBicubicWeights(input: Int, output: Int) -> MLXArray {
  // Separable bicubic with an anti-aliased support (the PIL / PyTorch `antialias=True` rule), a = -0.5.
  func kernel(_ value: Double) -> Double {
    let a = -0.5
    let x = abs(value)
    if x < 1 { return ((a + 2) * x - (a + 3)) * x * x + 1 }
    if x < 2 { return (((x - 5) * x + 8) * x - 4) * a }
    return 0
  }
  let scale = Double(input) / Double(output)
  let filterScale = max(scale, 1)
  let support = 2 * filterScale
  var matrix = [Float](repeating: 0, count: output * input)
  for i in 0..<output {
    let center = (Double(i) + 0.5) * scale
    let low = max(Int(center - support + 0.5), 0)
    let high = min(Int(center + support + 0.5), input)
    var total = 0.0
    var weights = [Double]()
    for j in low..<high {
      let w = kernel((Double(j) - center + 0.5) / filterScale)
      weights.append(w)
      total += w
    }
    for (offset, w) in weights.enumerated() where total != 0 { matrix[i * input + low + offset] = Float(w / total) }
  }
  return MLXArray(matrix, [output, input])
}

/// Plain (not anti-aliased) bicubic weights with a = -0.75 and clamped edges: the CLIP position-embedding resize.
private func ocrPlainBicubicWeights(input: Int, output: Int) -> MLXArray {
  let a = -0.75
  func near(_ x: Double) -> Double { ((a + 2) * x - (a + 3)) * x * x + 1 }
  func far(_ x: Double) -> Double { ((a * x - 5 * a) * x + 8 * a) * x - 4 * a }
  let scale = Double(input) / Double(output)
  var matrix = [Float](repeating: 0, count: output * input)
  for i in 0..<output {
    let real = (Double(i) + 0.5) * scale - 0.5
    let base = Int(floor(real))
    let t = real - Double(base)
    let weights = [far(t + 1), near(t), near(1 - t), far(2 - t)]
    for (tap, weight) in weights.enumerated() {
      let index = min(max(base - 1 + tap, 0), input - 1)
      matrix[i * input + index] += Float(weight)
    }
  }
  return MLXArray(matrix, [output, input])
}

/// Resizes the spatial axes of a (B, H, W, C) array to a square `size` with bicubic weights.
private func ocrResizeBicubic(_ x: MLXArray, to size: Int, antialias: Bool = true) -> MLXArray {
  let weights = antialias ? ocrBicubicWeights(input:output:) : ocrPlainBicubicWeights(input:output:)
  let (h, w) = (x.dim(1), x.dim(2))
  var y = x.asType(.float32)
  if h != size { y = einsum("oh,bhwc->bowc", weights(h, size), y) }
  if w != size { y = einsum("ow,bhwc->bhoc", weights(w, size), y) }
  return y
}

final class NativeSAMAttention: Module {
  let heads: Int
  let scale: Float
  @ModuleInfo(key: "qkv") var qkv: Linear
  @ModuleInfo(key: "proj") var proj: Linear
  @ParameterInfo(key: "rel_pos_h") var relPosH: MLXArray
  @ParameterInfo(key: "rel_pos_w") var relPosW: MLXArray

  init(dim: Int, heads: Int, relSize: Int) {
    self.heads = heads
    let headDim = dim / heads
    scale = pow(Float(headDim), -0.5)
    _qkv.wrappedValue = Linear(dim, dim * 3, bias: true)
    _proj.wrappedValue = Linear(dim, dim, bias: true)
    _relPosH.wrappedValue = zeros([2 * relSize - 1, headDim])
    _relPosW.wrappedValue = zeros([2 * relSize - 1, headDim])
  }

  private func relative(_ qSize: Int, _ kSize: Int, _ relPos: MLXArray) -> MLXArray {
    let maxDistance = 2 * max(qSize, kSize) - 1
    var table = relPos
    if relPos.dim(0) != maxDistance {
      let dtype = relPos.dtype
      let source = relPos.asType(.float32).transposed(1, 0)  // (C, L)
      let ratio = Float(source.dim(1)) / Float(maxDistance)
      let positions = MLXArray(0..<maxDistance).asType(.float32) * ratio
      let lower = floor(positions).asType(.int32)
      let upper = minimum(lower + 1, source.dim(1) - 1)
      let weight = positions - lower.asType(.float32)
      let resized = source.take(lower, axis: 1) * (1 - weight) + source.take(upper, axis: 1) * weight
      table = resized.transposed(1, 0).asType(dtype)
    }
    let qScale = max(Float(kSize) / Float(qSize), 1)
    let kScale = max(Float(qSize) / Float(kSize), 1)
    let q = MLXArray(0..<qSize).asType(.float32).reshaped(qSize, 1) * qScale
    let k = MLXArray(0..<kSize).asType(.float32).reshaped(1, kSize) * kScale
    let coords = (q - k) + Float(kSize - 1) * kScale
    return table[coords.asType(.int32)]
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let (b, h, w) = (x.dim(0), x.dim(1), x.dim(2))
    let qkvOut = qkv(x).reshaped(b, h * w, 3, heads, -1).transposed(2, 0, 3, 1, 4)
    let q = qkvOut[0]
    let k = qkvOut[1]
    let v = qkvOut[2]
    let headDim = q.dim(-1)
    let rh = relative(h, h, relPosH)
    let rw = relative(w, w, relPosW)
    let rq = q.reshaped(b * heads, h, w, headDim)
    let relH = matmul(rq, rh.transposed(0, 2, 1))  // (bh, h, w, kh)
    let relW = matmul(rq.transposed(0, 2, 1, 3), rw.transposed(0, 2, 1)).transposed(0, 2, 1, 3)  // (bh, h, w, kw)
    let bias = (relH.reshaped(b * heads, h * w, h, 1) + relW.reshaped(b * heads, h * w, 1, w))
      .reshaped(b, heads, h * w, h * w)
    let out = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: .array(bias))
    return proj(out.reshaped(b, heads, h, w, headDim).transposed(0, 2, 3, 1, 4).reshaped(b, h, w, -1))
  }
}

final class NativeSAMMLP: Module {
  var lin1: Linear
  var lin2: Linear
  init(dim: Int, hidden: Int) {
    lin1 = Linear(dim, hidden)
    lin2 = Linear(hidden, dim)
  }
  func callAsFunction(_ x: MLXArray) -> MLXArray { lin2(gelu(lin1(x))) }
}

final class NativeSAMBlock: Module {
  let window: Int
  var norm1: LayerNorm
  var attn: NativeSAMAttention
  var norm2: LayerNorm
  var mlp: NativeSAMMLP
  init(dim: Int, heads: Int, window: Int, gridSize: Int) {
    self.window = window
    norm1 = LayerNorm(dimensions: dim, eps: 1e-6)
    attn = NativeSAMAttention(dim: dim, heads: heads, relSize: window == 0 ? gridSize : window)
    norm2 = LayerNorm(dimensions: dim, eps: 1e-6)
    mlp = NativeSAMMLP(dim: dim, hidden: dim * 4)
  }
  func callAsFunction(_ x: MLXArray) -> MLXArray {
    var y = norm1(x)
    var padded = (0, 0)
    let (h, w) = (x.dim(1), x.dim(2))
    if window > 0 {
      let padH = (window - h % window) % window
      let padW = (window - w % window) % window
      if padH > 0 || padW > 0 { y = MLX.padded(y, widths: [[0, 0], [0, padH], [0, padW], [0, 0]]) }
      padded = (h + padH, w + padW)
      let c = y.dim(3)
      y = y.reshaped(y.dim(0), padded.0 / window, window, padded.1 / window, window, c)
        .transposed(0, 1, 3, 2, 4, 5).reshaped(-1, window, window, c)
    }
    y = attn(y)
    if window > 0 {
      let c = y.dim(3)
      let b = y.dim(0) / (padded.0 * padded.1 / window / window)
      y = y.reshaped(b, padded.0 / window, padded.1 / window, window, window, c)
        .transposed(0, 1, 3, 2, 4, 5).reshaped(b, padded.0, padded.1, c)
      if padded.0 > h || padded.1 > w { y = y[0..., ..<h, ..<w, 0...] }
    }
    let r = x + y
    return r + mlp(norm2(r))
  }
}

final class NativePatchEmbed: Module {
  var proj: Conv2d
  init(embed: Int) { proj = Conv2d(inputChannels: 3, outputChannels: embed, kernelSize: 16, stride: 16) }
}

final class NativeSAMEncoder: Module {
  @ModuleInfo(key: "patch_embed") var patchEmbed: NativePatchEmbed
  @ParameterInfo(key: "pos_embed") var posEmbed: MLXArray
  var blocks: [NativeSAMBlock]
  var neck: [UnaryLayer]
  @ModuleInfo(key: "net_2") var net2: Conv2d
  @ModuleInfo(key: "net_3") var net3: Conv2d

  override init() {
    let (embed, depth, heads, grid) = (768, 12, 12, 64)
    _patchEmbed.wrappedValue = NativePatchEmbed(embed: embed)
    _posEmbed.wrappedValue = zeros([1, grid, grid, embed])
    blocks = (0..<depth).map { i in
      NativeSAMBlock(dim: embed, heads: heads, window: [2, 5, 8, 11].contains(i) ? 0 : 14, gridSize: grid)
    }
    neck = [
      Conv2d(inputChannels: embed, outputChannels: 256, kernelSize: 1, bias: false),
      LayerNorm(dimensions: 256, eps: 1e-6),
      Conv2d(inputChannels: 256, outputChannels: 256, kernelSize: 3, padding: 1, bias: false),
      LayerNorm(dimensions: 256, eps: 1e-6),
    ]
    _net2.wrappedValue = Conv2d(inputChannels: 256, outputChannels: 512, kernelSize: 3, stride: 2, padding: 1, bias: false)
    _net3.wrappedValue = Conv2d(inputChannels: 512, outputChannels: 1024, kernelSize: 3, stride: 2, padding: 1, bias: false)
  }

  func callAsFunction(_ image: MLXArray) -> MLXArray {
    var x = patchEmbed.proj(image)
    let size = x.dim(1)
    x = x + (size == posEmbed.dim(1) ? posEmbed : ocrResizeBicubic(posEmbed, to: size).asType(x.dtype))
    eval(x)
    NativeUnlimitedOCRRunner.trace("sam patch \(x.shape)")
    for (i, block) in blocks.enumerated() {
      x = block(x)
      eval(x)
      NativeUnlimitedOCRRunner.trace("sam block \(i)")
    }
    for layer in neck { x = layer(x) }
    return net3(net2(x))
  }
}

final class NativeCLIPAttention: Module {
  let heads: Int
  @ModuleInfo(key: "qkv_proj") var qkv: Linear
  @ModuleInfo(key: "out_proj") var out: Linear
  init(dim: Int, heads: Int) {
    self.heads = heads
    _qkv.wrappedValue = Linear(dim, dim * 3, bias: true)
    _out.wrappedValue = Linear(dim, dim, bias: true)
  }
  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let (b, l, d) = (x.dim(0), x.dim(1), x.dim(2))
    let parts = split(qkv(x), parts: 3, axis: -1)
    let q = parts[0].reshaped(b, l, heads, -1).transposed(0, 2, 1, 3)
    let k = parts[1].reshaped(b, l, heads, -1).transposed(0, 2, 1, 3)
    let v = parts[2].reshaped(b, l, heads, -1).transposed(0, 2, 1, 3)
    let o = MLXFast.scaledDotProductAttention(
      queries: q, keys: k, values: v, scale: pow(Float(d / heads), -0.5), mask: .none)
    return out(o.transposed(0, 2, 1, 3).reshaped(b, l, -1))
  }
}

final class NativeCLIPMLP: Module {
  var fc1: Linear
  var fc2: Linear
  init(dim: Int, hidden: Int) {
    fc1 = Linear(dim, hidden)
    fc2 = Linear(hidden, dim)
  }
  func callAsFunction(_ x: MLXArray) -> MLXArray { fc2(gelu(fc1(x))) }
}

final class NativeCLIPLayer: Module {
  @ModuleInfo(key: "self_attn") var attention: NativeCLIPAttention
  @ModuleInfo(key: "layer_norm1") var norm1: LayerNorm
  var mlp: NativeCLIPMLP
  @ModuleInfo(key: "layer_norm2") var norm2: LayerNorm
  init(dim: Int, heads: Int, hidden: Int) {
    _attention.wrappedValue = NativeCLIPAttention(dim: dim, heads: heads)
    _norm1.wrappedValue = LayerNorm(dimensions: dim, eps: 1e-6)
    mlp = NativeCLIPMLP(dim: dim, hidden: hidden)
    _norm2.wrappedValue = LayerNorm(dimensions: dim, eps: 1e-6)
  }
  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let h = x + attention(norm1(x))
    return h + mlp(norm2(h))
  }
}

final class NativeCLIPEmbeddings: Module {
  @ParameterInfo(key: "class_embedding") var classEmbedding: MLXArray
  @ModuleInfo(key: "patch_embedding") var patchEmbedding: Conv2d
  @ModuleInfo(key: "position_embedding") var positionEmbedding: Embedding
  init(dim: Int) {
    _classEmbedding.wrappedValue = zeros([dim])
    _patchEmbedding.wrappedValue = Conv2d(inputChannels: 3, outputChannels: dim, kernelSize: 14, stride: 14, bias: false)
    _positionEmbedding.wrappedValue = Embedding(embeddingCount: 257, dimensions: dim)
  }
}

final class NativeCLIPTransformer: Module {
  var layers: [NativeCLIPLayer]
  init(depth: Int, dim: Int, heads: Int, hidden: Int) {
    layers = (0..<depth).map { _ in NativeCLIPLayer(dim: dim, heads: heads, hidden: hidden) }
  }
}

final class NativeCLIPVision: Module {
  var embeddings: NativeCLIPEmbeddings
  @ModuleInfo(key: "pre_layrnorm") var preNorm: LayerNorm
  var transformer: NativeCLIPTransformer
  override init() {
    embeddings = NativeCLIPEmbeddings(dim: 1024)
    _preNorm.wrappedValue = LayerNorm(dimensions: 1024, eps: 1e-5)
    transformer = NativeCLIPTransformer(depth: 24, dim: 1024, heads: 16, hidden: 4096)
  }

  /// `patches`: the SAM feature map (B, h, w, 1024) used as the patch embedding.
  func callAsFunction(patches: MLXArray) -> MLXArray {
    let b = patches.dim(0)
    let flat = patches.reshaped(b, -1, patches.dim(-1))
    let dtype = embeddings.positionEmbedding.weight.dtype
    let cls = broadcast(embeddings.classEmbedding.asType(dtype), to: [b, 1, 1024])
    var x = concatenated([cls, flat.asType(dtype)], axis: 1)
    var position = embeddings.positionEmbedding.weight.reshaped(1, 257, 1024)
    if x.dim(1) != 257 {
      let target = Int(Double(x.dim(1) - 1).squareRoot())
      let grid = position[0..., 1..., 0...].reshaped(1, 16, 16, 1024)
      let resized = ocrResizeBicubic(grid, to: target, antialias: false).asType(dtype).reshaped(1, target * target, 1024)
      position = concatenated([position[0..., ..<1, 0...], resized], axis: 1)
    }
    x = preNorm(x + position)
    for layer in transformer.layers { x = layer(x) }
    return x
  }
}

final class NativeOCRProjector: Module {
  @ModuleInfo(key: "layers") var layers: Linear
  init(input: Int, output: Int) { _layers.wrappedValue = Linear(input, output) }
}

final class NativeUnlimitedOCRModel: Module {
  @ModuleInfo(key: "vision_model") var vision: NativeCLIPVision
  @ModuleInfo(key: "sam_model") var sam: NativeSAMEncoder
  @ModuleInfo(key: "language_model") var language: NativeOCRLanguageModel
  var projector: NativeOCRProjector
  @ParameterInfo(key: "image_newline") var imageNewline: MLXArray
  @ParameterInfo(key: "view_separator") var viewSeparator: MLXArray
  let config: NativeUnlimitedOCRConfig

  init(_ config: NativeUnlimitedOCRConfig) {
    self.config = config
    _vision.wrappedValue = NativeCLIPVision()
    _sam.wrappedValue = NativeSAMEncoder()
    _language.wrappedValue = NativeOCRLanguageModel(config)
    projector = NativeOCRProjector(input: config.projectorInput, output: config.hiddenSize)
    _imageNewline.wrappedValue = zeros([config.hiddenSize])
    _viewSeparator.wrappedValue = zeros([config.hiddenSize])
  }

  /// Features of one view batch: (B, hw, 1280).
  private func features(_ views: MLXArray) -> MLXArray {
    let sam = self.sam(views)
    eval(sam)
    NativeUnlimitedOCRRunner.trace("sam \(sam.shape)")
    let clip = vision(patches: sam)
    eval(clip)
    NativeUnlimitedOCRRunner.trace("clip \(clip.shape)")
    let joined = concatenated([clip[0..., 1..., 0...], sam.reshaped(sam.dim(0), -1, sam.dim(-1))], axis: -1)
    let projected = projector.layers(joined)
    eval(projected)
    NativeUnlimitedOCRRunner.trace("projected \(projected.shape)")
    return projected
  }

  /// The embedding rows of one page: local crops (when present), the global view and the separator.
  func imageEmbeddings(global: MLXArray, crops: MLXArray?, cropGrid: (width: Int, height: Int)) -> MLXArray {
    let n = config.hiddenSize
    let g = features(global)[0]
    let side = Int(Double(g.dim(0)).squareRoot())
    let gridded = g.reshaped(side, side, n)
    let newlineColumn = broadcast(imageNewline.reshaped(1, 1, n), to: [side, 1, n])
    let globalRows = concatenated([gridded, newlineColumn], axis: 1).reshaped(-1, n)
    var parts = [MLXArray]()
    if let crops, cropGrid.width > 1 || cropGrid.height > 1 {
      let local = features(crops)
      let cell = Int(Double(local.dim(1)).squareRoot())
      let tiled = local.reshaped(cropGrid.height, cropGrid.width, cell, cell, n)
        .transposed(0, 2, 1, 3, 4).reshaped(cropGrid.height * cell, cropGrid.width * cell, n)
      let column = broadcast(imageNewline.reshaped(1, 1, n), to: [cropGrid.height * cell, 1, n])
      parts.append(concatenated([tiled, column], axis: 1).reshaped(-1, n))
    }
    parts.append(globalRows)
    parts.append(viewSeparator.reshaped(1, n))
    return concatenated(parts, axis: 0)
  }
}

// MARK: - Loading

enum NativeUnlimitedOCRLoader {
  private static let convolutionKeys: Set<String> = [
    "sam_model.net_2.weight", "sam_model.net_3.weight", "sam_model.patch_embed.proj.weight",
    "vision_model.embeddings.patch_embedding.weight", "sam_model.neck.0.weight", "sam_model.neck.2.weight",
  ]

  static func load(directory: URL, config: NativeUnlimitedOCRConfig) throws -> NativeUnlimitedOCRModel {
    let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
      .filter { $0.pathExtension == "safetensors" }.sorted { $0.path < $1.path }
    guard !files.isEmpty else {
      throw CoreFailure(code: "invalid_model", message: "The OCR model folder has no .safetensors weights.")
    }
    var weights = [String: MLXArray]()
    for file in files { weights.merge(try loadArrays(url: file)) { $1 } }
    if weights["lm_head.weight"] != nil { weights = remapPublishedLayout(weights, config: config) }
    for key in convolutionKeys {
      // PyTorch layout [out, in, kH, kW] -> MLX layout [out, kH, kW, in]; MLX-layout checkpoints pass through.
      guard let value = weights[key], value.ndim == 4 else { continue }
      let (out, a, b) = (value.dim(0), value.dim(1), value.dim(2))
      if !(out >= a && out >= b && a == b) { weights[key] = value.transposed(0, 2, 3, 1) }
    }
    let model = NativeUnlimitedOCRModel(config)
    quantize(
      model: model, groupSize: config.quantGroupSize, bits: config.quantBits, mode: config.quantMode,
      filter: { path, _ in weights["\(path).scales"] != nil })
    try model.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
    eval(model)
    return model
  }

  /// The layout Baidu publishes (PyTorch names, one tensor per expert) mapped onto this module tree:
  /// the language model moves under `language_model`, each layer's experts are stacked into `switch_mlp`,
  /// and tensors the native path never reads (the training-time indexer, position id buffers) are dropped.
  static func remapPublishedLayout(_ weights: [String: MLXArray], config: NativeUnlimitedOCRConfig) -> [String: MLXArray] {
    var mapped = [String: MLXArray]()
    var experts = [String: [Int: MLXArray]]()
    for (key, value) in weights {
      if key == "lm_head.weight" {
        mapped["language_model.lm_head.weight"] = value
        continue
      }
      guard key.hasPrefix("model.") else { continue }
      let name = String(key.dropFirst("model.".count))
      if name.contains(".self_attn.indexer.") || name.hasSuffix(".position_ids") { continue }
      if name == "view_seperator" {
        mapped["view_separator"] = value
      } else if name.hasPrefix("sam_model.") || name.hasPrefix("vision_model.") || name.hasPrefix("projector.") || name == "image_newline" {
        mapped[name] = value
      } else if let range = name.range(of: ".mlp.experts.") {
        // layers.<n>.mlp.experts.<e>.<gate|up|down>_proj.weight
        let rest = name[range.upperBound...].split(separator: ".", maxSplits: 1)
        guard rest.count == 2, let expert = Int(rest[0]) else { continue }
        experts["language_model.model.\(name[..<range.lowerBound]).mlp.switch_mlp.\(rest[1])", default: [:]][expert] = value
      } else {
        mapped["language_model.model.\(name)"] = value
      }
    }
    for (key, parts) in experts where parts.count == config.routedExperts {
      mapped[key] = stacked((0..<config.routedExperts).map { parts[$0]! }, axis: 0)
    }
    return mapped
  }
}
