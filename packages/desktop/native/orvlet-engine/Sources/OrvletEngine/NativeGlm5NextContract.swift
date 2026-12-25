// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Adapted from Osaurus vmlx-swift Glm5Next (MIT); see THIRD-PARTY-NOTICES.md.
// Modified by Orvlet: strict reviewed-variant contract, bank selection and directory preflight.

import CryptoKit
import Foundation

/// Source-derived architecture metadata for `glm5_next`
/// (`Glm5NextForConditionalGeneration`). This is an admission contract: it
/// validates the declared text geometry before any neural layer is constructed
/// and refuses every variant outside the reviewed subset
/// (specs/glm5-next-architecture.md, "Architecture contract").
struct NativeGlm5NextContract: Sendable {
  enum AttentionKind: String, Sendable {
    /// Kimi Delta Attention (gated delta rule with a per-channel decay).
    case linear = "linear_attention"
    /// MLA without rotary embeddings plus the learned key-pool indexer.
    case sparse = "deepseek_sparse_attention"
  }

  enum FeedForwardKind: String, Sendable {
    case dense
    case sparse
  }

  let layerCount: Int
  let hiddenSize: Int
  let intermediateSize: Int
  let vocabularySize: Int
  let contextLength: Int
  let rmsNormEps: Float
  let attentionKinds: [AttentionKind]
  let feedForwardKinds: [FeedForwardKind]

  // Linear attention (`linear_attn_config`).
  let linearHeads: Int
  let linearHeadDim: Int
  let convolutionKernel: Int
  let gateLowerBound: Float

  // MLA (no rotary split: `mla_use_nope` with `qk_rope_head_dim` 0).
  let attentionHeads: Int
  let qLoraRank: Int
  let kvLoraRank: Int
  let qkNopeHeadDim: Int
  let valueHeadDim: Int

  // Sparse key indexer with key-pool compression.
  let indexHeads: Int
  let indexHeadDim: Int
  let indexTopK: Int
  let indexPool: Int

  // Mixture of experts.
  let expertCount: Int
  let routes: Int
  let expertDimensions: Int
  let sharedExperts: Int
  let routedScalingFactor: Float
  let normalizeRoutes: Bool

  // Manifold hyper-connections.
  let hcMult: Int
  let hcSinkhornIterations: Int
  let hcEps: Float

  let swigluLimit: Float?
  /// Trailing multi-token-prediction layers. Text-only loading never builds
  /// them; their tensors are dropped by `sanitize`.
  let mtpLayerCount: Int
  /// Whether the checkpoint declares a vision tower (not built here).
  let declaresVision: Bool

  /// Decoder layers whose feed-forward is the routed mixture.
  var routedLayers: Set<Int> {
    Set(feedForwardKinds.indices.filter { feedForwardKinds[$0] == .sparse })
  }

  /// Indexer row per token: `[key, gate score, validity]`.
  var indexWidth: Int { 2 * indexHeadDim + 1 }

  static let modelType = "glm5_next"
  static let textModelType = "glm5_next_text"

  static func invalid(_ message: String) -> CoreFailure {
    .init(code: "invalid_model", message: message)
  }

  init(data: Data) throws {
    do {
      self = try JSONDecoder().decode(Decoded.self, from: data).contract
    } catch let failure as CoreFailure {
      throw failure
    } catch {
      throw Self.invalid("This glm5_next config.json does not match the reviewed geometry.")
    }
  }

