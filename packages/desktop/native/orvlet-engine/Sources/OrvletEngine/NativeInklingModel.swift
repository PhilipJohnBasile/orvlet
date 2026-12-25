// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Native MLX Swift implementation of the Thinking Machines Lab Inkling model family
// (`specs/orvlet-engine-inkling-family.md`):
// - `inkling_mm_model` (`thinkingmachines/Inkling` 975B/41B, `thinkingmachines/Inkling-Small` 276B/12B)
// - `inkling2` (`thinkingmachines/Inkling-2-Small` 594B/17B)
// - `inkling2_loop`, `inkling2_loop_text` (`thinkingmachines/Inkling-2-Mini` 26B/3.4B looped MoE,
//   `thinkingmachines/TML-d24-varloop-research` variable-loop MoE)
//
// Phase 1 + Phase 2 Speed & Parity hardening:
// - All 12 byte-verified parity invariants (off-by-one `attn_queries.{0..22}`, raw uncapped `g` in
//   `SiTU`, de-interleaved `w13_weight`, direct packed NVFP4 with `amax / 2688.0` and MXFP8 with
//   true `[1, 32]` scales ignoring `hf_quant_config.json`'s erroneous `[32, 32]`, static `/sqrt(5)`
//   vs dynamic lag-major `/3.0` sconv, 3-stream local core controllers on passes 1 & 2, `embed_norm`
//   before vision scatter, `unpadded_vocab_size = 200058` mask/slice, exact wrapped ring `kPos`,
//   fused zero-sink SDPA, and zero-overhead `[5, 23, 41, 48]` target feature tapping).
// - Fused Metal kernels K1–K4 (`NativeInkling2Kernels`), grouped/sorted multi-row `gatherQMM`,
//   prefill last-token `lm_head` projection, exact 48-visit rollback cache integration
//   (`NativeInkling2RollbackCache`), and `MLX.compile` fused decode path.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// MARK: - Registration & Chat Conventions

enum NativeInklingArchitectureRegistration {
  static let supportedModelTypes: Set<String> = [
    "inkling_mm_model",
    "inkling2",
    "inkling2_loop",
    "inkling2_loop_text",
  ]

  static let directPackedModelTypes: Set<String> = [
    "inkling2",
    "inkling2_loop",
    "inkling2_loop_text",
  ]

  private static let registration = Task {
    for modelType in supportedModelTypes.sorted() {
      if await !LLMTypeRegistry.shared.contains(modelType) {
        await LLMTypeRegistry.shared.registerModelType(modelType) { data in
          let config = try InklingConfiguration.decode(from: data)
          return InklingModel(config)
        }
      }
    }
    ChatConventionsRegistry.shared.register(InklingConventionsResolver())
  }

  static func register() async { await registration.value }
}

private struct InklingConventionsResolver: ChatConventionsResolving {
  func toolCallFormat(modelId: String, modelType: String) -> ToolCallFormat? {
    NativeInklingArchitectureRegistration.supportedModelTypes.contains(modelType.lowercased()) ? .json : nil
  }

  func reasoningConfig(modelId: String, modelType: String) -> ReasoningConfig? {
    guard NativeInklingArchitectureRegistration.supportedModelTypes.contains(modelType.lowercased()) else {
      return nil
    }
    return ReasoningConfig(
      startDelimiter: "<|content_thinking|>",
      endDelimiter: "<|end_message|>",
      promptStrategy: .templateFlag(key: "reasoning_effort", defaultOn: true),
      isSpecialToken: true,
      implicitEndDelimiters: [
        "<|content_text|>",
        "<|content_invoke_tool_json|>",
        "<|content_invoke_tool_text|>",
        "<|content_model_end_sampling|>",
      ]
    )
  }
}

// MARK: - Direct Native Packed Quantization Admission (Official NVFP4/MXFP8 & oQ4e-mtp)

enum NativeInklingPackedAdmission {
  /// Standard NVFP4 outer scale denominator (`448.0 * 6.0 = 2688.0`) in Thinking Machines checkpoints.
  static let nvfp4OuterScaleDenominator: Float = 2688.0

  /// True when `config` belongs to an Inkling-2 checkpoint that Orvlet loads natively in packed
  /// form (either official `thinkingmachines/Inkling-2-Mini` NVFP4/MXFP8 or MLX `oQ4e-mtp`),
  /// bypassing generic ModelOpt conversion-only refusals.
  static func isDirectPackedCandidate(family: String, config: [String: Any]) -> Bool {
    let lower = family.lowercased()
    guard NativeInklingArchitectureRegistration.directPackedModelTypes.contains(lower) else {
      return false
    }
    let inner = (config["text_config"] as? [String: Any])
      ?? (config["llm_config"] as? [String: Any])
      ?? (config["language_config"] as? [String: Any])
    if config["quantization"] != nil || inner?["quantization"] != nil {
      return true
    }
    let quantBlock = (config["quantization_config"] as? [String: Any])
      ?? (inner?["quantization_config"] as? [String: Any])
    if let quantBlock {
      let method = (quantBlock["quant_method"] as? String)?.lowercased() ?? ""
      if method.isEmpty
        || method.contains("nvfp4")
        || method.contains("mxfp8")
        || method.contains("fp8")
        || method.contains("modelopt")
        || method.contains("compressed-tensors")
        || method.contains("inkling")
        || quantBlock["config_groups"] != nil
        || quantBlock["parameter_groups"] != nil
      {
        return true
      }
    }
    return false
  }
}

// MARK: - Configuration

struct InklingLoopConfiguration: Equatable, Sendable {
  let coreStart: Int
  let coreEnd: Int
  let numPasses: Int
  let gateRank: Int
  let isVarloop: Bool

  var coreRange: Range<Int> { coreStart ..< coreEnd }
  var coreLength: Int { coreEnd - coreStart }
}

struct InklingConfiguration: Equatable, Sendable {
  static let maximumContextTokens = 1_048_576

  let modelType: String
  let hiddenSize: Int
  let hiddenLayers: Int
  let vocabSize: Int
  let unpaddedVocabSize: Int
  let attentionHeads: Int
  let kvHeads: Int
  let headDim: Int
  let swaAttentionHeads: Int
  let swaKvHeads: Int
  let swaHeadDim: Int
  let slidingWindowSize: Int
  let localLayerIDs: Set<Int>
  let dRel: Int
  let relExtent: Int
  let logScalingNFloor: Int
  let logScalingAlpha: Float
  let rmsNormEps: Float
  let qkL2ClipThreshold: Float
  let relL2ClipThreshold: Float
  let sconvKernelSize: Int
  let layersPerAttnResBlock: Int
  let numRoutedExperts: Int
  let expertsPerToken: Int
  let numSharedExperts: Int
  let intermediateSize: Int
  let denseIntermediateSize: Int
  let denseMLPIdx: Int
  let mlpGateSoftcap: Float?
  let mlpUpSoftcap: Float?
  let routeScale: Float
  let finalLogitSoftcapping: Float?
  let maxPositionEmbeddings: Int
  let loopConfig: InklingLoopConfiguration?

  var logicalLayerCount: Int {
    guard let loopConfig else { return hiddenLayers }
    return loopConfig.coreStart + loopConfig.coreLength * loopConfig.numPasses + (hiddenLayers - loopConfig.coreEnd)
  }

  /// Default 4 DSpark target feature tap visits.
  /// For Inkling-2-Mini (48 effective visits): `[5, 23, 41, 48]` — running partial `h` entering
  /// effective visits `5, 23, 41` BEFORE `AttnRes`, plus post-`model.llm.norm` hidden state at `48`.
  var defaultTapVisits: [Int] {
    let total = logicalLayerCount
    if total == 48 {
      return [5, 23, 41, 48]
    }
    let t0 = min(max(0, total / 8), max(0, total - 1))
    let t1 = min(max(t0, total / 2), max(0, total - 1))
    let t2 = min(max(t1, (total * 7) / 8), max(0, total - 1))
    return [t0, t1, t2, total]
  }

  /// Resolves the unified `LoopedExecutionSchedule` for this Inkling configuration.
  func executionSchedule(overridePasses: Int? = nil, rollbackSlack: Int = 32) -> LoopedExecutionSchedule {
    LoopedExecutionSchedule.inkling(
      configuration: self,
      overridePasses: overridePasses,
      rollbackSlack: rollbackSlack)
  }

  /// Ordered physical layer indices across prelude, looped core passes, and coda.
  func layerVisitIndices(overridePasses: Int? = nil) -> [Int] {
    guard let loopConfig else { return Array(0 ..< hiddenLayers) }
    let passes = max(1, (loopConfig.isVarloop ? overridePasses : nil) ?? loopConfig.numPasses)
    var visits: [Int] = []
    visits.reserveCapacity(loopConfig.coreStart + loopConfig.coreLength * passes + (hiddenLayers - loopConfig.coreEnd))
    visits.append(contentsOf: 0 ..< loopConfig.coreStart)
    for _ in 0 ..< passes {
      visits.append(contentsOf: loopConfig.coreStart ..< loopConfig.coreEnd)
    }
    visits.append(contentsOf: loopConfig.coreEnd ..< hiddenLayers)
    return visits
  }

  static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: message)
  }

  static func decode(from data: Data) throws -> Self {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw invalid("Inkling config.json is not a JSON object.")
    }
    let rawType = ((root["model_type"] as? String) ?? "inkling2").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard NativeInklingArchitectureRegistration.supportedModelTypes.contains(rawType) else {
      throw invalid("Unsupported Inkling model_type '\(rawType)'.")
    }
    let text = (root["text_config"] as? [String: Any]) ?? root

    func intVal(_ keys: [String]) -> Int? {
      for key in keys {
        if let n = text[key] as? Int { return n }
        if let n = root[key] as? Int { return n }
      }
      return nil
    }
    func floatVal(_ keys: [String]) -> Float? {
      for key in keys {
        if let n = text[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.floatValue }
        if let n = root[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.floatValue }
      }
      return nil
    }
    func requireInt(_ keys: [String]) throws -> Int {
      guard let v = intVal(keys) else { throw invalid("Inkling config lacks required field '\(keys[0])'.") }
      return v
    }

    let hiddenSize = try requireInt(["hidden_size"])
    let hiddenLayers = try requireInt(["num_hidden_layers"])
    let vocabSize = try requireInt(["vocab_size"])
    let unpaddedVocabSize = intVal(["unpadded_vocab_size"]) ?? vocabSize
    let attentionHeads = try requireInt(["num_attention_heads"])
    let kvHeads = intVal(["num_key_value_heads"]) ?? attentionHeads
    let headDim = intVal(["head_dim"]) ?? (attentionHeads > 0 ? hiddenSize / attentionHeads : 0)
    let swaAttentionHeads = intVal(["swa_num_attention_heads"]) ?? attentionHeads
    let swaKvHeads = intVal(["swa_num_key_value_heads"]) ?? kvHeads
    let swaHeadDim = intVal(["swa_head_dim"]) ?? headDim
    let slidingWindowSize = intVal(["sliding_window_size", "sliding_window"]) ?? 1024
    let localIDs: [Int]
    if let explicit = (text["local_layer_ids"] as? [Int]) ?? (root["local_layer_ids"] as? [Int]) {
      localIDs = explicit
    } else if let layerTypes = (text["layer_types"] as? [String]) ?? (root["layer_types"] as? [String]),
      layerTypes.count == hiddenLayers
    {
      localIDs = layerTypes.enumerated().compactMap { $0.element == "hybrid_sliding" || $0.element == "sliding_attention" ? $0.offset : nil }
    } else {
      localIDs = []
    }
    let dRel = intVal(["d_rel"]) ?? 16
    let relExtent = intVal(["rel_extent"]) ?? 1024
    let logScalingNFloor = intVal(["log_scaling_n_floor"]) ?? 8192
    let logScalingAlpha = floatVal(["log_scaling_alpha"]) ?? 0.1
    let rmsNormEps = floatVal(["rms_norm_eps"]) ?? 1e-6
    let qkL2ClipThreshold = floatVal(["qk_l2_clip_threshold"]) ?? 22.627417
    let relL2ClipThreshold = floatVal(["rel_l2_clip_threshold"]) ?? 8.0
    let sconvKernelSize = intVal(["sconv_kernel_size", "conv_kernel_size"]) ?? 4
    let layersPerAttnResBlock = intVal(["n_layers_per_attn_res_block", "layers_per_attn_res_block"]) ?? (rawType == "inkling_mm_model" ? 0 : 6)
    let numRoutedExperts = intVal(["n_routed_experts", "num_routed_experts", "num_experts", "num_local_experts"]) ?? 128
    let expertsPerToken = intVal(["num_experts_per_tok", "experts_per_token"]) ?? 8
    let numSharedExperts = intVal(["n_shared_experts", "num_shared_experts"]) ?? 0
    let intermediateSize = intVal(["moe_intermediate_size", "intermediate_size"]) ?? hiddenSize
    let denseIntermediateSize = intVal(["dense_intermediate_size"]) ?? (intermediateSize * 4)
    let denseMLPIdx = intVal(["dense_mlp_idx"]) ?? 0
    let mlpGateSoftcap = floatVal(["mlp_gate_softcap", "situ_beta"])
    let mlpUpSoftcap = floatVal(["mlp_up_softcap", "situ_linear_beta"])
    let routeScale = floatVal(["route_scale"]) ?? 1.0
    let finalLogitSoftcapping = floatVal(["final_logit_softcapping"])
    let maxPos = intVal(["model_max_length", "max_position_embeddings"]) ?? maximumContextTokens

    var loopConfig: InklingLoopConfiguration?
    if let rawLoop = (text["loop_config"] as? [String: Any]) ?? (root["loop_config"] as? [String: Any]) {
      let coreStart = (rawLoop["core_start"] as? Int) ?? 0
      let coreEnd = (rawLoop["core_end"] as? Int) ?? hiddenLayers
      let numPasses = (rawLoop["num_passes"] as? Int) ?? 1
      let gateRank = (rawLoop["gate_rank"] as? Int) ?? 64
      let isVarloop = (rawLoop["is_varloop"] as? Bool) ?? false
      guard coreStart >= 0, coreStart < coreEnd, coreEnd <= hiddenLayers, numPasses >= 1, gateRank > 0 else {
        throw invalid("Inkling loop_config has invalid core bounds, pass count, or gate_rank.")
      }
      loopConfig = InklingLoopConfiguration(
        coreStart: coreStart, coreEnd: coreEnd, numPasses: numPasses, gateRank: gateRank, isVarloop: isVarloop)
    }

    let cfg = Self(
      modelType: rawType,
      hiddenSize: hiddenSize,
      hiddenLayers: hiddenLayers,
      vocabSize: vocabSize,
      unpaddedVocabSize: unpaddedVocabSize,
      attentionHeads: attentionHeads,
      kvHeads: kvHeads,
      headDim: headDim,
      swaAttentionHeads: swaAttentionHeads,
      swaKvHeads: swaKvHeads,
      swaHeadDim: swaHeadDim,
      slidingWindowSize: slidingWindowSize,
      localLayerIDs: Set(localIDs),
      dRel: dRel,
      relExtent: relExtent,
      logScalingNFloor: logScalingNFloor,
      logScalingAlpha: logScalingAlpha,
      rmsNormEps: rmsNormEps,
      qkL2ClipThreshold: qkL2ClipThreshold,
      relL2ClipThreshold: relL2ClipThreshold,
      sconvKernelSize: sconvKernelSize,
      layersPerAttnResBlock: layersPerAttnResBlock,
      numRoutedExperts: numRoutedExperts,
      expertsPerToken: expertsPerToken,
      numSharedExperts: numSharedExperts,
      intermediateSize: intermediateSize,
      denseIntermediateSize: denseIntermediateSize,
      denseMLPIdx: denseMLPIdx,
      mlpGateSoftcap: mlpGateSoftcap,
      mlpUpSoftcap: mlpUpSoftcap,
      routeScale: routeScale,
      finalLogitSoftcapping: finalLogitSoftcapping,
      maxPositionEmbeddings: maxPos,
      loopConfig: loopConfig
    )
    try cfg.validate()
    return cfg
  }

  func validate() throws {
    guard (1 ... 1024).contains(hiddenLayers), hiddenSize > 0, vocabSize > 0,
      unpaddedVocabSize > 0, unpaddedVocabSize <= vocabSize
    else {
      throw Self.invalid("Inkling core dimensions or vocabulary bounds are invalid.")
    }
    guard attentionHeads > 0, kvHeads > 0, attentionHeads.isMultiple(of: kvHeads), headDim > 0,
      swaAttentionHeads > 0, swaKvHeads > 0, swaAttentionHeads.isMultiple(of: swaKvHeads), swaHeadDim > 0
    else {
      throw Self.invalid("Inkling attention head geometry is invalid.")
    }
    guard slidingWindowSize > 0, dRel > 0, relExtent > 0, logScalingNFloor > 0,
      sconvKernelSize >= 2, sconvKernelSize <= 64, rmsNormEps > 0,
      qkL2ClipThreshold > 0, relL2ClipThreshold > 0,
      numRoutedExperts >= 1, (1 ... numRoutedExperts).contains(expertsPerToken),
      intermediateSize > 0, (1 ... Self.maximumContextTokens).contains(maxPositionEmbeddings)
    else {
      throw Self.invalid("Inkling window, convolution, relative-bias, or MoE parameters are out of range.")
    }
  }
}

// MARK: - Direct Packed NVFP4 & MXFP8 Expert Projection (Zero BF16 Expansion, Zero Repacking)

/// Direct packed MoE expert projection for official `thinkingmachines/Inkling-2-Mini` checkpoints:
/// - **NVFP4** (layers `0..19`): packed `U32` E2M1 weights (`weight`), `U8` E4M3FN block-16 scales
///   (`scales`), and per-expert FP32 `outer_scale_multiplier = amax / outer_scale_denominator`
///   (`outer_scale_denominator = 2688.0`).
/// - **MXFP8** (layers `20..23`): packed `U32` E4M3FN weights (`weight`), `U8` UE8M0 block-`[1, 32]`
///   scales (`scales`), ignoring `hf_quant_config.json`'s erroneous `[32, 32]`.
final class InklingPackedSwitchLinear: SwitchLinear {
  enum PackedMode: Equatable, Sendable {
    case nvfp4
    case mxfp8
    case affine(groupSize: Int, bits: Int)
  }

  /// Stores the packed `U32` weight handle outside MLX `Module` reflection so `update(..., verify: .all)`
  /// never expects a bogus `"initialPackedWeight"` key and `callAsFunction` avoids per-token Mirror overhead.
  private final class WeightBox: @unchecked Sendable {
    var array: MLXArray
    var multBF16: MLXArray?
    var multF32: MLXArray?
    init(_ array: MLXArray, mult: MLXArray?) {
      self.array = array
      if let mult {
        let b = mult.asType(.bfloat16)
        let f = mult.dtype == .float32 ? contiguous(mult) : contiguous(mult.asType(.float32))
        eval(b, f)
        self.multBF16 = b
        self.multF32 = f
      } else {
        self.multBF16 = nil
        self.multF32 = nil
      }
    }
  }

  let packedMode: PackedMode
  private let weightBox: WeightBox
  @ModuleInfo(key: "scales") var scales: MLXArray
  @ModuleInfo(key: "biases") var biases: MLXArray?
  @ModuleInfo(key: "outer_scale_multiplier") var outerScaleMultiplier: MLXArray?

  var packedWeight: MLXArray { weightBox.array }
  var outerScaleMultiplierF32: MLXArray? { weightBox.multF32 }

  init(
    inputDims: Int,
    outputDims: Int,
    numExperts: Int,
    packedMode: PackedMode,
    weight: MLXArray,
    scales: MLXArray,
    biases: MLXArray? = nil,
    outerScaleMultiplier: MLXArray? = nil
  ) {
    self.packedMode = packedMode
    self.weightBox = WeightBox(weight, mult: outerScaleMultiplier)
    self._scales.wrappedValue = scales
    self._biases.wrappedValue = biases
    self._outerScaleMultiplier.wrappedValue = outerScaleMultiplier
    super.init(inputDims: inputDims, outputDims: outputDims, numExperts: numExperts, weight: weight, bias: nil)
    self.freeze()
  }

  override func update(
    parameters: ModuleParameters, verify: Module.VerifyUpdate, path: [String] = [], modulePath: [String] = []
  ) throws -> Self {
    _ = try super.update(parameters: parameters, verify: verify, path: path, modulePath: modulePath)
    if case .value(let updatedWeight) = parameters["weight"] {
      self.weightBox.array = updatedWeight
    }
    if case .value(let updatedMult) = parameters["outer_scale_multiplier"] {
      let b = updatedMult.asType(.bfloat16)
      let f = updatedMult.dtype == .float32 ? contiguous(updatedMult) : contiguous(updatedMult.asType(.float32))
      eval(b, f)
      self.weightBox.multBF16 = b
      self.weightBox.multF32 = f
    }
    return self
  }

  /// Runs packed `gatherQuantizedMM` WITHOUT applying `outer_scale_multiplier`, passing pre-cached
  /// `.uint32` `lhsIndices` for unsorted decode/verify widths so callers can fold NVFP4 outer
  /// scaling into K2 SiTU or `[B, L, K]` router weights.
  func callUnscaled(
    _ x: MLXArray, _ indices: MLXArray, sortedIndices: Bool = false
  ) -> MLXArray {
    let w = weightBox.array
    let lhsIdx: MLXArray? = (!sortedIndices && x.ndim >= 2)
      ? NativeHotPathLHSIndexCache.indices(lhsBatchDims: Array(x.shape.dropLast(2)), rhsDims: indices.shape)
      : nil
    switch packedMode {
    case .nvfp4:
      return MLX.gatherQuantizedMM(
        x,
        w,
        scales: self.scales,
        biases: nil,
        lhsIndices: lhsIdx,
        rhsIndices: indices,
        transpose: true,
        groupSize: 16,
        bits: 4,
        mode: .nvfp4,
        sortedIndices: sortedIndices
      )
    case .mxfp8:
      return MLX.gatherQuantizedMM(
        x,
        w,
        scales: self.scales,
        biases: nil,
        lhsIndices: lhsIdx,
        rhsIndices: indices,
        transpose: true,
        groupSize: 32,
        bits: 8,
        mode: .mxfp8,
        sortedIndices: sortedIndices
      )
    case .affine(let groupSize, let bits):
      return MLX.gatherQuantizedMM(
        x,
        w,
        scales: self.scales,
        biases: self.biases,
        lhsIndices: lhsIdx,
        rhsIndices: indices,
        transpose: true,
        groupSize: groupSize,
        bits: bits,
        mode: .affine,
        sortedIndices: sortedIndices
      )
    }
  }

  override func callAsFunction(
    _ x: MLXArray, _ indices: MLXArray, sortedIndices: Bool = false
  ) -> MLXArray {
    // Keep `x` in its native dtype (BF16 on Apple Silicon checkpoints, FP32 in FP32 unit tests) so
    // `gatherQuantizedMM` dispatches onto Apple M5 NAX hardware (`gather_qmm_nax`) even with TF32 off.
    let product = callUnscaled(x, indices, sortedIndices: sortedIndices)
    if case .nvfp4 = packedMode {
      if product.dtype == .bfloat16, let mBF16 = weightBox.multBF16 {
        return product * mBF16[indices].expandedDimensions(axes: [-1, -2])
      }
      if let mult = outerScaleMultiplier {
        return product * mult[indices].expandedDimensions(axes: [-1, -2]).asType(product.dtype)
      }
    }
    return product
  }

  /// De-interleaves source `w13_weight` (`[gate_0, up_0, gate_1, up_1, ...]`) or its packed scale
  /// tensor into contiguous `[gate_0 ..< gate_I, up_0 ..< up_I]` along axis 1 (for 3D expert banks)
  /// or axis 0 (for 2D tensors) without dequantizing or repacking the inner dimension.
  static func deinterleaveGateUp(_ tensor: MLXArray) -> MLXArray {
    if tensor.ndim == 3, tensor.dim(1).isMultiple(of: 2) {
      let e = tensor.dim(0), rows = tensor.dim(1), cols = tensor.dim(2)
      let half = rows / 2
      return tensor.reshaped([e, half, 2, cols]).transposed(0, 2, 1, 3).reshaped([e, rows, cols])
    }
    if tensor.ndim == 2, tensor.dim(0).isMultiple(of: 2) {
      let rows = tensor.dim(0), cols = tensor.dim(1)
      let half = rows / 2
      return tensor.reshaped([half, 2, cols]).transposed(1, 0, 2).reshaped([rows, cols])
    }
    return tensor
  }
}

// MARK: - Math Primitives

func inklingUnweightedRMSNorm(_ x: MLXArray, eps: Float = 1e-6) -> MLXArray {
  let f = x.dtype == .float32 ? x : x.asType(.float32)
  let unit = NativeInkling2Kernels.unitWeightF32(dim: f.dim(-1))
  let normed = MLXFast.rmsNorm(f, weight: unit, eps: eps)
  return x.dtype == .float32 ? normed : normed.asType(x.dtype)
}

func inklingL2Clip(_ hiddenStates: MLXArray, scale: MLXArray?, threshold: Float, eps: Float = 1e-6) -> MLXArray {
  var states = hiddenStates.asType(.float32)
  if let scale { states = states * scale.asType(.float32) }
  let norm = sqrt(sum(states * states, axis: -1, keepDims: true))
  let factor = minimum(MLXArray(threshold) / (norm + MLXArray(eps)), MLXArray(Float(1.0)))
  return (states * factor).asType(hiddenStates.dtype)
}

func inklingSoftcappedSwiGLU(
  gate: MLXArray, up: MLXArray, gateSoftcap: Float?, upSoftcap: Float?
) -> MLXArray {
  let dtype = gate.dtype
  let g = gate.asType(.float32)
  let u = up.asType(.float32)
  let gCap = gateSoftcap.flatMap { $0 > 0 ? tanh(g / $0) * $0 : nil } ?? g
  let uCap = upSoftcap.flatMap { $0 > 0 ? tanh(u / $0) * $0 : nil } ?? u
  // Parity Gotcha #2: sigmoid MUST use RAW uncapped `g`, never `gCap`.
  return (gCap * sigmoid(g) * uCap).asType(dtype)
}

