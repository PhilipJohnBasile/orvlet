// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// Row 1113's first supported pipeline architecture: Qwen3 dense (`model_type` "qwen3") in
/// safetensors, either affine-quantized or float16/bfloat16. The modules mirror the mlx-swift-lm
/// Qwen3 port op for op so a contiguous layer range reproduces the single-node graph; every other
/// architecture is refused before any weight is read (specs/orvlet-engine-distributed-pipeline-v153-row-1113.md).
struct DistributedQwen3StageConfiguration: Sendable, Equatable {
  struct Quantization: Sendable, Equatable {
    let groupSize: Int
    let bits: Int
    let mode: QuantizationMode
  }

  static let supportedModelType = "qwen3"

  let hiddenSize: Int
  let hiddenLayers: Int
  let intermediateSize: Int
  let attentionHeads: Int
  let kvHeads: Int
  let headDim: Int
  let vocabularySize: Int
  let maxPositionEmbeddings: Int
  let rmsNormEps: Float
  let ropeTheta: Float
  let ropeScaling: [String: StringOrNumber]?
  let tieWordEmbeddings: Bool
  let quantization: Quantization?

  var dsaConfiguration: Data? = nil

  static func load(directory: URL, allowDSA: Bool = false) throws -> Self {
    let data = try Data(contentsOf: directory.appendingPathComponent("config.json"))
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw CoreFailure(code: "invalid_input", message: "config.json is not a JSON object.")
    }
    let dsa = allowDSA && root["model_type"] as? String == "glm_moe_dsa"
    if dsa { _ = try NativeGlmDSAConfiguration(data: data) }
    guard dsa || root["model_type"] as? String == supportedModelType, root["text_config"] == nil else {
      throw CoreFailure(code: "unsupported_model",
        message: "Distributed pipeline inference supports only Qwen3 dense text models (model_type \"qwen3\").")
    }
    try validateDraftConfiguration(root, directory: directory)
    func int(_ key: String) throws -> Int {
      guard let value = root[key] as? Int, value > 0 else {
        throw CoreFailure(code: "invalid_input", message: "config.json needs a positive integer \(key).")
      }
      return value
    }
    func float(_ key: String, default fallback: Float) -> Float {
      if let value = root[key] as? Double { return Float(value) }
      if let value = root[key] as? Int { return Float(value) }
      return fallback
    }
    var quantization: Quantization?
    if let raw = root["quantization"] as? [String: Any] {
      guard let groupSize = raw["group_size"] as? Int, let bits = raw["bits"] as? Int, groupSize > 0, (1...8).contains(bits)
      else { throw CoreFailure(code: "invalid_input", message: "config.json has an invalid quantization block.") }
      let modeName = raw["mode"] as? String ?? QuantizationMode.affine.rawValue
      guard let mode = QuantizationMode(rawValue: modeName) else {
        throw CoreFailure(code: "unsupported_model", message: "Quantization mode \(modeName) is not supported for pipeline stages.")
      }
      quantization = Quantization(groupSize: groupSize, bits: bits, mode: mode)
    }
    var ropeScaling: [String: StringOrNumber]?
    if let raw = root["rope_scaling"], !(raw is NSNull) {
      ropeScaling = try JSONDecoder().decode([String: StringOrNumber].self, from: try JSONSerialization.data(withJSONObject: raw))
    }
    let attentionHeads = try int("num_attention_heads")
    let hiddenSize = try int("hidden_size")
    let headDim = (root["head_dim"] as? Int) ?? hiddenSize / attentionHeads
    guard headDim > 0 else { throw CoreFailure(code: "invalid_input", message: "config.json needs a positive head_dim.") }
    var config = Self(hiddenSize: hiddenSize, hiddenLayers: try int("num_hidden_layers"),
      intermediateSize: try int("intermediate_size"), attentionHeads: attentionHeads,
      kvHeads: try int("num_key_value_heads"), headDim: headDim, vocabularySize: try int("vocab_size"),
      maxPositionEmbeddings: (root["max_position_embeddings"] as? Int) ?? 32768,
      rmsNormEps: float("rms_norm_eps", default: 1e-6), ropeTheta: float("rope_theta", default: 1_000_000),
      ropeScaling: ropeScaling, tieWordEmbeddings: (root["tie_word_embeddings"] as? Bool) ?? false,
      quantization: quantization)
    config.dsaConfiguration = dsa ? data : nil
    return config
  }

  /// Both stage strategies enter here before building a graph. The default single-Mac MLX
  /// load uses this same Wisp-2 auto-depth resolver. A split has no draft verifier yet.
  private static func validateDraftConfiguration(_ root: [String: Any], directory: URL) throws {
    if let depth = try NativeWisp2MTPContract.recommendedAutoDepth(directory: directory) {
      throw unsupportedDraft("Single-Mac MTP auto-activation selected depth \(depth).")
    }
    for name in ["num_nextn_predict_layers", "num_mtp_layers"] {
      guard let declared = root[name] else { continue }
      guard let count = declared as? Int, count >= 0 else {
        throw CoreFailure(code: "invalid_input", message: "config.json has an invalid \(name).")
      }
      if count > 0 { throw unsupportedDraft("config.json declares \(name)=\(count).") }
    }
    if NativeMTPModel.hasEmbeddedHead(directory) {
      throw unsupportedDraft("The weight index declares an embedded MTP head.")
    }
    if FileManager.default.fileExists(atPath: directory.appendingPathComponent(NativeMTPModel.sidecarName).path) {
      throw unsupportedDraft("The checkpoint includes an MTP sidecar.")
    }
  }

  static func unsupportedDraft(_ detail: String) -> CoreFailure {
    CoreFailure(code: "unavailable_capability",
      message: "\(detail) Distributed pipeline and tensor-split stages do not support MTP verification.")
  }
}