  fileprivate init(
    layerCount: Int, hiddenSize: Int, intermediateSize: Int, vocabularySize: Int,
    contextLength: Int, rmsNormEps: Float, attentionKinds: [AttentionKind],
    feedForwardKinds: [FeedForwardKind], linearHeads: Int, linearHeadDim: Int,
    convolutionKernel: Int, gateLowerBound: Float, attentionHeads: Int, qLoraRank: Int,
    kvLoraRank: Int, qkNopeHeadDim: Int, valueHeadDim: Int, indexHeads: Int,
    indexHeadDim: Int, indexTopK: Int, indexPool: Int, expertCount: Int, routes: Int,
    expertDimensions: Int, sharedExperts: Int, routedScalingFactor: Float,
    normalizeRoutes: Bool, hcMult: Int, hcSinkhornIterations: Int, hcEps: Float,
    swigluLimit: Float?, mtpLayerCount: Int, declaresVision: Bool
  ) {
    self.layerCount = layerCount
    self.hiddenSize = hiddenSize
    self.intermediateSize = intermediateSize
    self.vocabularySize = vocabularySize
    self.contextLength = contextLength
    self.rmsNormEps = rmsNormEps
    self.attentionKinds = attentionKinds
    self.feedForwardKinds = feedForwardKinds
    self.linearHeads = linearHeads
    self.linearHeadDim = linearHeadDim
    self.convolutionKernel = convolutionKernel
    self.gateLowerBound = gateLowerBound
    self.attentionHeads = attentionHeads
    self.qLoraRank = qLoraRank
    self.kvLoraRank = kvLoraRank
    self.qkNopeHeadDim = qkNopeHeadDim
    self.valueHeadDim = valueHeadDim
    self.indexHeads = indexHeads
    self.indexHeadDim = indexHeadDim
    self.indexTopK = indexTopK
    self.indexPool = indexPool
    self.expertCount = expertCount
    self.routes = routes
    self.expertDimensions = expertDimensions
    self.sharedExperts = sharedExperts
    self.routedScalingFactor = routedScalingFactor
    self.normalizeRoutes = normalizeRoutes
    self.hcMult = hcMult
    self.hcSinkhornIterations = hcSinkhornIterations
    self.hcEps = hcEps
    self.swigluLimit = swigluLimit
    self.mtpLayerCount = mtpLayerCount
    self.declaresVision = declaresVision
  }
}

/// Decoding of the nested `config.json` layout (`text_config` and
/// `text_config.linear_attn_config`). Absent optional keys take the reference
/// defaults; an explicit `null` for a non-nullable field is a refusal.
private struct Decoded: Decodable {
  let contract: NativeGlm5NextContract

  struct Key: CodingKey {
    let stringValue: String
    var intValue: Int? { nil }
    init(_ name: String) { stringValue = name }
    init?(stringValue: String) { self.init(stringValue) }
    init?(intValue: Int) { return nil }
  }

  typealias Container = KeyedDecodingContainer<Key>

  private static func invalid(_ message: String) -> CoreFailure {
    NativeGlm5NextContract.invalid(message)
  }

  private static func required<T: Decodable>(_ c: Container, _ name: String) throws -> T {
    guard c.contains(Key(name)) else {
      throw invalid("This glm5_next config.json does not declare \(name).")
    }
    return try c.decode(T.self, forKey: Key(name))
  }

  private static func optional<T: Decodable>(_ c: Container, _ name: String, _ fallback: T) throws
    -> T
  {
    c.contains(Key(name)) ? try c.decode(T.self, forKey: Key(name)) : fallback
  }

  private static func positive(
    _ c: Container, _ name: String, limit: Int = 1 << 20
  ) throws -> Int {
    let value: Int = try required(c, name)
    guard value > 0, value <= limit else {
      throw invalid("glm5_next requires a positive \(name) within the admitted limit.")
    }
    return value
  }

  private static func finite(_ c: Container, _ name: String) throws -> Float {
    let value: Double = try required(c, name)
    guard value.isFinite, Float(value).isFinite else {
      throw invalid("glm5_next declares a nonfinite \(name).")
    }
    return Float(value)
  }