private func inklingDepthAttention(
  blockStates: MLXArray?, partialBlockStates: MLXArray, query: MLXArray
) -> MLXArray {
  NativeInkling2Kernels.fusedAttnResMix(
    blockStates: blockStates, partialBlockStates: partialBlockStates, query: query)
}

private final class InklingScaledL2Clip: Module {
  let threshold: Float
  var scale: MLXArray

  init(numHeads: Int, headDim: Int, threshold: Float) {
    self.threshold = threshold
    self.scale = MLXArray.ones([numHeads, headDim], dtype: .float32)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    inklingL2Clip(x, scale: scale, threshold: threshold)
  }
}

private final class InklingRelativeLogits: Module {
  var proj: MLXArray

  init(dRel: Int, relExtent: Int) {
    self.proj = MLXArray.zeros([dRel, relExtent], dtype: .float32)
  }

  func callAsFunction(_ relativeStates: MLXArray) -> MLXArray {
    matmul(relativeStates, proj.asType(relativeStates.dtype))
  }
}

private final class InklingShortConvolution: Module {
  private final class FusedCache: @unchecked Sendable {
    var weightF32: MLXArray?
  }

  let kernelSize: Int
  private let fusedCache = FusedCache()
  @ModuleInfo(key: "conv1d") var conv1d: Conv1d

  init(dims: Int, kernelSize: Int) {
    self.kernelSize = kernelSize
    self._conv1d.wrappedValue = Conv1d(
      inputChannels: dims, outputChannels: dims, kernelSize: kernelSize, groups: dims, bias: false)
  }

  func prepareFusedProjections() {
    let w = contiguous(conv1d.weight.squeezed(axis: -1).asType(.float32))
    eval(w)
    fusedCache.weightF32 = w
  }

  func clearFusedProjections() {
    fusedCache.weightF32 = nil
  }

  var cachedWeightF32: MLXArray {
    fusedCache.weightF32 ?? conv1d.weight.squeezed(axis: -1).asType(.float32)
  }

  /// Builds the causal `(K - 1 + L)` window `xp = concat([past, residual], axis: 1)` in native
  /// `hiddenStates.dtype` (eliminating 384 BF16↔FP32 copies/token while K1/K6 accumulate in FP32)
  /// and optionally stashes it on `convCache` for exact speculative rollback.
  func buildWindow(
    _ hiddenStates: MLXArray,
    convState: MLXArray?,
    convCache: Inkling2ConvStreamCache?,
    streamIndex: Int
  ) -> (window: MLXArray, nextState: MLXArray) {
    let B = hiddenStates.dim(0), C = hiddenStates.dim(2)
    let k = kernelSize
    let dt = hiddenStates.dtype
    let past = convState.map { $0.dtype == dt ? $0 : $0.asType(dt) }
      ?? MLXArray.zeros([B, k - 1, C], dtype: dt)
    let window = concatenated([past, hiddenStates], axis: 1)
    convCache?.recordVerifyWindow(window, stream: streamIndex)
    let nextState = window[0..., (window.dim(1) - (k - 1))..., 0...]
    return (window, nextState)
  }

  func callAsFunction(
    _ hiddenStates: MLXArray,
    convState: MLXArray?,
    convCache: Inkling2ConvStreamCache? = nil,
    streamIndex: Int = 0
  ) -> (MLXArray, MLXArray) {
    let (window, nextState) = buildWindow(
      hiddenStates, convState: convState, convCache: convCache, streamIndex: streamIndex)
    let invScale = Float(1.0 / sqrt(Double(kernelSize + 1)))
    if kernelSize == 4 && NativeInkling2Kernels.metalKernelsEnabled {
      let wF32 = fusedCache.weightF32 ?? conv1d.weight.squeezed(axis: -1).asType(.float32)
      let out = NativeInkling2Kernels.fusedShortConv4(
        window: window, weightF32: wF32, invScale: invScale, outputDType: hiddenStates.dtype)
      return (out, nextState)
    }
    let residual = hiddenStates.asType(.float32)
    let convOut = conv1d(window.asType(conv1d.weight.dtype))
    let out = (convOut.asType(.float32) + residual) * invScale
    return (out.asType(hiddenStates.dtype), nextState)
  }
}

private final class InklingDynamicShortConvolution: Module {
  let kernelSize: Int
  let numHeads: Int
  @ModuleInfo(key: "static_weight") var staticWeight: MLXArray
  @ModuleInfo(key: "weight_proj") var weightProj: Linear

  init(dims: Int, inputDims: Int, numHeads: Int, kernelSize: Int) {
    self.kernelSize = kernelSize
    self.numHeads = numHeads
    self._staticWeight.wrappedValue = MLXArray.zeros([kernelSize, dims], dtype: .float32)
    self._weightProj.wrappedValue = Linear(inputDims, numHeads * kernelSize, bias: false)
  }

  func buildWindow(
    _ hiddenStates: MLXArray,
    convState: MLXArray?,
    convCache: Inkling2ConvStreamCache?,
    streamIndex: Int
  ) -> (window: MLXArray, nextState: MLXArray) {
    let B = hiddenStates.dim(0), C = hiddenStates.dim(2)
    let k = kernelSize
    let dt = hiddenStates.dtype
    let past = convState.map { $0.dtype == dt ? $0 : $0.asType(dt) }
      ?? MLXArray.zeros([B, k - 1, C], dtype: dt)
    let window = concatenated([past, hiddenStates], axis: 1)
    convCache?.recordVerifyWindow(window, stream: streamIndex)
    let nextState = window[0..., (window.dim(1) - (k - 1))..., 0...]
    return (window, nextState)
  }

  func callAsFunction(
    _ hiddenStates: MLXArray,
    dynamicInput: MLXArray,
    convState: MLXArray?,
    convCache: Inkling2ConvStreamCache? = nil,
    streamIndex: Int = 0
  ) -> (MLXArray, MLXArray) {
    let B = hiddenStates.dim(0), L = hiddenStates.dim(1), C = hiddenStates.dim(2)
    let k = kernelSize, h = numHeads
    let dyn = weightProj(dynamicInput).asType(.float32).reshaped([B, L, h, 1, k])
    // Parity Gotcha #5: `static_w` is lag-major (`staticWeight[0, :]` = lag 0 = current token x_t),
    // and dynamic scale is `1 / sqrt(2 * k + 1) = 1 / 3.0` for `k = 4`.
    let stat = staticWeight.asType(.float32).transposed().reshaped([h, C / h, k])
    let weights = stat + dyn

    let (window, nextState) = buildWindow(
      hiddenStates, convState: convState, convCache: convCache, streamIndex: streamIndex)
    let residual = hiddenStates.asType(.float32)
    var lagged: [MLXArray] = []
    lagged.reserveCapacity(k)
    for lag in 0 ..< k {
      let start = k - 1 - lag
      lagged.append(window[0..., start ..< (start + L), 0...])
    }
    let windows = stacked(lagged, axis: -1).reshaped([B, L, h, C / h, k])
    let convOut = sum(windows * weights, axis: -1).reshaped([B, L, C])
    let invScale = Float(1.0 / sqrt(Double(2 * k + 1)))
    let out = (convOut + residual) * invScale
    return (out.asType(hiddenStates.dtype), nextState)
  }
}

// MARK: - Row 3285 Row-Exact Speculative Verify Helpers

enum Inkling2VerifyExactness {
  /// Active during speculative target verify forwards (`forwardForVerify` /
  /// `forwardForVerifyArgmaxOnly`) so `L > 1` verify rows execute bit-identically to `L == 1`
  /// decode (per-row attention, per-row dense / row-exact quantized projections, and unsorted
  /// `M == 1` MoE experts). Chunked prefill leaves this `false` to preserve batched GEMM / Steel
  /// attention throughput.
  @TaskLocal static var active: Bool = false

  /// Diagnostic kill-switch (`ORVLET_INKLING2_ROW_EXACT_VERIFY=0` disables row-exact verify).
  @inline(__always)
  static var enabled: Bool {
    active && NativeInkling2Kernels.envFlagNotZero("ORVLET_INKLING2_ROW_EXACT_VERIFY")
  }
}

/// Executes a sequence-axis projection (`[B, L, ...]` or `[S, L, ...]`) one row at a time when
/// `rowExact && L > 1` so every verify row hits the exact `M == 1` kernel (`gemv` / `qmv` /
/// `M = Hq` for `rel_logits_proj`) as 1-token decode.
@inline(__always)
private func inklingRowExactApply(
  _ x: MLXArray,
  seqAxis: Int = 1,
  rowExact: Bool,
  _ op: (MLXArray) -> MLXArray
) -> MLXArray {
  let L = x.dim(seqAxis)
  guard rowExact, L > 1 else { return op(x) }
  var rows: [MLXArray] = []
  rows.reserveCapacity(L)
  if seqAxis == 0 {
    for i in 0 ..< L {
      rows.append(op(x[i ..< (i + 1), .ellipsis]))
    }
  } else if seqAxis == 1 {
    for i in 0 ..< L {
      rows.append(op(x[0..., i ..< (i + 1), .ellipsis]))
    }
  } else {
    preconditionFailure("inklingRowExactApply supports seqAxis 0 or 1")
  }
  return concatenated(rows, axis: seqAxis)
}

/// Applies `layer` row-exact during verify: uses probed single-pass `MLXRowExactQuantizedLinear`
/// on GPU when eligible (1 weight stream per 8 rows, bit-identical to `M == 1` `qmv_fast`), else
/// loops per row (`M == 1`) so dense BF16/FP32 `Linear` and unsupported/CPU `QuantizedLinear`
/// layers never switch from `gemv`/`qmv` to `gemv_wide`/`steel_gemm`/`qmm_nax`.
@inline(__always)
private func inklingRowExactLinear(
  _ layer: Linear,
  _ x: MLXArray,
  rowExact: Bool,
  shadowRowExact: MLXRowExactQuantizedLinear? = nil
) -> MLXArray {
  let L = x.dim(1)
  guard rowExact, L > 1 else { return layer(x) }
  if let rx = shadowRowExact ?? (layer as? MLXRowExactQuantizedLinear), rx.rowExactRows(x) != nil {
    return rx(x)
  }
  return inklingRowExactApply(x, seqAxis: 1, rowExact: true) { layer($0) }
}

private func inklingMaybeWrapRowExactQuantized(
  _ layer: QuantizedLinear,
  probedShapes: inout [String: Bool]
) -> MLXRowExactQuantizedLinear? {
  guard Device.defaultDevice().deviceType == .gpu,
    MLXRowExactQuantizedMatvec.enabled,
    layer.mode == .affine,
    layer.biases != nil
  else { return nil }
  let (n, k) = layer.shape
  let candidate = MLXRowExactQuantizedLinear(layer, maximumRows: 32)
  guard candidate.rowExactRows(MLXArray.zeros([2, k], dtype: layer.scales.dtype)) != nil else {
    return nil
  }
  let key = "\(n)x\(k)/\(layer.groupSize)/\(layer.bits)/\(layer.scales.dtype)"
  if let cached = probedShapes[key] {
    return cached ? candidate : nil
  }
  let ok = MLXRowExactQuantizedMatvec.probe(candidate, original: layer, rows: 8)
    && MLXRowExactQuantizedMatvec.probe(candidate, original: layer, rows: 2)
  probedShapes[key] = ok
  return ok ? candidate : nil
}

// MARK: - Attention

private final class InklingAttention: Module {
  private final class FusedCache: @unchecked Sendable {
    /// `[qDim + rDim + qDim + numHeads, D]` (and `+ 2 * kvDim` on sliding layers) for plain BF16 `Linear`.
    var fusedWeight: MLXArray?
    /// Fused `QuantizedLinear` (`[Q, R, Gate, Sink(, K, V)]`) for affine `oQ4e-mtp` checkpoints.
    var fusedQuantizedAll: QuantizedLinear?
    var fusedQuantizedQRGS: QuantizedLinear?
    /// Global-layer fused `[k_proj, k_dyn_sconv.weight_proj]` and `[v_proj, v_dyn_sconv.weight_proj]`.
    var fusedGlobalKWeight: MLXArray?
    var fusedGlobalVWeight: MLXArray?
    var fusedGlobalKQuantized: QuantizedLinear?
    var fusedGlobalVQuantized: QuantizedLinear?
    /// Probed single-pass row-exact `o_proj` shadow wrapper for quantized `oQ4e-mtp` verify.
    var rowExactOProj: MLXRowExactQuantizedLinear?
    var fusedIncludesKV: Bool = false
    var zeroSinks: MLXArray?
    var kWeightF32: MLXArray?
    var vWeightF32: MLXArray?
    var qScaleF32: MLXArray?
    var rScaleF32: MLXArray?
    var kParamsF32: MLXArray?
    var vParamsF32: MLXArray?
    var qParamsF32: MLXArray?
    var rParamsF32: MLXArray?
    var relProjTyped: MLXArray?
  }

