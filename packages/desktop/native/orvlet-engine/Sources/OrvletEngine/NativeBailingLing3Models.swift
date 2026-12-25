// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// MARK: - Bailing 3.x / Ring Hybrid Architecture Specification & Configuration (Row 3336)

/// Distinguishes the three inclusionAI Ling / Ring hybrid decoder variants governed by
/// `specs/orvlet-engine-bailing-ling3-row-3336.md`:
/// - `bailingMoeV3`: KDA linear attention + absorbed MLA (with optional `g_proj`) + MoE.
///   Real on-disk reference: `inclusionAI/Ling-3.0-tiny` (`model_type: "bailing_hybrid"`,
///   `architectures: ["BailingMoeV3ForCausalLM"]`).
/// - `bailingHybridGLA`: non-V3 `bailing_hybrid` (Lightning Attention GLA + absorbed MLA + MoE;
///   reference schema from `mlx_lm/models/bailing_hybrid.py`).
/// - `bailingMoeLinear`: `bailing_moe_linear` (Lightning Attention GLA + standard GQA + MoE;
///   reference schema from `mlx_lm/models/bailing_moe_linear.py`).
enum NativeBailingVariant: String, Sendable, Equatable, CaseIterable {
  case bailingMoeV3 = "bailing_moe_v3"
  case bailingHybridGLA = "bailing_hybrid"
  case bailingMoeLinear = "bailing_moe_linear"
}

/// Output gate granularity on `BailingMLA` in `bailing_moe_v3` checkpoints.
enum NativeBailingAttentionGateGranularity: String, Sendable, Equatable {
  case headWise = "head_wise"
  case elementWise = "element_wise"
}

/// Validated configuration shared across `bailing_moe_v3`, `bailing_hybrid`, and `bailing_moe_linear`.
struct NativeBailingConfiguration: Sendable, Equatable {
  static let supportedModelTypes: Set<String> = [
    "bailing_hybrid",
    "bailing_moe_linear",
    "bailing_moe_v3",
  ]

  let modelType: String
  let variant: NativeBailingVariant
  let architectures: [String]
  let vocabSize: Int
  let hiddenSize: Int
  let intermediateSize: Int
  let moeIntermediateSize: Int
  let moeSharedExpertIntermediateSize: Int?
  let numHiddenLayers: Int
  let numAttentionHeads: Int
  let numKeyValueHeads: Int
  let headDim: Int
  let numExperts: Int
  let numExpertsPerTok: Int
  let numSharedExperts: Int
  let firstKDenseReplace: Int
  let nGroup: Int
  let topkGroup: Int
  let routedScalingFactor: Float
  let scoreFunction: String
  let normTopkProb: Bool
  let moeRouterEnableExpertBias: Bool
  let moeRouterEnableSharedExpert: Bool
  let layerGroupSize: Int
  let groupNormSize: Int
  let qLoraRank: Int?
  let kvLoraRank: Int?
  let qkNopeHeadDim: Int?
  let qkRopeHeadDim: Int?
  let vHeadDim: Int?
  let shortConvKernelSize: Int
  let kdaLowerBound: Float
  let kdaSafeGate: Bool
  let noKdaLora: Bool
  let gatedAttentionGranularity: NativeBailingAttentionGateGranularity?
  let rmsNormEps: Float
  let ropeTheta: Float
  let ropeScaling: [String: StringOrNumber]?
  let maxPositionEmbeddings: Int
  let ropeInterleave: Bool
  let ropeTraditional: Bool
  let partialRotaryFactor: Float
  let useQkvBias: Bool
  let useBias: Bool
  let useQkNorm: Bool
  let normHead: Bool
  let tieWordEmbeddings: Bool
  let expertSwigluLimits: [Float?]?
  let sharedExpertSwigluLimits: [Float?]?

  /// Whether layer `layerIdx` uses global attention (MLA or GQA) rather than linear attention.
  /// Matches `modeling_bailing_moe_v3.py`, `bailing_moe_v3.py`, `bailing_hybrid.py`, and
  /// `bailing_moe_linear.py`: the last layer of every `layer_group_size` group and any trailing
  /// remainder layers past complete groups are global attention.
  func isGlobalLayer(_ layerIdx: Int) -> Bool {
    guard layerGroupSize > 1 else { return true }
    let fullGroupBoundary = (numHiddenLayers / layerGroupSize) * layerGroupSize
    return (layerIdx + 1) % layerGroupSize == 0 || layerIdx >= fullGroupBoundary
  }

  /// Whether layer `layerIdx` is a linear-attention layer (KDA or Lightning GLA).
  func isLinearLayer(_ layerIdx: Int) -> Bool { !isGlobalLayer(layerIdx) }

  /// Whether layer `layerIdx` uses a sparse MoE feed-forward block.
  func isMoELayer(_ layerIdx: Int) -> Bool {
    numExperts > 0 && layerIdx >= firstKDenseReplace
  }

  /// Number of global attention layers across the trunk.
  var globalLayerCount: Int {
    (0..<numHiddenLayers).filter(isGlobalLayer).count
  }

  /// Number of linear attention layers across the trunk.
  var linearLayerCount: Int {
    numHiddenLayers - globalLayerCount
  }