  init(from decoder: Decoder) throws {
    let root = try decoder.container(keyedBy: Key.self)
    guard try Self.required(root, "model_type") as String == NativeGlm5NextContract.modelType
    else { throw Self.invalid("This configuration does not declare glm5_next.") }
    guard root.contains(Key("text_config")) else {
      throw Self.invalid("glm5_next requires a text_config.")
    }
    let text = try root.nestedContainer(keyedBy: Key.self, forKey: Key("text_config"))
    if let textType = try text.decodeIfPresent(String.self, forKey: Key("model_type")),
      textType != NativeGlm5NextContract.textModelType
    {
      throw Self.invalid("glm5_next text_config declares an unreviewed model_type.")
    }

    // Variants outside the reviewed subset are refused rather than guessed.
    guard try Self.optional(root, "tie_word_embeddings", false) == false,
      try Self.optional(text, "tie_word_embeddings", false) == false,
      try Self.optional(text, "hidden_act", "silu") == "silu",
      try Self.optional(text, "attention_bias", false) == false,
      try Self.required(text, "scoring_func") as String == "sigmoid",
      try Self.required(text, "topk_method") as String == "noaux_tc",
      try Self.optional(text, "n_group", 1) == 1,
      try Self.optional(text, "topk_group", 1) == 1,
      try Self.optional(text, "moe_router_dtype", "float32") == "float32"
    else { throw Self.invalid("unsupported glm5_next architecture variant.") }

    // MLA runs without a rotary split; both fields must say so.
    guard try Self.required(text, "mla_use_nope") as Bool,
      try Self.required(text, "qk_rope_head_dim") as Int == 0
    else { throw Self.invalid("glm5_next requires MLA without rotary embeddings.") }
    guard try Self.required(text, "mhc") as Bool else {
      throw Self.invalid("glm5_next without hyper-connections is not reviewed.")
    }
    guard try Self.required(text, "index_kpool_compress") as Bool,
      try Self.optional(text, "index_kpool_always_select_tail", false)
    else { throw Self.invalid("glm5_next requires the compressed key pool with its tail.") }

    let layers = try Self.positive(text, "num_hidden_layers", limit: 4096)
    let hidden = try Self.positive(text, "hidden_size")
    let intermediate = try Self.positive(text, "intermediate_size")
    let vocabulary = try Self.positive(text, "vocab_size", limit: 1 << 22)
    let context = try Self.positive(text, "max_position_embeddings", limit: 1 << 24)
    let normEps = try Self.finite(text, "rms_norm_eps")
    let heads = try Self.positive(text, "num_attention_heads", limit: 4096)
    let qRank = try Self.positive(text, "q_lora_rank")
    let kvRank = try Self.positive(text, "kv_lora_rank")
    let nope = try Self.positive(text, "qk_nope_head_dim", limit: 4096)
    let value = try Self.positive(text, "v_head_dim", limit: 4096)
    if let qkHead = try text.decodeIfPresent(Int.self, forKey: Key("qk_head_dim")),
      qkHead != nope
    {
      throw Self.invalid("glm5_next qk_head_dim disagrees with qk_nope_head_dim.")
    }
    let indexHeads = try Self.positive(text, "index_n_heads", limit: 4096)
    let indexDim = try Self.positive(text, "index_head_dim", limit: 4096)
    let topK = try Self.positive(text, "index_topk")
    let pool = try Self.positive(text, "index_kpool", limit: 1024)
    let experts = try Self.positive(text, "n_routed_experts", limit: 65_536)
    let routes = try Self.positive(text, "num_experts_per_tok", limit: 65_536)
    let expertDim = try Self.positive(text, "moe_intermediate_size")
    let shared = try Self.positive(text, "n_shared_experts", limit: 64)
    let scaling = try Self.finite(text, "routed_scaling_factor")
    let normalize: Bool = try Self.required(text, "norm_topk_prob")
    let hcMult = try Self.positive(text, "hc_mult", limit: 64)
    let hcIterations = try Self.positive(text, "hc_sinkhorn_iters", limit: 1024)
    let hcEps = try Self.finite(text, "hc_eps")
    let mtp: Int = try Self.optional(text, "num_nextn_predict_layers", 0)
    var limit: Float?
    if text.contains(Key("swiglu_limit")) { limit = try Self.finite(text, "swiglu_limit") }

    guard normEps > 0, hcEps > 0, scaling > 0, limit.map({ $0 > 0 }) ?? true,
      routes <= experts, (0...8).contains(mtp)
    else { throw Self.invalid("glm5_next declares an unsupported scalar or route count.") }
    // Codebook banks need 32-wide reductions on both expert projections.
    guard hidden.isMultiple(of: 32), expertDim.isMultiple(of: 32), topK.isMultiple(of: pool)
    else { throw Self.invalid("glm5_next expert or indexer geometry is not admitted.") }

    let linear = try text.nestedContainer(keyedBy: Key.self, forKey: Key("linear_attn_config"))
    let linearHeads = try Self.positive(linear, "num_heads", limit: 4096)
    let linearDim = try Self.positive(linear, "head_dim", limit: 4096)
    let kernel = try Self.positive(linear, "short_conv_kernel_size", limit: 64)
    let lowerBound = try Self.finite(linear, "gate_lower_bound")
    // The recurrence kernel splits the key channels over 32 SIMD lanes; the
    // safe gate decays only for a negative lower bound.
    guard linearDim.isMultiple(of: 32), kernel >= 2, lowerBound < 0 else {
      throw Self.invalid("glm5_next linear attention geometry is not admitted.")
    }

    let attentionNames: [String] = try Self.required(text, "layer_types")
    let feedForwardNames: [String] = try Self.required(text, "mlp_layer_types")
    guard attentionNames.count == layers, feedForwardNames.count == layers else {
      throw Self.invalid("glm5_next layer schedules do not match num_hidden_layers.")
    }
    let attention = try attentionNames.map { name -> NativeGlm5NextContract.AttentionKind in
      guard let kind = NativeGlm5NextContract.AttentionKind(rawValue: name) else {
        throw Self.invalid("glm5_next declares an unknown attention layer type.")
      }
      return kind
    }
    let feedForward = try feedForwardNames.map { name -> NativeGlm5NextContract.FeedForwardKind in
      guard let kind = NativeGlm5NextContract.FeedForwardKind(rawValue: name) else {
        throw Self.invalid("glm5_next declares an unknown MLP layer type.")
      }
      return kind
    }
    // Schedules stated twice must agree.
    func indices(of kind: NativeGlm5NextContract.AttentionKind) -> Set<Int> {
      Set(attention.indices.filter { attention[$0] == kind })
    }
    if let listed = try linear.decodeIfPresent([Int].self, forKey: Key("kda_layers")),
      listed.count != Set(listed).count || Set(listed) != indices(of: .linear)
    {
      throw Self.invalid("glm5_next kda_layers disagrees with layer_types.")
    }
    if let listed = try linear.decodeIfPresent([Int].self, forKey: Key("full_attn_layers")),
      listed.count != Set(listed).count || Set(listed) != indices(of: .sparse)
    {
      throw Self.invalid("glm5_next full_attn_layers disagrees with layer_types.")
    }
    if let dense = try text.decodeIfPresent(Int.self, forKey: Key("first_k_dense_replace")),
      feedForward.indices.contains(where: { (feedForward[$0] == .dense) != ($0 < dense) })
    {
      throw Self.invalid("glm5_next first_k_dense_replace disagrees with mlp_layer_types.")
    }
    if let indexers = try text.decodeIfPresent([String].self, forKey: Key("indexer_types")),
      indexers.count != layers || indexers.contains(where: { $0 != "full" })
    {
      throw Self.invalid("glm5_next shared indexers are not implemented.")
    }

    contract = NativeGlm5NextContract(
      layerCount: layers, hiddenSize: hidden, intermediateSize: intermediate,
      vocabularySize: vocabulary, contextLength: context, rmsNormEps: normEps,
      attentionKinds: attention, feedForwardKinds: feedForward, linearHeads: linearHeads,
      linearHeadDim: linearDim, convolutionKernel: kernel, gateLowerBound: lowerBound,
      attentionHeads: heads, qLoraRank: qRank, kvLoraRank: kvRank, qkNopeHeadDim: nope,
      valueHeadDim: value, indexHeads: indexHeads, indexHeadDim: indexDim, indexTopK: topK,
      indexPool: pool, expertCount: experts, routes: routes, expertDimensions: expertDim,
      sharedExperts: shared, routedScalingFactor: scaling, normalizeRoutes: normalize,
      hcMult: hcMult, hcSinkhornIterations: hcIterations, hcEps: hcEps, swigluLimit: limit,
      mtpLayerCount: mtp,
      declaresVision: root.contains(Key("vision_config"))
        && (try? root.decodeNil(forKey: Key("vision_config"))) == false)
  }
}