  let sliding: Bool
  let numHeads: Int
  let numKVHeads: Int
  let headDim: Int
  let dRel: Int
  let slidingWindow: Int
  let sconvKernelSize: Int
  let scaling: Float
  let eps: Float
  let kClipThreshold: Float
  let logScalingNFloor: Int
  let logScalingAlpha: Float
  private let fusedCache = FusedCache()

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "r_proj") var rProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "sink_proj") var sinkProj: Linear
  @ModuleInfo(key: "rel_logits_proj") var relLogitsProj: InklingRelativeLogits
  @ModuleInfo(key: "q_l2_clip") var qL2Clip: InklingScaledL2Clip
  @ModuleInfo(key: "rel_l2_clip") var relL2Clip: InklingScaledL2Clip
  @ModuleInfo(key: "k_sconv") var kSconvStatic: InklingShortConvolution?
  @ModuleInfo(key: "v_sconv") var vSconvStatic: InklingShortConvolution?
  @ModuleInfo(key: "k_dyn_sconv") var kSconvDynamic: InklingDynamicShortConvolution?
  @ModuleInfo(key: "v_dyn_sconv") var vSconvDynamic: InklingDynamicShortConvolution?

  init(_ args: InklingConfiguration, sliding: Bool) {
    self.sliding = sliding
    self.numHeads = sliding ? args.swaAttentionHeads : args.attentionHeads
    self.numKVHeads = sliding ? args.swaKvHeads : args.kvHeads
    self.headDim = sliding ? args.swaHeadDim : args.headDim
    self.dRel = args.dRel
    self.slidingWindow = sliding ? args.slidingWindowSize : 0
    self.sconvKernelSize = args.sconvKernelSize
    self.scaling = Float(1.0 / sqrt(Double(headDim)))
    self.eps = args.rmsNormEps
    self.kClipThreshold = args.qkL2ClipThreshold
    self.logScalingNFloor = args.logScalingNFloor
    self.logScalingAlpha = args.logScalingAlpha

    let dim = args.hiddenSize
    let qDim = numHeads * headDim
    let kvDim = numKVHeads * headDim
    let relExtent = sliding ? args.slidingWindowSize : args.relExtent

    self._qProj.wrappedValue = Linear(dim, qDim, bias: false)
    self._kProj.wrappedValue = Linear(dim, kvDim, bias: false)
    self._vProj.wrappedValue = Linear(dim, kvDim, bias: false)
    self._rProj.wrappedValue = Linear(dim, numHeads * args.dRel, bias: false)
    self._oProj.wrappedValue = Linear(qDim, dim, bias: false)
    self._gateProj.wrappedValue = Linear(dim, qDim, bias: false)
    self._sinkProj.wrappedValue = Linear(dim, numHeads, bias: false)
    self._relLogitsProj.wrappedValue = InklingRelativeLogits(dRel: args.dRel, relExtent: relExtent)
    self._qL2Clip.wrappedValue = InklingScaledL2Clip(numHeads: numHeads, headDim: headDim, threshold: args.qkL2ClipThreshold)
    self._relL2Clip.wrappedValue = InklingScaledL2Clip(numHeads: numHeads, headDim: args.dRel, threshold: args.relL2ClipThreshold)

    if sliding {
      self._kSconvStatic.wrappedValue = InklingShortConvolution(dims: kvDim, kernelSize: args.sconvKernelSize)
      self._vSconvStatic.wrappedValue = InklingShortConvolution(dims: kvDim, kernelSize: args.sconvKernelSize)
      self._kSconvDynamic.wrappedValue = nil
      self._vSconvDynamic.wrappedValue = nil
    } else {
      self._kSconvStatic.wrappedValue = nil
      self._vSconvStatic.wrappedValue = nil
      self._kSconvDynamic.wrappedValue = InklingDynamicShortConvolution(
        dims: kvDim, inputDims: dim, numHeads: numKVHeads, kernelSize: args.sconvKernelSize)
      self._vSconvDynamic.wrappedValue = InklingDynamicShortConvolution(
        dims: kvDim, inputDims: dim, numHeads: numKVHeads, kernelSize: args.sconvKernelSize)
    }
  }

  /// Resolves exact per-slot token positions `kPos` (`[S]` Int32) for `kvCache`, including wrapped
  /// `Inkling2SlidingKVCache` and legacy `RotatingKVCache` rings so relative distances remain exact
  /// past `slidingWindowSize`.
  private static func resolveKeyPositions(kvCache: KVCache?, returnedLength S: Int, fallbackEndPos: Int) -> MLXArray {
    if let slidingCache = kvCache as? Inkling2SlidingKVCache {
      return slidingCache.keyPositions(forReturnedLength: S)
    }
    if let rotating = kvCache as? RotatingKVCache {
      let meta = rotating.metaState
      if meta.count >= 5,
        let keep = Int(meta[0]),
        let offset = Int(meta[3]),
        let idx = Int(meta[4])
      {
        let wrapped = (meta.count >= 7 ? Bool(meta[6]) : nil) ?? (idx < S && offset > idx)
        if wrapped && keep == 0 && S > 0 {
          var positions = [Int32](repeating: 0, count: S)
          for j in 0 ..< S {
            let dist = (idx - 1 - j + S) % S
            positions[j] = Int32(offset - 1 - dist)
          }
          return MLXArray(positions)
        }
      }
    }
    return MLXArray(0 ..< Int32(S)) + Int32(fallbackEndPos - S)
  }

  /// Resolves O(1) ring geometry for GPU kernel K5 (`orvlet_inkling2_relbias_mask_v1`).
  private static func resolveRingMaskGeometry(
    kvCache: KVCache?,
    returnedLength S: Int
  ) -> (isRing: Bool, writeCursor: Int, validCount: Int) {
    if let slidingCache = kvCache as? Inkling2SlidingKVCache {
      return slidingCache.ringMaskGeometry(forReturnedLength: S)
    }
    if let rotating = kvCache as? RotatingKVCache {
      let meta = rotating.metaState
      if meta.count >= 5,
        let keep = Int(meta[0]),
        let offset = Int(meta[3]),
        let idx = Int(meta[4])
      {
        let wrapped = (meta.count >= 7 ? Bool(meta[6]) : nil) ?? (idx < S && offset > idx)
        if wrapped && keep == 0 && S > 0 {
          return (true, idx, S)
        }
      }
    }
    return (false, 0, S)
  }

  func prepareFusedProjections(probedShapes: inout [String: Bool]) {
    var toEval: [MLXArray] = []
    let dt: DType = (qProj as? QuantizedLinear)?.scales.dtype ?? qProj.weight.dtype

    // Pre-cache FP32 K1 weights/scales/params and typed `relLogitsProj.proj` to eliminate ~500
    // per-token casts and tiny allocations across all 48 virtual layer visits.
    if sliding, let ks = kSconvStatic, let vs = vSconvStatic {
      let kw = contiguous(ks.conv1d.weight.squeezed(axis: -1).asType(.float32))
      let vw = contiguous(vs.conv1d.weight.squeezed(axis: -1).asType(.float32))
      let invScale = Float(1.0 / sqrt(5.0))
      let kp = MLXArray([invScale, kClipThreshold, eps, Float(0.0)])
      let vp = MLXArray([invScale, Float(0.0), eps, Float(0.0)])
      fusedCache.kWeightF32 = kw
      fusedCache.vWeightF32 = vw
      fusedCache.kParamsF32 = kp
      fusedCache.vParamsF32 = vp
      toEval.append(contentsOf: [kw, vw, kp, vp])
    } else if !sliding, let kd = kSconvDynamic, let vd = vSconvDynamic {
      let kw = contiguous(kd.staticWeight.transposed().asType(.float32))
      let vw = contiguous(vd.staticWeight.transposed().asType(.float32))
      let invScale = Float(1.0 / 3.0)
      let kp = MLXArray([invScale, kClipThreshold, eps, Float(0.0)])
      let vp = MLXArray([invScale, Float(0.0), eps, Float(0.0)])
      fusedCache.kWeightF32 = kw
      fusedCache.vWeightF32 = vw
      fusedCache.kParamsF32 = kp
      fusedCache.vParamsF32 = vp
      toEval.append(contentsOf: [kw, vw, kp, vp])
    }

    let qs = contiguous(qL2Clip.scale.asType(.float32))
    let rs = contiguous(relL2Clip.scale.asType(.float32))
    let qp = MLXArray([Float(1.0), qL2Clip.threshold, eps, Float(0.0)])
    let rp = MLXArray([Float(1.0), relL2Clip.threshold, eps, Float(0.0)])
    let relP = contiguous(relLogitsProj.proj.asType(dt))
    let zSinks = MLXArray.zeros([numHeads], dtype: dt)
    fusedCache.qScaleF32 = qs
    fusedCache.rScaleF32 = rs
    fusedCache.qParamsF32 = qp
    fusedCache.rParamsF32 = rp
    fusedCache.relProjTyped = relP
    fusedCache.zeroSinks = zSinks
    toEval.append(contentsOf: [qs, rs, qp, rp, relP, zSinks])

    fusedCache.fusedWeight = nil
    fusedCache.fusedQuantizedAll = nil
    fusedCache.fusedQuantizedQRGS = nil
    fusedCache.fusedGlobalKWeight = nil
    fusedCache.fusedGlobalVWeight = nil
    fusedCache.fusedGlobalKQuantized = nil
    fusedCache.fusedGlobalVQuantized = nil
    fusedCache.rowExactOProj = nil
    fusedCache.fusedIncludesKV = false

    if let oQ = oProj as? QuantizedLinear {
      fusedCache.rowExactOProj = inklingMaybeWrapRowExactQuantized(oQ, probedShapes: &probedShapes)
    }

    if type(of: qProj) == Linear.self, qProj.bias == nil,
      type(of: rProj) == Linear.self, rProj.bias == nil,
      type(of: gateProj) == Linear.self, gateProj.bias == nil,
      type(of: sinkProj) == Linear.self, sinkProj.bias == nil
    {
      if sliding,
        type(of: kProj) == Linear.self, kProj.bias == nil,
        type(of: vProj) == Linear.self, vProj.bias == nil
      {
        let w = concatenated([
          qProj.weight,
          rProj.weight.asType(dt),
          gateProj.weight.asType(dt),
          sinkProj.weight.asType(dt),
          kProj.weight.asType(dt),
          vProj.weight.asType(dt),
        ], axis: 0)
        fusedCache.fusedWeight = w
        fusedCache.fusedIncludesKV = true
        toEval.append(w)
      } else {
        let w = concatenated([
          qProj.weight,
          rProj.weight.asType(dt),
          gateProj.weight.asType(dt),
          sinkProj.weight.asType(dt),
        ], axis: 0)
        fusedCache.fusedWeight = w
        fusedCache.fusedIncludesKV = false
        toEval.append(w)
      }
    } else if let qQ = qProj as? QuantizedLinear, qQ.bias == nil,
      let rQ = rProj as? QuantizedLinear, rQ.bias == nil,
      let gQ = gateProj as? QuantizedLinear, gQ.bias == nil,
      let sQ = sinkProj as? QuantizedLinear, sQ.bias == nil,
      qQ.groupSize == rQ.groupSize, qQ.groupSize == gQ.groupSize, qQ.groupSize == sQ.groupSize,
      qQ.bits == rQ.bits, qQ.bits == gQ.bits, qQ.bits == sQ.bits,
      qQ.mode == rQ.mode, qQ.mode == gQ.mode, qQ.mode == sQ.mode
    {
      let qrgsW = concatenated([qQ.weight, rQ.weight, gQ.weight, sQ.weight], axis: 0)
      let qrgsS = concatenated([qQ.scales, rQ.scales, gQ.scales, sQ.scales], axis: 0)
      let qrgsB: MLXArray? = (qQ.biases != nil && rQ.biases != nil && gQ.biases != nil && sQ.biases != nil)
        ? concatenated([qQ.biases!, rQ.biases!, gQ.biases!, sQ.biases!], axis: 0) : nil
      let qrgsRaw = QuantizedLinear(
        weight: qrgsW, bias: nil, scales: qrgsS, biases: qrgsB,
        groupSize: qQ.groupSize, bits: qQ.bits, mode: qQ.mode)
      toEval.append(contentsOf: [qrgsW, qrgsS] + (qrgsB.map { [$0] } ?? []))
      eval([qrgsW, qrgsS] + (qrgsB.map { [$0] } ?? []))
      fusedCache.fusedQuantizedQRGS = inklingMaybeWrapRowExactQuantized(qrgsRaw, probedShapes: &probedShapes) ?? qrgsRaw
      if sliding,
        let kQ = kProj as? QuantizedLinear, kQ.bias == nil,
        let vQ = vProj as? QuantizedLinear, vQ.bias == nil,
        kQ.groupSize == qQ.groupSize, vQ.groupSize == qQ.groupSize,
        kQ.bits == qQ.bits, vQ.bits == qQ.bits,
        kQ.mode == qQ.mode, vQ.mode == qQ.mode
      {
        let allW = concatenated([qrgsW, kQ.weight, vQ.weight], axis: 0)
        let allS = concatenated([qrgsS, kQ.scales, vQ.scales], axis: 0)
        let allB: MLXArray? = (qrgsB != nil && kQ.biases != nil && vQ.biases != nil)
          ? concatenated([qrgsB!, kQ.biases!, vQ.biases!], axis: 0) : nil
        let allRaw = QuantizedLinear(
          weight: allW, bias: nil, scales: allS, biases: allB,
          groupSize: qQ.groupSize, bits: qQ.bits, mode: qQ.mode)
        toEval.append(contentsOf: [allW, allS] + (allB.map { [$0] } ?? []))
        eval([allW, allS] + (allB.map { [$0] } ?? []))
        fusedCache.fusedQuantizedAll = inklingMaybeWrapRowExactQuantized(allRaw, probedShapes: &probedShapes) ?? allRaw
        fusedCache.fusedIncludesKV = true
      }
    }

    // Fuse global-layer `[k_proj, k_dyn_sconv.weight_proj]` and `[v_proj, v_dyn_sconv.weight_proj]`
    // so each global visit runs 2 matmuls instead of 4.
    if !sliding, let kd = kSconvDynamic, let vd = vSconvDynamic {
      if type(of: kProj) == Linear.self, kProj.bias == nil,
        type(of: kd.weightProj) == Linear.self, kd.weightProj.bias == nil
      {
        let w = concatenated([kProj.weight, kd.weightProj.weight.asType(kProj.weight.dtype)], axis: 0)
        fusedCache.fusedGlobalKWeight = w
        toEval.append(w)
      } else if let kQ = kProj as? QuantizedLinear, kQ.bias == nil,
        let kdQ = kd.weightProj as? QuantizedLinear, kdQ.bias == nil,
        kQ.groupSize == kdQ.groupSize, kQ.bits == kdQ.bits, kQ.mode == kdQ.mode
      {
        let kw = concatenated([kQ.weight, kdQ.weight], axis: 0)
        let ks = concatenated([kQ.scales, kdQ.scales], axis: 0)
        let kb: MLXArray? = (kQ.biases != nil && kdQ.biases != nil) ? concatenated([kQ.biases!, kdQ.biases!], axis: 0) : nil
        let fkRaw = QuantizedLinear(
          weight: kw, bias: nil, scales: ks, biases: kb, groupSize: kQ.groupSize, bits: kQ.bits, mode: kQ.mode)
        toEval.append(contentsOf: [kw, ks] + (kb.map { [$0] } ?? []))
        eval([kw, ks] + (kb.map { [$0] } ?? []))
        fusedCache.fusedGlobalKQuantized = inklingMaybeWrapRowExactQuantized(fkRaw, probedShapes: &probedShapes) ?? fkRaw
      }
      if type(of: vProj) == Linear.self, vProj.bias == nil,
        type(of: vd.weightProj) == Linear.self, vd.weightProj.bias == nil
      {
        let w = concatenated([vProj.weight, vd.weightProj.weight.asType(vProj.weight.dtype)], axis: 0)
        fusedCache.fusedGlobalVWeight = w
        toEval.append(w)
      } else if let vQ = vProj as? QuantizedLinear, vQ.bias == nil,
        let vdQ = vd.weightProj as? QuantizedLinear, vdQ.bias == nil,
        vQ.groupSize == vdQ.groupSize, vQ.bits == vdQ.bits, vQ.mode == vdQ.mode
      {
        let vw = concatenated([vQ.weight, vdQ.weight], axis: 0)
        let vs = concatenated([vQ.scales, vdQ.scales], axis: 0)
        let vb: MLXArray? = (vQ.biases != nil && vdQ.biases != nil) ? concatenated([vQ.biases!, vdQ.biases!], axis: 0) : nil
        let fvRaw = QuantizedLinear(
          weight: vw, bias: nil, scales: vs, biases: vb, groupSize: vQ.groupSize, bits: vQ.bits, mode: vQ.mode)
        toEval.append(contentsOf: [vw, vs] + (vb.map { [$0] } ?? []))
        eval([vw, vs] + (vb.map { [$0] } ?? []))
        fusedCache.fusedGlobalVQuantized = inklingMaybeWrapRowExactQuantized(fvRaw, probedShapes: &probedShapes) ?? fvRaw
      }
    }
    eval(toEval)
  }

  func clearFusedProjections() {
    fusedCache.fusedWeight = nil
    fusedCache.fusedQuantizedAll = nil
    fusedCache.fusedQuantizedQRGS = nil
    fusedCache.fusedGlobalKWeight = nil
    fusedCache.fusedGlobalVWeight = nil
    fusedCache.fusedGlobalKQuantized = nil
    fusedCache.fusedGlobalVQuantized = nil
    fusedCache.rowExactOProj = nil
    fusedCache.fusedIncludesKV = false
    fusedCache.zeroSinks = nil
    fusedCache.kWeightF32 = nil
    fusedCache.vWeightF32 = nil
    fusedCache.qScaleF32 = nil
    fusedCache.rScaleF32 = nil
    fusedCache.kParamsF32 = nil
    fusedCache.vParamsF32 = nil
    fusedCache.qParamsF32 = nil
    fusedCache.rParamsF32 = nil
    fusedCache.relProjTyped = nil
  }

  /// Pure functional pre-attention projection + zero-concat K1v2 `sconv` + Q/R clip + `rel_logits`
  /// (safe inside `NativeCompiledDecodeStage` for `L <= 16`).
  func project(
    queryInput: MLXArray,
    keyInput: MLXArray,
    valueInput: MLXArray,
    kPast: MLXArray,
    vPast: MLXArray,
    sharedTau: MLXArray?,
    sameQKVInput: Bool,
    rowExact: Bool = false
  ) -> (
    qT: MLXArray, kT: MLXArray, vT: MLXArray,
    positionBias: MLXArray, gate: MLXArray, sinks: MLXArray,
    kWin: MLXArray, vWin: MLXArray
  ) {
    let B = queryInput.dim(0), L = queryInput.dim(1)
    let dtype = queryInput.dtype
    let qDim = numHeads * headDim
    let rDim = numHeads * dRel
    let kvDim = numKVHeads * headDim
    let qrgsRows = qDim + rDim + qDim + numHeads
    let dynRows = numKVHeads * sconvKernelSize

    let qRaw: MLXArray
    let rRaw: MLXArray
    let gate: MLXArray
    let sinks: MLXArray
    var kRaw: MLXArray
    var vRaw: MLXArray
    var kDynPre: MLXArray? = nil
    var vDynPre: MLXArray? = nil

    if let fusedW = fusedCache.fusedWeight {
      let qInTyped = queryInput.dtype == fusedW.dtype ? queryInput : queryInput.asType(fusedW.dtype)
      if sameQKVInput && fusedCache.fusedIncludesKV {
        let fusedWT = fusedW.transposed()
        let all = inklingRowExactApply(qInTyped, seqAxis: 1, rowExact: rowExact) { matmul($0, fusedWT) }
        qRaw = all[.ellipsis, 0 ..< qDim].reshaped([B, L, numHeads, headDim])
        rRaw = all[.ellipsis, qDim ..< (qDim + rDim)].reshaped([B, L, numHeads, dRel])
        gate = all[.ellipsis, (qDim + rDim) ..< (qDim + rDim + qDim)]
        sinks = all[.ellipsis, (qDim + rDim + qDim) ..< qrgsRows]
        kRaw = all[.ellipsis, qrgsRows ..< (qrgsRows + kvDim)]
        vRaw = all[.ellipsis, (qrgsRows + kvDim) ..< (qrgsRows + 2 * kvDim)]
      } else {
        let qrgsW = fusedCache.fusedIncludesKV ? fusedW[0 ..< qrgsRows] : fusedW
        let qrgsWT = qrgsW.transposed()
        let qrgs = inklingRowExactApply(qInTyped, seqAxis: 1, rowExact: rowExact) { matmul($0, qrgsWT) }
        qRaw = qrgs[.ellipsis, 0 ..< qDim].reshaped([B, L, numHeads, headDim])
        rRaw = qrgs[.ellipsis, qDim ..< (qDim + rDim)].reshaped([B, L, numHeads, dRel])
        gate = qrgs[.ellipsis, (qDim + rDim) ..< (qDim + rDim + qDim)]
        sinks = qrgs[.ellipsis, (qDim + rDim + qDim) ..< qrgsRows]
        if let fkW = fusedCache.fusedGlobalKWeight {
          let kInT = keyInput.dtype == fkW.dtype ? keyInput : keyInput.asType(fkW.dtype)
          let fkWT = fkW.transposed()
          let fk = inklingRowExactApply(kInT, seqAxis: 1, rowExact: rowExact) { matmul($0, fkWT) }
          kRaw = fk[.ellipsis, 0 ..< kvDim]
          kDynPre = fk[.ellipsis, kvDim ..< (kvDim + dynRows)].reshaped([B, L, numKVHeads, sconvKernelSize])
        } else if let fkQ = fusedCache.fusedGlobalKQuantized {
          let fk = inklingRowExactLinear(fkQ, keyInput, rowExact: rowExact)
          kRaw = fk[.ellipsis, 0 ..< kvDim]
          kDynPre = fk[.ellipsis, kvDim ..< (kvDim + dynRows)].reshaped([B, L, numKVHeads, sconvKernelSize])
        } else {
          kRaw = inklingRowExactLinear(kProj, keyInput, rowExact: rowExact)
        }
        if let fvW = fusedCache.fusedGlobalVWeight {
          let vInT = valueInput.dtype == fvW.dtype ? valueInput : valueInput.asType(fvW.dtype)
          let fvWT = fvW.transposed()
          let fv = inklingRowExactApply(vInT, seqAxis: 1, rowExact: rowExact) { matmul($0, fvWT) }
          vRaw = fv[.ellipsis, 0 ..< kvDim]
          vDynPre = fv[.ellipsis, kvDim ..< (kvDim + dynRows)].reshaped([B, L, numKVHeads, sconvKernelSize])
        } else if let fvQ = fusedCache.fusedGlobalVQuantized {
          let fv = inklingRowExactLinear(fvQ, valueInput, rowExact: rowExact)
          vRaw = fv[.ellipsis, 0 ..< kvDim]
          vDynPre = fv[.ellipsis, kvDim ..< (kvDim + dynRows)].reshaped([B, L, numKVHeads, sconvKernelSize])
        } else {
          vRaw = inklingRowExactLinear(vProj, valueInput, rowExact: rowExact)
        }
      }
    } else if sameQKVInput, let qAll = fusedCache.fusedQuantizedAll {
      let all = inklingRowExactLinear(qAll, queryInput, rowExact: rowExact)
      qRaw = all[.ellipsis, 0 ..< qDim].reshaped([B, L, numHeads, headDim])
      rRaw = all[.ellipsis, qDim ..< (qDim + rDim)].reshaped([B, L, numHeads, dRel])
      gate = all[.ellipsis, (qDim + rDim) ..< (qDim + rDim + qDim)]
      sinks = all[.ellipsis, (qDim + rDim + qDim) ..< qrgsRows]
      kRaw = all[.ellipsis, qrgsRows ..< (qrgsRows + kvDim)]
      vRaw = all[.ellipsis, (qrgsRows + kvDim) ..< (qrgsRows + 2 * kvDim)]
    } else if let qQRGS = fusedCache.fusedQuantizedQRGS {
      let qrgs = inklingRowExactLinear(qQRGS, queryInput, rowExact: rowExact)
      qRaw = qrgs[.ellipsis, 0 ..< qDim].reshaped([B, L, numHeads, headDim])
      rRaw = qrgs[.ellipsis, qDim ..< (qDim + rDim)].reshaped([B, L, numHeads, dRel])
      gate = qrgs[.ellipsis, (qDim + rDim) ..< (qDim + rDim + qDim)]
      sinks = qrgs[.ellipsis, (qDim + rDim + qDim) ..< qrgsRows]
      if let fkQ = fusedCache.fusedGlobalKQuantized {
        let fk = inklingRowExactLinear(fkQ, keyInput, rowExact: rowExact)
        kRaw = fk[.ellipsis, 0 ..< kvDim]
        kDynPre = fk[.ellipsis, kvDim ..< (kvDim + dynRows)].reshaped([B, L, numKVHeads, sconvKernelSize])
      } else if let fkW = fusedCache.fusedGlobalKWeight {
        let kInT = keyInput.dtype == fkW.dtype ? keyInput : keyInput.asType(fkW.dtype)
        let fkWT = fkW.transposed()
        let fk = inklingRowExactApply(kInT, seqAxis: 1, rowExact: rowExact) { matmul($0, fkWT) }
        kRaw = fk[.ellipsis, 0 ..< kvDim]
        kDynPre = fk[.ellipsis, kvDim ..< (kvDim + dynRows)].reshaped([B, L, numKVHeads, sconvKernelSize])
      } else {
        kRaw = inklingRowExactLinear(kProj, keyInput, rowExact: rowExact)
      }
      if let fvQ = fusedCache.fusedGlobalVQuantized {
        let fv = inklingRowExactLinear(fvQ, valueInput, rowExact: rowExact)
        vRaw = fv[.ellipsis, 0 ..< kvDim]
        vDynPre = fv[.ellipsis, kvDim ..< (kvDim + dynRows)].reshaped([B, L, numKVHeads, sconvKernelSize])
      } else if let fvW = fusedCache.fusedGlobalVWeight {
        let vInT = valueInput.dtype == fvW.dtype ? valueInput : valueInput.asType(fvW.dtype)
        let fvWT = fvW.transposed()
        let fv = inklingRowExactApply(vInT, seqAxis: 1, rowExact: rowExact) { matmul($0, fvWT) }
        vRaw = fv[.ellipsis, 0 ..< kvDim]
        vDynPre = fv[.ellipsis, kvDim ..< (kvDim + dynRows)].reshaped([B, L, numKVHeads, sconvKernelSize])
      } else {
        vRaw = inklingRowExactLinear(vProj, valueInput, rowExact: rowExact)
      }
    } else {
      kRaw = inklingRowExactLinear(kProj, keyInput, rowExact: rowExact)
      vRaw = inklingRowExactLinear(vProj, valueInput, rowExact: rowExact)
      qRaw = inklingRowExactLinear(qProj, queryInput, rowExact: rowExact).reshaped([B, L, numHeads, headDim])
      rRaw = inklingRowExactLinear(rProj, queryInput, rowExact: rowExact).reshaped([B, L, numHeads, dRel])
      gate = inklingRowExactLinear(gateProj, queryInput, rowExact: rowExact)
      sinks = inklingRowExactLinear(sinkProj, queryInput, rowExact: rowExact)
    }

    let k: MLXArray
    let v: MLXArray
    let kWin: MLXArray
    let vWin: MLXArray
    if sconvKernelSize == 4, sliding, let ks = kSconvStatic, let vs = vSconvStatic {
      let invScale = Float(1.0 / sqrt(5.0))
      let kW = fusedCache.kWeightF32 ?? ks.conv1d.weight.squeezed(axis: -1)
      let vW = fusedCache.vWeightF32 ?? vs.conv1d.weight.squeezed(axis: -1)
      let (kOut, kWOut) = NativeInkling2Kernels.fusedSconvClipNoCat(
        x: kRaw.reshaped([B, L, numKVHeads, headDim]),
        state: kPast.reshaped([B, 3, numKVHeads, headDim]),
        weight: kW, dynamicWeight: nil, tau: nil,
        invConvScale: invScale, threshold: kClipThreshold, eps: eps, isRMSNorm: false,
        precomputedParams: fusedCache.kParamsF32)
      let (vOut, vWOut) = NativeInkling2Kernels.fusedSconvClipNoCat(
        x: vRaw.reshaped([B, L, numKVHeads, headDim]),
        state: vPast.reshaped([B, 3, numKVHeads, headDim]),
        weight: vW, dynamicWeight: nil, tau: nil,
        invConvScale: invScale, threshold: 0, eps: eps, isRMSNorm: true,
        precomputedParams: fusedCache.vParamsF32)
      k = kOut; v = vOut
      kWin = kWOut.reshaped([B, L + 3, kvDim])
      vWin = vWOut.reshaped([B, L + 3, kvDim])
    } else if sconvKernelSize == 4, !sliding, let kd = kSconvDynamic, let vd = vSconvDynamic {
      let invScale = Float(1.0 / 3.0)
      let kDyn = kDynPre ?? inklingRowExactLinear(kd.weightProj, keyInput, rowExact: rowExact).reshaped([B, L, numKVHeads, 4])
      let vDyn = vDynPre ?? inklingRowExactLinear(vd.weightProj, valueInput, rowExact: rowExact).reshaped([B, L, numKVHeads, 4])
      let kStat = fusedCache.kWeightF32 ?? kd.staticWeight.transposed()
      let vStat = fusedCache.vWeightF32 ?? vd.staticWeight.transposed()
      let (kOut, kWOut) = NativeInkling2Kernels.fusedSconvClipNoCat(
        x: kRaw.reshaped([B, L, numKVHeads, headDim]),
        state: kPast.reshaped([B, 3, numKVHeads, headDim]),
        weight: kStat, dynamicWeight: kDyn, tau: nil,
        invConvScale: invScale, threshold: kClipThreshold, eps: eps, isRMSNorm: false,
        precomputedParams: fusedCache.kParamsF32)
      let (vOut, vWOut) = NativeInkling2Kernels.fusedSconvClipNoCat(
        x: vRaw.reshaped([B, L, numKVHeads, headDim]),
        state: vPast.reshaped([B, 3, numKVHeads, headDim]),
        weight: vStat, dynamicWeight: vDyn, tau: nil,
        invConvScale: invScale, threshold: 0, eps: eps, isRMSNorm: true,
        precomputedParams: fusedCache.vParamsF32)
      k = kOut; v = vOut
      kWin = kWOut.reshaped([B, L + 3, kvDim])
      vWin = vWOut.reshaped([B, L + 3, kvDim])
    } else {
      let kConv: MLXArray
      let vConv: MLXArray
      kWin = concatenated([kPast.asType(kRaw.dtype), kRaw], axis: 1)
      vWin = concatenated([vPast.asType(vRaw.dtype), vRaw], axis: 1)
      if sliding, let ks = kSconvStatic, let vs = vSconvStatic {
        (kConv, _) = ks(kRaw, convState: kPast, convCache: nil, streamIndex: 0)
        (vConv, _) = vs(vRaw, convState: vPast, convCache: nil, streamIndex: 1)
      } else if let kd = kSconvDynamic, let vd = vSconvDynamic {
        (kConv, _) = kd(kRaw, dynamicInput: keyInput, convState: kPast, convCache: nil, streamIndex: 0)
        (vConv, _) = vd(vRaw, dynamicInput: valueInput, convState: vPast, convCache: nil, streamIndex: 1)
      } else {
        kConv = kRaw
        vConv = vRaw
      }
      k = inklingL2Clip(kConv.reshaped([B, L, numKVHeads, headDim]), scale: nil, threshold: kClipThreshold, eps: eps)
      v = inklingUnweightedRMSNorm(vConv.reshaped([B, L, numKVHeads, headDim]).asType(.float32), eps: eps).asType(dtype)
    }

    let tauForQR: MLXArray? = sliding ? nil : sharedTau
    let q = NativeInkling2Kernels.fusedSconvClip(
      window: qRaw, weight: nil, dynamicWeight: nil,
      scale: fusedCache.qScaleF32 ?? qL2Clip.scale, tau: tauForQR,
      invConvScale: 1.0, threshold: qL2Clip.threshold, eps: eps, isRMSNorm: false,
      precomputedParams: fusedCache.qParamsF32)
    let r = NativeInkling2Kernels.fusedSconvClip(
      window: rRaw, weight: nil, dynamicWeight: nil,
      scale: fusedCache.rScaleF32 ?? relL2Clip.scale, tau: tauForQR,
      invConvScale: 1.0, threshold: relL2Clip.threshold, eps: eps, isRMSNorm: false,
      precomputedParams: fusedCache.rParamsF32)

    let positionBias: MLXArray
    if let relP = fusedCache.relProjTyped, relP.dtype == r.dtype {
      positionBias = inklingRowExactApply(r, seqAxis: 1, rowExact: rowExact) { matmul($0, relP) }
    } else {
      positionBias = inklingRowExactApply(r, seqAxis: 1, rowExact: rowExact) { relLogitsProj($0) } // [B, L, Hq, R]
    }

    return (
      q.transposed(0, 2, 1, 3),
      k.transposed(0, 2, 1, 3),
      v.transposed(0, 2, 1, 3),
      positionBias,
      gate,
      sinks,
      kWin,
      vWin
    )
  }

  /// Single-row (`L == 1`) attention kernel used identically by plain 1-token decode AND each row
  /// `i in 0..<L` of Row 3285 `verify_attention`, guaranteeing bit-exact attention outputs across
  /// Fast Path A (`bias` + native `sinks` in FP32), `S > R` global 2-pass SDPA (`blocks` constant
  /// for `L = 1`), and CPU reference fallback.
  private func attendSingleRow(
    qT: MLXArray,
    kAll: MLXArray,
    vAll: MLXArray,
    positionBias: MLXArray,
    sinks: MLXArray,
    qStart: Int,
    endPos: Int,
    ringGeom: (isRing: Bool, writeCursor: Int, validCount: Int),
    kvCacheForRing: KVCache?,
    dtype: DType
  ) -> MLXArray {
    let B = qT.dim(0), S = kAll.dim(2)
    if Device.defaultDevice().deviceType == .gpu
      && NativeInkling2Kernels.envFlagNotZero("ORVLET_INKLING2_FUSED_SDPA")
    {
      let R = positionBias.dim(3)
      if B == 1 && !ringGeom.isRing
        && S <= R
        && (slidingWindow == 0 || S <= slidingWindow)
        && NativeInkling2Kernels.envFlagNotZero("ORVLET_INKLING2_ZERO_K5_DECODE")
      {
        let pbTyped = positionBias.dtype == dtype ? positionBias : positionBias.asType(dtype)
        let relMask = pbTyped[0..., 0..., 0..., ..<S][0..., 0..., 0..., .stride(by: -1)].transposed(0, 2, 1, 3)
        let sinks1D = (sinks.dtype == dtype ? sinks : sinks.asType(dtype)).squeezed(axes: [0, 1])
        let sdpaOut = MLXFast.scaledDotProductAttention(
          queries: qT,
          keys: kAll,
          values: vAll,
          scale: scaling,
          mask: .array(relMask),
          sinks: sinks1D
        )
        return sdpaOut.transposed(0, 2, 1, 3)
      }

      let shiftedMask = NativeInkling2Kernels.fusedRelBiasMask(
        positionBias: positionBias,
        sinks: sinks,
        qStart: qStart,
        endPos: endPos,
        slidingWindow: slidingWindow,
        isRing: ringGeom.isRing,
        ringWriteCursor: ringGeom.writeCursor,
        ringValidCount: ringGeom.validCount,
        returnedLength: S,
        outputDType: dtype
      )
      let zeroSinks: MLXArray
      if let cached = fusedCache.zeroSinks, cached.dtype == dtype {
        zeroSinks = cached
      } else {
        let z = MLXArray.zeros([numHeads], dtype: dtype)
        eval(z)
        fusedCache.zeroSinks = z
        zeroSinks = z
      }
      let sdpaOut = MLXFast.scaledDotProductAttention(
        queries: qT,
        keys: kAll,
        values: vAll,
        scale: scaling,
        mask: .array(shiftedMask),
        sinks: zeroSinks
      )
      return sdpaOut.transposed(0, 2, 1, 3)
    }

    let qPos = MLXArray([Int32(qStart)])
    let kPos = Self.resolveKeyPositions(kvCache: kvCacheForRing, returnedLength: S, fallbackEndPos: endPos)
    let kPosRow = kPos.expandedDimensions(axis: 0)
    let distance = qPos.expandedDimensions(axis: -1) - kPosRow // [1, S]
    var visible = logicalAnd(distance .>= MLXArray(Int32(0)), kPosRow .>= MLXArray(Int32(0)))
    if slidingWindow > 0 {
      visible = logicalAnd(visible, distance .< MLXArray(Int32(slidingWindow)))
    }
    let R = positionBias.dim(-1)
    let clippedDist = clip(distance, min: Int32(0), max: Int32(R - 1))
    let distBroadcast = broadcast(clippedDist.reshaped([1, 1, 1, S]), to: [B, numHeads, 1, S])
    let biasGathered = takeAlong(positionBias.transposed(0, 2, 1, 3), distBroadcast, axis: -1)
    let inRange = distance.reshaped([1, 1, 1, S]) .< MLXArray(Int32(R))
    let bias = which(inRange, biasGathered.asType(.float32), MLXArray(Float(0.0)))
    let negInf = MLXArray(-Float.infinity)
    let maskF32 = which(visible.reshaped([1, 1, 1, S]), bias, negInf)
    let repeats = numHeads / numKVHeads
    let qGrouped = qT.asType(.float32).reshaped([B, numKVHeads, repeats, 1, headDim])
    let kGrouped = kAll.asType(.float32).expandedDimensions(axis: 2)
    let vGrouped = vAll.asType(.float32).expandedDimensions(axis: 2)
    let scores = matmul(qGrouped, kGrouped.swappedAxes(-1, -2)) * scaling
      + maskF32.reshaped([B, numKVHeads, repeats, 1, S])
    let sinksGrouped = sinks.asType(.float32).transposed(0, 2, 1).reshaped([B, numKVHeads, repeats, 1, 1])
    let combined = concatenated([scores, sinksGrouped], axis: -1)
    let probs = softmax(combined, axis: -1, precise: true)[.ellipsis, ..<S]
    return matmul(probs, vGrouped).reshaped([B, numHeads, 1, headDim]).transposed(0, 2, 1, 3)
  }

  /// Stateful KV cache update + attention (runs outside `NativeCompiledDecodeStage`):
  /// - `L == 1` or Row 3285 `rowExact && L > 1` (`verify_attention`): per-row exact `attendSingleRow`
  ///   so every verify row slices its exact `L == 1` causal/SWA KV horizon and runs identical SDPA.
  /// - `L >= 32` prefill (`D in {64, 128}`): opt-in K8 tiled banded FlashAttention.
  /// - General prefill (`L > 1, !rowExact`): K5 + `MLXFast.scaledDotProductAttention`.
  func attend(
    qT: MLXArray,
    kT: MLXArray,
    vT: MLXArray,
    positionBias: MLXArray,
    sinks: MLXArray,
    kvCache: KVCache?,
    dtype: DType,
    rowExact: Bool = false
  ) -> MLXArray {
    let B = qT.dim(0), L = qT.dim(2)
    var kAll = kT
    var vAll = vT
    if let kvCache {
      (kAll, vAll) = kvCache.update(keys: kAll, values: vAll)
    }

    let S = kAll.dim(2)
    let endPos = kvCache?.offset ?? L
    let ringGeom = Self.resolveRingMaskGeometry(kvCache: kvCache, returnedLength: S)

    if L == 1 {
      return attendSingleRow(
        qT: qT, kAll: kAll, vAll: vAll, positionBias: positionBias, sinks: sinks,
        qStart: endPos - 1, endPos: endPos, ringGeom: ringGeom, kvCacheForRing: kvCache, dtype: dtype)
    }

    // Row 3285 per-row verify attention (`verify_attention`): each verify row `i in 0..<L` sees the
    // exact same KV slice, relative-bias mask, native FP32 sinks, and 1-query SDPA kernel as plain
    // 1-token decode.
    if rowExact {
      var rowOuts: [MLXArray] = []
      rowOuts.reserveCapacity(L)
      for i in 0 ..< L {
        let qRow = qT[0..., 0..., i ..< (i + 1), 0...]
        let pbRow = positionBias[0..., i ..< (i + 1), 0..., 0...]
        let sinkRow = sinks[0..., i ..< (i + 1), 0...]
        let rowEndPos = endPos - L + 1 + i
        if !ringGeom.isRing {
          let rowEnd = S - L + 1 + i
          let rowStart = slidingWindow > 0 ? max(0, rowEnd - slidingWindow) : 0
          let kRow = kAll[0..., 0..., rowStart ..< rowEnd, 0...]
          let vRow = vAll[0..., 0..., rowStart ..< rowEnd, 0...]
          let rowLen = rowEnd - rowStart
          rowOuts.append(attendSingleRow(
            qT: qRow, kAll: kRow, vAll: vRow, positionBias: pbRow, sinks: sinkRow,
            qStart: rowEndPos - 1, endPos: rowEndPos,
            ringGeom: (false, 0, rowLen), kvCacheForRing: nil, dtype: dtype))
        } else {
          rowOuts.append(attendSingleRow(
            qT: qRow, kAll: kAll, vAll: vAll, positionBias: pbRow, sinks: sinkRow,
            qStart: rowEndPos - 1, endPos: endPos,
            ringGeom: ringGeom, kvCacheForRing: kvCache, dtype: dtype))
        }
      }
      return concatenated(rowOuts, axis: 1)
    }

    if Device.defaultDevice().deviceType == .gpu
      && NativeInkling2Kernels.envFlagNotZero("ORVLET_INKLING2_FUSED_SDPA")
    {
      // Fast Path B: L >= 32 prefill -> K8 tiled banded FlashAttention (0 DRAM mask bytes, O(WINDOW) loop).
      if L >= 32,
        let flashOut = NativeInkling2Kernels.flashBandedAttention(
          queries: qT,
          keys: kAll,
          values: vAll,
          positionBias: positionBias,
          sinks: sinks,
          scale: scaling,
          qStart: endPos - L,
          endPos: endPos,
          slidingWindow: slidingWindow,
          isRing: ringGeom.isRing,
          ringWriteCursor: ringGeom.writeCursor,
          ringValidCount: ringGeom.validCount
        )
      {
        return flashOut.transposed(0, 2, 1, 3)
      }

      // Path C: K5 relative-bias + ring/SWA mask + zero-sink SDPA identity.
      let shiftedMask = NativeInkling2Kernels.fusedRelBiasMask(
        positionBias: positionBias,
        sinks: sinks,
        qStart: endPos - L,
        endPos: endPos,
        slidingWindow: slidingWindow,
        isRing: ringGeom.isRing,
        ringWriteCursor: ringGeom.writeCursor,
        ringValidCount: ringGeom.validCount,
        returnedLength: S,
        outputDType: dtype
      )
      let zeroSinks: MLXArray
      if let cached = fusedCache.zeroSinks, cached.dtype == dtype {
        zeroSinks = cached
      } else {
        let z = MLXArray.zeros([numHeads], dtype: dtype)
        eval(z)
        fusedCache.zeroSinks = z
        zeroSinks = z
      }
      let sdpaOut = MLXFast.scaledDotProductAttention(
        queries: qT,
        keys: kAll,
        values: vAll,
        scale: scaling,
        mask: .array(shiftedMask),
        sinks: zeroSinks
      )
      return sdpaOut.transposed(0, 2, 1, 3)
    }

    let qPos = MLXArray(0 ..< Int32(L)) + Int32(endPos - L) // [L]
    let kPos = Self.resolveKeyPositions(kvCache: kvCache, returnedLength: S, fallbackEndPos: endPos) // [S]
    let kPosRow = kPos.expandedDimensions(axis: 0)
    let distance = qPos.expandedDimensions(axis: -1) - kPosRow // [L, S]
    var visible = logicalAnd(distance .>= MLXArray(Int32(0)), kPosRow .>= MLXArray(Int32(0)))
    if slidingWindow > 0 {
      visible = logicalAnd(visible, distance .< MLXArray(Int32(slidingWindow)))
    }
    let R = positionBias.dim(-1)
    let clippedDist = clip(distance, min: Int32(0), max: Int32(R - 1))
    let distBroadcast = broadcast(clippedDist.reshaped([1, 1, L, S]), to: [B, numHeads, L, S])
    let biasGathered = takeAlong(positionBias.transposed(0, 2, 1, 3), distBroadcast, axis: -1)
    let inRange = distance.reshaped([1, 1, L, S]) .< MLXArray(Int32(R))
    let bias = which(inRange, biasGathered.asType(.float32), MLXArray(Float(0.0)))
    let negInf = MLXArray(-Float.infinity)
    let maskF32 = which(visible.reshaped([1, 1, L, S]), bias, negInf)
    let repeats = numHeads / numKVHeads
    let qGrouped = qT.asType(.float32).reshaped([B, numKVHeads, repeats, L, headDim])
    let kGrouped = kAll.asType(.float32).expandedDimensions(axis: 2)
    let vGrouped = vAll.asType(.float32).expandedDimensions(axis: 2)
    let scores = matmul(qGrouped, kGrouped.swappedAxes(-1, -2)) * scaling
      + maskF32.reshaped([B, numKVHeads, repeats, L, S])
    let sinksGrouped = sinks.asType(.float32).transposed(0, 2, 1).reshaped([B, numKVHeads, repeats, L, 1])
    let combined = concatenated([scores, sinksGrouped], axis: -1)
    let probs = softmax(combined, axis: -1, precise: true)[.ellipsis, ..<S]
    return matmul(probs, vGrouped).reshaped([B, numHeads, L, headDim]).transposed(0, 2, 1, 3)
  }

  /// Pure functional output gate + `o_proj` (safe inside `NativeCompiledDecodeStage`).
  func output(attended: MLXArray, gate: MLXArray, rowExact: Bool = false) -> MLXArray {
    let B = gate.dim(0), L = gate.dim(1)
    let gated = attended.reshaped([B, L, -1]) * sigmoid(gate)
    let typed = gated.dtype == gate.dtype ? gated : gated.asType(gate.dtype)
    return inklingRowExactLinear(oProj, typed, rowExact: rowExact, shadowRowExact: fusedCache.rowExactOProj)
  }

  func callAsFunction(
    queryInput: MLXArray,
    keyInput: MLXArray,
    valueInput: MLXArray,
    kvCache: KVCache?,
    convStates: inout [MLXArray?],
    convCache: Inkling2ConvStreamCache? = nil,
    sameQKVInput: Bool = false,
    sharedTau: MLXArray? = nil
  ) -> MLXArray {
    let B = queryInput.dim(0), L = queryInput.dim(1)
    let dtype = queryInput.dtype
    let kvDim = numKVHeads * headDim
    let lag = sconvKernelSize - 1
    let kPast = convStates[0].map { $0.dtype == dtype ? $0 : $0.asType(dtype) }
      ?? MLXArray.zeros([B, lag, kvDim], dtype: dtype)
    let vPast = convStates[1].map { $0.dtype == dtype ? $0 : $0.asType(dtype) }
      ?? MLXArray.zeros([B, lag, kvDim], dtype: dtype)
    let tau: MLXArray?
    if !sliding {
      if let sharedTau {
        tau = sharedTau
      } else {
        let prevOffset = kvCache?.offset ?? 0
        if prevOffset + L > logScalingNFloor {
          if L <= 64 {
            let nFloor = Float(logScalingNFloor)
            var vals = [Float](repeating: 1.0, count: L)
            for i in 0 ..< L {
              let ratio = max(Float(prevOffset + i + 1) / nFloor, 1.0)
              vals[i] = 1.0 + logScalingAlpha * Foundation.log(ratio)
            }
            tau = MLXArray(vals)
          } else {
            let positions = (MLXArray(0 ..< L).asType(.float32) + Float(prevOffset))
            tau = 1.0 + logScalingAlpha * log(maximum((positions + 1.0) / Float(logScalingNFloor), MLXArray(Float(1.0))))
          }
        } else {
          tau = nil
        }
      }
    } else {
      tau = nil
    }
    let proj = project(
      queryInput: queryInput, keyInput: keyInput, valueInput: valueInput,
      kPast: kPast, vPast: vPast, sharedTau: tau, sameQKVInput: sameQKVInput)
    convCache?.recordVerifyWindow(proj.kWin, stream: 0)
    convCache?.recordVerifyWindow(proj.vWin, stream: 1)
    convStates[0] = proj.kWin[0..., (proj.kWin.dim(1) - lag)..., 0...]
    convStates[1] = proj.vWin[0..., (proj.vWin.dim(1) - lag)..., 0...]
    let attended = attend(
      qT: proj.qT, kT: proj.kT, vT: proj.vT,
      positionBias: proj.positionBias, sinks: proj.sinks,
      kvCache: kvCache, dtype: dtype)
    return output(attended: attended, gate: proj.gate)
  }
}