  /// Classifies raw `config.json` JSON into one of the three Bailing sub-variants, mirroring
  /// `mlx_lm/utils.py` model-type resolution (`bailing_hybrid` + `BailingMoeV3ForCausalLM` or
  /// KDA keys -> `.bailingMoeV3`).
  static func classifyVariant(_ root: [String: Any]) throws -> NativeBailingVariant {
    guard let rawType = (root["model_type"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
      !rawType.isEmpty
    else {
      throw invalid("Bailing configuration is missing model_type.")
    }
    let lower = rawType.lowercased()
    switch lower {
    case "bailing_moe_v3":
      return .bailingMoeV3
    case "bailing_moe_linear":
      return .bailingMoeLinear
    case "bailing_hybrid":
      let archs = (root["architectures"] as? [String]) ?? []
      let hasV3Arch = archs.contains { $0 == "BailingMoeV3ForCausalLM" || $0.lowercased().contains("bailingmoev3") }
      let hasKdaKey = ["short_conv_kernel_size", "kda_safe_gate", "kda_lower_bound", "no_kda_lora"]
        .contains { root[$0] != nil && !(root[$0] is NSNull) }
      return (hasV3Arch || hasKdaKey) ? .bailingMoeV3 : .bailingHybridGLA
    default:
      throw invalid("Unsupported Bailing model_type '\(rawType)'.")
    }
  }

  static func decode(_ data: Data) throws -> NativeBailingConfiguration {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw invalid("Bailing config.json must be a JSON object.")
    }
    return try decode(root)
  }

  static func decode(_ root: [String: Any]) throws -> NativeBailingConfiguration {
    let variant = try classifyVariant(root)
    let modelType = (root["model_type"] as? String) ?? variant.rawValue
    let architectures = (root["architectures"] as? [String]) ?? []

    func intVal(_ key: String) -> Int? {
      if let v = root[key] as? Int { return v }
      if let n = root[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.intValue }
      return nil
    }
    func floatVal(_ key: String) -> Float? {
      if let n = root[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() {
        let f = n.floatValue
        return f.isFinite ? f : nil
      }
      return nil
    }
    func boolVal(_ key: String) -> Bool? {
      if let b = root[key] as? Bool { return b }
      if let n = root[key] as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() { return n.boolValue }
      return nil
    }
    func positive(_ key: String, fallback: Int? = nil, max maxVal: Int = 4_194_304) throws -> Int {
      guard let v = intVal(key) ?? fallback, v > 0, v <= maxVal else {
        throw invalid("Bailing configuration requires a positive \(key) (<= \(maxVal)).")
      }
      return v
    }

    let vocabSize = try positive("vocab_size")
    let hiddenSize = try positive("hidden_size")
    let intermediateSize = try positive("intermediate_size")
    let numHiddenLayers = try positive("num_hidden_layers", max: 512)
    let numAttentionHeads = try positive("num_attention_heads", max: 4096)
    let numKeyValueHeads = try positive("num_key_value_heads", fallback: numAttentionHeads, max: 4096)
    let headDim: Int = {
      if let explicit = intVal("head_dim"), explicit > 0 { return explicit }
      return hiddenSize / numAttentionHeads
    }()
    guard headDim > 0, headDim <= 4096 else {
      throw invalid("Bailing configuration requires a positive head_dim.")
    }
    let layerGroupSize = try positive("layer_group_size", fallback: 4, max: 512)
    let firstKDenseReplace = intVal("first_k_dense_replace") ?? (variant == .bailingMoeV3 ? 1 : 0)
    guard firstKDenseReplace >= 0, firstKDenseReplace <= numHiddenLayers else {
      throw invalid("Bailing first_k_dense_replace (\(firstKDenseReplace)) must lie in 0...\(numHiddenLayers).")
    }

    let numExperts = intVal("num_experts") ?? 0
    guard numExperts >= 0, numExperts <= 4096 else {
      throw invalid("Bailing num_experts (\(numExperts)) is out of range.")
    }
    let numExpertsPerTok = intVal("num_experts_per_tok") ?? (numExperts > 0 ? 1 : 0)
    let moeIntermediateSize = intVal("moe_intermediate_size") ?? intermediateSize
    let moeSharedExpertIntermediateSize = intVal("moe_shared_expert_intermediate_size")
    let numSharedExperts = intVal("num_shared_experts") ?? 0
    guard numSharedExperts >= 0, numSharedExperts <= 64 else {
      throw invalid("Bailing num_shared_experts (\(numSharedExperts)) is out of range.")
    }
    let nGroup = intVal("n_group") ?? 1
    let topkGroup = intVal("topk_group") ?? nGroup
    let routedScalingFactor = floatVal("routed_scaling_factor") ?? 1.0
    guard routedScalingFactor.isFinite else {
      throw invalid("Bailing routed_scaling_factor must be finite.")
    }
    let scoreFunction = ((root["score_function"] as? String)
      ?? (variant == .bailingMoeLinear ? "softmax" : "sigmoid")).lowercased()
    guard scoreFunction == "sigmoid" || scoreFunction == "softmax" else {
      throw invalid("Bailing score_function '\(scoreFunction)' must be 'sigmoid' or 'softmax'.")
    }
    let normTopkProb = boolVal("norm_topk_prob") ?? true
    let moeRouterEnableExpertBias = boolVal("moe_router_enable_expert_bias")
      ?? (variant != .bailingMoeLinear)
    let moeRouterEnableSharedExpert = boolVal("moe_router_enable_shared_expert") ?? true

    let hasMoELayers = numExperts > 0 && firstKDenseReplace < numHiddenLayers
    if hasMoELayers {
      guard numExpertsPerTok >= 1, numExpertsPerTok <= numExperts else {
        throw invalid("Bailing num_experts_per_tok (\(numExpertsPerTok)) must be in 1...\(numExperts).")
      }
      guard moeIntermediateSize > 0 else {
        throw invalid("Bailing moe_intermediate_size must be positive when MoE layers exist.")
      }
      guard nGroup >= 1, numExperts % nGroup == 0 else {
        throw invalid("Bailing n_group (\(nGroup)) must divide num_experts (\(numExperts)).")
      }
      guard topkGroup >= 1, topkGroup <= nGroup else {
        throw invalid("Bailing topk_group (\(topkGroup)) must lie in 1...\(nGroup).")
      }
    }

    let rmsNormEps = floatVal("rms_norm_eps") ?? 1e-6
    guard rmsNormEps > 0, rmsNormEps.isFinite else {
      throw invalid("Bailing rms_norm_eps must be finite and positive.")
    }
    let ropeTheta = floatVal("rope_theta") ?? 6_000_000.0
    guard ropeTheta > 0, ropeTheta.isFinite else {
      throw invalid("Bailing rope_theta must be finite and positive.")
    }
    let maxPositionEmbeddings = try positive("max_position_embeddings", fallback: 131_072, max: 16_777_216)

    var ropeScaling: [String: StringOrNumber]? = nil
    if let scalingObj = root["rope_scaling"] as? [String: Any], !scalingObj.isEmpty {
      let scalingData = try JSONSerialization.data(withJSONObject: scalingObj)
      ropeScaling = try JSONDecoder().decode([String: StringOrNumber].self, from: scalingData)
    }

    let ropeInterleave = boolVal("rope_interleave") ?? true
    let ropeTraditional = boolVal("rope_traditional") ?? false
    let partialRotaryFactor = floatVal("partial_rotary_factor")
      ?? (variant == .bailingHybridGLA ? 0.5 : 1.0)
    let useQkvBias = boolVal("use_qkv_bias") ?? false
    let useBias = boolVal("use_bias") ?? false
    let useQkNorm = boolVal("use_qk_norm") ?? (variant == .bailingHybridGLA)
    let normHead = boolVal("norm_head") ?? false
    let tieWordEmbeddings = boolVal("tie_word_embeddings") ?? false
    let groupNormSize = intVal("group_norm_size") ?? 1

    let qLoraRank = intVal("q_lora_rank").flatMap { $0 > 0 ? $0 : nil }
    let kvLoraRank = intVal("kv_lora_rank")
    let qkNopeHeadDim = intVal("qk_nope_head_dim")
    let qkRopeHeadDim = intVal("qk_rope_head_dim")
    let vHeadDim = intVal("v_head_dim")

    let shortConvKernelSize = intVal("short_conv_kernel_size") ?? 4
    let kdaLowerBound = floatVal("kda_lower_bound") ?? -5.0
    let kdaSafeGate = boolVal("kda_safe_gate") ?? true
    let noKdaLora = boolVal("no_kda_lora") ?? true

    let gatedAttentionGranularity: NativeBailingAttentionGateGranularity?
    if let rawGranularity = root["gated_attention_proj_granularity_type"] as? String, !rawGranularity.isEmpty {
      guard let parsed = NativeBailingAttentionGateGranularity(rawValue: rawGranularity) else {
        throw invalid("Unsupported Bailing gated_attention_proj_granularity_type '\(rawGranularity)'.")
      }
      gatedAttentionGranularity = parsed
    } else if variant == .bailingMoeV3 {
      // `mlx_lm/models/bailing_moe_v3.py` always builds head-wise `g_proj` on MLA layers.
      gatedAttentionGranularity = .headWise
    } else {
      gatedAttentionGranularity = nil
    }

    func decodeLimitList(_ key: String) -> [Float?]? {
      guard let raw = root[key] as? [Any], !raw.isEmpty else { return nil }
      return raw.map { elem in
        if elem is NSNull { return nil }
        if let n = elem as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() {
          let f = n.floatValue
          return f.isFinite && f > 0 ? f : nil
        }
        return nil
      }
    }
    let expertSwigluLimits = decodeLimitList("expert_swiglu_limit_list")
    let sharedExpertSwigluLimits = decodeLimitList("share_expert_swiglu_limit_list")

    // Variant-specific geometry checks.
    switch variant {
    case .bailingMoeV3:
      guard (2...64).contains(shortConvKernelSize) else {
        throw invalid("Bailing V3 short_conv_kernel_size (\(shortConvKernelSize)) must lie in 2...64.")
      }
      guard kdaSafeGate else {
        throw invalid("Bailing V3 KDA requires kda_safe_gate == true.")
      }
      guard kdaLowerBound.isFinite, kdaLowerBound < 0 else {
        throw invalid("Bailing V3 KDA requires a finite negative kda_lower_bound.")
      }
      guard ropeInterleave else {
        throw invalid("Bailing V3 MLA requires rope_interleave == true.")
      }
      guard let kvRank = kvLoraRank, kvRank > 0,
        let nope = qkNopeHeadDim, nope > 0,
        let rope = qkRopeHeadDim, rope > 0, rope % 2 == 0,
        let vDim = vHeadDim, vDim > 0
      else {
        throw invalid("Bailing V3 MLA requires positive kv_lora_rank, qk_nope_head_dim, even qk_rope_head_dim, and v_head_dim.")
      }
    case .bailingHybridGLA:
      guard groupNormSize >= 1, (numAttentionHeads * headDim) % groupNormSize == 0 else {
        throw invalid("Bailing hybrid GLA group_norm_size (\(groupNormSize)) must divide num_attention_heads * head_dim.")
      }
      let rotDims = Int(Float(headDim) * partialRotaryFactor)
      guard rotDims > 0, rotDims <= headDim, rotDims % 2 == 0 else {
        throw invalid("Bailing hybrid GLA invalid rotary dimension \(rotDims) for head_dim \(headDim).")
      }
      guard let kvRank = kvLoraRank, kvRank > 0,
        let nope = qkNopeHeadDim, nope > 0,
        let rope = qkRopeHeadDim, rope > 0, rope % 2 == 0,
        let vDim = vHeadDim, vDim > 0
      else {
        throw invalid("Bailing hybrid MLA requires positive kv_lora_rank, qk_nope_head_dim, even qk_rope_head_dim, and v_head_dim.")
      }
    case .bailingMoeLinear:
      guard numAttentionHeads % numKeyValueHeads == 0 else {
        throw invalid("Bailing MoE linear num_key_value_heads (\(numKeyValueHeads)) must divide num_attention_heads (\(numAttentionHeads)).")
      }
      guard hiddenSize % numAttentionHeads == 0 else {
        throw invalid("Bailing MoE linear hidden_size (\(hiddenSize)) must be divisible by num_attention_heads (\(numAttentionHeads)).")
      }
      guard groupNormSize >= 1, hiddenSize % groupNormSize == 0 else {
        throw invalid("Bailing MoE linear group_norm_size (\(groupNormSize)) must divide hidden_size (\(hiddenSize)).")
      }
      let linearHeadDim = hiddenSize / numAttentionHeads
      let linearRotDims = Int(Float(linearHeadDim) * partialRotaryFactor)
      let globalRotDims = Int(Float(headDim) * partialRotaryFactor)
      guard linearRotDims > 0, linearRotDims <= linearHeadDim, linearRotDims % 2 == 0,
        globalRotDims > 0, globalRotDims <= headDim, globalRotDims % 2 == 0
      else {
        throw invalid("Bailing MoE linear requires positive, even partial rotary dimensions.")
      }
    }

    return NativeBailingConfiguration(
      modelType: modelType,
      variant: variant,
      architectures: architectures,
      vocabSize: vocabSize,
      hiddenSize: hiddenSize,
      intermediateSize: intermediateSize,
      moeIntermediateSize: moeIntermediateSize,
      moeSharedExpertIntermediateSize: moeSharedExpertIntermediateSize,
      numHiddenLayers: numHiddenLayers,
      numAttentionHeads: numAttentionHeads,
      numKeyValueHeads: numKeyValueHeads,
      headDim: headDim,
      numExperts: numExperts,
      numExpertsPerTok: numExpertsPerTok,
      numSharedExperts: numSharedExperts,
      firstKDenseReplace: firstKDenseReplace,
      nGroup: nGroup,
      topkGroup: topkGroup,
      routedScalingFactor: routedScalingFactor,
      scoreFunction: scoreFunction,
      normTopkProb: normTopkProb,
      moeRouterEnableExpertBias: moeRouterEnableExpertBias,
      moeRouterEnableSharedExpert: moeRouterEnableSharedExpert,
      layerGroupSize: layerGroupSize,
      groupNormSize: groupNormSize,
      qLoraRank: qLoraRank,
      kvLoraRank: kvLoraRank,
      qkNopeHeadDim: qkNopeHeadDim,
      qkRopeHeadDim: qkRopeHeadDim,
      vHeadDim: vHeadDim,
      shortConvKernelSize: shortConvKernelSize,
      kdaLowerBound: kdaLowerBound,
      kdaSafeGate: kdaSafeGate,
      noKdaLora: noKdaLora,
      gatedAttentionGranularity: gatedAttentionGranularity,
      rmsNormEps: rmsNormEps,
      ropeTheta: ropeTheta,
      ropeScaling: ropeScaling,
      maxPositionEmbeddings: maxPositionEmbeddings,
      ropeInterleave: ropeInterleave,
      ropeTraditional: ropeTraditional,
      partialRotaryFactor: partialRotaryFactor,
      useQkvBias: useQkvBias,
      useBias: useBias,
      useQkNorm: useQkNorm,
      normHead: normHead,
      tieWordEmbeddings: tieWordEmbeddings,
      expertSwigluLimits: expertSwigluLimits,
      sharedExpertSwigluLimits: sharedExpertSwigluLimits)
  }

  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: message)
  }
}

// MARK: - Task-Local Speculative Verification Context

/// Controls per-prefix recurrent checkpoint capture during a Bailing speculative verify forward.
/// When `checkpointCount` is set to `K > 0` (e.g. via `NativeBailingRollbackSession.beginVerify`),
/// every KDA or Lightning GLA linear layer executes step-by-step and records exact checkpoints for
/// prefixes `1...min(seqLen, K)` into `MambaCache.orvletSaveSpeculativeCheckpoints`, enabling
/// exact rollback via either `NativeBailingRollbackSession` or `rewindSpeculativePromptCache`.
enum NativeBailingSpeculativeVerifyContext {
  @TaskLocal static var checkpointCount: Int? = nil
}

