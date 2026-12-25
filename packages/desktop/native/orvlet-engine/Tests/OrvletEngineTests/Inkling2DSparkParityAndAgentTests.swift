// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 3285 (DSpark multi-row verify bit-exact parity vs 1-token decode) and
// Row 3356 (production agent admission: temp > 0 lossless rejection sampling,
// enabledTools, responseFormat JSON schema matcher, active thinkingBudget, and
// DFlare context-ring preservation across NativePromptReuse prefix-cache hits).

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

@Suite("Inkling-2 Row 3285 Verify Bit-Exact Parity & Row 3356 Production Agent DSpark", .serialized)
struct Inkling2DSparkParityAndAgentTests {
  private static func jsonData(_ object: [String: Any]) throws -> Data {
    try JSONSerialization.data(withJSONObject: object)
  }

  /// Miniature 4-physical-layer looped Inkling-2 config (layers 0,1,2 SWA, layer 3 global;
  /// 2 core passes -> 6 logical visits: 5 SWA + 1 global, 24 sconv4 streams) with small
  /// `sliding_window_size`, `rel_extent`, and `log_scaling_n_floor` so SWA wrap, `S > R`
  /// global attention, and logarithmic position scaling `tau(t)` all trigger in short sequences.
  private static func makeSyntheticConfig(
    hiddenSize: Int = 256,
    headDim: Int = 64,
    numHeads: Int = 12,
    numKVHeads: Int = 4,
    slidingWindow: Int = 8,
    relExtent: Int = 12,
    logScalingNFloor: Int = 6,
    numPasses: Int = 2,
    vocabSize: Int = 128,
    unpaddedVocabSize: Int = 120,
    numExperts: Int = 4,
    expertsPerTok: Int = 2,
    intermediateSize: Int = 128
  ) throws -> InklingConfiguration {
    let cfg: [String: Any] = [
      "model_type": "inkling2_loop",
      "text_config": [
        "model_type": "inkling2_loop_text",
        "hidden_size": hiddenSize,
        "num_hidden_layers": 4,
        "vocab_size": vocabSize,
        "unpadded_vocab_size": unpaddedVocabSize,
        "num_attention_heads": numHeads,
        "num_key_value_heads": numKVHeads,
        "head_dim": headDim,
        "swa_num_attention_heads": numHeads,
        "swa_num_key_value_heads": numKVHeads,
        "swa_head_dim": headDim,
        "sliding_window_size": slidingWindow,
        "local_layer_ids": [0, 1, 2],
        "d_rel": 8,
        "rel_extent": relExtent,
        "log_scaling_n_floor": logScalingNFloor,
        "log_scaling_alpha": 0.1,
        "sconv_kernel_size": 4,
        "n_layers_per_attn_res_block": 2,
        "max_position_embeddings": 512,
        "n_routed_experts": numExperts,
        "num_experts_per_tok": expertsPerTok,
        "n_shared_experts": 0,
        "intermediate_size": intermediateSize,
        "dense_intermediate_size": intermediateSize * 2,
        "dense_mlp_idx": 0,
        "mlp_gate_softcap": 4.0,
        "mlp_up_softcap": 25.0,
        "final_logit_softcapping": 30.0,
        "loop_config": [
          "core_start": 1,
          "core_end": 3,
          "num_passes": numPasses,
          "gate_rank": 16,
          "is_varloop": false,
        ],
      ] as [String: Any],
    ]
    return try InklingConfiguration.decode(from: try jsonData(cfg))
  }

  /// Populates zero-initialized Inkling parameters (`rel_logits_proj.proj`, `mlp.gate.weight`,
  /// `e_score_correction_bias`, `*.query`, `static_weight`) with realistic non-zero seeded values
  /// so relative-position bias, attention sinks, AttnRes depth attention, cross-pass messaging,
  /// dynamic short convolutions, and MoE routing are all genuinely active.
  private static func populateNonZeroTrainedParameters(_ model: InklingModel, denseDType: DType) throws {
    var updated: [String: MLXArray] = [:]
    for (k, v) in model.parameters().flattened().sorted(by: { $0.0 < $1.0 }) {
      let isFP32Param = k.contains(".gate.weight") || k.contains("e_score_correction_bias")
        || k.hasSuffix(".query") || k.hasSuffix(".scale")
        || k.contains("conv1d.weight") || k.contains("static_weight")
      let needsRandomInit = k.hasSuffix(".rel_logits_proj.proj")
        || k.contains(".gate.weight")
        || k.contains("e_score_correction_bias")
        || k.hasSuffix(".query")
        || k.contains("static_weight")
      let targetDType: DType = isFP32Param ? .float32 : denseDType
      if needsRandomInit {
        let scale: Float = k.hasSuffix(".rel_logits_proj.proj") ? 0.5 : 0.2
        updated[k] = (MLXRandom.normal(v.shape, dtype: .float32) * scale).asType(targetDType)
      } else {
        updated[k] = v.asType(targetDType)
      }
    }
    _ = try model.update(parameters: ModuleParameters.unflattened(updated), verify: .all)
    model.prepareFusedProjections()
    eval(model)
  }

  /// Casts BF16-eligible weights on a synthetic `InklingModel` to `.bfloat16` (mirroring official
  /// `thinkingmachines/Inkling-2-Mini` BF16 dense projections + FP32 routers/AttnRes) and runs
  /// `prepareFusedProjections()`.
  private static func castDenseToBF16(_ model: InklingModel) throws {
    try populateNonZeroTrainedParameters(model, denseDType: .bfloat16)
  }