// MARK: - MoE & Block Attention Residuals

private final class InklingTopKRouter: Module {
  private final class FusedCache: @unchecked Sendable {
    var weightF32: MLXArray?
    var scoreBiasF32: MLXArray?
  }

  let topK: Int
  let routeScale: Float
  private let fusedCache = FusedCache()
  var weight: MLXArray
  @ModuleInfo(key: "e_score_correction_bias") var scoreBias: MLXArray

  init(_ args: InklingConfiguration) {
    self.topK = args.expertsPerToken
    self.routeScale = args.routeScale
    self.weight = MLXArray.zeros([args.numRoutedExperts, args.hiddenSize], dtype: .float32)
    self._scoreBias.wrappedValue = MLXArray.zeros([args.numRoutedExperts], dtype: .float32)
  }

  func prepareFusedProjections() {
    // Store contiguous `[E, D]` so `matmul(h, w.transposed())` sets `transpose_b = true` and
    // dispatches MLX's coalesced `gemv` (`transpose_mat = false`) instead of strided `gemv_t`.
    let w = contiguous(weight.asType(.float32))
    let sb = contiguous(scoreBias.asType(.float32))
    eval(w, sb)
    fusedCache.weightF32 = w
    fusedCache.scoreBiasF32 = sb
  }

  func clearFusedProjections() {
    fusedCache.weightF32 = nil
    fusedCache.scoreBiasF32 = nil
  }

  func callAsFunction(_ hiddenStates: MLXArray, rowExact: Bool = false) -> (indices: MLXArray, weights: MLXArray) {
    let w = fusedCache.weightF32 ?? weight.asType(.float32)
    let sb = fusedCache.scoreBiasF32 ?? scoreBias.asType(.float32)
    let hF32 = hiddenStates.dtype == .float32 ? hiddenStates : hiddenStates.asType(.float32)
    let wT = w.transposed()
    let logits = inklingRowExactApply(hF32, seqAxis: 1, rowExact: rowExact) { matmul($0, wT) }
    return NativeHotPathTopKRouter.route(
      logits: logits, bias: sb, topK: topK,
      scoreMode: .sigmoid, normalize: true, routeScale: routeScale)
  }
}

final class InklingExperts: Module {
  let gateSoftcap: Float?
  let upSoftcap: Float?
  @ModuleInfo(key: "gate_up_proj") var gateUpProj: SwitchLinear
  @ModuleInfo(key: "down_proj") var downProj: SwitchLinear

  init(_ args: InklingConfiguration) {
    self.gateSoftcap = args.mlpGateSoftcap
    self.upSoftcap = args.mlpUpSoftcap
    self._gateUpProj.wrappedValue = SwitchLinear(
      inputDims: args.hiddenSize, outputDims: 2 * args.intermediateSize, numExperts: args.numRoutedExperts, bias: false)
    self._downProj.wrappedValue = SwitchLinear(
      inputDims: args.intermediateSize, outputDims: args.hiddenSize, numExperts: args.numRoutedExperts, bias: false)
  }

  func callAsFunction(_ x: MLXArray, indices: MLXArray, weights: MLXArray, rowExact: Bool = false) -> MLXArray {
    // `gate_up_proj` is stored de-interleaved as `[gate_0 ..< gate_I, up_0 ..< up_I]`
    // (`sanitize` de-interleaves HF `w13_weight` along axis 1 without repacking).
    NativeInkling2Kernels.executeMoE(
      x: x, indices: indices, weights: weights,
      gateUpProj: gateUpProj, downProj: downProj,
      gateSoftcap: gateSoftcap, upSoftcap: upSoftcap, interleaved: false, rowExact: rowExact)
  }
}

private final class InklingSparseMoeBlock: Module, UnaryLayer {
  let gate: InklingTopKRouter
  let experts: InklingExperts

  init(_ args: InklingConfiguration) {
    self.gate = InklingTopKRouter(args)
    self.experts = InklingExperts(args)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    callAsFunction(x, rowExact: false)
  }

  func callAsFunction(_ x: MLXArray, rowExact: Bool) -> MLXArray {
    let (indices, weights) = gate(x, rowExact: rowExact)
    return experts(x, indices: indices, weights: weights, rowExact: rowExact)
  }
}

private final class InklingDenseMLP: Module, UnaryLayer {
  let gateSoftcap: Float?
  let upSoftcap: Float?
  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "up_proj") var upProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear

  init(_ args: InklingConfiguration) {
    self.gateSoftcap = args.mlpGateSoftcap
    self.upSoftcap = args.mlpUpSoftcap
    let inter = args.denseIntermediateSize
    self._gateProj.wrappedValue = Linear(args.hiddenSize, inter, bias: false)
    self._upProj.wrappedValue = Linear(args.hiddenSize, inter, bias: false)
    self._downProj.wrappedValue = Linear(inter, args.hiddenSize, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    callAsFunction(x, rowExact: false)
  }

  func callAsFunction(_ x: MLXArray, rowExact: Bool) -> MLXArray {
    let g = inklingRowExactLinear(gateProj, x, rowExact: rowExact)
    let u = inklingRowExactLinear(upProj, x, rowExact: rowExact)
    let act = inklingSoftcappedSwiGLU(gate: g, up: u, gateSoftcap: gateSoftcap, upSoftcap: upSoftcap)
    return inklingRowExactLinear(downProj, act, rowExact: rowExact)
  }
}

private final class InklingBlockAttentionResidual: Module {
  var query: MLXArray

  init(dims: Int, numQueries: Int = 1) {
    self.query = numQueries == 1
      ? MLXArray.zeros([dims], dtype: .float32)
      : MLXArray.zeros([numQueries, dims], dtype: .float32)
  }

  func callAsFunction(blockStates: MLXArray?, partialBlockStates: MLXArray) -> MLXArray {
    let dims = partialBlockStates.dim(-1)
    return inklingDepthAttention(blockStates: blockStates, partialBlockStates: partialBlockStates, query: query.reshaped([-1, dims]))
  }

  func callAsFunction(blocks: [MLXArray], partialBlockStates: MLXArray) -> MLXArray {
    let dims = partialBlockStates.dim(-1)
    return NativeInkling2Kernels.fusedAttnResMixDirect(
      blocks: blocks, partialBlockStates: partialBlockStates, query: query.reshaped([-1, dims]))
  }
}

private final class InklingMessageGate: Module {
  private final class FusedCache: @unchecked Sendable {
    var downWeight: MLXArray?
    var fgWeight: MLXArray?
  }

  let eps: Float
  private let fusedCache = FusedCache()
  @ModuleInfo(key: "down_proj") var downProj: Linear
  @ModuleInfo(key: "forget_gate_proj") var forgetGateProj: Linear
  @ModuleInfo(key: "message_gate_proj") var messageGateProj: Linear

  init(dims: Int, rank: Int, eps: Float = 1e-6) {
    self.eps = eps
    self._downProj.wrappedValue = Linear(2 * dims, rank, bias: false)
    self._forgetGateProj.wrappedValue = Linear(rank, dims, bias: false)
    self._messageGateProj.wrappedValue = Linear(rank, dims, bias: false)
  }

  func prepareFusedProjections() {
    guard type(of: downProj) == Linear.self, downProj.bias == nil,
      type(of: forgetGateProj) == Linear.self, forgetGateProj.bias == nil,
      type(of: messageGateProj) == Linear.self, messageGateProj.bias == nil
    else {
      fusedCache.downWeight = nil
      fusedCache.fgWeight = nil
      return
    }
    // Keep contiguous `[N, K]` layout (`[r, 2*D]` and `[2*D, r]`) so decode `matmul(x, w.transposed())`
    // hits MLX's coalesced `gemv` (`transpose_b = true -> transpose_mat = false`) instead of `gemv_t`.
    let downW = contiguous(downProj.weight) // [r, 2*D]
    let fgDT = forgetGateProj.weight.dtype
    let fgW = contiguous(
      concatenated([forgetGateProj.weight, messageGateProj.weight.asType(fgDT)], axis: 0)) // [2*D, r]
    eval(downW, fgW)
    fusedCache.downWeight = downW
    fusedCache.fgWeight = fgW
  }

  func clearFusedProjections() {
    fusedCache.downWeight = nil
    fusedCache.fgWeight = nil
  }

  func callAsFunction(
    _ hiddenStates: MLXArray, message: MLXArray, mStride: Int = 1, mOffset: Int = 0, rowExact: Bool = false
  ) -> MLXArray {
    if let downW = fusedCache.downWeight, let fgW = fusedCache.fgWeight {
      let B = hiddenStates.dim(0), L = hiddenStates.dim(1), D = hiddenStates.dim(2)
      let cat = NativeInkling2Kernels.fusedMessageGatePrep(
        x: hiddenStates, messages: message, streams: 1, xShared: true,
        mStride: mStride, mOffset: mOffset, eps: eps, outputDType: downW.dtype
      ).squeezed(axis: 0) // [B*L, 2*D]
      let downWT = downW.transposed()
      let bottleneck = inklingRowExactApply(cat, seqAxis: 0, rowExact: rowExact) { matmul($0, downWT) } // [B*L, r]
      let bnTyped = bottleneck.dtype == fgW.dtype ? bottleneck : bottleneck.asType(fgW.dtype)
      let fgWT = fgW.transposed()
      let fg = inklingRowExactApply(bnTyped, seqAxis: 0, rowExact: rowExact) { matmul($0, fgWT) } // [B*L, 2*D]
      return NativeInkling2Kernels.fusedMessageGateCombinePacked(
        x: hiddenStates, messages: message, fgPacked: fg.expandedDimensions(axis: 0),
        streams: 1, xShared: true, mStride: mStride, mOffset: mOffset
      ).reshaped([B, L, D])
    }
    let mSlice = mStride == 1 ? message : message[.ellipsis, mOffset, 0...]
    let cat = concatenated([
      inklingUnweightedRMSNorm(hiddenStates.asType(.float32), eps: eps),
      inklingUnweightedRMSNorm(mSlice.asType(.float32), eps: eps),
    ], axis: -1)
    let bottleneck = inklingRowExactLinear(downProj, cat.asType(downProj.weight.dtype), rowExact: rowExact)
    let forgetRaw = inklingRowExactLinear(forgetGateProj, bottleneck.asType(forgetGateProj.weight.dtype), rowExact: rowExact)
    let gainRaw = inklingRowExactLinear(messageGateProj, bottleneck.asType(messageGateProj.weight.dtype), rowExact: rowExact)
    return NativeInkling2Kernels.fusedMessageGateCombine(
      x: hiddenStates, message: mSlice, forgetRaw: forgetRaw, gainRaw: gainRaw)
  }
}

private final class InklingMessageInput: Module {
  var query: MLXArray

  init(dims: Int, numLoopedLayers: Int) {
    self.query = MLXArray.zeros([numLoopedLayers, 4, dims], dtype: .float32)
  }

  func callAsFunction(bankBlocks: MLXArray?, bankPartial: MLXArray, loopLayerIdx: Int) -> MLXArray {
    inklingDepthAttention(blockStates: bankBlocks, partialBlockStates: bankPartial, query: query[loopLayerIdx])
  }

  /// Batches cross-pass depth attention across ALL looped core layers in one single K3aDirect call
  /// (`[B, L, numLoopedLayers, 4, D]`) with zero bank concats/transposes.
  func allLayers(bankBlocks: [MLXArray], bankPartial: MLXArray) -> MLXArray {
    let numLooped = query.dim(0)
    let dims = query.dim(2)
    let B = bankPartial.dim(0), L = bankPartial.dim(1)
    let flat = NativeInkling2Kernels.fusedAttnResMixDirect(
      blocks: bankBlocks, partialBlockStates: bankPartial, query: query.reshaped([numLooped * 4, dims]))
    return flat.reshaped([B, L, numLooped, 4, dims])
  }
}

// MARK: - Decoder Layer & Text Backbone

private final class InklingDecoderLayer: Module {
  private struct PreVariant: Hashable, Sendable {
    let batch: Int
    let length: Int
    let blockCount: Int
    let hasMessages: Bool
    let hasTau: Bool
    let actDType: String
    let rowExact: Bool
  }

  private struct PostVariant: Hashable, Sendable {
    let batch: Int
    let length: Int
    let nextBlockCount: Int
    let hasMessages: Bool
    let actDType: String
    let rowExact: Bool
  }

  private final class FusedCache: @unchecked Sendable {
    let inputNorm = NativeFP32NormWeightCache()
    let qInputNorm = NativeFP32NormWeightCache()
    let kInputNorm = NativeFP32NormWeightCache()
    let vInputNorm = NativeFP32NormWeightCache()
    let postAttnNorm = NativeFP32NormWeightCache()
    /// 3-way batched QKV `MessageGate` weights in contiguous `[3, N, K]` layout (`[3, r, 2*D]`
    /// and `[3, 2*D, r]`) so decode `matmul` dispatches coalesced `gemv` via `.swappedAxes(-1, -2)`.
    var qkvDownWeight: MLXArray?
    var qkvFGWeight: MLXArray?
    let preStage = NativeCompiledDecodeStage<PreVariant>(maxEntries: 32)
    let postStage = NativeCompiledDecodeStage<PostVariant>(maxEntries: 32)
  }

  let isSliding: Bool
  let isBlockBoundary: Bool
  let usesAttnRes: Bool
  let eps: Float
  private let fusedCache = FusedCache()

  @ModuleInfo(key: "self_attn") var selfAttn: InklingAttention
  @ModuleInfo(key: "attention_input") var attentionInput: InklingBlockAttentionResidual?
  @ModuleInfo(key: "mlp_input") var mlpInput: InklingBlockAttentionResidual?
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm?
  @ModuleInfo(key: "q_input_layernorm") var qInputLayerNorm: RMSNorm?
  @ModuleInfo(key: "k_input_layernorm") var kInputLayerNorm: RMSNorm?
  @ModuleInfo(key: "v_input_layernorm") var vInputLayerNorm: RMSNorm?
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_convolution") var postAttentionConvolution: InklingShortConvolution
  @ModuleInfo(key: "post_mlp_convolution") var postMLPConvolution: InklingShortConvolution
  @ModuleInfo(key: "mlp") var sparseMLP: InklingSparseMoeBlock?
  @ModuleInfo(key: "dense_mlp") var denseMLP: InklingDenseMLP?
  @ModuleInfo(key: "q_message_gate") var qMessageGate: InklingMessageGate?
  @ModuleInfo(key: "k_message_gate") var kMessageGate: InklingMessageGate?
  @ModuleInfo(key: "v_message_gate") var vMessageGate: InklingMessageGate?
  @ModuleInfo(key: "mlp_message_gate") var mlpMessageGate: InklingMessageGate?