final class DistributedQwen3Attention: Module {
  let heads: Int
  let kvHeads: Int
  let scale: Float
  @ModuleInfo(key: "q_proj") var wq: Linear
  @ModuleInfo(key: "k_proj") var wk: Linear
  @ModuleInfo(key: "v_proj") var wv: Linear
  @ModuleInfo(key: "o_proj") var wo: Linear
  @ModuleInfo(key: "q_norm") var qNorm: RMSNorm
  @ModuleInfo(key: "k_norm") var kNorm: RMSNorm
  let rope: RoPELayer

  init(_ args: DistributedQwen3StageConfiguration) {
    heads = args.attentionHeads
    kvHeads = args.kvHeads
    scale = pow(Float(args.headDim), -0.5)
    _wq.wrappedValue = Linear(args.hiddenSize, args.attentionHeads * args.headDim, bias: false)
    _wk.wrappedValue = Linear(args.hiddenSize, args.kvHeads * args.headDim, bias: false)
    _wv.wrappedValue = Linear(args.hiddenSize, args.kvHeads * args.headDim, bias: false)
    _wo.wrappedValue = Linear(args.attentionHeads * args.headDim, args.hiddenSize, bias: false)
    _qNorm.wrappedValue = RMSNorm(dimensions: args.headDim, eps: args.rmsNormEps)
    _kNorm.wrappedValue = RMSNorm(dimensions: args.headDim, eps: args.rmsNormEps)
    rope = initializeRope(dims: args.headDim, base: args.ropeTheta, traditional: false,
      scalingConfig: args.ropeScaling, maxPositionEmbeddings: args.maxPositionEmbeddings)
  }

  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let (batch, length) = (x.dim(0), x.dim(1))
    var queries = qNorm(wq(x).reshaped(batch, length, heads, -1)).transposed(0, 2, 1, 3)
    var keys = kNorm(wk(x).reshaped(batch, length, kvHeads, -1)).transposed(0, 2, 1, 3)
    let values = wv(x).reshaped(batch, length, kvHeads, -1).transposed(0, 2, 1, 3)
    let offset = cache?.ropeOffset
    queries = applyRotaryPosition(rope, to: queries, offset: offset)
    keys = applyRotaryPosition(rope, to: keys, offset: offset)
    let output = attentionWithCacheUpdate(queries: queries, keys: keys, values: values, cache: cache, scale: scale, mask: mask)
      .transposed(0, 2, 1, 3).reshaped(batch, length, -1)
    return wo(output)
  }
}

