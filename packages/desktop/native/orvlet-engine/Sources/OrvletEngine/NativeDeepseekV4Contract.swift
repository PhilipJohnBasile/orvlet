// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Architecture fields follow the DeepSeek V4 reference configuration ported by
// Osaurus vmlx-swift (MIT); see THIRD-PARTY-NOTICES.md.
// Modified by Orvlet: strict reviewed-variant contract and admission before allocation.

import Foundation

/// Source-derived architecture metadata for `deepseek_v4` (DeepSeek V4 /
/// V4.1 Flash and V4 Pro). This is an admission contract: it validates the
/// declared geometry and scoring law before any neural layer is constructed.
struct NativeDeepseekV4Contract: Decodable, Sendable {
  static func invalid(_ message: String) -> CoreFailure {
    .init(code: "invalid_model", message: message)
  }

  // Core transformer: a single latent KV head broadcast to all query heads,
  // with rotary applied only to the trailing `qkRopeHeadDim` dimensions.
  let vocabSize: Int
  let hiddenSize: Int
  let numHiddenLayers: Int
  let numAttentionHeads: Int
  let numKeyValueHeads: Int
  let headDim: Int
  let qkRopeHeadDim: Int
  let qLoraRank: Int
  let rmsNormEps: Float
  let maxPositionEmbeddings: Int

  // MLA grouped low-rank output projection.
  let oGroups: Int
  let oLoraRank: Int

  // Mixture of experts.
  let nRoutedExperts: Int
  let nSharedExperts: Int
  let numExpertsPerTok: Int
  let moeIntermediateSize: Int
  let numHashLayers: Int
  let scoringFunc: String
  let normTopkProb: Bool
  let routedScalingFactor: Float
  let swigluLimit: Float
  let routedExpertDefaultBits: Int
  let routedExpertLayerBits: [Int: Int]

  // Manifold hyper-connections.
  let hcMult: Int
  let hcSinkhornIters: Int
  let hcEps: Float

  // Rotary.
  let ropeTheta: Float
  let compressRopeTheta: Float
  let ropeScalingFactor: Double
  let ropeScalingOriginalMax: Int

  // Sliding window + compressor pool ratios (0 = plain SWA, 4 = HSA+CSA
  // with indexer, 128 = CSA only).
  let slidingWindow: Int
  let compressRatios: [Int]

  // Sparse indexer (only on ratio-4 layers).
  let indexNHeads: Int
  let indexHeadDim: Int
  let indexTopk: Int

  let useAttnSink: Bool
  let isV41: Bool

  enum CodingKeys: String, CodingKey {
    case vocabSize = "vocab_size"
    case hiddenSize = "hidden_size"
    case numHiddenLayers = "num_hidden_layers"
    case numAttentionHeads = "num_attention_heads"
    case numKeyValueHeads = "num_key_value_heads"
    case headDim = "head_dim"
    case qkRopeHeadDim = "qk_rope_head_dim"
    case qLoraRank = "q_lora_rank"
    case rmsNormEps = "rms_norm_eps"
    case maxPositionEmbeddings = "max_position_embeddings"
    case oGroups = "o_groups"
    case oLoraRank = "o_lora_rank"
    case nRoutedExperts = "n_routed_experts"
    case nSharedExperts = "n_shared_experts"
    case numExpertsPerTok = "num_experts_per_tok"
    case moeIntermediateSize = "moe_intermediate_size"
    case numHashLayers = "num_hash_layers"
    case scoringFunc = "scoring_func"
    case normTopkProb = "norm_topk_prob"
    case routedScalingFactor = "routed_scaling_factor"
    case swigluLimit = "swiglu_limit"
    case routedExpertBits = "routed_expert_bits"
    case mxtqBits = "mxtq_bits"
    case routedExpertBitPlan = "routed_expert_bit_plan"
    case quantization
    case hcMult = "hc_mult"
    case hcSinkhornIters = "hc_sinkhorn_iters"
    case hcEps = "hc_eps"
    case ropeTheta = "rope_theta"
    case compressRopeTheta = "compress_rope_theta"
    case ropeScaling = "rope_scaling"
    case slidingWindow = "sliding_window"
    case compressRatios = "compress_ratios"
    case indexNHeads = "index_n_heads"
    case indexHeadDim = "index_head_dim"
    case indexTopk = "index_topk"
    case useAttnSink = "use_attn_sink"
    case modelType = "model_type"
  }