// MARK: - Helpers (YaRN Scale, Min Finite Value, Clamped SwiGLU)

private func bailingApplyYarnMscale(_ scale: Float, ropeScaling: [String: StringOrNumber]?) -> Float {
  guard let ropeScaling else { return scale }
  let factor = ropeScaling["factor"]?.asFloat() ?? 1.0
  let mscaleAllDim = ropeScaling["mscale_all_dim"]?.asFloat() ?? 0.0
  guard factor > 1.0, mscaleAllDim != 0.0 else { return scale }
  let m = 0.1 * mscaleAllDim * log(factor) + 1.0
  return scale * m * m
}

private func bailingMinFiniteScalar(dtype: DType) -> MLXArray {
  switch dtype {
  case .float16:
    return MLXArray(Float(-65_504.0)).asType(.float16)
  case .bfloat16:
    return MLXArray(Float(-3.38953139e38)).asType(.bfloat16)
  default:
    return MLXArray(-Float.greatestFiniteMagnitude).asType(dtype)
  }
}

private func bailingSwiGLU(gate: MLXArray, up: MLXArray, limit: Float?) -> MLXArray {
  guard let limit else { return silu(gate) * up }
  let bound = MLXArray(limit).asType(up.dtype)
  return silu(minimum(gate, MLXArray(limit).asType(gate.dtype))) * clip(up, min: -bound, max: bound)
}

// MARK: - MultiLinear (Absorbed MLA Projections)

private protocol BailingMultiLinearLayer: Module {
  func callAsFunction(_ x: MLXArray, transpose: Bool) -> MLXArray
}

/// Per-head linear projection `[numHeads, outputDims, inputDims]` supporting both `transpose = true`
/// (`x @ W^T`, absorbed decode and value unembed) and `transpose = false` (`x @ W`, prefill key
/// expansion), matching `mlx_lm/models/mla.py:MultiLinear`.
final class BailingMultiLinear: Module, Quantizable, BailingMultiLinearLayer {
  let inputDims: Int
  let outputDims: Int
  let numHeads: Int

  @ParameterInfo(key: "weight") var weight: MLXArray

  init(inputDims: Int, outputDims: Int, numHeads: Int) {
    self.inputDims = inputDims
    self.outputDims = outputDims
    self.numHeads = numHeads
    let scale = sqrt(1.0 / Float(inputDims))
    _weight.wrappedValue = MLXRandom.uniform(
      low: -scale, high: scale, [numHeads, outputDims, inputDims])
    super.init()
  }

  func callAsFunction(_ x: MLXArray, transpose: Bool = true) -> MLXArray {
    if transpose {
      return matmul(x, weight.swappedAxes(-1, -2))
    } else {
      return matmul(x, weight)
    }
  }

  func toQuantized(groupSize: Int, bits: Int, mode: QuantizationMode) -> Module {
    BailingQuantizedMultiLinear(weight: weight, groupSize: groupSize, bits: bits, mode: mode)
  }
}

final class BailingQuantizedMultiLinear: Module, Quantized, BailingMultiLinearLayer {
  let groupSize: Int
  let bits: Int
  let mode: QuantizationMode

  @ParameterInfo(key: "weight") var weight: MLXArray
  @ParameterInfo(key: "scales") var scales: MLXArray
  @ParameterInfo(key: "biases") var biases: MLXArray?

  init(weight: MLXArray, groupSize: Int, bits: Int, mode: QuantizationMode = .affine) {
    self.groupSize = groupSize
    self.bits = bits
    self.mode = mode
    let (qw, s, b) = MLX.quantized(weight, groupSize: groupSize, bits: bits, mode: mode)
    _weight.wrappedValue = qw
    _scales.wrappedValue = s
    _biases.wrappedValue = b
    super.init()
    self.freeze()
  }

  func callAsFunction(_ x: MLXArray, transpose: Bool = true) -> MLXArray {
    quantizedMM(
      x, weight, scales: scales, biases: biases,
      transpose: transpose, groupSize: groupSize, bits: bits, mode: mode)
  }
}

// MARK: - GroupRMSNorm

/// Grouped RMSNorm (`mlx_lm/models/bailing_hybrid.py:GroupRMSNorm`): normalizes across `groups`
/// independent channel chunks with unweighted `rmsNorm` and rescales by a learned `[dims]` weight.
final class BailingGroupRMSNorm: Module {
  @ParameterInfo(key: "weight") var weight: MLXArray
  let groups: Int
  let eps: Float

  init(dims: Int, eps: Float = 1e-5, groups: Int = 1) {
    self.groups = groups
    self.eps = eps
    _weight.wrappedValue = MLXArray.ones([dims])
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let originalShape = x.shape
    var groupedShape = originalShape
    let last = groupedShape.removeLast()
    groupedShape.append(groups)
    groupedShape.append(last / groups)
    let grouped = x.reshaped(groupedShape)
    let normed = MLXFast.rmsNorm(grouped, weight: .mlxNone, eps: eps)
    return weight.asType(x.dtype) * normed.reshaped(originalShape)
  }
}

// MARK: - Feed-Forward (Dense MLP & Group-Limited Sparse MoE)

final class BailingDenseMLP: Module, UnaryLayer {
  let limit: Float?
  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "up_proj") var upProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear

  init(hiddenSize: Int, intermediateSize: Int, bias: Bool = false, limit: Float? = nil) {
    self.limit = limit
    _gateProj.wrappedValue = Linear(hiddenSize, intermediateSize, bias: bias)
    _upProj.wrappedValue = Linear(hiddenSize, intermediateSize, bias: bias)
    _downProj.wrappedValue = Linear(intermediateSize, hiddenSize, bias: bias)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    downProj(bailingSwiGLU(gate: gateProj(x), up: upProj(x), limit: limit))
  }
}

final class BailingRouterGate: Module {
  let variant: NativeBailingVariant
  let topK: Int
  let nGroup: Int
  let topkGroup: Int
  let normTopkProb: Bool
  let routedScalingFactor: Float
  let scoreFunction: String

  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ParameterInfo(key: "expert_bias") var expertBias: MLXArray?

  init(_ config: NativeBailingConfiguration) {
    self.variant = config.variant
    self.topK = config.numExpertsPerTok
    self.nGroup = config.nGroup
    self.topkGroup = config.topkGroup
    self.normTopkProb = config.normTopkProb
    self.routedScalingFactor = config.routedScalingFactor
    self.scoreFunction = config.scoreFunction
    _gateProj.wrappedValue = Linear(config.hiddenSize, config.numExperts, bias: false)
    _expertBias.wrappedValue = config.moeRouterEnableExpertBias
      ? MLXArray.zeros([config.numExperts], dtype: .float32)
      : nil
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> (MLXArray, MLXArray) {
    let inType = x.dtype
    let logits: MLXArray
    if variant == .bailingMoeV3, !(gateProj is QuantizedLinear) {
      // Exact FP32 router projection matching `bailing_moe_v3.py:127`.
      logits = matmul(x.asType(.float32), gateProj.weight.asType(.float32).transposed())
    } else {
      logits = gateProj(x).asType(.float32)
    }

    let origScores: MLXArray = scoreFunction == "sigmoid"
      ? sigmoid(logits)
      : softmax(logits, axis: -1)
    var routingScores = origScores
    if let expertBias {
      routingScores = routingScores + expertBias.asType(.float32)
    }

    let groupsToDrop = nGroup - topkGroup
    if nGroup > 1, groupsToDrop > 0 {
      let groupWidth = routingScores.dim(-1) / nGroup
      var grouped = unflatten(routingScores, axis: -1, shape: [nGroup, groupWidth])
      let topPerGroup = min(2, groupWidth)
      let groupScores = top(grouped, k: topPerGroup, axis: -1).sum(axis: -1, keepDims: true)
      let dropIdx = argPartition(groupScores, kth: groupsToDrop - 1, axis: -2)[
        .ellipsis, ..<groupsToDrop, 0...]
      // `bailing_moe_v3` & `bailing_hybrid` fill dropped groups with `-inf` so negative expert_bias
      // in kept groups never loses to a dropped group; `bailing_moe_linear` fills with `0.0`.
      let fillValue: MLXArray = variant == .bailingMoeLinear
        ? MLXArray(Float(0.0))
        : MLXArray(-Float.infinity)
      grouped = putAlong(grouped, stopGradient(dropIdx), values: fillValue, axis: -2)
      routingScores = flattened(grouped, start: -2, end: -1)
    }

    let indices = stopGradient(
      argPartition(-routingScores, kth: topK - 1, axis: -1)[.ellipsis, ..<topK])
    var selected = takeAlong(origScores, indices, axis: -1)
    if variant == .bailingMoeV3 {
      selected = selected / (selected.sum(axis: -1, keepDims: true) + MLXArray(Float(1e-20)))
      selected = selected * MLXArray(routedScalingFactor)
      return (indices, selected)
    }
    if topK > 1, normTopkProb {
      let eps: Float = variant == .bailingHybridGLA ? 1e-20 : 0.0
      let denom = selected.sum(axis: -1, keepDims: true)
      selected = selected / (eps > 0 ? (denom + MLXArray(eps)) : denom)
    }
    selected = selected * MLXArray(routedScalingFactor)
    return (indices, selected.asType(inType))
  }
}

final class BailingSparseMoEBlock: Module, UnaryLayer {
  let variant: NativeBailingVariant
  @ModuleInfo(key: "gate") var gate: BailingRouterGate
  @ModuleInfo(key: "switch_mlp") var switchMLP: SwitchGLU
  @ModuleInfo(key: "shared_experts") var sharedExperts: BailingDenseMLP?