final class DistributedQwen3MLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "down_proj") var down: Linear
  @ModuleInfo(key: "up_proj") var up: Linear

  init(dimensions: Int, hiddenDimensions: Int) {
    _gate.wrappedValue = Linear(dimensions, hiddenDimensions, bias: false)
    _down.wrappedValue = Linear(hiddenDimensions, dimensions, bias: false)
    _up.wrappedValue = Linear(dimensions, hiddenDimensions, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray { down(silu(gate(x)) * up(x)) }
}

final class DistributedQwen3Block: Module {
  @ModuleInfo(key: "self_attn") var attention: DistributedQwen3Attention
  @ModuleInfo(key: "mlp") var mlp: DistributedQwen3MLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ args: DistributedQwen3StageConfiguration) {
    _attention.wrappedValue = DistributedQwen3Attention(args)
    _mlp.wrappedValue = DistributedQwen3MLP(dimensions: args.hiddenSize, hiddenDimensions: args.intermediateSize)
    _inputLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    _postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
  }

  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let h = x + attention(inputLayerNorm(x), mask: mask, cache: cache)
    return h + mlp(postAttentionLayerNorm(h))
  }
}

/// One rank's share of a Qwen3 model: a contiguous block range, plus the embedding, final norm and
/// head on the coordinator only. Weights outside the range are never read.
final class DistributedQwen3Stage: Module {
  let configuration: DistributedQwen3StageConfiguration
  let firstLayer: Int
  let endLayerExclusive: Int
  let coordinator: Bool
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding?
  @ModuleInfo(key: "layers") var layers: [DistributedQwen3Block]
  @ModuleInfo(key: "norm") var norm: RMSNorm?
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  init(configuration: DistributedQwen3StageConfiguration, firstLayer: Int, endLayerExclusive: Int, coordinator: Bool) throws {
    guard firstLayer >= 0, endLayerExclusive > firstLayer, endLayerExclusive <= configuration.hiddenLayers else {
      throw CoreFailure(code: "invalid_input", message: "The stage layer range is outside the model.")
    }
    self.configuration = configuration
    self.firstLayer = firstLayer
    self.endLayerExclusive = endLayerExclusive
    self.coordinator = coordinator
    _layers.wrappedValue = (firstLayer..<endLayerExclusive).map { _ in DistributedQwen3Block(configuration) }
    if coordinator {
      _embedTokens.wrappedValue = Embedding(embeddingCount: configuration.vocabularySize, dimensions: configuration.hiddenSize)
      _norm.wrappedValue = RMSNorm(dimensions: configuration.hiddenSize, eps: configuration.rmsNormEps)
      if !configuration.tieWordEmbeddings {
        _lmHead.wrappedValue = Linear(configuration.hiddenSize, configuration.vocabularySize, bias: false)
      }
    }
  }

  var layerCount: Int { endLayerExclusive - firstLayer }

  func newCaches() -> [KVCache] { layers.map { _ in KVCacheSimple() } }

  func embed(_ tokens: MLXArray) -> MLXArray {
    guard let embedTokens else { preconditionFailure("only the coordinator stage embeds tokens") }
    return embedTokens(tokens)
  }

  /// Runs this rank's blocks over hidden states `[batch, length, hidden]`.
  func callAsFunction(_ hidden: MLXArray, caches: [KVCache]) -> MLXArray {
    precondition(caches.count == layers.count, "one cache per block")
    let mask = createAttentionMask(h: hidden, cache: caches.first)
    var h = hidden
    for (index, layer) in layers.enumerated() { h = layer(h, mask: mask, cache: caches[index]) }
    return h
  }

  func logits(_ hidden: MLXArray) -> MLXArray {
    guard let norm, let embedTokens else { preconditionFailure("only the coordinator stage produces logits") }
    let normalized = norm(hidden)
    if let lmHead { return lmHead(normalized) }
    return embedTokens.asLinear(normalized)
  }

  /// Weight names this stage owns, as they appear in the checkpoint.
  func checkpointPrefixes() -> [String] {
    var prefixes = (firstLayer..<endLayerExclusive).map { "model.layers.\($0)." }
    if coordinator {
      prefixes += ["model.embed_tokens.", "model.norm."]
      if !configuration.tieWordEmbeddings { prefixes.append("lm_head.") }
    }
    return prefixes
  }

  /// Maps a checkpoint name into this stage's module tree; nil for a name the stage does not own.
  func localName(forCheckpointName name: String) -> String? {
    if name.hasPrefix("model.layers.") {
      let rest = name.dropFirst("model.layers.".count)
      guard let dot = rest.firstIndex(of: "."), let index = Int(rest[..<dot]),
        (firstLayer..<endLayerExclusive).contains(index) else { return nil }
      return "layers.\(index - firstLayer)" + rest[dot...]
    }
    guard coordinator else { return nil }
    if name.hasPrefix("model.embed_tokens.") { return "embed_tokens." + name.dropFirst("model.embed_tokens.".count) }
    if name.hasPrefix("model.norm.") { return "norm." + name.dropFirst("model.norm.".count) }
    if !configuration.tieWordEmbeddings, name.hasPrefix("lm_head.") { return name }
    return nil
  }