  /// Quantizes a synthetic `InklingModel` into an oQ4e-like layout (8-bit affine `QuantizedLinear`
  /// on attention projections + `lm_head`, 4-bit affine `InklingPackedSwitchLinear` on experts,
  /// `dtype` embeddings/MessageGate/rel_logits_proj, FP32 router/AttnRes).
  private static func installSyntheticOQ4EQuantization(_ model: InklingModel, dtype: DType = .bfloat16) throws {
    try populateNonZeroTrainedParameters(model, denseDType: dtype)
    let flatParams = Dictionary(uniqueKeysWithValues: model.parameters().flattened())
    var replacements: [(String, Module)] = []
    var quantizedParams: [String: MLXArray] = [:]

    for (path, mod) in model.leafModules().flattened().sorted(by: { $0.0 < $1.0 }) {
      if let lin = mod as? Linear, lin.bias == nil,
        (path == "lm_head" || path.contains(".self_attn.")),
        lin.weight.dim(-1) >= 64, lin.weight.dim(-1).isMultiple(of: 64)
      {
        let (wq, scales, biases) = MLX.quantized(lin.weight.asType(dtype), groupSize: 64, bits: 8, mode: .affine)
        let qMod = QuantizedLinear(weight: wq, bias: nil, scales: scales, biases: biases, groupSize: 64, bits: 8, mode: .affine)
        replacements.append((path, qMod))
        quantizedParams[path + ".weight"] = wq
        quantizedParams[path + ".scales"] = scales
        if let biases { quantizedParams[path + ".biases"] = biases }
      } else if mod is SwitchLinear,
        let w = flatParams[path + ".weight"],
        w.ndim == 3, w.dim(-1) >= 64, w.dim(-1).isMultiple(of: 64)
      {
        let (wq, scales, biases) = MLX.quantized(w.asType(dtype), groupSize: 64, bits: 4, mode: .affine)
        let packed = InklingPackedSwitchLinear(
          inputDims: w.dim(-1), outputDims: w.dim(-2), numExperts: w.dim(0),
          packedMode: .affine(groupSize: 64, bits: 4),
          weight: wq, scales: scales, biases: biases, outerScaleMultiplier: nil)
        replacements.append((path, packed))
        quantizedParams[path + ".weight"] = wq
        quantizedParams[path + ".scales"] = scales
        if let biases { quantizedParams[path + ".biases"] = biases }
      }
    }
    try EngineOQQuantizer.replaceModules(in: model, replacements)
    _ = try model.update(parameters: ModuleParameters.unflattened(quantizedParams), verify: [.noUnusedKeys])
    model.prepareFusedProjections()
    eval(model)
  }

  /// Quantizes MoE experts into official `thinkingmachines/Inkling-2-Mini` packed NVFP4
  /// (`gate_up_proj`, with `outer_scale_multiplier`) and MXFP8 (`down_proj`) alongside BF16 dense
  /// projections.
  private static func installSyntheticNVFP4MXFP8Quantization(_ model: InklingModel) throws {
    try populateNonZeroTrainedParameters(model, denseDType: .bfloat16)
    let flatParams = Dictionary(uniqueKeysWithValues: model.parameters().flattened())
    var replacements: [(String, Module)] = []
    var quantizedParams: [String: MLXArray] = [:]

    for (path, mod) in model.leafModules().flattened().sorted(by: { $0.0 < $1.0 }) {
      guard mod is SwitchLinear,
        let w = flatParams[path + ".weight"],
        w.ndim == 3, w.dim(-1) >= 32, w.dim(-1).isMultiple(of: 32)
      else { continue }
      if path.hasSuffix(".gate_up_proj") {
        let (wq, scales, _) = MLX.quantized(w.asType(.bfloat16), groupSize: 16, bits: 4, mode: .nvfp4)
        let mult = (MLXRandom.uniform(low: 0.7, high: 1.3, [w.dim(0)], dtype: .float32))
        let packed = InklingPackedSwitchLinear(
          inputDims: w.dim(-1), outputDims: w.dim(-2), numExperts: w.dim(0),
          packedMode: .nvfp4, weight: wq, scales: scales, biases: nil, outerScaleMultiplier: mult)
        replacements.append((path, packed))
        quantizedParams[path + ".weight"] = wq
        quantizedParams[path + ".scales"] = scales
        quantizedParams[path + ".outer_scale_multiplier"] = mult
      } else if path.hasSuffix(".down_proj") {
        let (wq, scales, _) = MLX.quantized(w.asType(.bfloat16), groupSize: 32, bits: 8, mode: .mxfp8)
        let packed = InklingPackedSwitchLinear(
          inputDims: w.dim(-1), outputDims: w.dim(-2), numExperts: w.dim(0),
          packedMode: .mxfp8, weight: wq, scales: scales, biases: nil, outerScaleMultiplier: nil)
        replacements.append((path, packed))
        quantizedParams[path + ".weight"] = wq
        quantizedParams[path + ".scales"] = scales
      }
    }
    try EngineOQQuantizer.replaceModules(in: model, replacements)
    _ = try model.update(parameters: ModuleParameters.unflattened(quantizedParams), verify: [.noUnusedKeys])
    model.prepareFusedProjections()
    eval(model)
  }

  /// Creates a deterministic miniature 3-layer DSpark draft model matching `targetCfg`.
  private static func makeSyntheticDSparkModel(
    targetCfg: InklingConfiguration,
    dtype: DType = .float32,
    draftSteps: Int = 7
  ) -> Inkling2DSparkModel {
    let cfg = Inkling2DSparkConfiguration(
      hiddenSize: targetCfg.hiddenSize,
      numLayers: 3,
      numAttentionHeads: targetCfg.attentionHeads,
      numKeyValueHeads: targetCfg.kvHeads,
      headDim: targetCfg.headDim,
      mlpIntermediateSize: targetCfg.intermediateSize * 2,
      vocabSize: targetCfg.vocabSize,
      unpaddedVocabSize: targetCfg.unpaddedVocabSize,
      markovRank: 16,
      draftSteps: draftSteps,
      slidingWindowSize: targetCfg.slidingWindowSize,
      localLayerIDs: [0, 2],
      ropeTheta: 1_000_000.0,
      rmsNormEps: targetCfg.rmsNormEps,
      finalLogitSoftcapping: targetCfg.finalLogitSoftcapping ?? 30.0,
      tapVisits: targetCfg.defaultTapVisits
    )
    let draft = Inkling2DSparkModel(cfg)
    var updated: [String: MLXArray] = [:]
    for (k, v) in draft.parameters().flattened().sorted(by: { $0.0 < $1.0 }) {
      updated[k] = v.asType(dtype)
    }
    updated["fuse_weight"] = (MLXRandom.normal([4, 4]) * Float(0.2)).asType(dtype)
    updated["mask_embed"] = (MLXRandom.normal([cfg.hiddenSize]) * Float(0.1)).asType(dtype)
    updated["markov_head.markov_w1"] = (MLXRandom.normal([cfg.vocabSize, cfg.markovRank]) * Float(0.1)).asType(dtype)
    _ = try? draft.update(parameters: ModuleParameters.unflattened(updated), verify: [.noUnusedKeys])
    draft.prepareFusedCaches()
    eval(draft)
    return draft
  }