  private struct RoutedExpertBitPlan: Decodable {
    let defaultBits: Int?
    let routedLayerBits: [String: Int]?

    enum CodingKeys: String, CodingKey {
      case defaultBits = "default_bits"
      case routedLayerBits = "routed_layer_bits"
    }
  }

  private struct MxtqBitsSpec: Decodable {
    let routedExpert: Int?
    enum CodingKeys: String, CodingKey { case routedExpert = "routed_expert" }
  }

  private struct RoutedExpertsSpec: Decodable {
    let bits: Int?
    let bitPlan: RoutedExpertBitPlan?
    enum CodingKeys: String, CodingKey {
      case bits
      case bitPlan = "bit_plan"
    }
  }

  private struct QuantizationSpec: Decodable {
    let routedExpertBits: Int?
    let routedExperts: RoutedExpertsSpec?
    let routedExpertBitPlan: RoutedExpertBitPlan?
    let mxtqBits: MxtqBitsSpec?

    enum CodingKeys: String, CodingKey {
      case routedExpertBits = "routed_expert_bits"
      case routedExperts = "routed_experts"
      case routedExpertBitPlan = "routed_expert_bit_plan"
      case mxtqBits = "mxtq_bits"
    }
  }

  init(data: Data) throws {
    self = try JSONDecoder().decode(NativeDeepseekV4Contract.self, from: data)
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    func field<T: Decodable>(_ key: CodingKeys, _ fallback: T) -> T {
      (try? c.decode(T.self, forKey: key)) ?? fallback
    }
    let declaredModelType = try? c.decode(String.self, forKey: .modelType)
    guard declaredModelType == "deepseek_v4" || declaredModelType == "deepseek_v41" else {
      throw Self.invalid("This configuration does not declare deepseek_v4 or deepseek_v41.")
    }
    isV41 = declaredModelType == "deepseek_v41"
    func positive(_ value: Int, _ name: String, maximum: Int = 1 << 24) throws -> Int {
      guard value > 0, value <= maximum else {
        throw Self.invalid("DeepSeek V4 requires a positive \(name).")
      }
      return value
    }
    vocabSize = try positive(field(.vocabSize, 129_280), "vocab_size")
    hiddenSize = try positive(field(.hiddenSize, 4096), "hidden_size")
    numHiddenLayers = try positive(field(.numHiddenLayers, 43), "num_hidden_layers", maximum: 4096)
    numAttentionHeads = try positive(field(.numAttentionHeads, 64), "num_attention_heads")
    numKeyValueHeads = try positive(field(.numKeyValueHeads, 1), "num_key_value_heads", maximum: 8)
    headDim = try positive(field(.headDim, 512), "head_dim", maximum: 4096)
    qkRopeHeadDim = try positive(field(.qkRopeHeadDim, 64), "qk_rope_head_dim", maximum: headDim)
    qLoraRank = try positive(field(.qLoraRank, 1024), "q_lora_rank")
    rmsNormEps = field(.rmsNormEps, Float(1e-6))
    maxPositionEmbeddings = try positive(
      field(.maxPositionEmbeddings, 1_048_576), "max_position_embeddings")
    oGroups = try positive(field(.oGroups, 8), "o_groups", maximum: headDim)
    oLoraRank = try positive(field(.oLoraRank, 1024), "o_lora_rank")
    nRoutedExperts = try positive(field(.nRoutedExperts, 256), "n_routed_experts")
    nSharedExperts = try positive(field(.nSharedExperts, 1), "n_shared_experts", maximum: 64)
    numExpertsPerTok = try positive(field(.numExpertsPerTok, 6), "num_experts_per_tok")
    moeIntermediateSize = try positive(field(.moeIntermediateSize, 2048), "moe_intermediate_size")
    numHashLayers = field(.numHashLayers, isV41 ? 0 : 3)
    scoringFunc = field(.scoringFunc, "sqrtsoftplus")
    normTopkProb = field(.normTopkProb, true)
    routedScalingFactor = field(.routedScalingFactor, Float(1.5))
    swigluLimit = field(.swigluLimit, Float(10.0))
    routedExpertDefaultBits = Self.decodeRoutedExpertDefaultBits(from: c)
    routedExpertLayerBits = Self.decodeRoutedExpertLayerBits(from: c)
    hcMult = try positive(field(.hcMult, 4), "hc_mult", maximum: 64)
    hcSinkhornIters = try positive(field(.hcSinkhornIters, 20), "hc_sinkhorn_iters", maximum: 256)
    hcEps = field(.hcEps, Float(1e-6))
    ropeTheta = field(.ropeTheta, Float(10000.0))
    compressRopeTheta = field(.compressRopeTheta, Float(160_000.0))
    let scaling = (try? c.decode([String: FlexibleNumber].self, forKey: .ropeScaling)) ?? [:]
    ropeScalingFactor = scaling["factor"]?.doubleValue ?? 16.0
    ropeScalingOriginalMax = Int(scaling["original_max_position_embeddings"]?.doubleValue ?? 65536)
    slidingWindow = try positive(field(.slidingWindow, 128), "sliding_window")
    // Published bundles list one trailing ratio for the MTP layer, which this
    // runtime drops; only decoder-layer entries are kept.
    let declaredRatios: [Int] = field(.compressRatios, [])
    compressRatios = declaredRatios.count == numHiddenLayers + 1
      ? Array(declaredRatios.prefix(numHiddenLayers)) : declaredRatios
    indexNHeads = try positive(field(.indexNHeads, 64), "index_n_heads")
    indexHeadDim = try positive(field(.indexHeadDim, 128), "index_head_dim")
    indexTopk = try positive(field(.indexTopk, 512), "index_topk")
    useAttnSink = field(.useAttnSink, true)

    // Refuse every unreviewed variant before allocation.
    guard numKeyValueHeads == 1 else {
      throw Self.invalid("DeepSeek V4 requires its single latent KV head.")
    }
    guard scoringFunc == "sqrtsoftplus" else {
      throw Self.invalid("DeepSeek V4 requires its sqrtsoftplus scoring function.")
    }
    guard numExpertsPerTok <= nRoutedExperts, numHashLayers >= 0,
      numHashLayers <= numHiddenLayers
    else {
      throw Self.invalid("DeepSeek V4 expert routing geometry is inconsistent.")
    }
    guard qkRopeHeadDim.isMultiple(of: 2), qkRopeHeadDim <= headDim else {
      throw Self.invalid("DeepSeek V4 rotary geometry is inconsistent.")
    }
    guard (headDim - qkRopeHeadDim) >= 0, rmsNormEps.isFinite, rmsNormEps > 0,
      swigluLimit.isFinite, swigluLimit > 0, hcEps.isFinite, hcEps > 0,
      ropeTheta.isFinite, ropeTheta > 0, compressRopeTheta.isFinite, compressRopeTheta > 0,
      routedScalingFactor.isFinite, routedScalingFactor > 0,
      ropeScalingFactor.isFinite, ropeScalingFactor >= 1, ropeScalingOriginalMax > 0
    else {
      throw Self.invalid("DeepSeek V4 declares a nonfinite or unsupported scalar.")
    }
    guard compressRatios.count <= numHiddenLayers,
      compressRatios.allSatisfy({ [0, 4, 128].contains($0) })
    else {
      throw Self.invalid("DeepSeek V4 compress ratios must be 0, 4 or 128.")
    }
    if isV41 {
      guard compressRatios.count == numHiddenLayers, compressRatios.allSatisfy({ $0 == 0 }),
        numHashLayers == 0, nSharedExperts == 1, useAttnSink else {
        throw Self.invalid("The DeepSeek V4.1 text adapter requires a plain sliding-window schedule, a correction-bias router, one shared expert and attention sinks.")
      }
    }
    guard (routedExpertDefaultBits == 2 || routedExpertDefaultBits == 3
      || routedExpertDefaultBits == 4 || routedExpertDefaultBits == 6
      || routedExpertDefaultBits == 8),
      routedExpertLayerBits.values.allSatisfy({ [2, 3, 4, 6, 8].contains($0) }),
      routedExpertLayerBits.keys.allSatisfy({ $0 >= 0 && $0 < numHiddenLayers })
    else {
      throw Self.invalid("DeepSeek V4 routed expert bit widths are unsupported.")
    }
    guard indexHeadDim <= headDim * 2, indexTopk <= maxPositionEmbeddings else {
      throw Self.invalid("DeepSeek V4 indexer geometry is inconsistent.")
    }
  }