  init(_ config: NativeBailingConfiguration, layerIdx: Int) {
    self.variant = config.variant
    _gate.wrappedValue = BailingRouterGate(config)
    let expertLimit: Float? = {
      guard let list = config.expertSwigluLimits, layerIdx < list.count else { return nil }
      return list[layerIdx]
    }()
    let sharedLimit: Float? = {
      guard let list = config.sharedExpertSwigluLimits, layerIdx < list.count else { return nil }
      return list[layerIdx]
    }()
    if let expertLimit {
      _switchMLP.wrappedValue = SwitchGLU(
        inputDims: config.hiddenSize,
        hiddenDims: config.moeIntermediateSize,
        numExperts: config.numExperts,
        activation: { MLXNN.silu($0) },
        activationProduct: { gateVal, upVal in
          bailingSwiGLU(gate: gateVal, up: upVal, limit: expertLimit)
        },
        bias: config.useBias)
    } else {
      _switchMLP.wrappedValue = SwitchGLU(
        inputDims: config.hiddenSize,
        hiddenDims: config.moeIntermediateSize,
        numExperts: config.numExperts,
        bias: config.useBias)
    }
    if config.numSharedExperts > 0 && config.moeRouterEnableSharedExpert {
      let sharedWidth: Int
      switch config.variant {
      case .bailingHybridGLA:
        // `bailing_hybrid.py:478`: uses `moe_shared_expert_intermediate_size` directly if set.
        sharedWidth = config.moeSharedExpertIntermediateSize
          ?? (config.moeIntermediateSize * config.numSharedExperts)
      case .bailingMoeV3, .bailingMoeLinear:
        let perShared = config.moeSharedExpertIntermediateSize ?? config.moeIntermediateSize
        sharedWidth = perShared * config.numSharedExperts
      }
      _sharedExperts.wrappedValue = BailingDenseMLP(
        hiddenSize: config.hiddenSize,
        intermediateSize: sharedWidth,
        bias: config.useBias,
        limit: sharedLimit)
    } else {
      _sharedExperts.wrappedValue = nil
    }
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let (indices, scores) = gate(x)
    var routed = switchMLP(x, indices)
    routed = (routed * scores[.ellipsis, .newAxis]).sum(axis: -2)
    if variant == .bailingMoeV3 {
      routed = routed.asType(x.dtype)
    }
    if let sharedExperts {
      return routed + sharedExperts(x)
    }
    return routed
  }
}

// MARK: - Absorbed Multi-Head Latent Attention (bailing_moe_v3 & bailing_hybrid)

final class BailingMLA: Module {
  let numHeads: Int
  let qLoraRank: Int?
  let kvLoraRank: Int
  let qkNopeHeadDim: Int
  let qkRopeHeadDim: Int
  let qkHeadDim: Int
  let vHeadDim: Int
  let scale: Float
  let gateGranularity: NativeBailingAttentionGateGranularity?
  let rope: RoPELayer

  @ModuleInfo(key: "q_proj") var qProj: Linear?
  @ModuleInfo(key: "q_a_proj") var qAProj: Linear?
  @ModuleInfo(key: "q_a_layernorm") var qALayerNorm: RMSNorm?
  @ModuleInfo(key: "q_b_proj") var qBProj: Linear?
  @ModuleInfo(key: "kv_a_proj_with_mqa") var kvAProjWithMqa: Linear
  @ModuleInfo(key: "kv_a_layernorm") var kvALayerNorm: RMSNorm
  @ModuleInfo(key: "embed_q") var embedQ: Module
  @ModuleInfo(key: "unembed_out") var unembedOut: Module
  @ModuleInfo(key: "g_proj") var gProj: Linear?
  @ModuleInfo(key: "dense") var dense: Linear

  init(_ config: NativeBailingConfiguration) {
    self.numHeads = config.numAttentionHeads
    self.qLoraRank = config.qLoraRank
    self.kvLoraRank = config.kvLoraRank!
    self.qkNopeHeadDim = config.qkNopeHeadDim!
    self.qkRopeHeadDim = config.qkRopeHeadDim!
    self.qkHeadDim = self.qkNopeHeadDim + self.qkRopeHeadDim
    self.vHeadDim = config.vHeadDim!
    self.scale = bailingApplyYarnMscale(
      pow(Float(self.qkHeadDim), -0.5), ropeScaling: config.ropeScaling)
    self.gateGranularity = config.gatedAttentionGranularity

    let qkvBias = config.variant == .bailingHybridGLA ? config.useQkvBias : false
    if let rank = self.qLoraRank {
      _qProj.wrappedValue = nil
      _qAProj.wrappedValue = Linear(config.hiddenSize, rank, bias: qkvBias)
      _qALayerNorm.wrappedValue = RMSNorm(dimensions: rank, eps: config.rmsNormEps)
      _qBProj.wrappedValue = Linear(rank, self.numHeads * self.qkHeadDim, bias: false)
    } else {
      _qProj.wrappedValue = Linear(config.hiddenSize, self.numHeads * self.qkHeadDim, bias: false)
      _qAProj.wrappedValue = nil
      _qALayerNorm.wrappedValue = nil
      _qBProj.wrappedValue = nil
    }

    _kvAProjWithMqa.wrappedValue = Linear(
      config.hiddenSize, self.kvLoraRank + self.qkRopeHeadDim, bias: qkvBias)
    _kvALayerNorm.wrappedValue = RMSNorm(dimensions: self.kvLoraRank, eps: config.rmsNormEps)
    _embedQ.wrappedValue = BailingMultiLinear(
      inputDims: self.qkNopeHeadDim, outputDims: self.kvLoraRank, numHeads: self.numHeads)
    _unembedOut.wrappedValue = BailingMultiLinear(
      inputDims: self.kvLoraRank, outputDims: self.vHeadDim, numHeads: self.numHeads)

    if let gran = self.gateGranularity {
      let gateDim = gran == .elementWise ? (self.numHeads * self.vHeadDim) : self.numHeads
      _gProj.wrappedValue = Linear(config.hiddenSize, gateDim, bias: false)
    } else {
      _gProj.wrappedValue = nil
    }
    _dense.wrappedValue = Linear(
      self.numHeads * self.vHeadDim, config.hiddenSize, bias: qkvBias)

    self.rope = initializeRope(
      dims: self.qkRopeHeadDim,
      base: config.ropeTheta,
      traditional: config.variant == .bailingMoeV3 ? true : config.ropeInterleave,
      scalingConfig: config.ropeScaling,
      maxPositionEmbeddings: config.maxPositionEmbeddings)
    super.init()
  }

  private func callMultiLinear(_ module: Module, _ x: MLXArray, transpose: Bool) -> MLXArray {
    if let layer = module as? BailingMultiLinearLayer {
      return layer(x, transpose: transpose)
    }
    preconditionFailure("Unexpected Bailing MLA projection module type \(type(of: module))")
  }

  func callAsFunction(_ x: MLXArray, mask: MLXArray?, cache: KVCache?) -> MLXArray {
    let b = x.dim(0), l = x.dim(1)
    var q: MLXArray
    if qLoraRank == nil {
      q = qProj!(x)
    } else {
      q = qBProj!(qALayerNorm!(qAProj!(x)))
    }
    q = q.reshaped(b, l, numHeads, qkHeadDim).transposed(0, 2, 1, 3)
    var qNope = q[.ellipsis, ..<qkNopeHeadDim]
    var qRope = q[.ellipsis, qkNopeHeadDim...]

    let compressedAll = kvAProjWithMqa(x)
    let compressed = compressedAll[.ellipsis, ..<kvLoraRank]
    var kRope = compressedAll[.ellipsis, kvLoraRank...]
      .reshaped(b, l, 1, qkRopeHeadDim).transposed(0, 2, 1, 3)
    var kvLatent = kvALayerNorm(compressed).expandedDimensions(axis: 1)

    let offset = cache?.offset ?? 0
    qRope = rope(qRope, offset: offset)
    kRope = rope(kRope, offset: offset)

    if let cache {
      (kvLatent, kRope) = cache.update(keys: kvLatent, values: kRope)
    }

    var peScores = matmul(qRope * MLXArray(scale).asType(qRope.dtype), kRope.swappedAxes(-1, -2))
    if let mask {
      peScores = MLX.where(mask, peScores, bailingMinFiniteScalar(dtype: peScores.dtype))
    }

    let keys: MLXArray
    let values: MLXArray
    if l == 1 {
      qNope = callMultiLinear(embedQ, qNope, transpose: true)
      keys = kvLatent
      values = kvLatent
    } else {
      keys = callMultiLinear(embedQ, kvLatent, transpose: false)
      values = callMultiLinear(unembedOut, kvLatent, transpose: true)
    }

    var output = MLXFast.scaledDotProductAttention(
      queries: qNope,
      keys: keys,
      values: values,
      scale: scale,
      mask: .array(peScores))
    if l == 1 {
      output = callMultiLinear(unembedOut, output, transpose: true)
    }

    output = output.transposed(0, 2, 1, 3)
    if let gProj, let gran = gateGranularity {
      let gate = sigmoid(gProj(x).asType(.float32)).asType(output.dtype)
      switch gran {
      case .headWise:
        output = output * gate[.ellipsis, .newAxis]
      case .elementWise:
        output = output * gate.reshaped(b, l, numHeads, vHeadDim)
      }
    }
    return dense(output.reshaped(b, l, -1))
  }
}

// MARK: - Kimi Delta Attention (KDA, bailing_moe_v3)

final class BailingKDA: Module {
  let numHeads: Int
  let headDim: Int
  let projectionSize: Int
  let convKernelSize: Int
  let lowerBound: Float
  let noKdaLora: Bool

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "q_conv1d") var qConv: Conv1d
  @ModuleInfo(key: "k_conv1d") var kConv: Conv1d
  @ModuleInfo(key: "v_conv1d") var vConv: Conv1d
  @ParameterInfo(key: "A_log") var aLog: MLXArray
  @ParameterInfo(key: "dt_bias") var dtBias: MLXArray
  @ModuleInfo(key: "f_proj") var fProj: Linear?
  @ModuleInfo(key: "f_a_proj") var fAProj: Linear?
  @ModuleInfo(key: "f_b_proj") var fBProj: Linear?
  @ModuleInfo(key: "b_proj") var bProj: Linear
  @ModuleInfo(key: "g_proj") var gProj: Linear?
  @ModuleInfo(key: "g_a_proj") var gAProj: Linear?
  @ModuleInfo(key: "g_b_proj") var gBProj: Linear?
  @ModuleInfo(key: "o_norm") var oNorm: RMSNorm
  @ModuleInfo(key: "o_proj") var oProj: Linear