  init(_ args: InklingConfiguration, layerIdx: Int) {
    let dims = args.hiddenSize
    self.isSliding = args.localLayerIDs.contains(layerIdx)
    self.usesAttnRes = args.layersPerAttnResBlock > 0
    self.isBlockBoundary = usesAttnRes && (layerIdx % args.layersPerAttnResBlock == 0)
    self.eps = args.rmsNormEps

    self._selfAttn.wrappedValue = InklingAttention(args, sliding: isSliding)
    if usesAttnRes {
      self._attentionInput.wrappedValue = layerIdx > 0
        ? InklingBlockAttentionResidual(dims: dims, numQueries: isSliding ? 1 : 3)
        : nil
      self._mlpInput.wrappedValue = InklingBlockAttentionResidual(dims: dims, numQueries: 1)
    } else {
      self._attentionInput.wrappedValue = nil
      self._mlpInput.wrappedValue = nil
    }

    if isSliding {
      self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: dims, eps: args.rmsNormEps)
      self._qInputLayerNorm.wrappedValue = nil
      self._kInputLayerNorm.wrappedValue = nil
      self._vInputLayerNorm.wrappedValue = nil
    } else {
      self._inputLayerNorm.wrappedValue = nil
      self._qInputLayerNorm.wrappedValue = RMSNorm(dimensions: dims, eps: args.rmsNormEps)
      self._kInputLayerNorm.wrappedValue = RMSNorm(dimensions: dims, eps: args.rmsNormEps)
      self._vInputLayerNorm.wrappedValue = RMSNorm(dimensions: dims, eps: args.rmsNormEps)
    }

    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: dims, eps: args.rmsNormEps)
    self._postAttentionConvolution.wrappedValue = InklingShortConvolution(dims: dims, kernelSize: args.sconvKernelSize)
    self._postMLPConvolution.wrappedValue = InklingShortConvolution(dims: dims, kernelSize: args.sconvKernelSize)

    if layerIdx < args.denseMLPIdx {
      self._sparseMLP.wrappedValue = nil
      self._denseMLP.wrappedValue = InklingDenseMLP(args)
    } else {
      self._sparseMLP.wrappedValue = InklingSparseMoeBlock(args)
      self._denseMLP.wrappedValue = nil
    }

    if let loop = args.loopConfig, loop.coreRange.contains(layerIdx) {
      self._qMessageGate.wrappedValue = InklingMessageGate(dims: dims, rank: loop.gateRank, eps: args.rmsNormEps)
      self._kMessageGate.wrappedValue = InklingMessageGate(dims: dims, rank: loop.gateRank, eps: args.rmsNormEps)
      self._vMessageGate.wrappedValue = InklingMessageGate(dims: dims, rank: loop.gateRank, eps: args.rmsNormEps)
      self._mlpMessageGate.wrappedValue = InklingMessageGate(dims: dims, rank: loop.gateRank, eps: args.rmsNormEps)
    } else {
      self._qMessageGate.wrappedValue = nil
      self._kMessageGate.wrappedValue = nil
      self._vMessageGate.wrappedValue = nil
      self._mlpMessageGate.wrappedValue = nil
    }
  }

  private func runBatchedQKVMessageGates(
    x: MLXArray,
    xShared: Bool,
    messages: MLXArray,
    downW: MLXArray,
    fgW: MLXArray,
    rowExact: Bool
  ) -> MLXArray {
    // Zero-copy K3c + 2 coalesced `gemv`/`steel` matmuls + K3d: reads `x` (`[B, L, D]` when
    // `xShared`, else `[B, L, 3, D]`) and `messages` (`[B, L, 4, D]`, streams `0..<3`) directly.
    let B = x.dim(0), L = x.dim(1), D = x.dim(-1)
    let cat = NativeInkling2Kernels.fusedMessageGatePrep(
      x: x, messages: messages, streams: 3, xShared: xShared,
      mStride: 4, mOffset: 0, eps: eps, outputDType: downW.dtype) // [3, B*L, 2*D]
    let downWT = downW.swappedAxes(-1, -2)
    let bottleneck = inklingRowExactApply(cat, seqAxis: 1, rowExact: rowExact) { matmul($0, downWT) } // [3, B*L, r]
    let bnTyped = bottleneck.dtype == fgW.dtype ? bottleneck : bottleneck.asType(fgW.dtype)
    let fgWT = fgW.swappedAxes(-1, -2)
    let fg = inklingRowExactApply(bnTyped, seqAxis: 1, rowExact: rowExact) { matmul($0, fgWT) } // [3, B*L, 2*D]
    return NativeInkling2Kernels.fusedMessageGateCombinePacked(
      x: x, messages: messages, fgPacked: fg,
      streams: 3, xShared: xShared, mStride: 4, mOffset: 0
    ).reshaped([3, B, L, D])
  }

  private func runPreStage(
    hiddenStates: MLXArray,
    kPast: MLXArray,
    vPast: MLXArray,
    blocks: [MLXArray],
    messages: MLXArray?,
    sharedTau: MLXArray?,
    rowExact: Bool
  ) -> [MLXArray] {
    let dtype = hiddenStates.dtype
    let normedResidual = inklingUnweightedRMSNorm(hiddenStates.asType(.float32), eps: eps)
    let attnInputs = attentionInput?(blocks: blocks, partialBlockStates: normedResidual)

    var qIn: MLXArray
    var kIn: MLXArray
    var vIn: MLXArray
    if isSliding {
      let base = attnInputs?[.ellipsis, 0, 0...] ?? hiddenStates
      // Parity Gotcha #6: on looped passes 1 & 2 (`messages != nil`), local core layers split
      // into 3 distinct controller streams (`attn`, `k`, `v`), each normalized by `input_layernorm`.
      if let messages, let qg = qMessageGate, let kg = kMessageGate, let vg = vMessageGate {
        if let downW = fusedCache.qkvDownWeight, let fgW = fusedCache.qkvFGWeight {
          let combined = runBatchedQKVMessageGates(
            x: base, xShared: true, messages: messages, downW: downW, fgW: fgW, rowExact: rowExact)
          let normed = fusedCache.inputNorm.apply(inputLayerNorm, to: combined).asType(dtype)
          qIn = normed[0]; kIn = normed[1]; vIn = normed[2]
        } else {
          qIn = fusedCache.inputNorm.apply(inputLayerNorm, to: qg(base, message: messages, mStride: 4, mOffset: 0, rowExact: rowExact)).asType(dtype)
          kIn = fusedCache.inputNorm.apply(inputLayerNorm, to: kg(base, message: messages, mStride: 4, mOffset: 1, rowExact: rowExact)).asType(dtype)
          vIn = fusedCache.inputNorm.apply(inputLayerNorm, to: vg(base, message: messages, mStride: 4, mOffset: 2, rowExact: rowExact)).asType(dtype)
        }
      } else {
        let normed = fusedCache.inputNorm.apply(inputLayerNorm, to: base).asType(dtype)
        qIn = normed; kIn = normed; vIn = normed
      }
    } else {
      if let messages, let qg = qMessageGate, let kg = kMessageGate, let vg = vMessageGate {
        if let downW = fusedCache.qkvDownWeight, let fgW = fusedCache.qkvFGWeight {
          let combined = runBatchedQKVMessageGates(
            x: attnInputs ?? hiddenStates, xShared: attnInputs == nil,
            messages: messages, downW: downW, fgW: fgW, rowExact: rowExact)
          qIn = fusedCache.qInputNorm.apply(qInputLayerNorm, to: combined[0]).asType(dtype)
          kIn = fusedCache.kInputNorm.apply(kInputLayerNorm, to: combined[1]).asType(dtype)
          vIn = fusedCache.vInputNorm.apply(vInputLayerNorm, to: combined[2]).asType(dtype)
        } else {
          let qBase = attnInputs?[.ellipsis, 0, 0...] ?? hiddenStates
          let kBase = attnInputs?[.ellipsis, 1, 0...] ?? hiddenStates
          let vBase = attnInputs?[.ellipsis, 2, 0...] ?? hiddenStates
          qIn = fusedCache.qInputNorm.apply(qInputLayerNorm, to: qg(qBase, message: messages, mStride: 4, mOffset: 0, rowExact: rowExact)).asType(dtype)
          kIn = fusedCache.kInputNorm.apply(kInputLayerNorm, to: kg(kBase, message: messages, mStride: 4, mOffset: 1, rowExact: rowExact)).asType(dtype)
          vIn = fusedCache.vInputNorm.apply(vInputLayerNorm, to: vg(vBase, message: messages, mStride: 4, mOffset: 2, rowExact: rowExact)).asType(dtype)
        }
      } else {
        let qBase = attnInputs?[.ellipsis, 0, 0...] ?? hiddenStates
        let kBase = attnInputs?[.ellipsis, 1, 0...] ?? hiddenStates
        let vBase = attnInputs?[.ellipsis, 2, 0...] ?? hiddenStates
        qIn = fusedCache.qInputNorm.apply(qInputLayerNorm, to: qBase).asType(dtype)
        kIn = fusedCache.kInputNorm.apply(kInputLayerNorm, to: kBase).asType(dtype)
        vIn = fusedCache.vInputNorm.apply(vInputLayerNorm, to: vBase).asType(dtype)
      }
    }

    let sameQKV = isSliding && (messages == nil || qMessageGate == nil)
    let proj = selfAttn.project(
      queryInput: qIn, keyInput: kIn, valueInput: vIn,
      kPast: kPast, vPast: vPast, sharedTau: sharedTau, sameQKVInput: sameQKV, rowExact: rowExact)
    return [proj.qT, proj.kT, proj.vT, proj.positionBias, proj.gate, proj.sinks, proj.kWin, proj.vWin, normedResidual]
  }

  private func runPostStage(
    attended: MLXArray,
    gate: MLXArray,
    blockResidual: MLXArray,
    s2Past: MLXArray,
    s3Past: MLXArray,
    nextBlocks: [MLXArray],
    mlpMessage: MLXArray?,
    rowExact: Bool
  ) -> [MLXArray] {
    let dtype = blockResidual.dtype
    let attnOut = selfAttn.output(attended: attended, gate: gate, rowExact: rowExact)
    let invScale = Float(1.0 / sqrt(Double(postAttentionConvolution.kernelSize + 1)))

    let residual: MLXArray
    let attnWin: MLXArray
    if postAttentionConvolution.kernelSize == 4 {
      let (resOut, win) = NativeHotPathCausalShortConv.apply4(
        x: attnOut,
        state: s2Past,
        weightF32: postAttentionConvolution.cachedWeightF32,
        invScale: invScale,
        residual: (usesAttnRes && isBlockBoundary) ? nil : blockResidual,
        outputDType: .float32)
      residual = resOut
      attnWin = win
    } else {
      let (hConv, _) = postAttentionConvolution(attnOut, convState: s2Past, convCache: nil, streamIndex: 2)
      attnWin = concatenated([s2Past.asType(attnOut.dtype), attnOut], axis: 1)
      residual = (usesAttnRes && isBlockBoundary)
        ? hConv.asType(.float32)
        : (blockResidual.asType(.float32) + hConv.asType(.float32))
    }

    var mlpIn: MLXArray
    if let mlpInput {
      let normedStates = inklingUnweightedRMSNorm(residual, eps: eps)
      mlpIn = mlpInput(blocks: nextBlocks, partialBlockStates: normedStates)[.ellipsis, 0, 0...]
    } else {
      mlpIn = residual
    }
    if let mlpMessage, let mg = mlpMessageGate {
      mlpIn = mg(mlpIn, message: mlpMessage, mStride: 4, mOffset: 3, rowExact: rowExact)
    }

    let mlpNormed = fusedCache.postAttnNorm.apply(postAttentionLayerNorm, to: mlpIn).asType(dtype)
    let mlpOut = sparseMLP?(mlpNormed, rowExact: rowExact) ?? denseMLP?(mlpNormed, rowExact: rowExact) ?? mlpNormed

    let out: MLXArray
    let mlpWin: MLXArray
    if postMLPConvolution.kernelSize == 4 {
      let (outVal, win) = NativeHotPathCausalShortConv.apply4(
        x: mlpOut,
        state: s3Past,
        weightF32: postMLPConvolution.cachedWeightF32,
        invScale: invScale,
        residual: residual,
        outputDType: dtype)
      out = outVal
      mlpWin = win
    } else {
      let (mlpConv, _) = postMLPConvolution(mlpOut, convState: s3Past, convCache: nil, streamIndex: 3)
      mlpWin = concatenated([s3Past.asType(mlpOut.dtype), mlpOut], axis: 1)
      out = (residual + mlpConv.asType(.float32)).asType(dtype)
    }
    return [out, attnWin, mlpWin]
  }

  func callAsFunction(
    _ hiddenStates: MLXArray,
    blocks: [MLXArray],
    cache: KVCache?,
    messages: MLXArray? = nil,
    sharedTau: MLXArray? = nil,
    rowExact: Bool = false
  ) -> (MLXArray, [MLXArray]) {
    let B = hiddenStates.dim(0), L = hiddenStates.dim(1), D = hiddenStates.dim(2)
    let dtype = hiddenStates.dtype
    let cacheList = cache as? CacheList
    let kvCache: KVCache? = cacheList?[0] ?? cache
    let streamConvCache = cacheList?[1] as? Inkling2ConvStreamCache
    let legacyConvCache = cacheList?[1] as? ArraysCache
    let lag = postAttentionConvolution.kernelSize - 1
    let kvDim = selfAttn.numKVHeads * selfAttn.headDim

    let rawS0 = streamConvCache?[0] ?? legacyConvCache?[0]
    let rawS1 = streamConvCache?[1] ?? legacyConvCache?[1]
    let rawS2 = streamConvCache?[2] ?? legacyConvCache?[2]
    let rawS3 = streamConvCache?[3] ?? legacyConvCache?[3]
    let kPast = rawS0.map { $0.dtype == dtype ? $0 : $0.asType(dtype) } ?? MLXArray.zeros([B, lag, kvDim], dtype: dtype)
    let vPast = rawS1.map { $0.dtype == dtype ? $0 : $0.asType(dtype) } ?? MLXArray.zeros([B, lag, kvDim], dtype: dtype)
    let s2Past = rawS2.map { $0.dtype == dtype ? $0 : $0.asType(dtype) } ?? MLXArray.zeros([B, lag, D], dtype: dtype)
    let s3Past = rawS3.map { $0.dtype == dtype ? $0 : $0.asType(dtype) } ?? MLXArray.zeros([B, lag, D], dtype: dtype)

    let effectiveTau: MLXArray?
    if !isSliding {
      if let sharedTau {
        effectiveTau = sharedTau
      } else {
        let prevOffset = kvCache?.offset ?? 0
        if prevOffset + L > selfAttn.logScalingNFloor {
          if L <= 64 {
            let nFloor = Float(selfAttn.logScalingNFloor)
            var vals = [Float](repeating: 1.0, count: L)
            for i in 0 ..< L {
              let ratio = max(Float(prevOffset + i + 1) / nFloor, 1.0)
              vals[i] = 1.0 + selfAttn.logScalingAlpha * Foundation.log(ratio)
            }
            effectiveTau = MLXArray(vals)
          } else {
            let positions = (MLXArray(0 ..< L).asType(.float32) + Float(prevOffset))
            effectiveTau = 1.0 + selfAttn.logScalingAlpha * log(maximum((positions + 1.0) / Float(selfAttn.logScalingNFloor), MLXArray(Float(1.0))))
          }
        } else {
          effectiveTau = nil
        }
      }
    } else {
      effectiveTau = nil
    }

    let effectiveRowExact = rowExact && L > 1
    let canCompile = (B == 1)
      && (L <= NativeCompiledDecodeStage<PreVariant>.maxCompiledTokens)
      && (selfAttn.sconvKernelSize == 4)
      && (blocks.count <= 8)
      && NativeInkling2Kernels.envFlagNotZero("ORVLET_INKLING2_COMPILED_DECODE")
    let blockCount = blocks.count
    let hasMsgs = messages != nil
    let hasTau = effectiveTau != nil
    let dtKey = String(describing: dtype)

    var preInputs: [MLXArray] = []
    preInputs.reserveCapacity(3 + blockCount + (hasMsgs ? 1 : 0) + (hasTau ? 1 : 0))
    preInputs.append(hiddenStates)
    preInputs.append(kPast)
    preInputs.append(vPast)
    preInputs.append(contentsOf: blocks)
    if let messages { preInputs.append(messages) }
    if let effectiveTau { preInputs.append(effectiveTau) }

    let preOut = fusedCache.preStage.run(
      variant: PreVariant(
        batch: B, length: L, blockCount: blockCount,
        hasMessages: hasMsgs, hasTau: hasTau, actDType: dtKey, rowExact: effectiveRowExact),
      enabled: canCompile,
      inputs: preInputs
    ) { [unowned self] ins in
      let hIn = ins[0], kp = ins[1], vp = ins[2]
      let blk = blockCount > 0 ? Array(ins[3 ..< (3 + blockCount)]) : []
      var cursor = 3 + blockCount
      let msg: MLXArray? = hasMsgs ? ins[cursor] : nil
      if hasMsgs { cursor += 1 }
      let tau: MLXArray? = hasTau ? ins[cursor] : nil
      return self.runPreStage(
        hiddenStates: hIn, kPast: kp, vPast: vp,
        blocks: blk, messages: msg, sharedTau: tau, rowExact: effectiveRowExact)
    }

    let qT = preOut[0], kT = preOut[1], vT = preOut[2]
    let positionBias = preOut[3], gate = preOut[4], sinks = preOut[5]
    let kWin = preOut[6], vWin = preOut[7], normedResidual = preOut[8]

    let attended = selfAttn.attend(
      qT: qT, kT: kT, vT: vT,
      positionBias: positionBias, sinks: sinks,
      kvCache: kvCache, dtype: dtype, rowExact: effectiveRowExact)

    var nextBlocks = blocks
    if usesAttnRes && isBlockBoundary {
      nextBlocks.append(normedResidual)
    }
    let nextBlockCount = nextBlocks.count
    let hasMLPMsg = messages != nil && mlpMessageGate != nil

    var postInputs: [MLXArray] = []
    postInputs.reserveCapacity(5 + nextBlockCount + (hasMLPMsg ? 1 : 0))
    postInputs.append(attended)
    postInputs.append(gate)
    postInputs.append(hiddenStates)
    postInputs.append(s2Past)
    postInputs.append(s3Past)
    postInputs.append(contentsOf: nextBlocks)
    if hasMLPMsg, let messages { postInputs.append(messages) }

    let postOut = fusedCache.postStage.run(
      variant: PostVariant(
        batch: B, length: L, nextBlockCount: nextBlockCount,
        hasMessages: hasMLPMsg, actDType: dtKey, rowExact: effectiveRowExact),
      enabled: canCompile && nextBlockCount <= 8,
      inputs: postInputs
    ) { [unowned self] ins in
      let att = ins[0], gt = ins[1], res = ins[2], p2 = ins[3], p3 = ins[4]
      let nblk = nextBlockCount > 0 ? Array(ins[5 ..< (5 + nextBlockCount)]) : []
      let mm: MLXArray? = hasMLPMsg ? ins[5 + nextBlockCount] : nil
      return self.runPostStage(
        attended: att, gate: gt, blockResidual: res,
        s2Past: p2, s3Past: p3, nextBlocks: nblk, mlpMessage: mm, rowExact: effectiveRowExact)
    }

    let out = postOut[0], attnWin = postOut[1], mlpWin = postOut[2]

    if let streamConvCache {
      streamConvCache.recordVerifyWindow(kWin, stream: 0)
      streamConvCache.recordVerifyWindow(vWin, stream: 1)
      streamConvCache.recordVerifyWindow(attnWin, stream: 2)
      streamConvCache.recordVerifyWindow(mlpWin, stream: 3)
      streamConvCache[0] = kWin[0..., (kWin.dim(1) - lag)..., 0...]
      streamConvCache[1] = vWin[0..., (vWin.dim(1) - lag)..., 0...]
      streamConvCache[2] = attnWin[0..., (attnWin.dim(1) - lag)..., 0...]
      streamConvCache[3] = mlpWin[0..., (mlpWin.dim(1) - lag)..., 0...]
      streamConvCache.offset += L
    } else if let legacyConvCache {
      legacyConvCache[0] = kWin[0..., (kWin.dim(1) - lag)..., 0...]
      legacyConvCache[1] = vWin[0..., (vWin.dim(1) - lag)..., 0...]
      legacyConvCache[2] = attnWin[0..., (attnWin.dim(1) - lag)..., 0...]
      legacyConvCache[3] = mlpWin[0..., (mlpWin.dim(1) - lag)..., 0...]
      legacyConvCache.offset += L
    }

    return (out, nextBlocks)
  }

  func prepareFusedProjections(probedShapes: inout [String: Bool]) {
    fusedCache.preStage.clear()
    fusedCache.postStage.clear()
    selfAttn.prepareFusedProjections(probedShapes: &probedShapes)
    postAttentionConvolution.prepareFusedProjections()
    postMLPConvolution.prepareFusedProjections()
    sparseMLP?.gate.prepareFusedProjections()
    qMessageGate?.prepareFusedProjections()
    kMessageGate?.prepareFusedProjections()
    vMessageGate?.prepareFusedProjections()
    mlpMessageGate?.prepareFusedProjections()

    var toEval: [MLXArray] = []
    if let w = fusedCache.inputNorm.prepare(from: inputLayerNorm) { toEval.append(w) }
    if let w = fusedCache.qInputNorm.prepare(from: qInputLayerNorm) { toEval.append(w) }
    if let w = fusedCache.kInputNorm.prepare(from: kInputLayerNorm) { toEval.append(w) }
    if let w = fusedCache.vInputNorm.prepare(from: vInputLayerNorm) { toEval.append(w) }
    if let w = fusedCache.postAttnNorm.prepare(from: postAttentionLayerNorm) { toEval.append(w) }

    fusedCache.qkvDownWeight = nil
    fusedCache.qkvFGWeight = nil
    if let qg = qMessageGate, let kg = kMessageGate, let vg = vMessageGate,
      type(of: qg.downProj) == Linear.self, qg.downProj.bias == nil,
      type(of: kg.downProj) == Linear.self, kg.downProj.bias == nil,
      type(of: vg.downProj) == Linear.self, vg.downProj.bias == nil,
      type(of: qg.forgetGateProj) == Linear.self, qg.forgetGateProj.bias == nil,
      type(of: kg.forgetGateProj) == Linear.self, kg.forgetGateProj.bias == nil,
      type(of: vg.forgetGateProj) == Linear.self, vg.forgetGateProj.bias == nil,
      type(of: qg.messageGateProj) == Linear.self, qg.messageGateProj.bias == nil,
      type(of: kg.messageGateProj) == Linear.self, kg.messageGateProj.bias == nil,
      type(of: vg.messageGateProj) == Linear.self, vg.messageGateProj.bias == nil
    {
      let downDT = qg.downProj.weight.dtype
      let downStacked = stacked([
        qg.downProj.weight,
        kg.downProj.weight.asType(downDT),
        vg.downProj.weight.asType(downDT),
      ], axis: 0) // [3, r, 2*D]
      let fgDT = qg.forgetGateProj.weight.dtype
      let fgStacked = stacked([
        concatenated([qg.forgetGateProj.weight, qg.messageGateProj.weight.asType(fgDT)], axis: 0),
        concatenated([kg.forgetGateProj.weight.asType(fgDT), kg.messageGateProj.weight.asType(fgDT)], axis: 0),
        concatenated([vg.forgetGateProj.weight.asType(fgDT), vg.messageGateProj.weight.asType(fgDT)], axis: 0),
      ], axis: 0) // [3, 2*D, r]
      let downC = contiguous(downStacked)
      let fgC = contiguous(fgStacked)
      fusedCache.qkvDownWeight = downC
      fusedCache.qkvFGWeight = fgC
      toEval.append(contentsOf: [downC, fgC])
    }
    if !toEval.isEmpty {
      eval(toEval)
    }
  }

  func clearFusedProjections() {
    fusedCache.preStage.clear()
    fusedCache.postStage.clear()
    fusedCache.inputNorm.clear()
    fusedCache.qInputNorm.clear()
    fusedCache.kInputNorm.clear()
    fusedCache.vInputNorm.clear()
    fusedCache.postAttnNorm.clear()
    fusedCache.qkvDownWeight = nil
    fusedCache.qkvFGWeight = nil
    selfAttn.clearFusedProjections()
    postAttentionConvolution.clearFusedProjections()
    postMLPConvolution.clearFusedProjections()
    sparseMLP?.gate.clearFusedProjections()
    qMessageGate?.clearFusedProjections()
    kMessageGate?.clearFusedProjections()
    vMessageGate?.clearFusedProjections()
    mlpMessageGate?.clearFusedProjections()
  }
}

private final class InklingTextModel: Module {
  let args: InklingConfiguration
  private let normCache = NativeFP32NormWeightCache()
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  @ModuleInfo(key: "embed_norm") var embedNorm: RMSNorm
  fileprivate let layers: [InklingDecoderLayer]
  @ModuleInfo(key: "final_input") var finalInput: InklingBlockAttentionResidual?
  let norm: RMSNorm
  @ModuleInfo(key: "message_input") var messageInput: InklingMessageInput?

  init(_ args: InklingConfiguration) {
    self.args = args
    self._embedTokens.wrappedValue = Embedding(embeddingCount: args.vocabSize, dimensions: args.hiddenSize)
    self._embedNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    self.layers = (0 ..< args.hiddenLayers).map { InklingDecoderLayer(args, layerIdx: $0) }
    self._finalInput.wrappedValue = args.layersPerAttnResBlock > 0
      ? InklingBlockAttentionResidual(dims: args.hiddenSize, numQueries: 1)
      : nil
    self.norm = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    if let loop = args.loopConfig {
      self._messageInput.wrappedValue = InklingMessageInput(dims: args.hiddenSize, numLoopedLayers: loop.coreLength)
    } else {
      self._messageInput.wrappedValue = nil
    }
  }

  func prepareFusedProjections(probedShapes: inout [String: Bool]) {
    if let w = normCache.prepare(from: norm) {
      eval(w)
    }
    for layer in layers {
      layer.prepareFusedProjections(probedShapes: &probedShapes)
    }
  }

  func clearFusedProjections() {
    normCache.clear()
    for layer in layers {
      layer.clearFusedProjections()
    }
  }

  /// Applies token embedding followed by `embed_norm`. Vision features are scattered AFTER this
  /// call so they bypass `embed_norm` (Parity Gotcha #7).
  func embedTextTokens(_ inputs: MLXArray) -> MLXArray {
    embedNorm(embedTokens(inputs))
  }