  /// Compares `forwardForVerify` on `verifyTokens` (length `M`) against `M` sequential 1-token
  /// `model(tok, cache:)` calls starting from the identical prefilled cache state.
  private static func measureVerifyVsOneTokenMaxDiff(
    model: InklingModel,
    prompt: [Int],
    verifyTokens: [Int]
  ) -> (maxLogitDiff: Float, argmaxMatches: Bool, verifyArgmax: [Int], serialArgmax: [Int]) {
    let promptArr = MLXArray(prompt.map(Int32.init)).reshaped([1, prompt.count])

    let serialCache = model.newCache(parameters: nil)
    _ = model(promptArr, cache: serialCache)
    eval(serialCache)

    var serialRows: [MLXArray] = []
    var serialArgmax: [Int] = []
    for tok in verifyTokens {
      let step = MLXArray([Int32(tok)]).reshaped([1, 1])
      let logits = model(step, cache: serialCache)
      eval(logits)
      serialRows.append(logits)
      serialArgmax.append(Int(argMax(logits[0, 0, 0...], axis: -1).item(Int32.self)))
    }
    let serialAll = concatenated(serialRows, axis: 1).asType(.float32)

    let verifyCache = model.newCache(parameters: nil)
    _ = model(promptArr, cache: verifyCache)
    eval(verifyCache)

    let blockArr = MLXArray(verifyTokens.map(Int32.init)).reshaped([1, verifyTokens.count])
    let (verifyLogits, verifyArgmaxArr, _) = model.forwardForVerify(blockArr, cache: verifyCache)
    eval(verifyLogits, verifyArgmaxArr)
    let verifyArgmax = verifyArgmaxArr.reshaped([-1]).asArray(UInt32.self).map(Int.init)

    let diff = abs(verifyLogits.asType(.float32) - serialAll)
    let maxDiff = diff.max().item(Float.self)
    return (maxDiff, verifyArgmax == serialArgmax, verifyArgmax, serialArgmax)
  }

  /// Reference plain 1-token greedy decode (matching `prefillScheduledLastTokenLogits` prefill).
  private static func plainGreedyDecode(
    model: InklingModel,
    prompt: [Int],
    maxNewTokens: Int,
    prefillChunkSize: Int = 512
  ) -> (tokens: [Int], cache: [KVCache]) {
    let cache = model.newCache(parameters: nil)
    let promptArr = MLXArray(prompt.map(Int32.init)).reshaped([1, prompt.count])
    let (_, firstTok, _) = model.prefillLastTokenLogits(
      promptArr, cache: cache, chunkSize: prefillChunkSize, tapVisits: nil)
    var out = [firstTok]
    while out.count < maxNewTokens {
      let step = MLXArray([Int32(out.last!)]).reshaped([1, 1])
      let logits = model(step, cache: cache)
      let nextArr = argMax(logits[0, 0, 0...], axis: -1)
      eval(nextArr)
      out.append(Int(nextArr.item(Int32.self)))
    }
    return (out, cache)
  }

  /// Minimal pure-CPU Inkling-2 tokenizer for Row 3356 end-to-end serving bridge tests.
  private final class SyntheticInklingTokenizer: MLXLMCommon.Tokenizer, @unchecked Sendable {
    private let tokenToID: [String: Int]
    private let idToToken: [Int: String]
    private let orderedTokens: [String]
    let promptTokensOverride: [Int]
    let eosID: Int

    init(vocab: [String], promptTokens: [Int], eosToken: String = Inkling2Chat.endSampling) {
      var fwd: [String: Int] = [:]
      var rev: [Int: String] = [:]
      for (i, tok) in vocab.enumerated() {
        fwd[tok] = i
        rev[i] = tok
      }
      self.tokenToID = fwd
      self.idToToken = rev
      self.orderedTokens = vocab.sorted { $0.count > $1.count }
      self.promptTokensOverride = promptTokens
      self.eosID = fwd[eosToken] ?? (vocab.count - 1)
    }

    var bosToken: String? { nil }
    var eosToken: String? { idToToken[eosID] }
    var eosTokenId: Int? { eosID }
    var unknownToken: String? { nil }

    func encode(text: String, addSpecialTokens: Bool) -> [Int] {
      var out: [Int] = []
      var rem = Substring(text)
      while !rem.isEmpty {
        if let match = orderedTokens.first(where: { !($0.isEmpty) && rem.hasPrefix($0) }),
          let id = tokenToID[match]
        {
          out.append(id)
          rem = rem.dropFirst(match.count)
        } else {
          rem = rem.dropFirst()
        }
      }
      return out
    }

    func decode(tokenIds: [Int], skipSpecialTokens: Bool) -> String {
      tokenIds.compactMap { idToToken[$0] }.joined()
    }

    func convertTokenToId(_ token: String) -> Int? { tokenToID[token] }
    func convertIdToToken(_ id: Int) -> String? { idToToken[id] }

    func applyChatTemplate(
      messages: [[String: any Sendable]],
      tools: [[String: any Sendable]]?,
      additionalContext: [String: any Sendable]?
    ) throws -> [Int] {
      promptTokensOverride
    }

    func structuredVocabulary(totalSize: Int) -> StructuredOutputVocabulary {
      var table = [[UInt8]](repeating: [], count: totalSize)
      for (id, str) in idToToken where id < totalSize {
        table[id] = Array(str.utf8)
      }
      return StructuredOutputVocabulary(kind: .byteLevel, tokenBytes: table)
    }
  }

  private struct SyntheticInklingProcessor: UserInputProcessor {
    let tokenizer: any MLXLMCommon.Tokenizer

    func prepare(input: UserInput) async throws -> LMInput {
      let messages = DefaultMessageGenerator().generate(from: input)
      let ids = try tokenizer.applyChatTemplate(
        messages: messages, tools: input.tools, additionalContext: input.additionalContext)
      return LMInput(tokens: MLXArray(ids))
    }
  }