/// Routed-bank selection for a decoded glm5_next architecture: JANGH2
/// codebook banks when the pack declares the custom format (they must cover
/// exactly the sparse feed-forward layers), otherwise nil and the routed
/// experts load as ordinary MLX affine (or full-precision) `switch_mlp`
/// tensors. Once declared, malformed metadata is an error, never an affine
/// fallback.
enum NativeGlm5NextBanks {
  static func admit(
    configuration: Data, sidecar: Data?, architecture: NativeGlm5NextContract
  ) throws -> NativeJANGHFormatContract? {
    guard NativeJANGHFormatContract.declaresCustomFormat(configuration: configuration, sidecar: sidecar)
    else { return nil }
    let admission = try NativeGlm5NextJANGHAdmission(configuration: configuration, sidecar: sidecar)
    guard admission.bankLayers == architecture.routedLayers else {
      throw NativeJANGHMetadata.invalid(
        "JANGH custom banks do not cover exactly the glm5_next routed layers")
    }
    return admission.contract
  }
}

/// What the directory preflight admitted for one load: the exact config bytes
/// it validated and the optional JANGH sidecar (`jang_config.json`).
struct NativeGlm5NextPreparedBundle: Sendable {
  let configurationDigest: String
  let sidecar: Data?
  /// A GreenBitAI paged expert package (row 2294): resident trunk plus `experts.bin`.
  var paged: NativeGreenBitPagedPackage? = nil