  /// Loads only the owned tensors through the engine's slicing reader, quantizes the modules the
  /// checkpoint quantized, and binds the parameters. Returns the bytes read for the stage.
  @discardableResult
  func loadWeights(manifest: DistributedPipelineModelManifest) throws -> UInt64 {
    let prefixes = checkpointPrefixes()
    var weights: [String: MLXArray] = [:]
    var bytes: UInt64 = 0
    for file in manifest.files {
      let url = manifest.directory.appendingPathComponent(file.name)
      let header = try NativeSafetensorsSlice.header(url)
      let wanted = header.tensors.filter { tensor in prefixes.contains { tensor.name.hasPrefix($0) } }
      guard !wanted.isEmpty else { continue }
      let selection = try NativeSafetensorsSlice.load(url: url, names: [], prefixes: prefixes, device: .gpu)
      for tensor in wanted { bytes += UInt64(tensor.end - tensor.start) }
      for (name, array) in selection.arrays {
        guard let local = localName(forCheckpointName: name) else { continue }
        weights[local] = array
      }
    }
    if configuration.tieWordEmbeddings { weights = weights.filter { !$0.key.hasPrefix("lm_head.") } }
    if let quantization = configuration.quantization {
      try EnginePartialQuantization.quantize(model: self) { path, _ in
        weights["\(path).scales"] != nil ? (quantization.groupSize, quantization.bits, quantization.mode) : nil
      }
    }
    try update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
    eval(self)
    return bytes
  }
}

/// The checkpoint identity every rank must agree on before a plan is accepted: the model
/// configuration plus every safetensors file's name, size and tensor table. Weight bytes are not
/// hashed (a 100 GB pack would take minutes); a mismatching tensor table or size fails closed.
struct DistributedPipelineModelManifest: Sendable, Equatable {
  struct File: Sendable, Equatable {
    let name: String
    let sizeBytes: Int
  }

  let directory: URL
  let digest: String
  let files: [File]
  let layerWeightBytes: [UInt64]

  static func load(directory: URL, configuration: DistributedQwen3StageConfiguration) throws -> Self {
    let config = try Data(contentsOf: directory.appendingPathComponent("config.json"))
    let names = try FileManager.default.contentsOfDirectory(atPath: directory.path)
      .filter { $0.hasSuffix(".safetensors") }.sorted()
    guard !names.isEmpty else { throw CoreFailure(code: "invalid_input", message: "The model directory has no safetensors file.") }
    var hasher = SHA256()
    hasher.update(data: config)
    var files: [File] = []
    var layerBytes = [UInt64](repeating: 0, count: configuration.hiddenLayers)
    for name in names {
      let url = directory.appendingPathComponent(name)
      let header = try NativeSafetensorsSlice.header(url)
      if header.tensors.contains(where: { NativeMTPModel.normalizedEmbeddedMTPName($0.name) != nil }) {
        throw DistributedQwen3StageConfiguration.unsupportedDraft("A weight shard contains an embedded MTP head.")
      }
      hasher.update(data: Data([0]))
      hasher.update(data: Data(name.utf8))
      hasher.update(data: Data(String(header.fileSize).utf8))
      for tensor in header.tensors {
        hasher.update(data: Data([0]))
        hasher.update(data: Data("\(tensor.name):\(tensor.start):\(tensor.end)".utf8))
        if tensor.name.hasPrefix("model.layers.") {
          let rest = tensor.name.dropFirst("model.layers.".count)
          if let dot = rest.firstIndex(of: "."), let index = Int(rest[..<dot]), layerBytes.indices.contains(index) {
            layerBytes[index] += UInt64(tensor.end - tensor.start)
          }
        }
      }
      files.append(File(name: name, sizeBytes: header.fileSize))
    }
    guard layerBytes.allSatisfy({ $0 > 0 }) else {
      throw CoreFailure(code: "invalid_input", message: "The checkpoint is missing weights for at least one layer.")
    }
    let digest = hasher.finalize().map { String(format: "%02x", $0) }.joined()
    return Self(directory: directory, digest: digest, files: files, layerWeightBytes: layerBytes)
  }
}