  /// Builds a tiny 4-layer looped `InklingModel` (`D = 64, V = 64`) whose residual projections are
  /// zeroed and whose `embed_tokens` is the identity matrix so `lm_head.weight[next, prev]` sets
  /// exact deterministic logits (`softcap(sqrt(D) * weight[next, prev])`) at every step while
  /// exercising the full 6-visit looped target + 3-layer DSpark draft stack on CPU.
  private static func makeScriptedLoopedModelAndEngine(
    transitions: [Int: [(token: Int, weight: Float)]],
    vocabSize: Int = 64,
    slidingWindow: Int = 6
  ) throws -> (model: InklingModel, engine: Inkling2DSparkEngine) {
    let cfg: [String: Any] = [
      "model_type": "inkling2_loop",
      "text_config": [
        "model_type": "inkling2_loop_text",
        "hidden_size": vocabSize,
        "num_hidden_layers": 4,
        "vocab_size": vocabSize,
        "unpadded_vocab_size": vocabSize,
        "num_attention_heads": 4,
        "num_key_value_heads": 2,
        "head_dim": 16,
        "swa_num_attention_heads": 4,
        "swa_num_key_value_heads": 2,
        "swa_head_dim": 16,
        "sliding_window_size": slidingWindow,
        "local_layer_ids": [0, 1, 2],
        "d_rel": 8,
        "rel_extent": 8,
        "sconv_kernel_size": 4,
        "n_layers_per_attn_res_block": 0,
        "max_position_embeddings": 256,
        "n_routed_experts": 4,
        "num_experts_per_tok": 2,
        "n_shared_experts": 0,
        "intermediate_size": 32,
        "dense_intermediate_size": 32,
        "dense_mlp_idx": 0,
        "final_logit_softcapping": 30.0,
        "loop_config": [
          "core_start": 1,
          "core_end": 3,
          "num_passes": 2,
          "gate_rank": 8,
          "is_varloop": false,
        ],
      ] as [String: Any],
    ]
    let config = try InklingConfiguration.decode(from: try jsonData(cfg))
    let model = InklingModel(config)

    var params: [String: MLXArray] = [:]
    for (k, v) in model.parameters().flattened() {
      if k.contains("layernorm.weight") || k.hasSuffix(".norm.weight") || k.hasSuffix(".embed_norm.weight") {
        params[k] = MLXArray.ones(v.shape, dtype: .float32)
      } else if k.hasSuffix(".embed_tokens.weight") {
        params[k] = MLXArray.eye(vocabSize, dtype: .float32)
      } else if k == "lm_head.weight" {
        var mat = [Float](repeating: -0.5, count: vocabSize * vocabSize)
        for (prev, targets) in transitions where prev >= 0 && prev < vocabSize {
          for (tok, w) in targets where tok >= 0 && tok < vocabSize {
            mat[tok * vocabSize + prev] = w
          }
        }
        params[k] = MLXArray(mat, [vocabSize, vocabSize])
      } else {
        params[k] = MLXArray.zeros(v.shape, dtype: .float32)
      }
    }
    _ = try model.update(parameters: ModuleParameters.unflattened(params), verify: .all)
    model.prepareFusedProjections()
    eval(model)

    let draft = makeSyntheticDSparkModel(targetCfg: config, dtype: .float32, draftSteps: 4)
    let engine = Inkling2DSparkEngine(target: model, draft: draft)
    return (model, engine)
  }

  private static func makeModelContainer(
    model: InklingModel,
    tokenizer: SyntheticInklingTokenizer
  ) -> ModelContainer {
    var config = ModelConfiguration(id: "synthetic/inkling2-mini")
    config.eosTokenIds = [tokenizer.eosID]
    config.reasoningConfig = ReasoningConfig(
      startDelimiter: Inkling2Chat.contentThinking,
      endDelimiter: Inkling2Chat.endMessage,
      promptStrategy: .templateFlag(key: "reasoning_effort", defaultOn: true),
      isSpecialToken: true,
      implicitEndDelimiters: [
        Inkling2Chat.contentText,
        Inkling2Chat.contentInvokeToolJSON,
        Inkling2Chat.contentInvokeToolText,
        Inkling2Chat.endSampling,
      ]
    )
    let processor = SyntheticInklingProcessor(tokenizer: tokenizer)
    return ModelContainer(
      context: ModelContext(
        configuration: config, model: model, processor: processor, tokenizer: tokenizer))
  }

  // MARK: - Row 3285: Bit-Exact Multi-Row Verify vs 1-Token Decode

  @Test func row3285_denseVerifyRowsAreBitIdenticalToOneTokenDecodeOnCPU() throws {
    try Device.withDefaultDevice(.cpu) {
      MLXRandom.seed(3285_01)
      let cfg = try Self.makeSyntheticConfig()
      let model = InklingModel(cfg)
      try Self.populateNonZeroTrainedParameters(model, denseDType: .float32)

      // Prompt length 14 (> slidingWindow 8, > relExtent 12, > logScalingNFloor 6) so every
      // attention regime (wrapped SWA, global S > R, tau > 1) is active during verify!
      let prompt = [3, 7, 11, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61]
      let w8Tokens = [5, 13, 17, 21, 25, 33, 39, 45]
      let coPyroTokens = [5, 13, 17, 21, 25, 33, 39, 45, 51, 57, 63, 67, 71, 73, 79, 83, 89, 97, 101, 103]

      let w8 = Self.measureVerifyVsOneTokenMaxDiff(model: model, prompt: prompt, verifyTokens: w8Tokens)
      #expect(w8.maxLogitDiff == 0.0, "FP32 CPU W8 verify diverged from 1-token decode: maxLogitDiff=\(w8.maxLogitDiff)")
      #expect(w8.argmaxMatches, "FP32 CPU W8 verify argmax diverged: \(w8.verifyArgmax) vs \(w8.serialArgmax)")

      let copy = Self.measureVerifyVsOneTokenMaxDiff(model: model, prompt: prompt, verifyTokens: coPyroTokens)
      #expect(copy.maxLogitDiff == 0.0, "FP32 CPU CoPyro(20) verify diverged from 1-token decode: maxLogitDiff=\(copy.maxLogitDiff)")
      #expect(copy.argmaxMatches)
    }
  }