  private static func decodeRoutedExpertDefaultBits(
    from c: KeyedDecodingContainer<CodingKeys>
  ) -> Int {
    if let topPlan = try? c.decode(RoutedExpertBitPlan.self, forKey: .routedExpertBitPlan),
      let bits = topPlan.defaultBits
    {
      return bits
    }
    if let bits = try? c.decode(Int.self, forKey: .routedExpertBits) {
      return bits
    }
    if let mxtq = try? c.decode(MxtqBitsSpec.self, forKey: .mxtqBits), let bits = mxtq.routedExpert {
      return bits
    }
    if let q = try? c.decode(QuantizationSpec.self, forKey: .quantization) {
      if let bits = q.routedExpertBitPlan?.defaultBits { return bits }
      if let bits = q.routedExperts?.bitPlan?.defaultBits { return bits }
      if let bits = q.routedExpertBits { return bits }
      if let bits = q.routedExperts?.bits { return bits }
      if let bits = q.mxtqBits?.routedExpert { return bits }
    }
    return 2
  }

  private static func decodeRoutedExpertLayerBits(
    from c: KeyedDecodingContainer<CodingKeys>
  ) -> [Int: Int] {
    func parse(_ raw: [String: Int]?) -> [Int: Int] {
      guard let raw else { return [:] }
      var result: [Int: Int] = [:]
      for (key, value) in raw {
        if let layer = Int(key) { result[layer] = value }
      }
      return result
    }
    if let plan = try? c.decode(RoutedExpertBitPlan.self, forKey: .routedExpertBitPlan),
      !(plan.routedLayerBits?.isEmpty ?? true)
    {
      return parse(plan.routedLayerBits)
    }
    if let q = try? c.decode(QuantizationSpec.self, forKey: .quantization) {
      if !(q.routedExpertBitPlan?.routedLayerBits?.isEmpty ?? true) {
        return parse(q.routedExpertBitPlan?.routedLayerBits)
      }
      if !(q.routedExperts?.bitPlan?.routedLayerBits?.isEmpty ?? true) {
        return parse(q.routedExperts?.bitPlan?.routedLayerBits)
      }
    }
    return [:]
  }