  init(_ config: NativeBailingConfiguration) {
    self.numHeads = config.numAttentionHeads
    self.headDim = config.headDim
    self.projectionSize = self.numHeads * self.headDim
    self.convKernelSize = config.shortConvKernelSize
    self.lowerBound = config.kdaLowerBound
    self.noKdaLora = config.noKdaLora

    let hidden = config.hiddenSize
    let width = self.projectionSize
    let taps = self.convKernelSize
    let makeConv = {
      Conv1d(
        inputChannels: width, outputChannels: width, kernelSize: taps,
        stride: 1, padding: 0, dilation: 1, groups: width, bias: false)
    }
    _qProj.wrappedValue = Linear(hidden, width, bias: false)
    _kProj.wrappedValue = Linear(hidden, width, bias: false)
    _vProj.wrappedValue = Linear(hidden, width, bias: false)
    _qConv.wrappedValue = makeConv()
    _kConv.wrappedValue = makeConv()
    _vConv.wrappedValue = makeConv()
    _aLog.wrappedValue = MLXArray.zeros([self.numHeads], dtype: .float32)
    _dtBias.wrappedValue = MLXArray.zeros([width], dtype: .float32)
    if self.noKdaLora {
      _fProj.wrappedValue = Linear(hidden, width, bias: false)
      _fAProj.wrappedValue = nil
      _fBProj.wrappedValue = nil
      _gProj.wrappedValue = Linear(hidden, width, bias: false)
      _gAProj.wrappedValue = nil
      _gBProj.wrappedValue = nil
    } else {
      _fProj.wrappedValue = nil
      _fAProj.wrappedValue = Linear(hidden, self.headDim, bias: false)
      _fBProj.wrappedValue = Linear(self.headDim, width, bias: false)
      _gProj.wrappedValue = nil
      _gAProj.wrappedValue = Linear(hidden, self.headDim, bias: false)
      _gBProj.wrappedValue = Linear(self.headDim, width, bias: false)
    }
    _bProj.wrappedValue = Linear(hidden, self.numHeads, bias: false)
    _oNorm.wrappedValue = RMSNorm(dimensions: self.headDim, eps: config.rmsNormEps)
    _oProj.wrappedValue = Linear(width, hidden, bias: false)
    super.init()
  }

  /// Pure-MLX FP32 step recurrence (0% Metal; exact match to `mlx_lm` `gated_delta_ops` and
  /// `NativeGlm5NextKDA.reference`), optionally capturing per-prefix `(conv, recurrent)` checkpoints.
  private static func kdaRecurrenceOps(
    q: MLXArray,
    k: MLXArray,
    v: MLXArray,
    g: MLXArray,
    beta: MLXArray,
    state: MLXArray,
    mask: MLXArray?,
    convInput: MLXArray,
    history: Int,
    checkpointLimit: Int
  ) -> (output: MLXArray, state: MLXArray, checkpoints: [(prefix: Int, conv: MLXArray, recurrent: MLXArray)]) {
    let tLen = q.dim(1)
    var s = state.asType(.float32)
    var outputs: [MLXArray] = []
    outputs.reserveCapacity(tLen)
    var checkpoints: [(prefix: Int, conv: MLXArray, recurrent: MLXArray)] = []
    if checkpointLimit > 0 {
      checkpoints.reserveCapacity(min(tLen, checkpointLimit))
    }
    for t in 0..<tLen {
      let oldS = s
      let qt = q[0..., t].asType(.float32)
      let kt = k[0..., t].asType(.float32)
      let vt = v[0..., t].asType(.float32)
      let gt = g[0..., t].asType(.float32)
      let bt = beta[0..., t].asType(.float32)
      s = s * gt.expandedDimensions(axis: 2)
      let kvMem = (s * kt.expandedDimensions(axis: 2)).sum(axis: -1)
      let delta = (vt - kvMem) * bt.expandedDimensions(axis: -1)
      s = s + delta.expandedDimensions(axis: -1) * kt.expandedDimensions(axis: 2)
      let yt = (s * qt.expandedDimensions(axis: 2)).sum(axis: -1)
      if let mask {
        let mt = mask[0..., t].expandedDimensions(axes: [1, 2, 3])
        s = MLX.where(mt, s, oldS)
      }
      outputs.append(yt)
      let prefix = t + 1
      if prefix <= checkpointLimit {
        let convSnap = convInput[0..., prefix..<(prefix + history), 0...]
        checkpoints.append((prefix: prefix, conv: convSnap, recurrent: s))
      }
    }
    return (stacked(outputs, axis: 1).asType(q.dtype), s, checkpoints)
  }

  func callAsFunction(_ x: MLXArray, mask: MLXArray?, cache: MambaCache?) -> MLXArray {
    let b = x.dim(0), t = x.dim(1), width = projectionSize
    var qIn = qProj(x)
    var kIn = kProj(x)
    var vIn = vProj(x)
    if let mask {
      let m = mask[.ellipsis, .newAxis]
      let zero = MLXArray(Float(0)).asType(qIn.dtype)
      qIn = MLX.where(m, qIn, zero)
      kIn = MLX.where(m, kIn, zero)
      vIn = MLX.where(m, vIn, zero)
    }
    let mixed = concatenated([qIn, kIn, vIn], axis: -1)
    let history = convKernelSize - 1
    let prevConv: MLXArray = cache?[0]
      ?? MLXArray.zeros([b, history, 3 * width], dtype: mixed.dtype)
    let convInput = concatenated([prevConv.asType(mixed.dtype), mixed], axis: 1)

    var q = silu(qConv(convInput[0..., 0..., ..<width])).reshaped(b, t, numHeads, headDim)
    var k = silu(kConv(convInput[0..., 0..., width..<(2 * width)])).reshaped(b, t, numHeads, headDim)
    let v = silu(vConv(convInput[0..., 0..., (2 * width)...])).reshaped(b, t, numHeads, headDim)

    // L2 normalize Q and K with eps=1e-6 on sum(x^2), folding head_dim^-0.5 readout scale into Q.
    let invScale = pow(Float(headDim), -0.5)
    let rmsEps = Float(1e-6) * invScale * invScale
    q = MLXArray(invScale * invScale).asType(q.dtype) * MLXFast.rmsNorm(q, weight: .mlxNone, eps: rmsEps)
    k = MLXArray(invScale).asType(k.dtype) * MLXFast.rmsNorm(k, weight: .mlxNone, eps: rmsEps)

    let rawGate = (noKdaLora ? fProj!(x) : fBProj!(fAProj!(x))).reshaped(b, t, numHeads, headDim)
    let g = NativeGlm5NextKDA.decay(
      fRaw: rawGate, aLog: aLog, dtBias: dtBias, lowerBound: lowerBound)
    let beta = sigmoid(bProj(x).asType(.float32))
    let state = cache?[1] ?? MLXArray.zeros([b, numHeads, headDim, headDim], dtype: .float32)

    let requestedCheckpoints = NativeBailingSpeculativeVerifyContext.checkpointCount ?? 0
    let y: MLXArray
    let nextState: MLXArray
    let checkpoints: [(prefix: Int, conv: MLXArray, recurrent: MLXArray)]

    let canUseGPUKernel = requestedCheckpoints == 0
      && mask == nil
      && Device.defaultDevice().deviceType == .gpu
      && headDim.isMultiple(of: 32)
    if canUseGPUKernel {
      let (out, next) = NativeGlm5NextKDA.update(
        q: q, k: k, v: v, g: g, beta: beta, state: state)
      y = out
      nextState = next
      checkpoints = []
    } else {
      let res = Self.kdaRecurrenceOps(
        q: q, k: k, v: v, g: g, beta: beta, state: state, mask: mask,
        convInput: convInput, history: history, checkpointLimit: requestedCheckpoints)
      y = res.output
      nextState = res.state
      checkpoints = res.checkpoints
    }

    if let cache {
      let newConv: MLXArray
      if let lengths = cache.currentLengths {
        let ends = clip(lengths, min: MLXArray(Int32(0)), max: MLXArray(Int32(t)))
        let positions = (ends[0..., .newAxis] + arange(history, dtype: ends.dtype))[.ellipsis, .newAxis]
        newConv = takeAlong(convInput, positions, axis: 1)
      } else {
        newConv = convInput[0..., (convInput.dim(1) - history)..., 0...]
      }
      cache[0] = newConv
      cache[1] = nextState
      if !checkpoints.isEmpty {
        cache.orvletSaveSpeculativeCheckpoints(checkpoints, advancedBy: t)
      } else {
        cache.orvletSaveSpeculativeCheckpoints([], advancedBy: nil)
      }
      cache.advance(t)
      cache.offset += t
    }

    let outGate = (noKdaLora ? gProj!(x) : gBProj!(gAProj!(x))).reshaped(b, t, numHeads, headDim)
    let normed = oNorm(y) * sigmoid(outGate.asType(.float32)).asType(y.dtype)
    return oProj(normed.reshaped(b, t, -1))
  }
}

// MARK: - Lightning Attention GLA (bailing_hybrid & bailing_moe_linear)

/// Non-parameter immutable array holder so `MLXNN.Module` reflection does not expose derived
/// constants (e.g. Lightning Attention slopes) as checkpoint parameters.
private struct BailingConstantBuffer {
  let array: MLXArray
}

/// Lightning-Attention linear layer shared by non-V3 `bailing_hybrid` (`mlx_lm/models/bailing_hybrid.py`)
/// and `bailing_moe_linear` (`mlx_lm/models/bailing_moe_linear.py`).
/// Uses `MambaCache` with slot 0 = 1-element zero sentinel and slot 1 = FP32 recurrent state `[B, H, D, D]`.
final class BailingLightningAttention: Module {
  let layerIdx: Int
  let numAttentionHeads: Int
  let headDim: Int
  let scale: Float
  let useQkNorm: Bool
  let rope: RoPELayer
  private let slopeBuffer: BailingConstantBuffer

  var slope: MLXArray { slopeBuffer.array }

  @ModuleInfo(key: "query_key_value") var queryKeyValue: Linear
  @ModuleInfo(key: "dense") var dense: Linear
  @ModuleInfo(key: "g_proj") var gProj: Linear
  @ModuleInfo(key: "g_norm") var gNorm: BailingGroupRMSNorm
  @ModuleInfo(key: "query_layernorm") var queryLayerNorm: RMSNorm?
  @ModuleInfo(key: "key_layernorm") var keyLayerNorm: RMSNorm?