  func callAsFunction(
    _ inputs: MLXArray?,
    inputEmbeddings: MLXArray? = nil,
    cache: [KVCache]? = nil,
    overridePasses: Int? = nil,
    tapVisits: [Int]? = nil
  ) -> (hidden: MLXArray, taps: [MLXArray]) {
    var h: MLXArray
    if let inputEmbeddings {
      // Vision embeddings are already scattered AFTER `embed_norm` on text positions.
      h = inputEmbeddings
    } else if let inputs {
      h = embedTextTokens(inputs)
    } else {
      preconditionFailure("InklingTextModel requires either inputs or inputEmbeddings.")
    }
    let L = h.dim(1)
    let dtype = h.dtype
    let expectedVisits = args.layerVisitIndices(overridePasses: overridePasses)
    if let cache, cache.count != expectedVisits.count {
      NativeForwardFailureLatch.recordCurrent(
        code: "provider_failure",
        message: "InklingModel cache count \(cache.count) does not match resolved \(expectedVisits.count)-visit schedule.")
      let zeroHidden = MLXArray.zeros([h.dim(0), L, args.hiddenSize], dtype: dtype)
      let zeroTaps = (tapVisits ?? []).map { _ in zeroHidden }
      return (zeroHidden, zeroTaps)
    }
    var blocks: [MLXArray] = []
    blocks.reserveCapacity(8)

    // Precompute global log-scaling tau(t) ONCE per forward pass (nil -> exact 1.0 when <= nFloor).
    let prevOffset: Int
    if let firstCache = cache?.first {
      prevOffset = (firstCache as? CacheList)?[0].offset ?? firstCache.offset
    } else {
      prevOffset = 0
    }
    let sharedTau: MLXArray?
    if prevOffset + L > args.logScalingNFloor {
      if L <= 64 {
        let nFloor = Float(args.logScalingNFloor)
        var vals = [Float](repeating: 1.0, count: L)
        for i in 0 ..< L {
          let ratio = max(Float(prevOffset + i + 1) / nFloor, 1.0)
          vals[i] = 1.0 + args.logScalingAlpha * Foundation.log(ratio)
        }
        sharedTau = MLXArray(vals)
      } else {
        let positions = (MLXArray(0 ..< L).asType(.float32) + Float(prevOffset))
        sharedTau = 1.0 + args.logScalingAlpha * log(maximum((positions + 1.0) / Float(args.logScalingNFloor), MLXArray(Float(1.0))))
      }
    } else {
      sharedTau = nil
    }

    let rowExact = Inkling2VerifyExactness.enabled && L > 1
    let tapSet: Set<Int>? = tapVisits.map(Set.init)
    var capturedTaps: [Int: MLXArray] = [:]
    var visitIndex = 0

    @inline(__always)
    func maybeCapture(visit: Int, state: MLXArray) {
      if let tapSet, tapSet.contains(visit) {
        capturedTaps[visit] = state
      }
    }

    if let loop = args.loopConfig {
      let passes = max(1, (loop.isVarloop ? overridePasses : nil) ?? loop.numPasses)
      var cacheIndex = 0
      func nextCache() -> KVCache? {
        guard let cache else { return nil }
        defer { cacheIndex += 1 }
        return cache[cacheIndex]
      }

      // Prelude
      for idx in 0 ..< loop.coreStart {
        maybeCapture(visit: visitIndex, state: h)
        (h, blocks) = layers[idx](h, blocks: blocks, cache: nextCache(), sharedTau: sharedTau, rowExact: rowExact)
        visitIndex += 1
      }
      let preludeH = h
      let preludeBlocks = blocks
      let preludeBlockCount = preludeBlocks.count

      // Looped core passes with cross-pass bank messaging (batched across all 12 core layers per pass)
      for pass in 0 ..< passes {
        var passMessages: MLXArray? = nil
        if pass > 0 {
          let bankBlocks: [MLXArray] = blocks.count > preludeBlockCount + 1
            ? Array(blocks[(preludeBlockCount + 1)...])
            : []
          let bankPartial = inklingUnweightedRMSNorm(h.asType(.float32), eps: args.rmsNormEps)
          if let messageInput {
            passMessages = messageInput.allLayers(bankBlocks: bankBlocks, bankPartial: bankPartial)
          }
          h = preludeH
          blocks = preludeBlocks
        }
        for (offsetInCore, idx) in (loop.coreStart ..< loop.coreEnd).enumerated() {
          maybeCapture(visit: visitIndex, state: h)
          let msgs: MLXArray? = passMessages.map { $0[0..., 0..., offsetInCore, 0..., 0...] }
          (h, blocks) = layers[idx](h, blocks: blocks, cache: nextCache(), messages: msgs, sharedTau: sharedTau, rowExact: rowExact)
          visitIndex += 1
        }
      }

      // Coda
      for idx in loop.coreEnd ..< layers.count {
        maybeCapture(visit: visitIndex, state: h)
        (h, blocks) = layers[idx](h, blocks: blocks, cache: nextCache(), sharedTau: sharedTau, rowExact: rowExact)
        visitIndex += 1
      }
    } else {
      for (idx, layer) in layers.enumerated() {
        maybeCapture(visit: visitIndex, state: h)
        let c = cache?[idx]
        (h, blocks) = layer(h, blocks: blocks, cache: c, sharedTau: sharedTau, rowExact: rowExact)
        visitIndex += 1
      }
    }

    if let finalInput {
      let normed = inklingUnweightedRMSNorm(h.asType(.float32), eps: args.rmsNormEps)
      h = finalInput(blocks: blocks, partialBlockStates: normed)[.ellipsis, 0, 0...]
    }
    let finalHidden = normCache.apply(norm, to: h).asType(dtype)
    maybeCapture(visit: visitIndex, state: finalHidden)

    let orderedTaps: [MLXArray]
    if let tapVisits {
      orderedTaps = tapVisits.compactMap { capturedTaps[$0] }
    } else {
      orderedTaps = []
    }
    return (finalHidden, orderedTaps)
  }
}

private final class InklingOuterModel: Module {
  @ModuleInfo(key: "language_model") var languageModel: InklingTextModel

  init(_ args: InklingConfiguration) {
    self._languageModel.wrappedValue = InklingTextModel(args)
  }
}

// MARK: - Top-Level LLMModel

final class InklingModel: Module, LLMModel, KVCacheDimensionProvider {
  private struct LogitTailVariant: Hashable, Sendable {
    let batch: Int
    let length: Int
    let dtype: String
    let argmaxOnly: Bool
    let rowExact: Bool
  }

  private final class HeadFusedCache: @unchecked Sendable {
    var rowExactLMHead: MLXRowExactQuantizedLinear?
  }

  let args: InklingConfiguration
  let kvHeads: [Int]
  @ModuleInfo(key: "model") private var outerModel: InklingOuterModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear
  let compiledDecodeCache = Inkling2CompiledDecodeCache()
  private let headFusedCache = HeadFusedCache()
  private let logitTailStage = NativeCompiledDecodeStage<LogitTailVariant>(maxEntries: 16)

  init(_ args: InklingConfiguration) {
    self.args = args
    self.kvHeads = args.layerVisitIndices().map { args.localLayerIDs.contains($0) ? args.swaKvHeads : args.kvHeads }
    self._outerModel.wrappedValue = InklingOuterModel(args)
    self._lmHead.wrappedValue = Linear(args.hiddenSize, args.vocabSize, bias: false)
  }

  var loraLayers: [Module] { outerModel.languageModel.layers }

  /// Precomputes contiguous fused `[Q, R, Gate, Sink(, K, V)]`, global `[K/V, weight_proj]`,
  /// 3-way batched QKV `MessageGate` weights, FP32 norm/conv/router caches, probed row-exact
  /// quantized wrappers, and resets compiled decode traces so they bind to the post-fusion weights.
  func prepareFusedProjections() {
    logitTailStage.clear()
    compiledDecodeCache.reset()
    var probedShapes: [String: Bool] = [:]
    outerModel.languageModel.prepareFusedProjections(probedShapes: &probedShapes)
    if let qHead = lmHead as? QuantizedLinear {
      headFusedCache.rowExactLMHead = inklingMaybeWrapRowExactQuantized(qHead, probedShapes: &probedShapes)
    } else {
      headFusedCache.rowExactLMHead = nil
    }
  }

  func prepare() throws {
    prepareFusedProjections()
  }

  /// Resolves the unified `LoopedExecutionSchedule` for this model.
  func executionSchedule(overridePasses: Int? = nil, rollbackSlack: Int = 32) -> LoopedExecutionSchedule {
    args.executionSchedule(overridePasses: overridePasses, rollbackSlack: rollbackSlack)
  }

  /// Validates that `cache` carries one per-visit cache slot for every logical visit of the
  /// resolved schedule (refusing truncated or mismatched varloop caches instead of running visits
  /// silently uncached).
  func validateCache(_ cache: [KVCache], overridePasses: Int? = nil) throws {
    let expectedVisits = args.layerVisitIndices(overridePasses: overridePasses).count
    guard cache.count == expectedVisits else {
      throw CoreFailure(
        code: "provider_failure",
        message: "InklingModel cache count \(cache.count) does not match resolved \(expectedVisits)-visit schedule.")
    }
  }

  /// Chunks text prompt prefill via `PrefillParameters.forEachChunk` and projects `lm_head` ONLY
  /// for the final prompt token, avoiding gigabytes of discarded intermediate logit writes.
  func prepare(
    _ input: LMInput,
    cache: [KVCache],
    state: LMOutput.State? = nil,
    prefill: PrefillParameters = PrefillParameters()
  ) throws -> PrepareResult {
    try MLXRowExactQuantizedMatvec.$isPrefill.withValue(true) {
      try Inkling2VerifyExactness.$active.withValue(false) {
        _ = state
        if !cache.isEmpty {
          try validateCache(cache, overridePasses: nil)
        }
        let rawTokens = input.text.tokens
        let tokens = rawTokens.ndim == 1 ? rawTokens.expandedDimensions(axis: 0) : rawTokens
        let total = tokens.dim(1)
        guard total > 0 else { return .tokens(input.text) }

        let effectiveCache: [KVCache]? = cache.isEmpty ? nil : cache
        var lastHidden: MLXArray? = nil
        let processed = try prefill.forEachChunk(
          total: total, reserving: 0, defaultStepSize: 512, maximumStepSize: 512
        ) { range in
          let slice = tokens[0..., range]
          let (hidden, _) = outerModel.languageModel(
            slice, inputEmbeddings: nil, cache: effectiveCache, overridePasses: nil, tapVisits: nil)
          if range.upperBound == total {
            lastHidden = hidden[0..., (hidden.dim(1) - 1)..., 0...]
          } else if !cache.isEmpty {
            asyncEval(cache)
          }
        }
        if processed < total {
          let slice = tokens[0..., processed ..< total]
          let (hidden, _) = outerModel.languageModel(
            slice, inputEmbeddings: nil, cache: effectiveCache, overridePasses: nil, tapVisits: nil)
          lastHidden = hidden[0..., (hidden.dim(1) - 1)..., 0...]
          prefill.progress?(total, total)
        }
        let logits = projectLogitsWithSoftcapAndSlice(lastHidden!).logits
        return .logits(LMOutput(logits: logits))
      }
    }
  }

  func clearFusedProjections() {
    logitTailStage.clear()
    compiledDecodeCache.reset()
    headFusedCache.rowExactLMHead = nil
    outerModel.languageModel.clearFusedProjections()
  }

  override func update(
    parameters: ModuleParameters, verify: Module.VerifyUpdate, path: [String] = [], modulePath: [String] = []
  ) throws -> Self {
    clearFusedProjections()
    return try super.update(parameters: parameters, verify: verify, path: path, modulePath: modulePath)
  }

  /// Text token embedding with `embed_norm` applied (vision features are scattered AFTER this).
  func embedTextTokens(_ inputs: MLXArray) -> MLXArray {
    outerModel.languageModel.embedTextTokens(inputs)
  }

  /// Projects hidden states through `lm_head` and applies K4 fused `softcap` + `[:unpaddedVocabSize]`
  /// slice + device argmax (compiled for decode/verify widths `L <= 16`).
  func projectLogitsWithSoftcapAndSlice(_ hidden: MLXArray, rowExact: Bool = false) -> (logits: MLXArray, argmax: MLXArray) {
    let B = hidden.ndim >= 3 ? hidden.dim(0) : 1
    let L = hidden.ndim >= 3 ? hidden.dim(1) : hidden.dim(0)
    let effectiveRowExact = rowExact && L > 1
    let canCompile = (B == 1)
      && (L <= NativeCompiledDecodeStage<LogitTailVariant>.maxCompiledTokens)
      && NativeInkling2Kernels.envFlagNotZero("ORVLET_INKLING2_COMPILED_DECODE")
    let out = logitTailStage.run(
      variant: LogitTailVariant(
        batch: B, length: L, dtype: String(describing: hidden.dtype),
        argmaxOnly: false, rowExact: effectiveRowExact),
      enabled: canCompile,
      inputs: [hidden]
    ) { [unowned self] ins in
      let raw = inklingRowExactLinear(
        self.lmHead, ins[0], rowExact: effectiveRowExact, shadowRowExact: self.headFusedCache.rowExactLMHead)
      let res = NativeInkling2Kernels.fusedSoftcapSliceArgmax(
        logits: raw, softcap: self.args.finalLogitSoftcapping, unpaddedVocabSize: self.args.unpaddedVocabSize)
      return [res.logits, res.argmax]
    }
    return (out[0], out[1])
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    callAsFunction(inputs, cache: cache, overridePasses: nil)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?, overridePasses: Int?) -> MLXArray {
    let (hidden, _) = outerModel.languageModel(inputs, inputEmbeddings: nil, cache: cache, overridePasses: overridePasses, tapVisits: nil)
    return projectLogitsWithSoftcapAndSlice(hidden).logits
  }

  /// Diagnostic micro-profiler for `L=1` decode & `L=512` prefill component breakdown on real weights.
  /// Never called on the serving hot path; invoked only by opt-in `ORVLET_PROFILE_INKLING2=1` tests.
  func profileHotPathBreakdown(promptLen: Int = 64, steps: Int = 24) -> String {
    func benchMs(_ label: String, iters: Int = steps, body: () -> [MLXArray]) -> (cpuMs: Double, totalMs: Double) {
      // Warmup
      for _ in 0 ..< 4 {
        let out = body()
        eval(out)
      }
      var cpuTotal = 0.0
      let t0 = CFAbsoluteTimeGetCurrent()
      for _ in 0 ..< iters {
        let c0 = CFAbsoluteTimeGetCurrent()
        let out = body()
        cpuTotal += (CFAbsoluteTimeGetCurrent() - c0) * 1000.0
        eval(out)
      }
      let total = ((CFAbsoluteTimeGetCurrent() - t0) * 1000.0) / Double(iters)
      let cpu = cpuTotal / Double(iters)
      return (cpu, total)
    }

    var lines: [String] = []
    let lm = outerModel.languageModel
    let visits = args.layerVisitIndices()
    let B = 1, D = args.hiddenSize
    let xBF16 = MLXArray.ones([B, 1, D], dtype: .bfloat16) * Float(0.05)
    let xF32 = xBF16.asType(.float32)
    eval(xBF16, xF32)

    // 1. End-to-end L=1 decode (pre-wrap S=64)
    let cacheShort = newCache(parameters: nil)
    let promptShort = MLXArray((0 ..< promptLen).map { Int32(($0 % 97) + 10) }).reshaped([1, promptLen])
    _ = self(promptShort, cache: cacheShort)
    eval(cacheShort)
    let tok = MLXArray([Int32(42)]).reshaped([1, 1])
    eval(tok)

    let e2eShort = benchMs("e2e_short") {
      let logits = self(tok, cache: cacheShort)
      return [argMax(logits, axis: -1)]
    }
    lines.append(String(format: "e2e_short(S~%d): total=%.2fms (%.1f tok/s) cpuBuild=%.2fms",
      promptLen, e2eShort.totalMs, 1000.0 / e2eShort.totalMs, e2eShort.cpuMs))

    // 1b. End-to-end pipelined with asyncEval + cache.state (what TokenIterator does!)
    for _ in 0 ..< 4 {
      let logits = self(tok, cache: cacheShort)
      let t = argMax(logits, axis: -1)
      asyncEval([t] + cacheShort.flatMap { $0.state })
      _ = t.item(Int.self)
    }
    let tp0 = CFAbsoluteTimeGetCurrent()
    var prev = argMax(self(tok, cache: cacheShort), axis: -1)
    asyncEval([prev] + cacheShort.flatMap { $0.state })
    for _ in 0 ..< steps {
      let next = argMax(self(tok, cache: cacheShort), axis: -1)
      asyncEval([next] + cacheShort.flatMap { $0.state })
      _ = prev.item(Int.self)
      prev = next
    }
    _ = prev.item(Int.self)
    let pipeShortMs = ((CFAbsoluteTimeGetCurrent() - tp0) * 1000.0) / Double(steps)
    lines.append(String(format: "pipelined_short_with_cache_state: total=%.2fms (%.1f tok/s)", pipeShortMs, 1000.0 / pipeShortMs))

    // 2. End-to-end after ring wrap (S=1200) WITH vs WITHOUT cache.state
    let cacheWrapped = newCache(parameters: nil)
    let promptWrap = MLXArray((0 ..< 1200).map { Int32(($0 % 97) + 10) }).reshaped([1, 1200])
    _ = self(promptWrap, cache: cacheWrapped)
    eval(cacheWrapped)
    let e2eWrapNoState = benchMs("e2e_wrap_nostate") {
      let logits = self(tok, cache: cacheWrapped)
      return [argMax(logits, axis: -1)]
    }
    let e2eWrapWithState = benchMs("e2e_wrap_state") {
      let logits = self(tok, cache: cacheWrapped)
      return [argMax(logits, axis: -1)] + cacheWrapped.flatMap { $0.state }
    }
    let stateOnlyWrap = benchMs("state_only_wrap") {
      cacheWrapped.flatMap { $0.state }
    }
    lines.append(String(format: "e2e_wrapped(S=1200) no_state=%.2fms (%.1f tok/s) with_state=%.2fms (%.1f tok/s) state_only=%.2fms",
      e2eWrapNoState.totalMs, 1000.0 / e2eWrapNoState.totalMs,
      e2eWrapWithState.totalMs, 1000.0 / e2eWrapWithState.totalMs,
      stateOnlyWrap.totalMs))

    // 3. Component isolation across all 48 visits (single token)
    let moeOnly = benchMs("moe_48") {
      var cur = xBF16
      for idx in visits {
        if let moe = lm.layers[idx].sparseMLP {
          cur = moe(cur)
        }
      }
      return [cur]
    }
    let routerOnly = benchMs("router_48") {
      var lastIdx = MLXArray.zeros([1, 1, args.expertsPerToken], dtype: .uint32)
      var lastW = MLXArray.zeros([1, 1, args.expertsPerToken], dtype: .float32)
      for idx in visits {
        if let moe = lm.layers[idx].sparseMLP {
          (lastIdx, lastW) = moe.gate(xBF16)
        }
      }
      return [lastIdx, lastW]
    }
    let fixedIdx = MLXArray([UInt32(0), 1, 2, 3, 4, 5, 6, 7]).reshaped([1, 1, 8])
    let fixedW = MLXArray([Float](repeating: 0.125, count: 8)).reshaped([1, 1, 8])
    eval(fixedIdx, fixedW)
    let expertsRawQMM = benchMs("experts_qmm_only_48") {
      var acc = xBF16
      for idx in visits {
        if let moe = lm.layers[idx].sparseMLP {
          let pGU = moe.experts.gateUpProj as! InklingPackedSwitchLinear
          let pD = moe.experts.downProj as! InklingPackedSwitchLinear
          let g = pGU.callUnscaled(acc.expandedDimensions(axes: [-2, -3]), fixedIdx, sortedIndices: false)
          let d = pD.callUnscaled(g[.ellipsis, ..<args.intermediateSize], fixedIdx, sortedIndices: false)
          acc = d[0..., 0..., 0, 0, 0...]
        }
      }
      return [acc]
    }
    let expertsFull = benchMs("experts_full_48") {
      var acc = xBF16
      for idx in visits {
        if let moe = lm.layers[idx].sparseMLP {
          acc = moe.experts(acc, indices: fixedIdx, weights: fixedW)
        }
      }
      return [acc]
    }
    let lmHeadBench = benchMs("lm_head_k4") {
      let r = projectLogitsWithSoftcapAndSlice(xBF16)
      return [r.argmax]
    }
    let lmHeadArgmaxOnly = benchMs("lm_head_raw_argmax") {
      let raw = lmHead(xBF16)
      return [argMax(raw[.ellipsis, ..<args.unpaddedVocabSize], axis: -1)]
    }
    let msgGateBench = benchMs("msg_gates_24_loop_visits") {
      var acc = xF32
      let msgs = MLXArray.ones([1, 1, 4, D], dtype: .float32) * Float(0.05)
      if let loop = args.loopConfig {
        for _ in 0 ..< 2 {
          for idx in loop.coreRange {
            let lyr = lm.layers[idx]
            if let qg = lyr.qMessageGate, let mg = lyr.mlpMessageGate {
              acc = qg(acc, message: msgs[0..., 0..., 0, 0...])
              acc = mg(acc, message: msgs[0..., 0..., 3, 0...])
            }
          }
        }
      }
      return [acc]
    }

    lines.append(String(format: "48x_moe_total=%.2fms (cpu=%.2f) | 48x_router=%.2fms | 48x_experts_full=%.2fms | 48x_qmm_raw=%.2fms",
      moeOnly.totalMs, moeOnly.cpuMs, routerOnly.totalMs, expertsFull.totalMs, expertsRawQMM.totalMs))
    lines.append(String(format: "lm_head+K4=%.2fms | lm_head_raw_argmax=%.2fms | msg_gates_sample=%.2fms",
      lmHeadBench.totalMs, lmHeadArgmaxOnly.totalMs, msgGateBench.totalMs))

    // 4. Prefill L=512 K8 ON vs K8 OFF
    let preChunk = MLXArray((0 ..< 512).map { Int32(($0 % 97) + 10) }).reshaped([1, 512])
    eval(preChunk)
    setenv("ORVLET_INKLING2_FLASH_BANDED", "1", 1)
    let cPre1 = newCache(parameters: nil)
    let tK8On = CFAbsoluteTimeGetCurrent()
    let (hOn, _) = lm(preChunk, cache: cPre1)
    eval(hOn, cPre1)
    let k8OnMs = (CFAbsoluteTimeGetCurrent() - tK8On) * 1000.0

    setenv("ORVLET_INKLING2_FLASH_BANDED", "0", 1)
    let cPre2 = newCache(parameters: nil)
    let tK8Off = CFAbsoluteTimeGetCurrent()
    let (hOff, _) = lm(preChunk, cache: cPre2)
    eval(hOff, cPre2)
    let k8OffMs = (CFAbsoluteTimeGetCurrent() - tK8Off) * 1000.0
    unsetenv("ORVLET_INKLING2_FLASH_BANDED")
    lines.append(String(format: "prefill_512: K8_ON=%.1fms | K8_OFF(K5+steel)=%.1fms", k8OnMs, k8OffMs))

    // Also test 2nd chunk at S=1024 (wrapped SWA + global S=1024)
    setenv("ORVLET_INKLING2_FLASH_BANDED", "1", 1)
    let tK8On2 = CFAbsoluteTimeGetCurrent()
    let (hOn2, _) = lm(preChunk, cache: cPre1)
    eval(hOn2, cPre1)
    let k8On2Ms = (CFAbsoluteTimeGetCurrent() - tK8On2) * 1000.0

    setenv("ORVLET_INKLING2_FLASH_BANDED", "0", 1)
    let tK8Off2 = CFAbsoluteTimeGetCurrent()
    let (hOff2, _) = lm(preChunk, cache: cPre2)
    eval(hOff2, cPre2)
    let k8Off2Ms = (CFAbsoluteTimeGetCurrent() - tK8Off2) * 1000.0
    unsetenv("ORVLET_INKLING2_FLASH_BANDED")
    lines.append(String(format: "prefill_512_chunk2(S=1024): K8_ON=%.1fms | K8_OFF(K5+steel)=%.1fms", k8On2Ms, k8Off2Ms))

    return lines.joined(separator: "\n")
  }

  /// Forward pass starting from pre-composed multimodal embeddings (text tokens already passed
  /// through `embed_norm`, vision features scattered AFTER `embed_norm`).
  func forwardWithEmbeddings(
    _ embeddings: MLXArray,
    cache: [KVCache]?,
    overridePasses: Int? = nil,
    lastTokenOnly: Bool = false
  ) -> MLXArray {
    let (hidden, _) = outerModel.languageModel(
      nil, inputEmbeddings: embeddings, cache: cache, overridePasses: overridePasses, tapVisits: nil)
    let projInput = lastTokenOnly ? hidden[0..., (hidden.dim(1) - 1)..., 0...] : hidden
    return projectLogitsWithSoftcapAndSlice(projInput).logits
  }

  /// CPU row-exact verify path: MLX's CPU `RMSNorm` / `reduce.cpp` switches between `all_reduce`
  /// (`L == 1`) and `row_reduce` (`L > 1`), introducing ~1 ULP CPU-only drift on `embed_norm` and
  /// layer norms even when every linear/attention/MoE op is per-row. Stepping `[B, 1]` on CPU
  /// (with `Inkling2ConvStreamCache.recordVerifyWindow` stitching the full `[B, lag + L, C]`
  /// rollback window) guarantees bit-identical `0.0` logits on CPU while GPU runs the vectorized
  /// single-pass row-exact verify graph below.
  private func forwardForVerifyCPUExact(
    _ inputs: MLXArray,
    cache: [KVCache]?,
    overridePasses: Int?,
    tapVisits: [Int]
  ) -> (logits: MLXArray, argmax: MLXArray, taps: [MLXArray]) {
    let L = inputs.dim(1)
    var logitRows: [MLXArray] = []
    var argmaxRows: [MLXArray] = []
    var tapRows = Array(repeating: [MLXArray](), count: tapVisits.count)
    logitRows.reserveCapacity(L)
    argmaxRows.reserveCapacity(L)
    for i in 0 ..< L {
      let step = inputs[0..., i ..< (i + 1)]
      let (hidden, stepTaps) = outerModel.languageModel(
        step, inputEmbeddings: nil, cache: cache, overridePasses: overridePasses, tapVisits: tapVisits)
      let (stepLogits, stepArgmax) = projectLogitsWithSoftcapAndSlice(hidden, rowExact: false)
      logitRows.append(stepLogits)
      argmaxRows.append(stepArgmax)
      for (tIdx, tap) in stepTaps.enumerated() {
        tapRows[tIdx].append(tap)
      }
    }
    let logits = concatenated(logitRows, axis: 1)
    let argmax = concatenated(argmaxRows, axis: 1)
    let mergedTaps = tapRows.map { concatenated($0, axis: 1) }
    return (logits, argmax, mergedTaps)
  }