  @Test func row3285_oq4eQuantizedVerifyRowsAreBitIdenticalToOneTokenDecodeOnCPU() throws {
    try Device.withDefaultDevice(.cpu) {
      MLXRandom.seed(3285_02)
      let cfg = try Self.makeSyntheticConfig()
      let model = InklingModel(cfg)
      try Self.installSyntheticOQ4EQuantization(model, dtype: .float32)

      let prompt = [2, 6, 10, 14, 18, 22, 26, 30, 34, 38, 42, 46, 50, 54]
      let w8Tokens = [4, 8, 12, 16, 20, 24, 28, 32]
      let coPyroTokens = [4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 52, 56, 60, 64, 68, 72, 76, 80]

      let w8 = Self.measureVerifyVsOneTokenMaxDiff(model: model, prompt: prompt, verifyTokens: w8Tokens)
      #expect(w8.maxLogitDiff == 0.0, "oQ4e CPU W8 verify diverged from 1-token decode: maxLogitDiff=\(w8.maxLogitDiff)")
      #expect(w8.argmaxMatches)

      let copy = Self.measureVerifyVsOneTokenMaxDiff(model: model, prompt: prompt, verifyTokens: coPyroTokens)
      #expect(copy.maxLogitDiff == 0.0, "oQ4e CPU CoPyro(20) verify diverged from 1-token decode: maxLogitDiff=\(copy.maxLogitDiff)")
      #expect(copy.argmaxMatches)
    }
  }

  @Test func row3285_tinySyntheticGPUVerifyMatchesOneTokenDecodeBitForBit() throws {
    // Tiny (<2 MB) synthetic GPU check exercising exact Metal K1-K7, Fast Path A, gemv/qmv,
    // MLXRowExactQuantizedLinear, and packed affine / NVFP4 / MXFP8 gather_qmv.
    guard Device.defaultDevice().deviceType == .gpu else { return }
    MLXRandom.seed(3285_03)
    let cfg = try Self.makeSyntheticConfig()
    let prompt = [3, 7, 11, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61]
    let w8Tokens = [5, 13, 17, 21, 25, 33, 39, 45]
    let coPyroTokens = [5, 13, 17, 21, 25, 33, 39, 45, 51, 57, 63, 67, 71, 73, 79, 83, 89, 97, 101, 103]

    // 1. BF16 dense projections
    let bf16Model = InklingModel(cfg)
    try Self.castDenseToBF16(bf16Model)
    let bf16W8 = Self.measureVerifyVsOneTokenMaxDiff(model: bf16Model, prompt: prompt, verifyTokens: w8Tokens)
    #expect(bf16W8.maxLogitDiff == 0.0, "BF16 GPU W8 verify diverged: maxLogitDiff=\(bf16W8.maxLogitDiff)")
    #expect(bf16W8.argmaxMatches)
    let bf16Copy = Self.measureVerifyVsOneTokenMaxDiff(model: bf16Model, prompt: prompt, verifyTokens: coPyroTokens)
    #expect(bf16Copy.maxLogitDiff == 0.0, "BF16 GPU CoPyro(20) verify diverged: maxLogitDiff=\(bf16Copy.maxLogitDiff)")
    #expect(bf16Copy.argmaxMatches)

    // 2. oQ4e-style 8-bit affine attention/lm_head + 4-bit packed affine experts
    let oq4eModel = InklingModel(cfg)
    try Self.installSyntheticOQ4EQuantization(oq4eModel)
    let oqW8 = Self.measureVerifyVsOneTokenMaxDiff(model: oq4eModel, prompt: prompt, verifyTokens: w8Tokens)
    #expect(oqW8.maxLogitDiff == 0.0, "oQ4e GPU W8 verify diverged: maxLogitDiff=\(oqW8.maxLogitDiff)")
    #expect(oqW8.argmaxMatches)
    let oqCopy = Self.measureVerifyVsOneTokenMaxDiff(model: oq4eModel, prompt: prompt, verifyTokens: coPyroTokens)
    #expect(oqCopy.maxLogitDiff == 0.0, "oQ4e GPU CoPyro(20) verify diverged: maxLogitDiff=\(oqCopy.maxLogitDiff)")
    #expect(oqCopy.argmaxMatches)

    // 3. Official NVFP4 + MXFP8 packed MoE experts + BF16 dense projections
    let nvfp4Model = InklingModel(cfg)
    try Self.installSyntheticNVFP4MXFP8Quantization(nvfp4Model)
    let nvW8 = Self.measureVerifyVsOneTokenMaxDiff(model: nvfp4Model, prompt: prompt, verifyTokens: w8Tokens)
    #expect(nvW8.maxLogitDiff == 0.0, "NVFP4+MXFP8 GPU W8 verify diverged: maxLogitDiff=\(nvW8.maxLogitDiff)")
    #expect(nvW8.argmaxMatches)
    let nvCopy = Self.measureVerifyVsOneTokenMaxDiff(model: nvfp4Model, prompt: prompt, verifyTokens: coPyroTokens)
    #expect(nvCopy.maxLogitDiff == 0.0, "NVFP4+MXFP8 GPU CoPyro(20) verify diverged: maxLogitDiff=\(nvCopy.maxLogitDiff)")
    #expect(nvCopy.argmaxMatches)
  }

  @Test func row3285_endToEndDSparkGreedyMatchesPlainDecodeAcrossRollbackAndCoPyroOnCPU() async throws {
    try await Device.withDefaultDevice(.cpu) {
      MLXRandom.seed(3285_04)
      let cfg = try Self.makeSyntheticConfig(hiddenSize: 128, headDim: 32, numHeads: 4, numKVHeads: 2, slidingWindow: 6, relExtent: 8)
      let model = InklingModel(cfg)
      try Self.installSyntheticOQ4EQuantization(model, dtype: .float32)
      let draft = Self.makeSyntheticDSparkModel(targetCfg: cfg, dtype: .float32)
      let engine = Inkling2DSparkEngine(target: model, draft: draft)

      let prompt = [2, 5, 9, 14, 19, 25, 31, 37, 41, 47, 53, 59]
      let maxNew = 22
      let (plainTokens, _) = Self.plainGreedyDecode(model: model, prompt: prompt, maxNewTokens: maxNew)

      // 1. Partial/zero/full acceptance via overrideDraftProposal on fixed W8
      let dsparkFixed = try engine.generateGreedy(
        promptTokens: prompt, maxNewTokens: maxNew, fixedWidth: .w8, enableCoPyro: false
      ) { roundIdx, _ in
        switch roundIdx % 3 {
        case 0: return [1, 1, 1, 1, 1, 1, 1] // zero acceptance
        case 1: return Array(plainTokens.dropFirst(1).prefix(7)) // partial/full match
        default: return [0, 2, 4, 6, 8, 10, 12]
        }
      }
      #expect(dsparkFixed.tokens == plainTokens)
      #expect(dsparkFixed.finalTargetOffset == prompt.count + maxNew - 1)
      #expect(dsparkFixed.finalDraftContextLength == prompt.count + maxNew - 1)

      // 2. Streaming greedy with adaptive width + CoPyro enabled
      var streamedSnapshots: [[Int]] = []
      let streamed = try await engine.generateGreedyStreaming(
        promptTokens: prompt, maxNewTokens: maxNew, enableCoPyro: true
      ) { tokens in
        streamedSnapshots.append(tokens)
        return true
      }
      #expect(streamed.tokens == plainTokens)
      #expect(streamedSnapshots.last == plainTokens)
    }
  }