  /// Layers that carry the compressor pool (and, at ratio 4, the indexer).
  func hasCompressor(layer: Int) -> Bool {
    guard layer < compressRatios.count else { return false }
    return compressRatios[layer] > 0
  }

  /// The first `numHashLayers` route tokens through the learned `tid2eid`
  /// table instead of softmax top-k.
  func isHashLayer(_ layer: Int) -> Bool {
    layer < numHashLayers
  }

  /// Compressor layers use the higher YaRN theta.
  func ropeTheta(forLayer layer: Int) -> Float {
    hasCompressor(layer: layer) ? compressRopeTheta : ropeTheta
  }

  /// Routed expert bit width for a decoder layer (JANGTQ packs).
  func routedExpertBits(forLayer layer: Int) -> Int {
    routedExpertLayerBits[layer] ?? routedExpertDefaultBits
  }

  /// Synthesized schedule when the bundle declares none: layers 0 and n-1 are
  /// plain sliding-window attention; middle layers alternate 4 (HSA+CSA) and
  /// 128 (CSA only).
  static func defaultCompressRatio(layerIdx: Int, numLayers: Int) -> Int {
    if layerIdx == 0 || layerIdx == numLayers - 1 { return 0 }
    let i = layerIdx - 1
    return (i % 2 == 1) ? 4 : 128
  }

  /// Resolved per-layer compress ratio.
  func compressRatio(layer: Int) -> Int {
    guard !compressRatios.isEmpty, layer < compressRatios.count else {
      return Self.defaultCompressRatio(layerIdx: layer, numLayers: numHiddenLayers)
    }
    return compressRatios[layer]
  }
}

/// Accepts JSON numbers and numeric strings for `rope_scaling` values, which
/// bundles spell either way.
struct FlexibleNumber: Decodable {
  let doubleValue: Double

  init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    if let value = try? container.decode(Double.self) {
      doubleValue = value
    } else if let text = try? container.decode(String.self), let value = Double(text) {
      doubleValue = value
    } else {
      throw DecodingError.dataCorruptedError(
        in: container, debugDescription: "expected a number")
    }
  }
}