  /// Target forward for speculative verification / DSpark tapping (Row 3285 row-exact verify).
  /// Returns `(cappedSlicedLogits, deviceArgmax, orderedTaps)` at `tapVisits` (default `[5, 23, 41, 48]`).
  func forwardForVerify(
    _ inputs: MLXArray,
    cache: [KVCache]?,
    overridePasses: Int? = nil,
    tapVisits: [Int]? = nil
  ) -> (logits: MLXArray, argmax: MLXArray, taps: [MLXArray]) {
    let visits = tapVisits ?? args.defaultTapVisits
    let useRowExact = inputs.dim(1) > 1
    return Inkling2VerifyExactness.$active.withValue(useRowExact) {
      if Inkling2VerifyExactness.enabled && Device.defaultDevice().deviceType == .cpu {
        return forwardForVerifyCPUExact(inputs, cache: cache, overridePasses: overridePasses, tapVisits: visits)
      }
      let (hidden, taps) = outerModel.languageModel(
        inputs, inputEmbeddings: nil, cache: cache, overridePasses: overridePasses, tapVisits: visits)
      let (logits, argmax) = projectLogitsWithSoftcapAndSlice(hidden, rowExact: Inkling2VerifyExactness.enabled)
      return (logits, argmax, taps)
    }
  }

  /// Greedy-only verify forward (Row 3285 row-exact verify) using identical softcap + unpadded
  /// vocabulary argmax semantics to `projectLogitsWithSoftcapAndSlice`.
  func forwardForVerifyArgmaxOnly(
    _ inputs: MLXArray,
    cache: [KVCache]?,
    overridePasses: Int? = nil,
    tapVisits: [Int]? = nil
  ) -> (argmax: MLXArray, taps: [MLXArray]) {
    let visits = tapVisits ?? args.defaultTapVisits
    let useRowExact = inputs.dim(1) > 1
    return Inkling2VerifyExactness.$active.withValue(useRowExact) {
      if Inkling2VerifyExactness.enabled && Device.defaultDevice().deviceType == .cpu {
        let (_, argmax, taps) = forwardForVerifyCPUExact(
          inputs, cache: cache, overridePasses: overridePasses, tapVisits: visits)
        return (argmax, taps)
      }
      let (hidden, taps) = outerModel.languageModel(
        inputs, inputEmbeddings: nil, cache: cache, overridePasses: overridePasses, tapVisits: visits)
      let B = hidden.dim(0), L = hidden.dim(1)
      let effectiveRowExact = Inkling2VerifyExactness.enabled && L > 1
      let canCompile = (B == 1)
        && (L <= NativeCompiledDecodeStage<LogitTailVariant>.maxCompiledTokens)
        && NativeInkling2Kernels.envFlagNotZero("ORVLET_INKLING2_COMPILED_DECODE")
      let out = logitTailStage.run(
        variant: LogitTailVariant(
          batch: B, length: L, dtype: String(describing: hidden.dtype),
          argmaxOnly: true, rowExact: effectiveRowExact),
        enabled: canCompile,
        inputs: [hidden]
      ) { [unowned self] ins in
        let raw = inklingRowExactLinear(
          self.lmHead, ins[0], rowExact: effectiveRowExact, shadowRowExact: self.headFusedCache.rowExactLMHead)
        let res = NativeInkling2Kernels.fusedSoftcapSliceArgmax(
          logits: raw, softcap: self.args.finalLogitSoftcapping, unpaddedVocabSize: self.args.unpaddedVocabSize)
        return [res.argmax]
      }
      return (out[0], taps)
    }
  }

  /// Batched chunked prefill (512–2048 tokens) that projects `lm_head` ONLY for the final prompt
  /// token while collecting target feature taps across all chunks for DSpark initialization.
  func prefillLastTokenLogits(
    _ inputs: MLXArray,
    cache: [KVCache]?,
    chunkSize: Int = 512,
    overridePasses: Int? = nil,
    tapVisits: [Int]? = nil
  ) -> (lastLogits: MLXArray, lastArgmax: Int, allTaps: [MLXArray]) {
    MLXRowExactQuantizedMatvec.$isPrefill.withValue(true) {
      Inkling2VerifyExactness.$active.withValue(false) {
        let totalLen = inputs.dim(1)
        let effectiveChunk = max(1, chunkSize)
        var start = 0
        var lastHidden: MLXArray?
        var accumulatedTaps: [[MLXArray]] = tapVisits.map { Array(repeating: [], count: $0.count) } ?? []

        while start < totalLen {
          let end = min(totalLen, start + effectiveChunk)
          let slice = inputs[0..., start ..< end]
          let (hidden, chunkTaps) = outerModel.languageModel(
            slice, inputEmbeddings: nil, cache: cache, overridePasses: overridePasses, tapVisits: tapVisits)
          if !chunkTaps.isEmpty {
            for (i, t) in chunkTaps.enumerated() {
              accumulatedTaps[i].append(t)
            }
          }
          if end == totalLen {
            lastHidden = hidden[0..., (hidden.dim(1) - 1)..., 0...]
          } else if let cache {
            var toSchedule: [any Evaluatable] = cache
            toSchedule.append(contentsOf: chunkTaps)
            asyncEval(toSchedule)
          }
          start = end
        }

        let finalH = lastHidden!
        let (logits, argmax) = projectLogitsWithSoftcapAndSlice(finalH)
        eval(logits, argmax)
        let tokenID = Int(argmax.reshaped([-1])[0].item(UInt32.self))
        let mergedTaps: [MLXArray] = accumulatedTaps.map { chunks in
          chunks.count == 1 ? chunks[0] : concatenated(chunks, axis: 1)
        }
        return (logits, tokenID, mergedTaps)
      }
    }
  }

  /// Fixed-schedule chunked prefill that invokes `onChunk(absoluteEnd, count, chunkTaps)` after each
  /// chunk so DSpark commits target taps into `draftCaches` chunk-by-chunk (avoiding a giant
  /// full-prompt tap concatenation and guaranteeing identical cold vs warm execution shapes) and
  /// captures atomic target+draft prefix checkpoints on the exact cold grid.
  func prefillScheduledLastTokenLogits(
    _ inputs: MLXArray,
    cache: [KVCache],
    chunks: [Int],
    startingAt startOffset: Int = 0,
    overridePasses: Int? = nil,
    tapVisits: [Int]? = nil,
    onChunk: (Int, Int, [MLXArray]) throws -> Void
  ) throws -> (lastLogits: MLXArray, lastArgmax: Int) {
    try MLXRowExactQuantizedMatvec.$isPrefill.withValue(true) {
      try Inkling2VerifyExactness.$active.withValue(false) {
        try validateCache(cache, overridePasses: overridePasses)
        let totalLen = inputs.dim(1)
        var cursor = 0
        var lastHidden: MLXArray?

        for count in chunks {
          guard count > 0, cursor + count <= totalLen else {
            throw CoreFailure(code: "provider_failure", message: "Inkling scheduled prefill chunk out of bounds.")
          }
          let slice = inputs[0..., cursor ..< (cursor + count)]
          let (hidden, chunkTaps) = outerModel.languageModel(
            slice, inputEmbeddings: nil, cache: cache, overridePasses: overridePasses, tapVisits: tapVisits)
          cursor += count
          if cursor == totalLen {
            lastHidden = hidden[0..., (hidden.dim(1) - 1)..., 0...]
          }
          try onChunk(startOffset + cursor, count, chunkTaps)
          if cursor < totalLen {
            asyncEval(cache)
          }
        }

        guard cursor == totalLen, let finalH = lastHidden else {
          throw CoreFailure(code: "provider_failure", message: "Inkling scheduled prefill produced no final hidden state.")
        }
        let (logits, argmax) = projectLogitsWithSoftcapAndSlice(finalH)
        eval(logits, argmax)
        let tokenID = Int(argmax.reshaped([-1])[0].item(UInt32.self))
        return (logits, tokenID)
      }
    }
  }

  /// Single-token decode step wrapped with `MLX.compile` (`Inkling2CompiledDecodeCache`) for the
  /// final `lm_head` + softcap + vocab-slice + argmax head while keeping all 192 explicit conv
  /// states and 48 KV caches exact.
  func compiledDecodeStep(
    _ token: MLXArray,
    cache: [KVCache],
    overridePasses: Int? = nil
  ) -> (logits: MLXArray, argmax: MLXArray) {
    let (hidden, _) = outerModel.languageModel(
      token, inputEmbeddings: nil, cache: cache, overridePasses: overridePasses, tapVisits: nil)
    let cap = args.finalLogitSoftcapping
    let unpadded = args.unpaddedVocabSize
    let headBox = NativeUncheckedBox(value: self.lmHead)
    let out = compiledDecodeCache.run(tag: "inkling2.decode.head", inputs: [hidden]) { inputs in
      let h = inputs[0]
      let raw = headBox.value(h)
      let vPad = raw.dim(-1)
      let vUnpad = min(unpadded, vPad)
      var sliced = raw[.ellipsis, ..<vUnpad].asType(.float32)
      if let cap, cap > 0 {
        sliced = tanh(sliced / cap) * cap
      }
      let argmax = argMax(sliced, axis: -1).asType(.uint32)
      return [sliced, argmax]
    }
    return (out[0], out[1])
  }

  func newCache(parameters: GenerateParameters?) -> [KVCache] {
    newCache(overridePasses: nil, rollbackSlack: 32)
  }

  func newCache(overridePasses: Int?, rollbackSlack: Int = 32) -> [KVCache] {
    args.layerVisitIndices(overridePasses: overridePasses).map { physicalIdx in
      let kv: KVCache = args.localLayerIDs.contains(physicalIdx)
        ? Inkling2SlidingKVCache(windowSize: args.slidingWindowSize, rollbackSlack: rollbackSlack)
        : KVCacheSimple()
      return CacheList(kv, Inkling2ConvStreamCache(kernelSize: args.sconvKernelSize))
    }
  }

  /// Translates both raw Thinking Machines Hugging Face safetensors keys (`model.llm.*`,
  /// `attn_res.*`, `controllers.*`, `middle_cycle_cross_pass_*`, `w13_weight`/`w2_weight`) AND
  /// converted HF/MLX keys (`model.language_model.*`, `{q,k,v,mlp}_controller.*`,
  /// `cross_pass_messages.*`, `switch_mlp.*`) into Orvlet's module tree, de-interleaves `w13_weight`
  /// along axis 1, and strips `model.visual.*` / `model.vision_tower.*` / `mtp.*` tensors.
  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var sanitized: [String: MLXArray] = [:]
    var crossPassQ: MLXArray?
    var crossPassKV: MLXArray?
    var splitGateExperts: [String: MLXArray] = [:]
    var splitUpExperts: [String: MLXArray] = [:]