  init(_ config: NativeBailingConfiguration, layerIdx: Int) {
    self.layerIdx = layerIdx
    self.numAttentionHeads = config.numAttentionHeads
    self.headDim = config.variant == .bailingMoeLinear
      ? (config.hiddenSize / config.numAttentionHeads)
      : config.headDim
    self.scale = pow(Float(self.headDim), -0.5)
    self.useQkNorm = config.useQkNorm

    let width = self.numAttentionHeads * self.headDim
    _queryKeyValue.wrappedValue = Linear(config.hiddenSize, 3 * width, bias: config.useQkvBias)
    _dense.wrappedValue = Linear(width, config.hiddenSize, bias: config.useBias)
    _gProj.wrappedValue = Linear(config.hiddenSize, width, bias: false)
    _gNorm.wrappedValue = BailingGroupRMSNorm(
      dims: width, eps: config.rmsNormEps, groups: config.groupNormSize)

    if config.useQkNorm {
      _queryLayerNorm.wrappedValue = RMSNorm(dimensions: self.headDim, eps: config.rmsNormEps)
      _keyLayerNorm.wrappedValue = RMSNorm(dimensions: self.headDim, eps: config.rmsNormEps)
    } else {
      _queryLayerNorm.wrappedValue = nil
      _keyLayerNorm.wrappedValue = nil
    }

    let rotDims = Int(Float(self.headDim) * config.partialRotaryFactor)
    self.rope = initializeRope(
      dims: rotDims,
      base: config.ropeTheta,
      traditional: config.variant == .bailingMoeLinear ? config.ropeTraditional : false,
      scalingConfig: config.ropeScaling,
      maxPositionEmbeddings: config.maxPositionEmbeddings)

    let layerPos = config.variant == .bailingMoeLinear ? max(0, layerIdx - 1) : layerIdx
    self.slopeBuffer = BailingConstantBuffer(
      array: Self.computeSlopes(
        numHeads: self.numAttentionHeads, numLayers: config.numHiddenLayers, layerPos: layerPos))
    super.init()
  }

  static func computeSlopes(numHeads: Int, numLayers: Int, layerPos: Int) -> MLXArray {
    func powerOf2Slopes(_ m: Int) -> [Double] {
      let step = pow(2.0, -pow(2.0, -(log2(Double(m)) - 3.0)))
      return (1...m).map { pow(step, Double($0)) }
    }
    let raw: [Double]
    if (numHeads & (numHeads - 1)) == 0 {
      raw = powerOf2Slopes(numHeads)
    } else {
      let p = 1 << Int(floor(log2(Double(numHeads))))
      let next = powerOf2Slopes(2 * p)
      let odd = stride(from: 0, to: next.count, by: 2).map { next[$0] }
      raw = powerOf2Slopes(p) + Array(odd.prefix(numHeads - p))
    }
    let denom = Double(max(1, numLayers - 1))
    let factor = 1.0 - Double(layerPos) / denom + 1e-5
    return MLXArray(raw.map { Float(-$0 * factor) })
  }

  /// Centered-rank chunked GLA recurrence (`bailing_hybrid.py:recurrent_gla`) with exact single-step
  /// path and optional step-by-step speculative checkpoint capture.
  static func recurrentGLA(
    q: MLXArray,
    k: MLXArray,
    v: MLXArray,
    g: MLXArray,
    scale: Float,
    state: MLXArray?,
    mask: MLXArray?,
    checkpointLimit: Int
  ) -> (output: MLXArray, state: MLXArray, checkpoints: [(prefix: Int, conv: MLXArray, recurrent: MLXArray)]) {
    let b = q.dim(0), hCount = q.dim(1), seqLen = q.dim(2), kDim = q.dim(3)
    let vDim = v.dim(3)
    let outDType = q.dtype
    var h = state?.asType(.float32) ?? MLXArray.zeros([b, hCount, kDim, vDim], dtype: .float32)
    let sentinel = MLXArray.zeros([1], dtype: .float32)

    if seqLen == 1 || checkpointLimit > 0 {
      let expG = exp(g.asType(.float32)).reshaped(1, hCount, 1, 1)
      let qScaled = (q * MLXArray(scale).asType(q.dtype)).asType(.float32)
      let kF32 = k.asType(.float32)
      let vF32 = v.asType(.float32)
      var outputs: [MLXArray] = []
      outputs.reserveCapacity(seqLen)
      var checkpoints: [(prefix: Int, conv: MLXArray, recurrent: MLXArray)] = []
      if checkpointLimit > 0 {
        checkpoints.reserveCapacity(min(seqLen, checkpointLimit))
      }
      for t in 0..<seqLen {
        let qt = qScaled[0..., 0..., t..<(t + 1), 0...]
        let kt = kF32[0..., 0..., t..<(t + 1), 0...]
        let vt = vF32[0..., 0..., t..<(t + 1), 0...]
        let nextH = h * expG + matmul(kt.transposed(0, 1, 3, 2), vt)
        let yt = matmul(qt, nextH).asType(outDType)
        if let mask {
          let keep = mask[0..., t].expandedDimensions(axes: [1, 2, 3])
          outputs.append(MLX.where(keep, yt, MLXArray(Float(0)).asType(outDType)))
          h = MLX.where(keep, nextH, h)
        } else {
          outputs.append(yt)
          h = nextH
        }
        let prefix = t + 1
        if prefix <= checkpointLimit {
          checkpoints.append((prefix: prefix, conv: sentinel, recurrent: h))
        }
      }
      let out = outputs.count == 1 ? outputs[0] : concatenated(outputs, axis: 2)
      return (out, h, checkpoints)
    }

    // Chunked centered-rank recurrence for L > 1 (exact match to `bailing_hybrid.py:recurrent_gla`).
    let chunkSize = min(128, seqLen)
    let nChunks = (seqLen + chunkSize - 1) / chunkSize
    let pad = nChunks * chunkSize - seqLen
    let m: MLXArray
    if let mask {
      let mf = mask.asType(.float32)
      m = pad > 0 ? padded(mf, widths: [[0, 0], [0, pad]]) : mf
    } else {
      m = (arange(nChunks * chunkSize) .< MLXArray(Int32(seqLen))).asType(.float32)[.newAxis, 0...]
    }
    var qPad = q.asType(.float32)
    var kPad = k.asType(.float32)
    var vPad = v.asType(.float32)
    if pad > 0 {
      let widths: [IntOrPair] = [[0, 0], [0, 0], [0, pad], [0, 0]]
      qPad = padded(qPad, widths: widths)
      kPad = padded(kPad, widths: widths)
      vPad = padded(vPad, widths: widths)
    }
    qPad = unflatten(qPad, axis: 2, shape: [nChunks, chunkSize])
    kPad = unflatten(kPad, axis: 2, shape: [nChunks, chunkSize])
    vPad = unflatten(vPad, axis: 2, shape: [nChunks, chunkSize])

    let mChunk = unflatten(m, axis: 1, shape: [nChunks, chunkSize])[0..., .newAxis, 0..., 0...]
    let rank = cumsum(mChunk, axis: -1)
    let total = rank[.ellipsis, (-1)...]
    let gh = g.asType(.float32).reshaped(1, hCount, 1, 1)

    let centre = Float(0.5) * Float(chunkSize)
    let e = gh * (rank - MLXArray(centre))
    let eq = exp(e) * MLXArray(scale) * mChunk
    let ek = exp(-e) * mChunk
    qPad = qPad * eq[.ellipsis, .newAxis]
    kPad = kPad * ek[.ellipsis, .newAxis]

    let scores = tril(matmul(qPad, kPad.swappedAxes(-1, -2)))
    let intra = matmul(scores, vPad)
    let carry = matmul(kPad.swappedAxes(-1, -2), vPad)
    let decay = exp(gh * (total - MLXArray(centre)))[.ellipsis, .newAxis]
    let stateDecay = exp(gh * total)[.ellipsis, .newAxis]

    var crossChunks: [MLXArray] = []
    crossChunks.reserveCapacity(nChunks)
    for i in 0..<nChunks {
      crossChunks.append(matmul(qPad[0..., 0..., i], h))
      h = stateDecay[0..., 0..., i] * h + carry[0..., 0..., i] * decay[0..., 0..., i]
    }
    let cross = stacked(crossChunks, axis: 2)
    let crossScale = exp(g.asType(.float32) * MLXArray(centre)).reshaped(1, hCount, 1, 1, 1)
    let y = (intra + cross * crossScale).asType(outDType)
    return (flattened(y, start: 2, end: 3)[0..., 0..., ..<seqLen, 0...], h, [])
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXArray?, cache: MambaCache?, offset: Int
  ) -> MLXArray {
    let b = x.dim(0), l = x.dim(1)
    let qkv = queryKeyValue(x).reshaped(b, l, 3 * numAttentionHeads, headDim)
    var queries = qkv[0..., 0..., ..<numAttentionHeads, 0...].transposed(0, 2, 1, 3)
    var keys = qkv[0..., 0..., numAttentionHeads..<(2 * numAttentionHeads), 0...].transposed(0, 2, 1, 3)
    let values = qkv[0..., 0..., (2 * numAttentionHeads)..., 0...].transposed(0, 2, 1, 3)

    if useQkNorm {
      queries = queryLayerNorm!(queries)
      keys = keyLayerNorm!(keys)
    }
    queries = rope(queries, offset: offset)
    keys = rope(keys, offset: offset)

    let requestedCheckpoints = NativeBailingSpeculativeVerifyContext.checkpointCount ?? 0
    let (out, nextState, checkpoints) = Self.recurrentGLA(
      q: queries,
      k: keys,
      v: values,
      g: slope,
      scale: scale,
      state: cache?[1],
      mask: mask,
      checkpointLimit: requestedCheckpoints)

    if let cache {
      cache[0] = MLXArray.zeros([1], dtype: .float32)
      cache[1] = nextState
      if !checkpoints.isEmpty {
        cache.orvletSaveSpeculativeCheckpoints(checkpoints, advancedBy: l)
      } else {
        cache.orvletSaveSpeculativeCheckpoints([], advancedBy: nil)
      }
      cache.advance(l)
      cache.offset = offset + l
    }

    let flat = out.transposed(0, 2, 1, 3).reshaped(b, l, -1)
    let gated = gNorm(flat) * sigmoid(gProj(x))
    return dense(gated)
  }
}

// MARK: - Global GQA Attention (bailing_moe_linear)

final class BailingLinearGlobalAttention: Module {
  let numAttentionHeads: Int
  let numKeyValueHeads: Int
  let headDim: Int
  let scale: Float
  let useQkNorm: Bool
  let rope: RoPELayer

  @ModuleInfo(key: "query_key_value") var queryKeyValue: Linear
  @ModuleInfo(key: "dense") var dense: Linear
  @ModuleInfo(key: "query_layernorm") var queryLayerNorm: RMSNorm?
  @ModuleInfo(key: "key_layernorm") var keyLayerNorm: RMSNorm?