  // MARK: - Row 3356: Production Agent Admission, Sampled/Tools/JSON/ThinkingBudget & DFlare Reuse

  @Test func row3356_supportedAgentFeaturesAdmitProductionControlsWhileDefaultAcceptsStaysGreedyOnly() {
    setenv("ORVLET_INKLING2_DSPARK", "1", 1)
    defer { unsetenv("ORVLET_INKLING2_DSPARK") }

    #expect(NativeInkling2ServingBridge.supportedAgentFeatures == [.sampled, .toolProtocol, .jsonMatcher, .thinkingBudget])

    let tool = LocalToolDefinition(
      name: "get_weather",
      description: "Fetch weather",
      parameters: Data(#"{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}"#.utf8))
    var req = LocalInferenceRequest(
      messages: [.init(role: .user, content: "Weather in Paris?")],
      tools: [tool],
      toolChoice: .auto,
      parallelTools: false,
      maxTokens: 32,
      temperature: 0.7)
    req.responseFormat = .jsonObject
    req.thinkingBudget = 16

    // Default accepts(_:) stays greedy-only; supportedAgentFeatures admits full production agent controls.
    #expect(!NativeInkling2ServingBridge.accepts(req))
    #expect(NativeInkling2ServingBridge.accepts(req, agentFeatures: NativeInkling2ServingBridge.supportedAgentFeatures))
  }

  @Test func row3356_tempPositiveLosslessStochasticVerificationAndSeededParityOnCPU() async throws {
    try await Device.withDefaultDevice(.cpu) {
      MLXRandom.seed(3356_01)
      let cfg = try Self.makeSyntheticConfig(hiddenSize: 128, headDim: 32, numHeads: 4, numKVHeads: 2, slidingWindow: 6, relExtent: 8)
      let model = InklingModel(cfg)
      try Self.populateNonZeroTrainedParameters(model, denseDType: .float32)
      let draft = Self.makeSyntheticDSparkModel(targetCfg: cfg, dtype: .float32)
      let engine = Inkling2DSparkEngine(target: model, draft: draft)

      let prompt = [3, 7, 11, 15, 19, 23, 27, 31, 35, 39]
      let maxNew = 16

      // 1. Seeded temp > 0 via Inkling2DSparkEngine must match plain 1-token seeded decode bit-for-bit!
      let seed: UInt64 = 42_4242
      let plainSampler = GenerateParameters(temperature: 0.85, topP: 0.95, topK: 0, seed: seed).sampler()
      let plainCache = model.newCache(parameters: nil)
      let (firstLogits, _, _) = model.prefillLastTokenLogits(
        MLXArray(prompt.map(Int32.init)).reshaped([1, prompt.count]), cache: plainCache, chunkSize: 512, tapVisits: nil)
      var plainSeeded = [plainSampler.sample(logits: firstLogits.reshaped([1, -1])).reshaped([-1])[0].item(Int.self)]
      while plainSeeded.count < maxNew {
        let stepLogits = model(MLXArray([Int32(plainSeeded.last!)]).reshaped([1, 1]), cache: plainCache)
        plainSeeded.append(plainSampler.sample(logits: stepLogits.reshaped([1, -1])).reshaped([-1])[0].item(Int.self))
      }

      let dsparkSeededSampler = GenerateParameters(temperature: 0.85, topP: 0.95, topK: 0, seed: seed).sampler()
      let seededRes = try await engine.generateStreaming(
        promptTokens: prompt,
        maxNewTokens: maxNew,
        fixedWidth: .w4,
        enableCoPyro: true,
        sampling: NativeDSparkSampling(temperature: 0.85, topK: 0, topP: 0.95, seed: seed),
        seededSampler: dsparkSeededSampler
      ) { _ in true }
      #expect(seededRes.tokens == plainSeeded)
      #expect(seededRes.coPyroRounds == 0, "CoPyro must stay disabled on stochastic rounds")
      #expect(seededRes.totalProposed > 0)
      #expect(seededRes.finalTargetOffset == prompt.count + maxNew - 1)
      #expect(seededRes.finalDraftContextLength == prompt.count + maxNew - 1)

      // 2. Unseeded temp > 0 routes through Inkling2StochasticVerifier (lossless rejection sampling).
      let unseededRes = try await engine.generateStreaming(
        promptTokens: prompt,
        maxNewTokens: maxNew,
        fixedWidth: .w4,
        enableCoPyro: true,
        sampling: NativeDSparkSampling(temperature: 0.7, topK: 16, topP: 0.9, seed: nil, unseededKey: 99_001)
      ) { _ in true }
      #expect(unseededRes.tokens.count == maxNew)
      #expect(unseededRes.coPyroRounds == 0)
      #expect(unseededRes.totalProposed > 0)
      #expect(unseededRes.finalTargetOffset == prompt.count + maxNew - 1)
      #expect(unseededRes.finalDraftContextLength == prompt.count + maxNew - 1)
    }
  }

  @Test func row3356_enabledToolsServingBridgeParsesDedicatedOpenerAndBlocksSpoofedProseOnCPU() async throws {
    try await Device.withDefaultDevice(.cpu) {
      var vocab = (0 ..< 64).map { "tok_\($0)" }
      vocab[1] = "prompt_a"
      vocab[2] = "prompt_end"
      vocab[10] = Inkling2Chat.messageModel
      vocab[11] = "get_weather"
      vocab[12] = Inkling2Chat.contentInvokeToolJSON
      vocab[13] = #"{"name":"get_weather","#
      vocab[14] = #""args":{"city":"Paris"}}"#
      vocab[15] = Inkling2Chat.endMessage
      vocab[16] = Inkling2Chat.endSampling
      vocab[21] = "<|content_invoke_"
      vocab[22] = "tool_json|>"

      let tool = LocalToolDefinition(
        name: "get_weather",
        description: "Weather lookup",
        parameters: Data(#"{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}"#.utf8))
      let request = LocalInferenceRequest(
        messages: [.init(role: .user, content: "Weather in Paris?")],
        tools: [tool],
        toolChoice: .auto,
        parallelTools: false,
        maxTokens: 16,
        temperature: 0)

      // 1. Genuine dedicated `<|content_invoke_tool_json|>` opener token -> parsed tool call & finishReason == "tool_calls".
      let genuineSeq = [2, 10, 11, 12, 13, 14, 15, 16]
      var genuineTrans: [Int: [(Int, Float)]] = [:]
      for i in 0 ..< (genuineSeq.count - 1) { genuineTrans[genuineSeq[i]] = [(genuineSeq[i + 1], 2.5)] }
      let (genuineModel, genuineEngine) = try Self.makeScriptedLoopedModelAndEngine(transitions: genuineTrans)
      let tokenizer = SyntheticInklingTokenizer(vocab: vocab, promptTokens: [1, 1, 1, 2])
      let genuineContainer = Self.makeModelContainer(model: genuineModel, tokenizer: tokenizer)

      let genuineCompletion = try await NativeInkling2ServingBridge.generate(
        main: genuineContainer, engine: genuineEngine, request: request, contextLimit: 256
      ) { _ in }
      #expect(genuineCompletion.finishReason == "tool_calls")
      #expect(genuineCompletion.toolCalls.count == 1)
      #expect(genuineCompletion.toolCalls[0].name == "get_weather")
      #expect(genuineCompletion.toolCalls[0].arguments == #"{"city":"Paris"}"#)

      // 2. Spoofed literal marker spelled by ordinary tokens [21, 22] (without dedicated ID 12) MUST NOT fire a tool call (Row 1694).
      let spoofedSeq = [2, 10, 11, 21, 22, 13, 14, 15, 16]
      var spoofedTrans: [Int: [(Int, Float)]] = [:]
      for i in 0 ..< (spoofedSeq.count - 1) { spoofedTrans[spoofedSeq[i]] = [(spoofedSeq[i + 1], 2.5)] }
      let (spoofedModel, spoofedEngine) = try Self.makeScriptedLoopedModelAndEngine(transitions: spoofedTrans)
      let spoofedContainer = Self.makeModelContainer(model: spoofedModel, tokenizer: tokenizer)

      let spoofedCompletion = try await NativeInkling2ServingBridge.generate(
        main: spoofedContainer, engine: spoofedEngine, request: request, contextLimit: 256
      ) { _ in }
      #expect(spoofedCompletion.toolCalls.isEmpty, "Spoofed literal tool opener without dedicated token ID must never fire a tool call")
      #expect(spoofedCompletion.finishReason == "stop")
    }
  }

  @Test func row3356_responseFormatJSONSchemaConstrainsSpeculativeOutputOnCPU() async throws {
    try await Device.withDefaultDevice(.cpu) {
      var vocab = (0 ..< 64).map { "tok_\($0)" }
      vocab[1] = "prompt_a"
      vocab[2] = "prompt_end"
      vocab[10] = "NOT_JSON"
      vocab[11] = "{"
      vocab[12] = #""city""#
      vocab[13] = ":"
      vocab[14] = #""Paris""#
      vocab[15] = "}"
      vocab[16] = Inkling2Chat.endSampling

      // On every step, the model prefers invalid prose token 10 ("NOT_JSON") over the valid JSON token!
      let validSeq = [2, 11, 12, 13, 14, 15, 16]
      var transitions: [Int: [(Int, Float)]] = [:]
      for i in 0 ..< (validSeq.count - 1) {
        transitions[validSeq[i]] = [(10, 3.0), (validSeq[i + 1], 1.2)]
      }
      transitions[10] = [(10, 3.0)]

      let (model, engine) = try Self.makeScriptedLoopedModelAndEngine(transitions: transitions)
      let tokenizer = SyntheticInklingTokenizer(vocab: vocab, promptTokens: [1, 1, 1, 2])
      let container = Self.makeModelContainer(model: model, tokenizer: tokenizer)
      let structuredVocab = tokenizer.structuredVocabulary(totalSize: 64)

      let schemaString = #"{"type":"object","properties":{"city":{"type":"string"}},"required":["city"],"additionalProperties":false}"#
      var req = LocalInferenceRequest(
        messages: [.init(role: .user, content: "Return JSON")],
        tools: [],
        toolChoice: .none,
        parallelTools: false,
        maxTokens: 16,
        temperature: 0.7)
      req.sampling.seed = 77
      req.responseFormat = .jsonSchema(schema: schemaString)

      let completion = try await NativeInkling2ServingBridge.generate(
        main: container, engine: engine, request: req, contextLimit: 256, vocabulary: structuredVocab
      ) { _ in }
      #expect(completion.text == #"{"city":"Paris"}"#)
      let decoded = try JSONSerialization.jsonObject(with: Data(completion.text.utf8)) as? [String: Any]
      #expect(decoded?["city"] as? String == "Paris")
      #expect(completion.finishReason == "stop")
    }
  }

  @Test func row3356_activeThinkingBudgetForcesCloseAndReportsMetadataOnCPU() async throws {
    try await Device.withDefaultDevice(.cpu) {
      var vocab = (0 ..< 64).map { "tok_\($0)" }
      vocab[1] = "prompt_a"
      vocab[2] = Inkling2Chat.contentThinking
      vocab[10] = " step1"
      vocab[11] = " step2"
      vocab[12] = " step3"
      vocab[13] = " step4"
      vocab[14] = " step5"
      vocab[15] = Inkling2Chat.endMessage
      vocab[16] = Inkling2Chat.contentText
      vocab[17] = "Final answer."
      vocab[18] = Inkling2Chat.endSampling

      // Unconstrained model wants 5 thinking tokens before closing; budget = 3 forces `<|end_message|>` after step3!
      let transitions: [Int: [(Int, Float)]] = [
        2: [(10, 2.5)],
        10: [(11, 2.5)],
        11: [(12, 2.5)],
        12: [(13, 2.5)],
        13: [(14, 2.5)],
        14: [(15, 2.5)],
        15: [(16, 2.5)],
        16: [(17, 2.5)],
        17: [(18, 2.5)],
      ]
      let (model, engine) = try Self.makeScriptedLoopedModelAndEngine(transitions: transitions)
      let tokenizer = SyntheticInklingTokenizer(vocab: vocab, promptTokens: [1, 1, 1, 2])
      let container = Self.makeModelContainer(model: model, tokenizer: tokenizer)

      var req = LocalInferenceRequest(
        messages: [.init(role: .user, content: "Think briefly")],
        tools: [],
        toolChoice: .none,
        parallelTools: false,
        maxTokens: 20,
        temperature: 0)
      req.thinking = true
      req.thinkingBudget = 3

      final class SnapshotCollector: @unchecked Sendable {
        let lock = NSLock()
        var reasoning: [String] = []
        var answer: [String] = []
        func addReasoning(_ s: String) { lock.withLock { reasoning.append(s) } }
        func addAnswer(_ s: String) { lock.withLock { answer.append(s) } }
      }
      let collector = SnapshotCollector()
      let completion = try await NativeInkling2ServingBridge.generate(
        main: container, engine: engine, request: req, contextLimit: 256,
        onReasoning: { collector.addReasoning($0) },
        onSnapshot: { collector.addAnswer($0) }
      )
      #expect(completion.reasoning == " step1 step2 step3")
      #expect(completion.reasoningTokens == 3)
      #expect(completion.thinkingClosedBy == "thinking_budget")
      #expect(completion.text == "Final answer.")
      #expect(completion.finishReason == "stop")
      #expect(collector.reasoning.last == " step1 step2 step3")
      #expect(collector.answer.last == "Final answer.")
    }
  }

  @Test func row3356_dflareContextRingPreservedAcrossPrefixCacheHitsAndSamplingCompatibleExactEndReplayOnCPU() async throws {
    try await Device.withDefaultDevice(.cpu) {
      MLXRandom.seed(3356_05)
      let cfg = try Self.makeSyntheticConfig(
        hiddenSize: 128, headDim: 32, numHeads: 4, numKVHeads: 2, slidingWindow: 6, relExtent: 8)
      let model = InklingModel(cfg)
      try Self.populateNonZeroTrainedParameters(model, denseDType: .float32)
      let draft = Self.makeSyntheticDSparkModel(targetCfg: cfg, dtype: .float32)
      let engine = Inkling2DSparkEngine(target: model, draft: draft)

      let store = NativePromptReuse()
      let governor = EngineGovernor(observeSystem: false)
      let reserve: (Int, UInt64) throws -> NativeMemoryLease = { tokens, extra in
        try governor.reserveModelMemory(
          NativeMemoryEstimate(cacheBytes: UInt64(max(1, tokens)) * 256, overheadBytes: extra),
          job: UUID().uuidString)
      }

      // Prompt length 18 with chunk size 8 -> grid anchors at [8, 16] and end 18 (past slidingWindow 6,
      // so DFlare local rings `draftCaches[0, 2]` have wrapped!).
      let prompt1 = [2, 5, 9, 13, 17, 21, 25, 29, 33, 37, 41, 45, 49, 53, 57, 61, 65, 69]
      let key = "inkling2-row3356-reuse/chunk:8"

      // Turn 1: cold greedy prefill + decode; stages & commits target + Inkling2DFlareRing checkpoints + boundary logits.
      let turn1 = try await engine.generateStreaming(
        promptTokens: prompt1, maxNewTokens: 10, fixedWidth: .w4, enableCoPyro: false,
        prefillChunkSize: 8, reuse: store, reuseKey: key, partition: .default
      ) { _ in true }
      #expect(turn1.cachedPromptTokens == 0)
      #expect(store.commit(reserve: reserve))

      // Turn 2: exact same prompt1, NOW sampled (temp = 0.85, seed = 999) -> hits exact-end cache (0 forwards!)
      // and samples firstToken from retained `boundary.logits` under Turn 2's sampling controls!
      let coldTurn2Sampler = GenerateParameters(temperature: 0.85, topP: 0.95, topK: 0, seed: 999).sampler()
      let coldTurn2 = try await engine.generateStreaming(
        promptTokens: prompt1, maxNewTokens: 10, fixedWidth: .w4, enableCoPyro: false,
        prefillChunkSize: 8,
        sampling: NativeDSparkSampling(temperature: 0.85, topK: 0, topP: 0.95, seed: 999),
        seededSampler: coldTurn2Sampler
      ) { _ in true }

      let warmTurn2Sampler = GenerateParameters(temperature: 0.85, topP: 0.95, topK: 0, seed: 999).sampler()
      let warmTurn2 = try await engine.generateStreaming(
        promptTokens: prompt1, maxNewTokens: 10, fixedWidth: .w4, enableCoPyro: false,
        prefillChunkSize: 8,
        sampling: NativeDSparkSampling(temperature: 0.85, topK: 0, topP: 0.95, seed: 999),
        seededSampler: warmTurn2Sampler,
        reuse: store, reuseKey: key, partition: .default
      ) { _ in true }
      #expect(warmTurn2.cachedPromptTokens == prompt1.count, "Exact prompt repeat must hit exact-end cache")
      #expect(warmTurn2.tokens == coldTurn2.tokens, "Exact-end replay must sample from boundary.logits under Turn 2 controls")
      #expect(store.commit(reserve: reserve))

      // Turn 3: follow-up sharing prefix [0..<16] (wrapped DFlare rings at anchor 16) + new suffix!
      let prompt3 = Array(prompt1.prefix(16)) + [73, 77, 81, 85, 89]
      let coldTurn3 = try await engine.generateStreaming(
        promptTokens: prompt3, maxNewTokens: 12, fixedWidth: .w4, enableCoPyro: false,
        prefillChunkSize: 8
      ) { _ in true }

      let warmTurn3 = try await engine.generateStreaming(
        promptTokens: prompt3, maxNewTokens: 12, fixedWidth: .w4, enableCoPyro: false,
        prefillChunkSize: 8, reuse: store, reuseKey: key, partition: .default
      ) { _ in true }
      #expect(warmTurn3.cachedPromptTokens == 16, "Prefix hit must restore wrapped DFlare rings at grid anchor 16")
      #expect(warmTurn3.tokens == coldTurn3.tokens, "Prefix-reused DSpark turn must match cold run bit-for-bit")
      #expect(warmTurn3.finalDraftContextLength == coldTurn3.finalDraftContextLength)
    }
  }
}