  static func digest(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }
}

/// Metadata-only directory admission for glm5_next: the architecture
/// contract, the bank metadata and every bank's safetensors header are checked
/// before any weight byte is loaded. The prepared bundle is bound for one load
/// only, so the registry creator (which receives only config bytes) sees the
/// sidecar the preflight validated; no process-wide state is kept.
enum NativeGlm5NextPreflight {
  @TaskLocal static var prepared: NativeGlm5NextPreparedBundle?

  /// Runs the preflight, then `load` with the bundle bound. Other families
  /// pass through unchanged.
  static func loading<Result>(directory: URL, _ load: () async throws -> Result) async throws -> Result {
    let bundle = try inspect(directory: directory)
    return try await $prepared.withValue(bundle) { try await load() }
  }

  /// Nil when the directory does not declare `glm5_next`.
  static func inspect(directory: URL) throws -> NativeGlm5NextPreparedBundle? {
    let configURL = directory.appendingPathComponent("config.json")
    guard let data = try? Data(contentsOf: configURL), data.count <= 16 * 1024 * 1024,
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      root["model_type"] as? String == NativeGlm5NextContract.modelType
    else { return nil }
    let architecture = try NativeGlm5NextContract(data: data)
    let sidecarURL = directory.appendingPathComponent("jang_config.json")
    let sidecar = FileManager.default.fileExists(atPath: sidecarURL.path)
      ? try Data(contentsOf: sidecarURL) : nil
    if let banks = try NativeGlm5NextBanks.admit(
      configuration: data, sidecar: sidecar, architecture: architecture)
    {
      try inspectBanks(directory: directory, banks: banks, architecture: architecture)
    }
    let paged = try NativeGreenBitPagedPackage.detect(directory: directory)
    if paged != nil, sidecar != nil {
      throw NativeJANGHMetadata.invalid("A paged expert package cannot also declare JANGH banks.")
    }
    return NativeGlm5NextPreparedBundle(
      configurationDigest: NativeGlm5NextPreparedBundle.digest(data), sidecar: sidecar,
      paged: paged)
  }

  private static func inspectBanks(
    directory: URL, banks: NativeJANGHFormatContract, architecture: NativeGlm5NextContract
  ) throws {
    // Legacy JANGTQ v1 runtime sidecars never share a pack with JANGH2 banks.
    for legacy in ["jangtq_runtime.safetensors", "jangtq_stacked.safetensors"]
    where FileManager.default.fileExists(atPath: directory.appendingPathComponent(legacy).path) {
      throw NativeJANGHMetadata.invalid("JANGH cannot coexist with legacy JANGTQ runtime or overlay files")
    }
    let inventory = try NativeJANGHSafetensorsHeaders(directory: directory)
    for module in banks.projections.keys.sorted() {
      for suffix in [".tq_packed", ".tq_norms", ".weight", ".scales", ".biases"]
      where inventory.headers[module + suffix] != nil {
        throw NativeJANGHMetadata.invalid(
          "conflicting JANGH and legacy weight representation for \(module)")
      }
      guard let packed = inventory.headers[module + NativeJANGHFormatContract.packedSuffix],
        let scales = inventory.headers[module + NativeJANGHFormatContract.scalesSuffix]
      else { throw NativeJANGHMetadata.invalid("missing indexed JANGH bank \(module)") }
      let isDown = module.hasSuffix(".down_proj")
      try banks.validateTensorHeaders(
        module: module, experts: architecture.expertCount,
        inputDimensions: isDown ? architecture.expertDimensions : architecture.hiddenSize,
        outputDimensions: isDown ? architecture.hiddenSize : architecture.expertDimensions,
        packedShape: packed.shape, packedDType: packed.dtype,
        scalesShape: scales.shape, scalesDType: scales.dtype)
    }
  }
}