  init(_ config: NativeBailingConfiguration) {
    self.numAttentionHeads = config.numAttentionHeads
    self.numKeyValueHeads = config.numKeyValueHeads
    self.headDim = config.headDim
    self.scale = pow(Float(self.headDim), -0.5)
    self.useQkNorm = config.useQkNorm

    _queryKeyValue.wrappedValue = Linear(
      config.hiddenSize,
      (self.numAttentionHeads + 2 * self.numKeyValueHeads) * self.headDim,
      bias: config.useQkvBias)
    _dense.wrappedValue = Linear(
      self.numAttentionHeads * self.headDim, config.hiddenSize, bias: config.useBias)

    if config.useQkNorm {
      _queryLayerNorm.wrappedValue = RMSNorm(dimensions: self.headDim, eps: config.rmsNormEps)
      _keyLayerNorm.wrappedValue = RMSNorm(dimensions: self.headDim, eps: config.rmsNormEps)
    } else {
      _queryLayerNorm.wrappedValue = nil
      _keyLayerNorm.wrappedValue = nil
    }

    let rotDims = Int(Float(self.headDim) * config.partialRotaryFactor)
    self.rope = initializeRope(
      dims: rotDims,
      base: config.ropeTheta,
      traditional: config.ropeTraditional,
      scalingConfig: config.ropeScaling,
      maxPositionEmbeddings: config.maxPositionEmbeddings)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let b = x.dim(0), l = x.dim(1)
    let qkv = queryKeyValue(x)
    let qSize = numAttentionHeads * headDim
    let kvSize = numKeyValueHeads * headDim
    var queries = qkv[.ellipsis, ..<qSize]
      .reshaped(b, l, numAttentionHeads, headDim).transposed(0, 2, 1, 3)
    var keys = qkv[.ellipsis, qSize..<(qSize + kvSize)]
      .reshaped(b, l, numKeyValueHeads, headDim).transposed(0, 2, 1, 3)
    var values = qkv[.ellipsis, (qSize + kvSize)...]
      .reshaped(b, l, numKeyValueHeads, headDim).transposed(0, 2, 1, 3)

    if useQkNorm {
      queries = queryLayerNorm!(queries)
      keys = keyLayerNorm!(keys)
    }

    if let cache {
      let offset = cache.offset
      queries = rope(queries, offset: offset)
      keys = rope(keys, offset: offset)
      (keys, values) = cache.update(keys: keys, values: values)
    } else {
      queries = rope(queries, offset: 0)
      keys = rope(keys, offset: 0)
    }

    let output = MLXFast.scaledDotProductAttention(
      queries: queries, keys: keys, values: values, scale: scale, mask: mask)
    return dense(output.transposed(0, 2, 1, 3).reshaped(b, l, -1))
  }
}

// MARK: - Decoder Layer & Backbone

final class BailingDecoderLayer: Module {
  let isGlobal: Bool
  let variant: NativeBailingVariant

  @ModuleInfo(key: "attention") var attention: Module
  @ModuleInfo(key: "mlp") var mlp: UnaryLayer
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ config: NativeBailingConfiguration, layerIdx: Int) {
    self.isGlobal = config.isGlobalLayer(layerIdx)
    self.variant = config.variant

    if self.isGlobal {
      switch config.variant {
      case .bailingMoeV3, .bailingHybridGLA:
        _attention.wrappedValue = BailingMLA(config)
      case .bailingMoeLinear:
        _attention.wrappedValue = BailingLinearGlobalAttention(config)
      }
    } else {
      switch config.variant {
      case .bailingMoeV3:
        _attention.wrappedValue = BailingKDA(config)
      case .bailingHybridGLA, .bailingMoeLinear:
        _attention.wrappedValue = BailingLightningAttention(config, layerIdx: layerIdx)
      }
    }

    if config.isMoELayer(layerIdx) {
      _mlp.wrappedValue = BailingSparseMoEBlock(config, layerIdx: layerIdx)
    } else {
      _mlp.wrappedValue = BailingDenseMLP(
        hiddenSize: config.hiddenSize,
        intermediateSize: config.intermediateSize,
        bias: config.useBias)
    }
    _inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    _postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray,
    mlaMask: MLXArray?,
    gqaMask: MLXFast.ScaledDotProductAttentionMaskMode,
    linearMask: MLXArray?,
    cache: KVCache?,
    positionOffset: Int
  ) -> MLXArray {
    let normed = inputLayerNorm(x)
    let attnOut: MLXArray
    if isGlobal {
      if let mla = attention as? BailingMLA {
        attnOut = mla(normed, mask: mlaMask, cache: cache)
      } else if let gqa = attention as? BailingLinearGlobalAttention {
        attnOut = gqa(normed, mask: gqaMask, cache: cache)
      } else {
        preconditionFailure("Unexpected global attention module \(type(of: attention))")
      }
    } else {
      let mamba = cache as? MambaCache
      if let kda = attention as? BailingKDA {
        attnOut = kda(normed, mask: linearMask, cache: mamba)
      } else if let gla = attention as? BailingLightningAttention {
        attnOut = gla(normed, mask: linearMask, cache: mamba, offset: positionOffset)
      } else {
        preconditionFailure("Unexpected linear attention module \(type(of: attention))")
      }
    }
    let h = x + attnOut
    return h + mlp(postAttentionLayerNorm(h))
  }
}

final class BailingLanguageBackbone: Module {
  @ModuleInfo(key: "word_embeddings") var wordEmbeddings: Embedding
  @ModuleInfo(key: "layers") var layers: [BailingDecoderLayer]
  @ModuleInfo(key: "norm") var norm: RMSNorm

  let firstGlobalIndex: Int?
  let firstLinearIndex: Int?

  init(_ config: NativeBailingConfiguration) {
    _wordEmbeddings.wrappedValue = Embedding(
      embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    let built = (0..<config.numHiddenLayers).map { BailingDecoderLayer(config, layerIdx: $0) }
    _layers.wrappedValue = built
    _norm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self.firstGlobalIndex = built.firstIndex(where: \.isGlobal)
    self.firstLinearIndex = built.firstIndex(where: { !$0.isGlobal })
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = wordEmbeddings(inputs)
    let seqLen = h.dim(1)

    let globalCache: KVCache? = firstGlobalIndex.flatMap { idx in
      guard let cache, idx < cache.count else { return nil }
      return cache[idx]
    }
    let linearCache: MambaCache? = firstLinearIndex.flatMap { idx in
      guard let cache, idx < cache.count else { return nil }
      return cache[idx] as? MambaCache
    }

    // Authoritative RoPE position offset: read from the first global KVCacheSimple when present so
    // both `NativeBailingRollbackSession` and `rewindSpeculativePromptCache` keep GLA RoPE exact.
    let positionOffset = globalCache?.offset ?? linearCache?.offset ?? 0
    let mlaMask: MLXArray? = seqLen > 1 ? createCausalMask(n: seqLen, offset: positionOffset) : nil
    let gqaMask: MLXFast.ScaledDotProductAttentionMaskMode =
      createAttentionMask(h: h, cache: globalCache)
    let linearMask: MLXArray? = createSSMMask(h: h, cache: linearCache)

    for (idx, layer) in layers.enumerated() {
      let layerCache = (cache != nil && idx < cache!.count) ? cache![idx] : nil
      h = layer(
        h,
        mlaMask: mlaMask,
        gqaMask: gqaMask,
        linearMask: linearMask,
        cache: layerCache,
        positionOffset: positionOffset)
    }
    return norm(h)
  }
}

// MARK: - Shared Sanitization Logic

private func sanitizeBailingWeights(
  _ rawWeights: [String: MLXArray],
  config: NativeBailingConfiguration
) -> [String: MLXArray] {
  var weights = rawWeights
  if config.tieWordEmbeddings {
    weights.removeValue(forKey: "lm_head.weight")
  }

  // Drop trailing MTP layers appended past `num_hidden_layers` (e.g. `model.layers.24.*`).
  let nLayers = config.numHiddenLayers
  for key in Array(weights.keys) where key.hasPrefix("model.layers.") {
    let rest = key.dropFirst("model.layers.".count)
    if let dot = rest.firstIndex(of: "."), let idx = Int(rest[..<dot]), idx >= nLayers {
      weights.removeValue(forKey: key)
    }
  }

  // Optional `norm_head` column L2 normalization for `bailing_moe_linear`.
  if config.variant == .bailingMoeLinear, config.normHead, let lmWeight = weights["lm_head.weight"] {
    let dtype = lmWeight.dtype
    let f32 = lmWeight.asType(.float32)
    let colNorm = sqrt((f32 * f32).sum(axis: 0, keepDims: true)) + MLXArray(Float(1e-7))
    weights["lm_head.weight"] = (f32 / colNorm).asType(dtype)
  }

  for layer in 0..<nLayers {
    let prefix = "model.layers.\(layer)"
    if config.isMoELayer(layer) {
      let mlpPrefix = "\(prefix).mlp"
      for proj in ["gate_proj", "up_proj", "down_proj"] {
        for suffix in ["weight", "scales", "biases"] {
          let firstKey = "\(mlpPrefix).experts.0.\(proj).\(suffix)"
          guard weights[firstKey] != nil else { continue }
          var stackedExperts: [MLXArray] = []
          stackedExperts.reserveCapacity(config.numExperts)
          for expert in 0..<config.numExperts {
            let key = "\(mlpPrefix).experts.\(expert).\(proj).\(suffix)"
            if let tensor = weights.removeValue(forKey: key) {
              stackedExperts.append(tensor)
            }
          }
          if stackedExperts.count == config.numExperts {
            weights["\(mlpPrefix).switch_mlp.\(proj).\(suffix)"] = stacked(stackedExperts, axis: 0)
          }
        }
      }
      if weights["\(mlpPrefix).gate.gate_proj.weight"] == nil,
        let gateWeight = weights.removeValue(forKey: "\(mlpPrefix).gate.weight")
      {
        weights["\(mlpPrefix).gate.gate_proj.weight"] = gateWeight
      }
      if weights["\(mlpPrefix).gate.gate_proj.bias"] == nil,
        let gateBias = weights.removeValue(forKey: "\(mlpPrefix).gate.bias")
      {
        weights["\(mlpPrefix).gate.gate_proj.bias"] = gateBias
      }
    }

    // Split `attention.kv_b_proj.weight` into absorbed MLA `embed_q.weight` and `unembed_out.weight`.
    let attnPrefix = "\(prefix).attention"
    let kvBKey = "\(attnPrefix).kv_b_proj.weight"
    if (config.variant == .bailingMoeV3 || config.variant == .bailingHybridGLA),
      let kvB = weights.removeValue(forKey: kvBKey),
      let nope = config.qkNopeHeadDim,
      let vDim = config.vHeadDim
    {
      let headDim = nope + vDim
      let reshaped = kvB.reshaped(config.numAttentionHeads, headDim, -1)
      let wk = reshaped[0..., ..<nope, 0...].swappedAxes(-1, -2)
      let wv = reshaped[0..., nope..., 0...]
      weights["\(attnPrefix).embed_q.weight"] = wk
      weights["\(attnPrefix).unembed_out.weight"] = wv
    }
  }

  // Transpose PyTorch `[C, 1, K]` depthwise Conv1d weights to MLX `[C, K, 1]`.
  for (key, value) in Array(weights) where key.contains("_conv1d.weight") && value.ndim == 3 && value.dim(-1) != 1 {
    weights[key] = value.movedAxis(source: 2, destination: 1)
  }

  return weights
}

// MARK: - Top-Level Native Decoder Models

/// Shared base implementation for the three Bailing 3.x / Ring hybrid decoders.
class NativeBailingBaseModel: Module, LLMModel, KVCacheDimensionProvider, LoRAModel,
  SpeculativeCacheRewindModel
{
  let configuration: NativeBailingConfiguration
  let vocabularySize: Int
  let kvHeads: [Int]

  @ModuleInfo(key: "model") var model: BailingLanguageBackbone
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  var loraLayers: [Module] { model.layers }
  var toolCallFormat: ToolCallFormat? { .glm4 }
  var reasoningConfig: ReasoningConfig? { .thinkTagsWithEnableThinking }
  var maximumNativeTargetCacheRewind: Int { 8 }

  init(_ config: NativeBailingConfiguration) {
    self.configuration = config
    self.vocabularySize = config.vocabSize
    self.kvHeads = (0..<config.numHiddenLayers).map { idx in
      config.isGlobalLayer(idx)
        ? (config.variant == .bailingMoeLinear ? config.numKeyValueHeads : 1)
        : 0
    }
    _model.wrappedValue = BailingLanguageBackbone(config)
    _lmHead.wrappedValue = config.tieWordEmbeddings
      ? nil
      : Linear(config.hiddenSize, config.vocabSize, bias: false)
    super.init()
    self.train(false)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let hidden = model(inputs, cache: cache)
    if let lmHead {
      return lmHead(hidden)
    }
    return model.wordEmbeddings.asLinear(hidden)
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    model.layers.map { layer -> KVCache in
      if layer.isGlobal {
        return KVCacheSimple()
      } else {
        return MambaCache()
      }
    }
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    sanitizeBailingWeights(weights, config: configuration)
  }
}

/// Native MLX Swift decoder for `bailing_moe_v3` (and KDA-carrying `bailing_hybrid` such as
/// `inclusionAI/Ling-3.0-tiny`, `Ling-3.0-flash`, `Ling-3.1-flash`).
final class NativeBailingMoeV3Model: NativeBailingBaseModel {
  override init(_ config: NativeBailingConfiguration) {
    precondition(config.variant == .bailingMoeV3, "NativeBailingMoeV3Model requires bailingMoeV3 configuration.")
    super.init(config)
  }
}

/// Native MLX Swift decoder for non-V3 `bailing_hybrid` (Lightning Attention GLA + absorbed MLA + MoE;
/// reference schema from `mlx_lm/models/bailing_hybrid.py`).
final class NativeBailingHybridGLAModel: NativeBailingBaseModel {
  override init(_ config: NativeBailingConfiguration) {
    precondition(config.variant == .bailingHybridGLA, "NativeBailingHybridGLAModel requires bailingHybridGLA configuration.")
    super.init(config)
  }
}

/// Native MLX Swift decoder for `bailing_moe_linear` (Lightning Attention GLA + standard GQA + MoE;
/// reference schema from `mlx_lm/models/bailing_moe_linear.py`).
final class NativeBailingMoeLinearModel: NativeBailingBaseModel {
  override init(_ config: NativeBailingConfiguration) {
    precondition(config.variant == .bailingMoeLinear, "NativeBailingMoeLinearModel requires bailingMoeLinear configuration.")
    super.init(config)
  }
}

// MARK: - Transactional Recurrent / KV Rollback Session

/// Transactional speculative verify and prefix-rollback controller over a Bailing `[KVCache]`
/// array (`MambaCache` linear layers + `KVCacheSimple` global layers).
final class NativeBailingRollbackSession {
  struct Snapshot {
    let offset: Int
    let recurrentStates: [Int: [MLXArray]]
  }