    let renames: [(String, String)] = [
      (#"^model\.llm\.unembed\."#, "lm_head."),
      (#"^model\.unembed\."#, "lm_head."),
      (#"^model\.llm\.embed\."#, "model.language_model.embed_tokens."),
      (#"^model\.llm\."#, "model.language_model."),
      (#"^model\.(?!language_model\.)"#, "model.language_model."),
      (#"\.embed_tokens\.embed_norm\."#, ".embed_norm."),
      (#"\.attn_res\.mlp_queries\.(\d+)$"#, ".layers.$1.mlp_input.query"),
      (#"\.attn_res\.output_query$"#, ".final_input.query"),
      (#"\.attn\.wq_du\."#, ".self_attn.q_proj."),
      (#"\.attn\.wk_dv\."#, ".self_attn.k_proj."),
      (#"\.attn\.wv_dv\."#, ".self_attn.v_proj."),
      (#"\.attn\.wr_du\."#, ".self_attn.r_proj."),
      (#"\.attn\.wo_ud\."#, ".self_attn.o_proj."),
      (#"\.attn\.gate_attn\."#, ".self_attn.gate_proj."),
      (#"\.attn\.attn_sink_proj\."#, ".self_attn.sink_proj."),
      (#"\.controllers\.attn\."#, ".q_message_gate."),
      (#"\.controllers\.(k|v|mlp)\."#, ".$1_message_gate."),
      (#"\.(q|k|v|mlp)_controller\.down_proj\."#, ".$1_message_gate.down_proj."),
      (#"\.(q|k|v|mlp)_controller\.forget_proj\."#, ".$1_message_gate.forget_gate_proj."),
      (#"\.(q|k|v|mlp)_controller\.gain_proj\."#, ".$1_message_gate.message_gate_proj."),
      (#"_message_gate\.down_weight$"#, "_message_gate.down_proj.weight"),
      (#"_message_gate\.forget_weight$"#, "_message_gate.forget_gate_proj.weight"),
      (#"_message_gate\.gain_weight$"#, "_message_gate.message_gate_proj.weight"),
      (#"\.attn\."#, ".self_attn."),
      (#"\.attn_sconv\."#, ".post_attention_convolution."),
      (#"\.mlp_sconv\."#, ".post_mlp_convolution."),
      (#"sconv\.weight$"#, "sconv.conv1d.weight"),
      (#"convolution\.weight$"#, "convolution.conv1d.weight"),
      (#"sconv\.static_w$"#, "sconv.static_weight"),
      (#"sconv\.weight_proj$"#, "sconv.weight_proj.weight"),
      (#"\.mlp_norm\."#, ".post_attention_layernorm."),
      (#"\.attn_norm\."#, ".input_layernorm."),
      (#"\.(q|k|v)_input_norm\."#, ".$1_input_layernorm."),
      (#"\.mlp\.gate\.bias$"#, ".mlp.gate.e_score_correction_bias"),
    ]

    for (rawKey, rawVal) in weights {
      // Strip vision, audio, and MTP/DSpark sidecar tensors from the text trunk.
      if rawKey.hasPrefix("model.visual.")
        || rawKey.hasPrefix("model.vision_tower.")
        || rawKey.hasPrefix("visual.")
        || rawKey.hasPrefix("vision_tower.")
        || rawKey.hasPrefix("model.audio")
        || rawKey.hasPrefix("mtp.")
        || rawKey.hasPrefix("model.mtp.")
        || rawKey.hasPrefix("language_model.mtp.")
        || rawKey.contains("markov_head")
        || rawKey.contains("nextn_predict")
      {
        continue
      }

      var k = rawKey
      var v = rawVal

      // Parity Gotcha #1: `attn_res.attn_queries.{0..22}` maps off-by-one to physical layers `1..23`
      // (`attn_queries.{4, 10, 16, 22}` -> global 3-query layers `5, 11, 17, 23`).
      if let match = k.range(of: #"^(?:model\.(?:llm|language_model)\.|model\.)?attn_res\.attn_queries\.(\d+)$"#, options: .regularExpression),
        let idxStr = k[match].split(separator: ".").last, let idx = Int(idxStr)
      {
        k = "model.language_model.layers.\(idx + 1).attention_input.query"
      } else if k != "lm_head.weight" && !k.hasPrefix("lm_head.") {
        for (pattern, replacement) in renames {
          k = k.replacingOccurrences(of: pattern, with: replacement, options: .regularExpression)
        }
      }

      // Route full-attention dynamic conv weights onto k_dyn_sconv / v_dyn_sconv keys.
      if k.contains(".self_attn.k_sconv.static_weight") || k.contains(".self_attn.k_sconv.weight_proj") {
        k = k.replacingOccurrences(of: ".self_attn.k_sconv.", with: ".self_attn.k_dyn_sconv.")
      } else if k.contains(".self_attn.v_sconv.static_weight") || k.contains(".self_attn.v_sconv.weight_proj") {
        k = k.replacingOccurrences(of: ".self_attn.v_sconv.", with: ".self_attn.v_dyn_sconv.")
      }

      // Normalize Conv1d layout: PyTorch `[C, 1, K]` or `[C, K]` -> MLX `[C, K, 1]`.
      // Leave already-MLX `[C, K, 1]` untouched.
      if k.hasSuffix("conv1d.weight") {
        if v.ndim == 3, v.dim(1) == 1, v.dim(2) == args.sconvKernelSize {
          v = v.swappedAxes(1, 2)
        } else if v.ndim == 2 {
          if v.dim(1) == args.sconvKernelSize {
            v = v.expandedDimensions(axis: -1)
          } else if v.dim(0) == args.sconvKernelSize {
            v = v.transposed().expandedDimensions(axis: -1)
          }
        }
      }

      // Normalize dynamic static_weight to `[K, C]` (lag-major).
      if k.hasSuffix(".static_weight"), v.ndim == 2, v.dim(0) != args.sconvKernelSize, v.dim(1) == args.sconvKernelSize {
        v = v.transposed()
      }

      // Cross-pass query merging (both raw HF & transformers spellings).
      if k.hasSuffix("cross_pass_kv_queries") || k.hasSuffix("cross_pass_messages.kv_queries") {
        crossPassKV = v.asType(.float32)
        continue
      }
      if k.hasSuffix("cross_pass_queries") || k.hasSuffix("cross_pass_messages.queries") {
        crossPassQ = v.asType(.float32)
        continue
      }

      // Normalize AttnRes single-query tensors `[1, D]` -> `[D]` and keep in FP32.
      if k.hasSuffix(".attention_input.query") || k.hasSuffix(".mlp_input.query") || k.hasSuffix(".final_input.query") {
        v = v.asType(.float32)
        if v.ndim == 2, v.dim(0) == 1 {
          v = v.squeezed(axis: 0)
        }
      }

      if k.hasSuffix(".mlp.gate.weight")
        || k.hasSuffix(".mlp.gate.e_score_correction_bias")
        || k.hasSuffix(".forget_gate_proj.weight")
        || k.hasSuffix(".message_gate_proj.weight")
      {
        v = v.asType(.float32)
      }

      // Parity Gotcha #2: de-interleave raw HF `w13_weight` (`[gate_0, up_0, ...]`) along axis 1
      // into contiguous `[gate..., up...]` without repacking.
      if k.contains(".mlp.experts.w13_weight") {
        let renamed = k.replacingOccurrences(of: ".mlp.experts.w13_weight", with: ".mlp.experts.gate_up_proj.weight")
        sanitized[renamed] = InklingPackedSwitchLinear.deinterleaveGateUp(v)
        continue
      }
      if k.contains(".mlp.experts.w2_weight") {
        let renamed = k.replacingOccurrences(of: ".mlp.experts.w2_weight", with: ".mlp.experts.down_proj.weight")
        sanitized[renamed] = v
        continue
      }

      // Support MLX `switch_mlp.{gate_proj,up_proj,down_proj}` layout by merging gate+up into
      // `mlp.experts.gate_up_proj` and renaming down_proj.
      if k.contains(".mlp.switch_mlp.gate_proj.") {
        let target = k.replacingOccurrences(of: ".mlp.switch_mlp.gate_proj.", with: ".mlp.experts.gate_up_proj.")
        splitGateExperts[target] = v
        continue
      }
      if k.contains(".mlp.switch_mlp.up_proj.") {
        let target = k.replacingOccurrences(of: ".mlp.switch_mlp.up_proj.", with: ".mlp.experts.gate_up_proj.")
        splitUpExperts[target] = v
        continue
      }
      if k.contains(".mlp.switch_mlp.down_proj.") {
        let target = k.replacingOccurrences(of: ".mlp.switch_mlp.down_proj.", with: ".mlp.experts.down_proj.")
        sanitized[target] = v
        continue
      }

      sanitized[k] = v
    }

    // Merge split gate/up expert tensors (e.g. from `switch_mlp` conversions) into contiguous `[gate..., up...]`.
    for (target, gateTensor) in splitGateExperts {
      if let upTensor = splitUpExperts.removeValue(forKey: target) {
        let axis = gateTensor.ndim >= 3 ? 1 : 0
        sanitized[target] = concatenated([gateTensor, upTensor], axis: axis)
      } else {
        sanitized[target] = gateTensor
      }
    }

    if let q = crossPassQ, let kv = crossPassKV {
      let dims = q.dim(-1)
      let qReshaped = q.reshaped([-1, 2, dims])
      let kvReshaped = kv.reshaped([-1, 2, dims])
      let merged = concatenated([qReshaped[0..., 0 ..< 1, 0...], kvReshaped, qReshaped[0..., 1 ..< 2, 0...]], axis: 1)
      sanitized["model.language_model.message_input.query"] = merged
    }
    return sanitized
  }
}

// MARK: - Direct Packed NVFP4 & MXFP8 Checkpoint Loader

/// Direct packed loader for official `thinkingmachines/Inkling-2-Mini` safetensors checkpoints
/// (NVFP4 layers `0..19` with `amax / 2688.0` and MXFP8 layers `20..23` with true `[1, 32]` scale
/// shape, ignoring `hf_quant_config.json`'s erroneous `[32, 32]`).
/// Loads packed tensors directly into `InklingPackedSwitchLinear` with ZERO BF16 expansion and
/// ZERO bit-repacking.
enum NativeInklingPackedLoader {
  struct PackedExpertPlan: Sendable, Equatable {
    let layerIndex: Int
    let isW13: Bool
    let mode: InklingPackedSwitchLinear.PackedMode
    let weightKey: String
    let scaleKey: String
    let amaxKey: String?
    let denominatorKey: String?
    let numExperts: Int
    let rows: Int
    let cols: Int
  }

  /// Inspects safetensors headers in `directory` (without reading weight bytes) and returns the
  /// packed expert plans when official Thinking Machines packed NVFP4/MXFP8 expert banks exist.
  static func inspectPackedExperts(
    directory: URL,
    config: InklingConfiguration
  ) throws -> [PackedExpertPlan] {
    let index = try NativeSafetensorsHeaders.index(in: directory)
    return try planPackedExperts(index: index, config: config)
  }

  /// Header-only planner reusable by unit tests and both text & vision loaders.
  static func planPackedExperts(
    index: [String: (NativeSafetensorsHeaders.Header, NativeSafetensorsHeaders.Tensor)],
    config: InklingConfiguration
  ) throws -> [PackedExpertPlan] {
    var plans: [PackedExpertPlan] = []
    let prefixes = ["model.llm.layers.", "model.language_model.layers.", "model.layers."]

    for layerIdx in 0 ..< config.hiddenLayers {
      for (isW13, baseName) in [(true, "w13_weight"), (false, "w2_weight")] {
        guard let prefix = prefixes.first(where: { index["\($0)\(layerIdx).mlp.experts.\(baseName)"] != nil }) else {
          continue
        }
        let weightKey = "\(prefix)\(layerIdx).mlp.experts.\(baseName)"
        let scaleKey = weightKey + "_scale"
        guard let (_, weightHeader) = index[weightKey], let (_, scaleHeader) = index[scaleKey] else {
          continue
        }
        let amaxKey = weightKey + "_amax"
        let denomKey = weightKey + "_outer_scale_denominator"
        let hasAmax = index[amaxKey] != nil
        let hasDenom = index[denomKey] != nil

        let experts = config.numRoutedExperts
        let rows = isW13 ? (2 * config.intermediateSize) : config.hiddenSize
        let cols = isW13 ? config.hiddenSize : config.intermediateSize

        if hasAmax || hasDenom {
          // NVFP4 (layers 0..19): U8 packed [E, rows, cols/2], F8_E4M3/U8 scale [E, rows, cols/16],
          // F32 amax [E], F32 outer_scale_denominator [1] (= 2688.0).
          guard hasAmax, hasDenom,
            let (_, amaxHeader) = index[amaxKey],
            let (_, denomHeader) = index[denomKey]
          else {
            throw CoreFailure(code: "invalid_model", message: "Inkling NVFP4 layer \(weightKey) is missing _amax or _outer_scale_denominator.")
          }
          guard weightHeader.dtype == "U8",
            cols.isMultiple(of: 16),
            weightHeader.shape == [experts, rows, cols / 2],
            (scaleHeader.dtype == "F8_E4M3" || scaleHeader.dtype == "U8"),
            scaleHeader.shape == [experts, rows, cols / 16],
            amaxHeader.dtype == "F32", amaxHeader.shape == [experts],
            denomHeader.dtype == "F32", denomHeader.elementCount == 1
          else {
            throw CoreFailure(
              code: "invalid_model",
              message: "Inkling NVFP4 layer \(weightKey) has invalid packed geometry: weight=\(weightHeader.dtype)\(weightHeader.shape), scale=\(scaleHeader.dtype)\(scaleHeader.shape).")
          }
          plans.append(PackedExpertPlan(
            layerIndex: layerIdx, isW13: isW13, mode: .nvfp4,
            weightKey: weightKey, scaleKey: scaleKey, amaxKey: amaxKey, denominatorKey: denomKey,
            numExperts: experts, rows: rows, cols: cols))
        } else {
          // MXFP8 (layers 20..23): F8_E4M3/U8 packed [E, rows, cols], U8 UE8M0 scale [E, rows, cols/32].
          // Parity Gotcha #4: true stored scale shape is `[1, 32]` per block — intentionally ignores
          // `hf_quant_config.json`'s erroneous `[32, 32]` block shape!
          guard (weightHeader.dtype == "F8_E4M3" || weightHeader.dtype == "U8"),
            cols.isMultiple(of: 32),
            weightHeader.shape == [experts, rows, cols],
            scaleHeader.dtype == "U8",
            scaleHeader.shape == [experts, rows, cols / 32]
          else {
            throw CoreFailure(
              code: "invalid_model",
              message: "Inkling MXFP8 layer \(weightKey) has invalid true [1, 32] geometry: weight=\(weightHeader.dtype)\(weightHeader.shape), scale=\(scaleHeader.dtype)\(scaleHeader.shape).")
          }
          plans.append(PackedExpertPlan(
            layerIndex: layerIdx, isW13: isW13, mode: .mxfp8,
            weightKey: weightKey, scaleKey: scaleKey, amaxKey: nil, denominatorKey: nil,
            numExperts: experts, rows: rows, cols: cols))
        }
      }
    }
    return plans
  }

  /// Installs packed NVFP4/MXFP8 tensors into `model` (mutating expert modules in place to
  /// `InklingPackedSwitchLinear` and sanitizing/loading all remaining weights) with ZERO BF16
  /// expansion and ZERO repacking.
  static func install(
    rawWeights: [String: MLXArray],
    plans: [PackedExpertPlan],
    into model: InklingModel
  ) throws {
    var remaining = rawWeights
    var packedParams: [String: MLXArray] = [:]
    var replacements: [(String, Module)] = []

    for plan in plans {
      guard let rawW = remaining.removeValue(forKey: plan.weightKey),
        let rawS = remaining.removeValue(forKey: plan.scaleKey)
      else {
        throw CoreFailure(code: "invalid_model", message: "Missing packed expert tensor \(plan.weightKey) or \(plan.scaleKey).")
      }

      var packedU32 = rawW.view(dtype: .uint32)
      var scalesU8 = rawS.view(dtype: .uint8)
      if plan.isW13 {
        packedU32 = InklingPackedSwitchLinear.deinterleaveGateUp(packedU32)
        scalesU8 = InklingPackedSwitchLinear.deinterleaveGateUp(scalesU8)
      }

      var multiplier: MLXArray? = nil
      if plan.mode == .nvfp4 {
        guard let amaxKey = plan.amaxKey, let denomKey = plan.denominatorKey,
          let amax = remaining.removeValue(forKey: amaxKey),
          let denom = remaining.removeValue(forKey: denomKey)
        else {
          throw CoreFailure(code: "invalid_model", message: "Missing NVFP4 amax or outer_scale_denominator for \(plan.weightKey).")
        }
        let denomVal = denom.asType(.float32).reshaped([]).item(Float.self)
        guard denomVal.isFinite && denomVal > 0 else {
          throw CoreFailure(code: "invalid_model", message: "Invalid NVFP4 outer_scale_denominator \(denomVal) for \(plan.weightKey).")
        }
        let mult = amax.asType(.float32) / MLXArray(denomVal)
        eval(mult)
        guard (isFinite(mult) .&& (mult .>= 0)).all().item(Bool.self) else {
          throw CoreFailure(code: "invalid_model", message: "Non-finite or negative NVFP4 multiplier for \(plan.weightKey).")
        }
        multiplier = mult
      }

      let projName = plan.isW13 ? "gate_up_proj" : "down_proj"
      let modulePath = "model.language_model.layers.\(plan.layerIndex).mlp.experts.\(projName)"
      let module = InklingPackedSwitchLinear(
        inputDims: plan.cols,
        outputDims: plan.rows,
        numExperts: plan.numExperts,
        packedMode: plan.mode,
        weight: packedU32,
        scales: scalesU8,
        outerScaleMultiplier: multiplier
      )
      replacements.append((modulePath, module))
      packedParams[modulePath + ".weight"] = packedU32
      packedParams[modulePath + ".scales"] = scalesU8
      if let multiplier {
        packedParams[modulePath + ".outer_scale_multiplier"] = multiplier
      }
    }

    if !replacements.isEmpty {
      try EngineOQQuantizer.replaceModules(in: model, replacements)
    }
    var sanitized = model.sanitize(weights: remaining)
    for (k, v) in packedParams {
      sanitized[k] = v
    }
    try model.update(parameters: ModuleParameters.unflattened(sanitized), verify: .all)
    model.prepareFusedProjections()
    eval(model)
  }

  /// Loads an official packed NVFP4/MXFP8 `inkling2_loop` / `inkling2_loop_text` / `inkling2`
  /// checkpoint directly on the `.language` path when packed expert banks are present; returns `nil`
  /// for standard BF16 or MLX `oQ4e-mtp` checkpoints (which load through `LLMModelFactory`).
  static func loadIfApplicable(_ selected: LocalMLXModel) async throws -> ModelContainer? {
    let configURL = selected.directory.appendingPathComponent("config.json")
    guard let data = try? Data(contentsOf: configURL),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let family = (root["model_type"] as? String)?.lowercased(),
      NativeInklingArchitectureRegistration.directPackedModelTypes.contains(family),
      root["quantization"] == nil,
      (root["text_config"] as? [String: Any])?["quantization"] == nil
    else { return nil }

    let config = try InklingConfiguration.decode(from: data)
    let plans = try inspectPackedExperts(directory: selected.directory, config: config)
    guard !plans.isEmpty else { return nil }

    let resolved = selected.loadConfiguration.resolved
    let modelDirectory = selected.directory
    let tokenizerLoader = NativeMLXTokenizerLoader(
      templates: selected.chatTemplate?.sources,
      isolated: selected.chatTemplate?.custom == true)
    async let tokenizerTask = tokenizerLoader.load(from: resolved.tokenizerDirectory)

    let index = try NativeSafetensorsHeaders.index(in: modelDirectory)
    let shardNames = Set(index.values.map { $0.1.file })
      .filter { $0 != NativeInkling2ServingBridge.sidecarFilename }
      .sorted()
    let skipPredicate = OrvletSkippedWeights.predicate(for: modelDirectory)
    var rawWeights: [String: MLXArray] = [:]
    for shard in shardNames {
      try Task.checkCancellation()
      let loaded = try loadArrays(url: modelDirectory.appendingPathComponent(shard))
      for (key, value) in loaded {
        if skipPredicate?(key) == true { continue }
        if key.hasPrefix("model.visual.") || key.hasPrefix("model.vision_tower.") || key.hasPrefix("mtp.") {
          continue
        }
        rawWeights[key] = value
      }
    }

    let model = InklingModel(config)
    try install(rawWeights: rawWeights, plans: plans, into: model)

    let tokenizer = try await tokenizerTask
    var eosIDs = resolved.eosTokenIds
    let textObj = (root["text_config"] as? [String: Any]) ?? root
    if let eos = textObj["eos_token_id"] as? Int { eosIDs.insert(eos) }
    if let eosArr = textObj["eos_token_id"] as? [Int] { eosIDs.formUnion(eosArr) }
    let modelConfig = ModelConfiguration(
      directory: modelDirectory,
      defaultPrompt: resolved.defaultPrompt,
      extraEOSTokens: resolved.extraEOSTokens,
      stopStrings: resolved.stopStrings,
      eosTokenIds: eosIDs,
      toolCallFormat: resolved.toolCallFormat,
      reasoningConfig: resolved.reasoningConfig,
      messageGenerator: resolved.messageGenerator
    )
    let processor = NativeInklingTextProcessor(tokenizer: tokenizer, configuration: modelConfig)
    return ModelContainer(
      context: ModelContext(
        configuration: modelConfig, model: model, processor: processor, tokenizer: tokenizer))
  }
}

// MARK: - Direct Native oQ4e-mtp Loader (Mixed 8-bit Affine + NVFP4 + 4-bit Affine + Sidecar DSpark)

enum NativeInklingOQ4ELoader {
  /// Returns true when `directory` contains an oQ-layout Inkling-2 checkpoint (`quantization` block
  /// + `model.embed.weight` / `model.layers.0.attn.in_proj.weight` keys).
  static func isOQ4ELayout(directory: URL, root: [String: Any]) -> Bool {
    guard root["quantization"] != nil || (root["text_config"] as? [String: Any])?["quantization"] != nil else {
      return false
    }
    guard let index = try? NativeSafetensorsHeaders.index(in: directory) else { return false }
    return index["model.embed.weight"] != nil || index["model.layers.0.attn.in_proj.weight"] != nil
  }

  private static func resolveQuantSpec(
    quantRoot: [String: Any],
    key: String
  ) -> (groupSize: Int, bits: Int, mode: QuantizationMode) {
    let entry = (quantRoot[key] as? [String: Any]) ?? quantRoot
    let gs = (entry["group_size"] as? Int) ?? (quantRoot["group_size"] as? Int) ?? 64
    let bits = (entry["bits"] as? Int) ?? (quantRoot["bits"] as? Int) ?? 4
    let modeStr = ((entry["mode"] as? String) ?? (quantRoot["mode"] as? String) ?? "affine").lowercased()
    let mode: QuantizationMode = switch modeStr {
    case "nvfp4": .nvfp4
    case "mxfp8": .mxfp8
    case "mxfp4": .mxfp4
    default: .affine
    }
    return (gs, bits, mode)
  }

  private static func sliceQuantizedTriplet(
    prefix: String,
    from raw: [String: MLXArray],
    range: Range<Int>
  ) -> (w: MLXArray, s: MLXArray, b: MLXArray?)? {
    guard let w = raw[prefix + ".weight"], let s = raw[prefix + ".scales"] else { return nil }
    let b = raw[prefix + ".biases"]
    return (
      w[range, 0...],
      s[range, 0...],
      b.map { $0[range, 0...] }
    )
  }

  /// Installs an oQ-layout (`mlx-community/Inkling-2-Mini-oQ4e-mtp`) text weight dictionary directly
  /// into `model` using zero-repack `QuantizedEmbedding`, `QuantizedLinear`, and `InklingPackedSwitchLinear`
  /// (NVFP4 + 4-bit affine) modules, then builds fused `QuantizedLinear` attention projections.
  static func install(
    rawWeights: [String: MLXArray],
    quantRoot: [String: Any],
    into model: InklingModel
  ) throws {
    let args = model.args
    let D = args.hiddenSize
    var params: [String: MLXArray] = [:]
    var replacements: [(String, Module)] = []

    func installQuantizedLinear(
      modulePath: String,
      w: MLXArray, s: MLXArray, b: MLXArray?,
      spec: (groupSize: Int, bits: Int, mode: QuantizationMode)
    ) {
      let mod = QuantizedLinear(
        weight: w, bias: nil, scales: s, biases: b,
        groupSize: spec.groupSize, bits: spec.bits, mode: spec.mode)
      replacements.append((modulePath, mod))
      params[modulePath + ".weight"] = w
      params[modulePath + ".scales"] = s
      if let b { params[modulePath + ".biases"] = b }
    }

    // 1. Embedding & lm_head
    if let ew = rawWeights["model.embed.weight"], let es = rawWeights["model.embed.scales"] {
      let spec = resolveQuantSpec(quantRoot: quantRoot, key: "model.embed")
      let eb = rawWeights["model.embed.biases"]
      let mod = QuantizedEmbedding(
        weight: ew, scales: es, biases: eb,
        groupSize: spec.groupSize, bits: spec.bits, mode: spec.mode)
      replacements.append(("model.language_model.embed_tokens", mod))
      params["model.language_model.embed_tokens.weight"] = ew
      params["model.language_model.embed_tokens.scales"] = es
      if let eb { params["model.language_model.embed_tokens.biases"] = eb }
    } else if let ew = rawWeights["model.embed.weight"] {
      params["model.language_model.embed_tokens.weight"] = ew
    }

    if let lw = rawWeights["lm_head.weight"], let ls = rawWeights["lm_head.scales"] {
      let spec = resolveQuantSpec(quantRoot: quantRoot, key: "lm_head")
      installQuantizedLinear(modulePath: "lm_head", w: lw, s: ls, b: rawWeights["lm_head.biases"], spec: spec)
    } else if let lw = rawWeights["lm_head.weight"] {
      params["lm_head.weight"] = lw
    }

    if let v = rawWeights["model.embed_norm.weight"] { params["model.language_model.embed_norm.weight"] = v }
    if let v = rawWeights["model.norm.weight"] { params["model.language_model.norm.weight"] = v }
    if let v = rawWeights["model.final_input.query"] {
      params["model.language_model.final_input.query"] = (v.ndim == 2 && v.dim(0) == 1) ? v.squeezed(axis: 0) : v
    }

    var loopQueriesByLayer: [Int: MLXArray] = [:]

    // 2. Per-layer weights
    for i in 0 ..< args.hiddenLayers {
      let srcPre = "model.layers.\(i)."
      let dstPre = "model.language_model.layers.\(i)."
      let isSliding = args.localLayerIDs.contains(i)
      let numH = isSliding ? args.swaAttentionHeads : args.attentionHeads
      let numKV = isSliding ? args.swaKvHeads : args.kvHeads
      let hDim = isSliding ? args.swaHeadDim : args.headDim
      let qDim = numH * hDim
      let kvDim = numKV * hDim
      let rDim = numH * args.dRel

      if let v = rawWeights[srcPre + "attn_input.query"] {
        params[dstPre + "attention_input.query"] = (isSliding && v.ndim == 2 && v.dim(0) == 1) ? v.squeezed(axis: 0) : v
      }
      if let v = rawWeights[srcPre + "mlp_input.query"] {
        params[dstPre + "mlp_input.query"] = (v.ndim == 2 && v.dim(0) == 1) ? v.squeezed(axis: 0) : v
      }
      if let v = rawWeights[srcPre + "attn_norm.weight"] { params[dstPre + "input_layernorm.weight"] = v }
      if let v = rawWeights[srcPre + "q_input_norm.weight"] { params[dstPre + "q_input_layernorm.weight"] = v }
      if let v = rawWeights[srcPre + "k_input_norm.weight"] { params[dstPre + "k_input_layernorm.weight"] = v }
      if let v = rawWeights[srcPre + "v_input_norm.weight"] { params[dstPre + "v_input_layernorm.weight"] = v }
      if let v = rawWeights[srcPre + "mlp_norm.weight"] { params[dstPre + "post_attention_layernorm.weight"] = v }

      if let v = rawWeights[srcPre + "attn_conv"] {
        params[dstPre + "post_attention_convolution.conv1d.weight"] = v.ndim == 2 ? v.expandedDimensions(axis: -1) : v
      }
      if let v = rawWeights[srcPre + "mlp_conv"] {
        params[dstPre + "post_mlp_convolution.conv1d.weight"] = v.ndim == 2 ? v.expandedDimensions(axis: -1) : v
      }
      if let v = rawWeights[srcPre + "attn.q_scale"] { params[dstPre + "self_attn.q_l2_clip.scale"] = v }
      if let v = rawWeights[srcPre + "attn.r_scale"] { params[dstPre + "self_attn.rel_l2_clip.scale"] = v }
      if let v = rawWeights[srcPre + "attn.rel_proj"] { params[dstPre + "self_attn.rel_logits_proj.proj"] = v }

      if let ow = rawWeights[srcPre + "attn.o_proj.weight"], let os = rawWeights[srcPre + "attn.o_proj.scales"] {
        let spec = resolveQuantSpec(quantRoot: quantRoot, key: srcPre + "attn.o_proj")
        installQuantizedLinear(
          modulePath: dstPre + "self_attn.o_proj",
          w: ow, s: os, b: rawWeights[srcPre + "attn.o_proj.biases"], spec: spec)
      } else if let ow = rawWeights[srcPre + "attn.o_proj.weight"] {
        params[dstPre + "self_attn.o_proj.weight"] = ow
      }

      if isSliding {
        // `in_proj` exact order (`oq_layout.py`): [Q, K, V, R, Gate, Sink]
        let inKey = srcPre + "attn.in_proj"
        let spec = resolveQuantSpec(quantRoot: quantRoot, key: inKey)
        let offsets: [(String, Range<Int>)] = [
          ("q_proj", 0 ..< qDim),
          ("k_proj", qDim ..< (qDim + kvDim)),
          ("v_proj", (qDim + kvDim) ..< (qDim + 2 * kvDim)),
          ("r_proj", (qDim + 2 * kvDim) ..< (qDim + 2 * kvDim + rDim)),
          ("gate_proj", (qDim + 2 * kvDim + rDim) ..< (2 * qDim + 2 * kvDim + rDim)),
          ("sink_proj", (2 * qDim + 2 * kvDim + rDim) ..< (2 * qDim + 2 * kvDim + rDim + numH)),
        ]
        if rawWeights[inKey + ".scales"] != nil {
          for (name, range) in offsets {
            guard let t = sliceQuantizedTriplet(prefix: inKey, from: rawWeights, range: range) else {
              throw CoreFailure(code: "invalid_model", message: "Missing quantized \(inKey) tensors on layer \(i).")
            }
            installQuantizedLinear(modulePath: dstPre + "self_attn." + name, w: t.w, s: t.s, b: t.b, spec: spec)
          }
        } else if let w = rawWeights[inKey + ".weight"] {
          for (name, range) in offsets {
            params[dstPre + "self_attn." + name + ".weight"] = w[range, 0...]
          }
        }
        if let v = rawWeights[srcPre + "attn.k_conv"] {
          params[dstPre + "self_attn.k_sconv.conv1d.weight"] = v.ndim == 2 ? v.expandedDimensions(axis: -1) : v
        }
        if let v = rawWeights[srcPre + "attn.v_conv"] {
          params[dstPre + "self_attn.v_sconv.conv1d.weight"] = v.ndim == 2 ? v.expandedDimensions(axis: -1) : v
        }
      } else {
        // Global layer: `q_proj` = [Q, R, Gate, Sink]; `k_proj` = [K, k_dyn_sconv.weight_proj]; `v_proj` = [V, v_dyn_sconv.weight_proj]
        let qKey = srcPre + "attn.q_proj"
        let qSpec = resolveQuantSpec(quantRoot: quantRoot, key: qKey)
        let qOffsets: [(String, Range<Int>)] = [
          ("q_proj", 0 ..< qDim),
          ("r_proj", qDim ..< (qDim + rDim)),
          ("gate_proj", (qDim + rDim) ..< (2 * qDim + rDim)),
          ("sink_proj", (2 * qDim + rDim) ..< (2 * qDim + rDim + numH)),
        ]
        if rawWeights[qKey + ".scales"] != nil {
          for (name, range) in qOffsets {
            guard let t = sliceQuantizedTriplet(prefix: qKey, from: rawWeights, range: range) else {
              throw CoreFailure(code: "invalid_model", message: "Missing quantized \(qKey) tensors on layer \(i).")
            }
            installQuantizedLinear(modulePath: dstPre + "self_attn." + name, w: t.w, s: t.s, b: t.b, spec: qSpec)
          }
        } else if let w = rawWeights[qKey + ".weight"] {
          for (name, range) in qOffsets {
            params[dstPre + "self_attn." + name + ".weight"] = w[range, 0...]
          }
        }

        let dynRows = numKV * args.sconvKernelSize
        for (srcShort, dstProj, dstDyn) in [
          ("k_proj", "k_proj", "k_dyn_sconv.weight_proj"),
          ("v_proj", "v_proj", "v_dyn_sconv.weight_proj"),
        ] {
          let pKey = srcPre + "attn." + srcShort
          let pSpec = resolveQuantSpec(quantRoot: quantRoot, key: pKey)
          if rawWeights[pKey + ".scales"] != nil {
            guard let mainT = sliceQuantizedTriplet(prefix: pKey, from: rawWeights, range: 0 ..< kvDim),
              let dynT = sliceQuantizedTriplet(prefix: pKey, from: rawWeights, range: kvDim ..< (kvDim + dynRows))
            else {
              throw CoreFailure(code: "invalid_model", message: "Missing quantized \(pKey) tensors on layer \(i).")
            }
            installQuantizedLinear(modulePath: dstPre + "self_attn." + dstProj, w: mainT.w, s: mainT.s, b: mainT.b, spec: pSpec)
            installQuantizedLinear(modulePath: dstPre + "self_attn." + dstDyn, w: dynT.w, s: dynT.s, b: dynT.b, spec: pSpec)
          } else if let w = rawWeights[pKey + ".weight"] {
            params[dstPre + "self_attn." + dstProj + ".weight"] = w[0 ..< kvDim, 0...]
            params[dstPre + "self_attn." + dstDyn + ".weight"] = w[kvDim ..< (kvDim + dynRows), 0...]
          }
        }
        if let v = rawWeights[srcPre + "attn.k_static"] { params[dstPre + "self_attn.k_dyn_sconv.static_weight"] = v }
        if let v = rawWeights[srcPre + "attn.v_static"] { params[dstPre + "self_attn.v_dyn_sconv.static_weight"] = v }
      }

      // Router & Experts
      if let v = rawWeights[srcPre + "mlp.router_weight"] { params[dstPre + "mlp.gate.weight"] = v }
      if let v = rawWeights[srcPre + "mlp.router_bias"] { params[dstPre + "mlp.gate.e_score_correction_bias"] = v }

      for (srcName, dstName, isW13, inD, outD) in [
        ("w13", "gate_up_proj", true, D, 2 * args.intermediateSize),
        ("w2", "down_proj", false, args.intermediateSize, D),
      ] {
        let eKey = srcPre + "mlp.experts." + srcName
        guard var ew = rawWeights[eKey + ".weight"], var es = rawWeights[eKey + ".scales"] else {
          throw CoreFailure(code: "invalid_model", message: "Missing expert tensors for \(eKey).")
        }
        var eb = rawWeights[eKey + ".biases"]
        if isW13 {
          ew = InklingPackedSwitchLinear.deinterleaveGateUp(ew)
          es = InklingPackedSwitchLinear.deinterleaveGateUp(es)
          eb = eb.map { InklingPackedSwitchLinear.deinterleaveGateUp($0) }
        }
        let modPath = dstPre + "mlp.experts." + dstName
        if let gs = rawWeights[eKey + ".global_scale"] {
          // `oq_layout.py`: `global_scale` stores rescaled amax; runtime multiplies by `global_scale / 2688.0`.
          let mult = gs.asType(.float32) / MLXArray(NativeInklingPackedAdmission.nvfp4OuterScaleDenominator)
          eval(mult)
          let mod = InklingPackedSwitchLinear(
            inputDims: inD, outputDims: outD, numExperts: args.numRoutedExperts,
            packedMode: .nvfp4, weight: ew, scales: es, biases: nil, outerScaleMultiplier: mult)
          replacements.append((modPath, mod))
          params[modPath + ".weight"] = ew
          params[modPath + ".scales"] = es
          params[modPath + ".outer_scale_multiplier"] = mult
        } else if let eb {
          let spec = resolveQuantSpec(quantRoot: quantRoot, key: eKey)
          let mod = InklingPackedSwitchLinear(
            inputDims: inD, outputDims: outD, numExperts: args.numRoutedExperts,
            packedMode: .affine(groupSize: spec.groupSize, bits: spec.bits),
            weight: ew, scales: es, biases: eb, outerScaleMultiplier: nil)
          replacements.append((modPath, mod))
          params[modPath + ".weight"] = ew
          params[modPath + ".scales"] = es
          params[modPath + ".biases"] = eb
        } else {
          let mod = InklingPackedSwitchLinear(
            inputDims: inD, outputDims: outD, numExperts: args.numRoutedExperts,
            packedMode: .mxfp8, weight: ew, scales: es, biases: nil, outerScaleMultiplier: nil)
          replacements.append((modPath, mod))
          params[modPath + ".weight"] = ew
          params[modPath + ".scales"] = es
        }
      }

      // Looped core controllers (`loop_down [4, 2, D, r]`, `loop_gain_forget [4, r, 2*D]`, `loop_message.query [4, D]`)
      if let ld = rawWeights[srcPre + "loop_down"], let lgf = rawWeights[srcPre + "loop_gain_forget"] {
        let rank = ld.dim(3)
        let gateNames = ["q", "k", "v", "mlp"]
        for (m, name) in gateNames.enumerated() {
          // `loader.py` stored `down.reshape(r, 2, D).transpose(1, 2, 0)` -> `[2, D, r]`; inverse is `.transposed(2, 0, 1).reshaped([r, 2*D])`
          let downW = ld[m].transposed(2, 0, 1).reshaped([rank, 2 * D])
          // `loader.py` stored `concat([gain.T, forget.T], axis=1)` -> `[r, 2*D]` (`gain` first, `forget` second!)
          let gainW = lgf[m, 0..., ..<D].transposed()
          let forgetW = lgf[m, 0..., D...].transposed()
          params[dstPre + "\(name)_message_gate.down_proj.weight"] = downW
          params[dstPre + "\(name)_message_gate.message_gate_proj.weight"] = gainW
          params[dstPre + "\(name)_message_gate.forget_gate_proj.weight"] = forgetW
        }
      }
      if let lmq = rawWeights[srcPre + "loop_message.query"] {
        loopQueriesByLayer[i] = lmq
      }
    }

    if let loop = args.loopConfig, !loopQueriesByLayer.isEmpty {
      var ordered: [MLXArray] = []
      ordered.reserveCapacity(loop.coreLength)
      for idx in loop.coreStart ..< loop.coreEnd {
        guard let q = loopQueriesByLayer[idx] else {
          throw CoreFailure(code: "invalid_model", message: "Missing loop_message.query for core layer \(idx).")
        }
        ordered.append(q)
      }
      params["model.language_model.message_input.query"] = stacked(ordered, axis: 0)
    }

    if !replacements.isEmpty {
      try EngineOQQuantizer.replaceModules(in: model, replacements)
    }
    try model.update(parameters: ModuleParameters.unflattened(params), verify: .all)
    model.prepareFusedProjections()
    eval(model)
  }
}

private struct NativeInklingTextProcessor: UserInputProcessor {
  let tokenizer: Tokenizer
  let configuration: ModelConfiguration

  func prepare(input: UserInput) async throws -> LMInput {
    let messages = DefaultMessageGenerator().generate(from: input)
    let promptTokens = try tokenizer.applyChatTemplate(
      messages: messages, tools: input.tools, additionalContext: input.additionalContext)
    return LMInput(tokens: MLXArray(promptTokens))
  }
}