  private struct PendingVerify {
    let baseline: Snapshot
    let blockLength: Int
  }

  let cache: [KVCache]
  private var pending: PendingVerify?

  init(cache: [KVCache]) {
    self.cache = cache
  }

  /// Current authoritative sequence length across global/linear cache layers.
  var currentOffset: Int {
    if let kv = cache.first(where: { $0.isTrimmable }) {
      return kv.offset
    }
    return cache.first?.offset ?? 0
  }

  /// Captures an immutable reference snapshot of every recurrent layer's state and the current KV
  /// offset. MLX arrays are immutable values, so held references remain exact across later steps.
  func snapshot() -> Snapshot {
    var rec: [Int: [MLXArray]] = [:]
    for (idx, layer) in cache.enumerated() {
      if let mamba = layer as? MambaCache {
        let state = mamba.state
        if !state.isEmpty { eval(state) }
        rec[idx] = state
      }
    }
    return Snapshot(offset: currentOffset, recurrentStates: rec)
  }

  /// Restores the cache to an earlier `Snapshot` (must be `<= currentOffset`): trims every
  /// trimmable KV cache to `snapshot.offset` and restores every `MambaCache`'s exact state & offset.
  func restore(_ snapshot: Snapshot) throws {
    let now = currentOffset
    guard snapshot.offset <= now else {
      throw CoreFailure(
        code: "invalid_state",
        message: "Cannot restore Bailing cache snapshot at offset \(snapshot.offset) ahead of live offset \(now).")
    }
    let trimCount = now - snapshot.offset
    for (idx, layer) in cache.enumerated() {
      if layer.isTrimmable {
        if trimCount > 0 {
          let trimmed = layer.trim(trimCount)
          guard trimmed == trimCount else {
            throw CoreFailure(code: "invalid_state", message: "Bailing KV cache trim diverged at layer \(idx).")
          }
        }
      } else if let mamba = layer as? MambaCache {
        mamba.state = snapshot.recurrentStates[idx] ?? []
        mamba.offset = snapshot.offset
        mamba.orvletSaveSpeculativeCheckpoints([], advancedBy: nil)
      }
    }
    pending = nil
  }

  /// Executes a speculative verify forward of `tokens` (`[B, blockLength]`) while recording exact
  /// per-prefix (`1...blockLength`) recurrent checkpoints on every linear layer. Call either
  /// `commitVerify(keptTokens:)` or `abortVerify()` afterward.
  func runVerifyForward(
    model: NativeBailingBaseModel,
    tokens: MLXArray
  ) throws -> MLXArray {
    let blockLength = tokens.dim(1)
    guard blockLength >= 1 else {
      throw CoreFailure(code: "invalid_input", message: "Verify block must contain at least 1 token.")
    }
    let baseline = snapshot()
    pending = PendingVerify(baseline: baseline, blockLength: blockLength)
    return NativeBailingSpeculativeVerifyContext.$checkpointCount.withValue(blockLength) {
      model(tokens, cache: cache)
    }
  }

  /// Commits the first `keptTokens` (`0...blockLength`) of the active verify pass, trimming the
  /// trailing `blockLength - keptTokens` rejected tokens from every KV layer and restoring the
  /// exact recurrent state & offset captured after `keptTokens`.
  func commitVerify(keptTokens: Int) throws {
    guard let pending else {
      throw CoreFailure(code: "invalid_state", message: "commitVerify called with no active verify pass.")
    }
    guard keptTokens >= 0, keptTokens <= pending.blockLength else {
      throw CoreFailure(
        code: "invalid_input",
        message: "keptTokens (\(keptTokens)) must lie in 0...\(pending.blockLength).")
    }
    defer { self.pending = nil }
    if keptTokens == 0 {
      try restore(pending.baseline)
      return
    }
    let targetOffset = pending.baseline.offset + keptTokens
    let rewindCount = pending.blockLength - keptTokens
    if rewindCount == 0 {
      for case let mamba as MambaCache in cache {
        mamba.offset = targetOffset
        mamba.orvletSaveSpeculativeCheckpoints([], advancedBy: nil)
      }
      return
    }
    for (idx, layer) in cache.enumerated() {
      if layer.isTrimmable {
        let trimmed = layer.trim(rewindCount)
        guard trimmed == rewindCount else {
          throw CoreFailure(code: "invalid_state", message: "Bailing KV trim failed at layer \(idx).")
        }
      } else if let mamba = layer as? MambaCache {
        guard let checkpoint = mamba.orvletSpeculativeCheckpoints().first(where: { $0.prefix == keptTokens }) else {
          throw CoreFailure(
            code: "invalid_state",
            message: "Missing Bailing recurrent checkpoint for prefix \(keptTokens) at layer \(idx).")
        }
        mamba.state = [checkpoint.conv, checkpoint.recurrent]
        mamba.offset = targetOffset
        mamba.orvletSaveSpeculativeCheckpoints([], advancedBy: nil)
      }
    }
  }

  /// Aborts the active verify pass and restores the exact pre-verify cache state.
  func abortVerify() throws {
    guard let pending else { return }
    try restore(pending.baseline)
  }
}

// MARK: - Architecture Registration & Factory

enum NativeBailingLing3ArchitectureRegistration {
  private static let registration = Task {
    for modelType in NativeBailingConfiguration.supportedModelTypes.sorted() {
      await LLMTypeRegistry.shared.registerModelType(modelType) { data in
        try Self.createModel(configurationData: data)
      }
    }
  }

  static func register() async {
    await registration.value
  }

  static func createModel(configurationData: Data) throws -> NativeBailingBaseModel {
    let config = try NativeBailingConfiguration.decode(configurationData)
    switch config.variant {
    case .bailingMoeV3:
      return NativeBailingMoeV3Model(config)
    case .bailingHybridGLA:
      return NativeBailingHybridGLAModel(config)
    case .bailingMoeLinear:
      return NativeBailingMoeLinearModel(config)
    }
  }
}
