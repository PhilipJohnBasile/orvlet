// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
@_spi(GemmaEncoder) import MLXLLM
import MLXNN
import MLXVLM

private let row2289CompiledGemma4Softcap: @Sendable (MLXArray, MLXArray) -> MLXArray = compile(
  shapeless: true
) { logits, cap in
  tanh(logits / cap) * cap
}

private let row2289CompiledAddRMSNorm: @Sendable (MLXArray, MLXArray, MLXArray) -> MLXArray = compile(
  shapeless: true
) { residual, x, weight in
  residual + MLXFast.rmsNorm(x, weight: weight, eps: 1e-6)
}

/// Layer-major prefill groups for SSD-streamed expert models (row 2289,
/// `specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md`).
///
/// With SSD-streamed experts, running chunk-major prefill sweeps every layer's expert bank once per
/// chunk. Grouping `G` plain prefill chunks and stepping layer `0 ..< L` across all chunks of the
/// group before advancing to the next layer stages each layer's routed expert union once per group
/// while preserving each chunk's exact `[1, sliceLen, hidden]` attention, KV-cache, router and
/// `gatherQuantizedMM` tensor shapes bit for bit.
enum NativeLayerMajorPrefillGroups {
  static let defaultGroupSize = 4
  static let maxGroupSize = 16

  /// Optional in-process override for deterministic unit tests.
  @TaskLocal static var groupSizeOverride: Int?

  /// Effective prefill group size (`1` disables grouping).
  static var groupSize: Int {
    if let override = groupSizeOverride {
      return override <= 0 ? 1 : min(override, maxGroupSize)
    }
    return resolvedGroupSize(
      environmentValue: ProcessInfo.processInfo.environment["ORVLET_ENGINE_PREFILL_GROUP"])
  }

  static func resolvedGroupSize(environmentValue raw: String?) -> Int {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return defaultGroupSize
    }
    if trimmed == "0" { return 1 }
    if trimmed == "1" { return defaultGroupSize }
    if let parsed = Int(trimmed), parsed >= 2 {
      return min(parsed, maxGroupSize)
    }
    return defaultGroupSize
  }

  /// Partitions `total` prompt tokens according to `prefill.forEachChunk(total:)` into groups of up
  /// to `groupSize` prefill ranges, folding the reserved final logits slice onto the end of the
  /// final group so it reuses that group's staged experts without changing any slice shape.
  static func partitionRanges(
    total: Int, prefill: PrefillParameters, groupSize: Int
  ) throws -> (groups: [[Range<Int>]], prefillCount: Int)? {
    guard total > 1, groupSize > 1 else { return nil }
    var silent = prefill
    silent.progress = nil
    var prefillRanges: [Range<Int>] = []
    let processed = try silent.forEachChunk(total: total) { range in
      prefillRanges.append(range)
    }
    guard !prefillRanges.isEmpty, processed < total else { return nil }
    var groups: [[Range<Int>]] = []
    var cursor = 0
    while cursor < prefillRanges.count {
      let end = min(cursor + groupSize, prefillRanges.count)
      groups.append(Array(prefillRanges[cursor..<end]))
      cursor = end
    }
    groups[groups.count - 1].append(processed..<total)
    return (groups, prefillRanges.count)
  }

  /// Partitions explicit chunk counts (`NativePromptSchedule.chunks`) into layer-major groups.
  static func partitionChunks(
    _ chunks: [Int], groupSize: Int, foldFinalSlice: Bool
  ) -> (groups: [[Range<Int>]], separateFinalRange: Range<Int>?)? {
    guard chunks.count > 1, groupSize > 1 else { return nil }
    var ranges: [Range<Int>] = []
    ranges.reserveCapacity(chunks.count)
    var offset = 0
    for count in chunks {
      guard count > 0 else { return nil }
      ranges.append(offset ..< (offset + count))
      offset += count
    }
    let prefillRanges = Array(ranges.dropLast())
    let finalRange = ranges[ranges.count - 1]
    guard !prefillRanges.isEmpty else { return nil }
    var groups: [[Range<Int>]] = []
    var cursor = 0
    while cursor < prefillRanges.count {
      let end = min(cursor + groupSize, prefillRanges.count)
      groups.append(Array(prefillRanges[cursor..<end]))
      cursor = end
    }
    if foldFinalSlice {
      groups[groups.count - 1].append(finalRange)
      return (groups, nil)
    }
    return (groups, finalRange)
  }

  private static func unwrap(
    _ model: any LanguageModel, prefill: PrefillParameters
  ) -> (base: any LanguageModel, prefill: PrefillParameters) {
    if let fused = model as? MegakernelDecodeModel {
      return unwrap(fused.base, prefill: prefill)
    }
    if let paged = model as? LabPagedKVModelAdapter {
      return unwrap(paged.base, prefill: prefill)
    }
    if let half = model as? NativeHalfPrecisionKVModelAdapter {
      return unwrap(half.base, prefill: prefill)
    }
    if let quantized = model as? LabQuantizedKVModelAdapter {
      var adjusted = prefill
      adjusted.stepSize = min(prefill.stepSize ?? quantized.prefillChunk, quantized.prefillChunk)
      return unwrap(quantized.base, prefill: adjusted)
    }
    return (model, prefill)
  }

  /// Executes a plain text-only `prepare` in layer-major prefill groups when `model` wraps a
  /// streamed Gemma 4 VLM container (`MLXVLM.Gemma4` or `MLXVLM.Gemma4Unified`) and `groupSize > 1`.
  /// Returns `nil` when ineligible so the caller falls back to `base.prepare` untouched.
  static func prepareTextOnly(
    model: any LanguageModel,
    input: LMInput,
    cache: [KVCache],
    state: LMOutput.State?,
    prefill: PrefillParameters
  ) throws -> PrepareResult? {
    guard input.image == nil, input.video == nil, input.audio == nil, state == nil else {
      return nil
    }
    let activeGroupSize = groupSize
    guard activeGroupSize > 1 else { return nil }
    let (unwrapped, effectivePrefill) = unwrap(model, prefill: prefill)
    let textConfig: MLXVLM.Gemma4TextConfiguration
    let rootModule: Module
    if let vlm = unwrapped as? MLXVLM.Gemma4 {
      textConfig = vlm.config.textConfiguration
      rootModule = vlm
    } else if let unified = unwrapped as? MLXVLM.Gemma4Unified {
      textConfig = unified.config.textConfiguration
      rootModule = unified
    } else {
      return nil
    }
    guard let plan = extractVLMGemma4Plan(root: rootModule, config: textConfig) else {
      return nil
    }
    let y = textOnlyPromptTokens(input).expandedDimensions(axis: 0)
    let totalPositions = y.dim(1)
    guard let partitioned = try partitionRanges(
      total: totalPositions, prefill: effectivePrefill, groupSize: activeGroupSize)
    else {
      return nil
    }
    let logits = try withPreparedCache(cache, lengths: input.text.sequenceLengths) {
      try executeVLMGemma4Groups(
        plan: plan,
        tokens: y,
        groups: partitioned.groups,
        totalPositions: totalPositions,
        cache: cache,
        progress: prefill.progress
      )
    }
    return .logits(LMOutput(logits: logits))
  }

  /// Executes an explicit chunk schedule (`NativePromptBoundary.resume`) in layer-major groups when
  /// `model` wraps a streamed `MLXLLM.Gemma4Model` or `NativeNaiveN05FlashModel` and `groupSize > 1`.
  /// Returns `nil` when ineligible so `NativePromptBoundary.resume` runs its untouched loop.
  static func resumeChunks(
    model: any LanguageModel,
    input: LMInput,
    cache: [KVCache],
    chunks: [Int],
    prefill: PrefillParameters
  ) throws -> LMOutput? {
    let activeGroupSize = groupSize
    guard activeGroupSize > 1, chunks.count > 1 else { return nil }
    let (unwrapped, _) = unwrap(model, prefill: prefill)
    // Every non-final chunk must be free of short-prefill padding so slices never mutate earlier offsets.
    let priorTotal = chunks.dropLast().reduce(0, +)
    let lastCount = chunks[chunks.count - 1]
    if canTrimPromptCache(cache) {
      guard chunks.dropLast().allSatisfy({ $0 >= NativeShortPrefillPad.shapeStableRows }) else {
        return nil
      }
    }
    let foldFinal: Bool
    let finalPadding: Int
    let trimmableBeforeLast = cache.allSatisfy { $0.isTrimmable(after: priorTotal) }
    if !trimmableBeforeLast {
      foldFinal = true
      finalPadding = 0
    } else if lastCount >= NativeShortPrefillPad.shapeStableRows {
      foldFinal = true
      finalPadding = 0
    } else {
      let pad = NativeShortPrefillPad.shapeStableRows - lastCount
      if cache.allSatisfy({ $0.isTrimmable(after: priorTotal + lastCount + pad) }) {
        foldFinal = true
        finalPadding = pad
      } else {
        foldFinal = false
        finalPadding = 0
      }
    }

    if let llm = unwrapped as? MLXLLM.Gemma4Model,
      let plan = extractLLMGemma4Plan(model: llm)
    {
      guard let partitioned = partitionChunks(
        chunks, groupSize: activeGroupSize, foldFinalSlice: foldFinal)
      else { return nil }
      return try executeLLMGemma4Resume(
        model: model,
        plan: plan,
        input: input,
        cache: cache,
        groups: partitioned.groups,
        separateFinalRange: partitioned.separateFinalRange,
        finalPadding: finalPadding,
        prefill: prefill
      )
    }

    if let naive = unwrapped as? NativeNaiveN05FlashModel,
      hasStreamedJANGHStore(naive)
    {
      guard let partitioned = partitionChunks(
        chunks, groupSize: activeGroupSize, foldFinalSlice: foldFinal)
      else { return nil }
      return try executeNaiveN05Resume(
        model: model,
        naive: naive,
        input: input,
        cache: cache,
        groups: partitioned.groups,
        separateFinalRange: partitioned.separateFinalRange,
        finalPadding: finalPadding,
        prefill: prefill
      )
    }

    return nil
  }

  // MARK: - MLXVLM.Gemma4 / Gemma4Unified

  private struct VLMGemma4LayerSpec {
    let isSliding: Bool
    let headDim: Int
    let numHeads: Int
    let numKVHeads: Int
    let useKEqV: Bool
    let inputLayerNorm: any UnaryLayer
    let postAttentionLayerNorm: any UnaryLayer
    let preFeedforwardLayerNorm: any UnaryLayer
    let postFeedforwardLayerNorm: any UnaryLayer
    let postFeedforwardLayerNorm1: any UnaryLayer
    let postFeedforwardLayerNorm2: any UnaryLayer
    let preFeedforwardLayerNorm2: any UnaryLayer
    let mlp: any UnaryLayer
    let qProj: any UnaryLayer
    let kProj: any UnaryLayer
    let vProj: (any UnaryLayer)?
    let oProj: any UnaryLayer
    let qNorm: any UnaryLayer
    let kNorm: any UnaryLayer
    let vNorm: any UnaryLayer
    let rope: any OffsetLayer
    let routerProj: any UnaryLayer
    let routerScale: MLXArray
    let perExpertScale: MLXArray
    let layerScalar: MLXArray
    let store: NativeGemma4ExpertStore
  }

  private struct VLMGemma4Plan {
    let hiddenSize: Int
    let hiddenLayers: Int
    let slidingWindow: Int
    let rmsNormEps: Float
    let topKExperts: Int
    let finalLogitSoftcapping: Float?
    let embedTokens: Embedding
    let finalNorm: any UnaryLayer
    let lmHead: Linear?
    let layers: [VLMGemma4LayerSpec]
  }

  private static func extractVLMGemma4Plan(
    root: Module, config cfg: MLXVLM.Gemma4TextConfiguration
  ) -> VLMGemma4Plan? {
    guard cfg.enableMoEBlock,
      cfg.numKVSharedLayers == 0,
      cfg.hiddenSizePerLayerInput == 0,
      let topKExperts = cfg.topKExperts, topKExperts > 0,
      cfg.layerTypes.count == cfg.hiddenLayers
    else { return nil }

    let byPath = Dictionary(root.namedModules(), uniquingKeysWith: { first, _ in first })
    let params = Dictionary(root.parameters().flattened(), uniquingKeysWith: { first, _ in first })
    guard let embedTokens = byPath["language_model.model.embed_tokens"] as? Embedding,
      let finalNorm = byPath["language_model.model.norm"] as? any UnaryLayer
    else { return nil }
    let lmHead = byPath["language_model.lm_head"] as? Linear

    var layers: [VLMGemma4LayerSpec] = []
    layers.reserveCapacity(cfg.hiddenLayers)
    for l in 0..<cfg.hiddenLayers {
      let prefix = "language_model.model.layers.\(l)"
      guard let gateLinear = byPath["\(prefix).experts.switch_glu.gate_proj"]
        as? NativeGemma4StreamedSwitchLinear
      else { return nil }
      let layerType = cfg.layerTypes[l]
      let isSliding = layerType == "sliding_attention"
      let headDim = (layerType == "full_attention" && cfg.globalHeadDim > 0)
        ? cfg.globalHeadDim : cfg.headDim
      let numHeads = cfg.attentionHeads
      let useKEqV = cfg.attentionKEqV && !isSliding
      let numKVHeads = useKEqV ? (cfg.globalKVHeads ?? cfg.kvHeads) : cfg.kvHeads
      guard let inputLayerNorm = byPath["\(prefix).input_layernorm"] as? any UnaryLayer,
        let postAttentionLayerNorm = byPath["\(prefix).post_attention_layernorm"] as? any UnaryLayer,
        let preFeedforwardLayerNorm = byPath["\(prefix).pre_feedforward_layernorm"] as? any UnaryLayer,
        let postFeedforwardLayerNorm = byPath["\(prefix).post_feedforward_layernorm"] as? any UnaryLayer,
        let postFeedforwardLayerNorm1 = byPath["\(prefix).post_feedforward_layernorm_1"] as? any UnaryLayer,
        let postFeedforwardLayerNorm2 = byPath["\(prefix).post_feedforward_layernorm_2"] as? any UnaryLayer,
        let preFeedforwardLayerNorm2 = byPath["\(prefix).pre_feedforward_layernorm_2"] as? any UnaryLayer,
        let mlp = byPath["\(prefix).mlp"] as? any UnaryLayer,
        let qProj = byPath["\(prefix).self_attn.q_proj"] as? any UnaryLayer,
        let kProj = byPath["\(prefix).self_attn.k_proj"] as? any UnaryLayer,
        let oProj = byPath["\(prefix).self_attn.o_proj"] as? any UnaryLayer,
        let qNorm = byPath["\(prefix).self_attn.q_norm"] as? any UnaryLayer,
        let kNorm = byPath["\(prefix).self_attn.k_norm"] as? any UnaryLayer,
        let vNorm = byPath["\(prefix).self_attn.v_norm"] as? any UnaryLayer,
        let rope = byPath["\(prefix).self_attn.rope"] as? any OffsetLayer,
        let routerProj = byPath["\(prefix).router.proj"] as? any UnaryLayer,
        let routerScale = params["\(prefix).router.scale"],
        let perExpertScale = params["\(prefix).router.per_expert_scale"],
        let layerScalar = params["\(prefix).layer_scalar"]
      else { return nil }
      let vProj = useKEqV ? nil : (byPath["\(prefix).self_attn.v_proj"] as? any UnaryLayer)
      if !useKEqV && vProj == nil { return nil }
      layers.append(
        VLMGemma4LayerSpec(
          isSliding: isSliding,
          headDim: headDim,
          numHeads: numHeads,
          numKVHeads: numKVHeads,
          useKEqV: useKEqV,
          inputLayerNorm: inputLayerNorm,
          postAttentionLayerNorm: postAttentionLayerNorm,
          preFeedforwardLayerNorm: preFeedforwardLayerNorm,
          postFeedforwardLayerNorm: postFeedforwardLayerNorm,
          postFeedforwardLayerNorm1: postFeedforwardLayerNorm1,
          postFeedforwardLayerNorm2: postFeedforwardLayerNorm2,
          preFeedforwardLayerNorm2: preFeedforwardLayerNorm2,
          mlp: mlp,
          qProj: qProj,
          kProj: kProj,
          vProj: vProj,
          oProj: oProj,
          qNorm: qNorm,
          kNorm: kNorm,
          vNorm: vNorm,
          rope: rope,
          routerProj: routerProj,
          routerScale: routerScale,
          perExpertScale: perExpertScale,
          layerScalar: layerScalar,
          store: gateLinear.store
        )
      )
    }

    return VLMGemma4Plan(
      hiddenSize: cfg.hiddenSize,
      hiddenLayers: cfg.hiddenLayers,
      slidingWindow: cfg.slidingWindow,
      rmsNormEps: cfg.rmsNormEps,
      topKExperts: topKExperts,
      finalLogitSoftcapping: cfg.finalLogitSoftcapping,
      embedTokens: embedTokens,
      finalNorm: finalNorm,
      lmHead: lmHead,
      layers: layers
    )
  }

  private static func executeVLMGemma4Groups(
    plan: VLMGemma4Plan,
    tokens y: MLXArray,
    groups: [[Range<Int>]],
    totalPositions: Int,
    cache: [KVCache],
    progress: ((Int, Int) -> Void)?
  ) throws -> MLXArray {
    let embedScale = pow(Float(plan.hiddenSize), 0.5)
    let rootSize = pow(Float(plan.hiddenSize), -0.5)
    let topK = plan.topKExperts
    var finalSliceHidden: MLXArray?

    for (gIdx, group) in groups.enumerated() {
      try Task.checkCancellation()
      let isLastGroup = gIdx == groups.count - 1
      var hs: [MLXArray] = group.map { range in
        let embeddings = plan.embedTokens(y[0..., range])
        return (embeddings * MLXArray(embedScale, dtype: .float32)).asType(embeddings.dtype)
      }

      for (l, layerSpec) in plan.layers.enumerated() {
        let layerCache: KVCache? = l < cache.count ? cache[l] : nil
        var residuals: [MLXArray] = []
        var denses: [MLXArray] = []
        var sparseInputs: [MLXArray] = []
        var topKIndicesList: [MLXArray] = []
        var topKWeightsList: [MLXArray] = []
        var shapes: [(Int, Int, Int)] = []
        residuals.reserveCapacity(hs.count)
        denses.reserveCapacity(hs.count)
        sparseInputs.reserveCapacity(hs.count)
        topKIndicesList.reserveCapacity(hs.count)
        topKWeightsList.reserveCapacity(hs.count)
        shapes.reserveCapacity(hs.count)

        for k in 0..<hs.count {
          let x = hs[k]
          let batch = x.dim(0), length = x.dim(1), hidden = x.dim(2)
          let layerMask = createAttentionMask(
            h: x,
            cache: layerCache,
            windowSize: layerSpec.isSliding ? plan.slidingWindow : nil
          )
          let normedIn = layerSpec.inputLayerNorm(x)
          var queries = layerSpec.qProj(normedIn).reshaped(
            batch, length, layerSpec.numHeads, layerSpec.headDim)
          queries = layerSpec.qNorm(queries)

          let currentOffset = layerCache?.offset ?? 0
          var keys = layerSpec.kProj(normedIn).reshaped(
            batch, length, layerSpec.numKVHeads, layerSpec.headDim)
          var values = layerSpec.useKEqV
            ? keys
            : layerSpec.vProj!(normedIn).reshaped(
              batch, length, layerSpec.numKVHeads, layerSpec.headDim)
          keys = layerSpec.kNorm(keys).transposed(0, 2, 1, 3)
          values = layerSpec.vNorm(values).transposed(0, 2, 1, 3)
          keys = layerSpec.rope(keys, offset: currentOffset)

          queries = queries.transposed(0, 2, 1, 3)
          queries = layerSpec.rope(queries, offset: currentOffset)

          let attnRaw: MLXArray
          if let attnCache = layerCache as? KVCacheAttentionProtocol {
            let localMask = adjustMaskVLM(layerMask, keyLength: (layerCache?.offset ?? 0) + keys.dim(2))
            attnRaw = attnCache.updateAndAttend(
              queries: queries,
              keys: keys,
              values: values,
              scale: 1.0,
              mask: localMask
            )
          } else if let quantizedCache = layerCache as? QuantizedKVCacheProtocol {
            let (qKeys, qValues) = quantizedCache.updateQuantized(keys: keys, values: values)
            let localMask = adjustMaskVLM(layerMask, keyLength: qKeys.0.dim(-2))
            attnRaw = quantizedScaledDotProductAttention(
              queries: queries,
              quantizedKeys: qKeys,
              quantizedValues: qValues,
              scale: 1.0,
              mask: localMask,
              groupSize: quantizedCache.groupSize,
              bits: quantizedCache.bits,
              mode: quantizedCache.mode
            )
          } else {
            if let layerCache {
              (keys, values) = layerCache.update(keys: keys, values: values)
            }
            let localMask = adjustMaskVLM(layerMask, keyLength: keys.dim(2))
            attnRaw = MLXFast.scaledDotProductAttention(
              queries: queries,
              keys: keys,
              values: values,
              scale: 1.0,
              mask: localMask
            )
          }
          let attnOut = layerSpec.oProj(attnRaw.transposed(0, 2, 1, 3).reshaped(batch, length, -1))
          let hAfterAttn = x + layerSpec.postAttentionLayerNorm(attnOut)

          var dense = layerSpec.preFeedforwardLayerNorm(hAfterAttn)
          dense = layerSpec.mlp(dense)
          dense = layerSpec.postFeedforwardLayerNorm1(dense)

          let routerNormed = MLXFast.rmsNorm(
            hAfterAttn,
            weight: (layerSpec.routerScale * rootSize).asType(hAfterAttn.dtype),
            eps: plan.rmsNormEps
          )
          let scores = layerSpec.routerProj(routerNormed)
          let topKIndices = MLX.argPartition(scores, kth: -topK, axis: -1)[.ellipsis, (-topK)...]
          var topKWeights = MLX.takeAlong(scores, topKIndices, axis: -1)
          topKWeights = MLX.softmax(topKWeights, axis: -1)
          topKWeights = topKWeights * layerSpec.perExpertScale[topKIndices].asType(topKWeights.dtype)

          let sparseIn = layerSpec.preFeedforwardLayerNorm2(hAfterAttn)
          residuals.append(hAfterAttn)
          denses.append(dense)
          sparseInputs.append(sparseIn.reshaped(batch * length, hidden))
          topKIndicesList.append(topKIndices.reshaped(batch * length, topK))
          topKWeightsList.append(topKWeights.reshaped(batch * length, topK))
          shapes.append((batch, length, hidden))
        }

        let sparseOutputs = try layerSpec.store.forwardSwitchGLUGroup(
          layer: l,
          inputs: sparseInputs,
          topKIndices: topKIndicesList,
          topKWeights: topKWeightsList,
          activation: { gate, up in geluApproximate(gate) * up }
        )

        for k in 0..<hs.count {
          let (batch, length, hidden) = shapes[k]
          let sparse = layerSpec.postFeedforwardLayerNorm2(
            sparseOutputs[k].reshaped(batch, length, hidden))
          let combined = layerSpec.postFeedforwardLayerNorm(denses[k] + sparse)
          hs[k] = (residuals[k] + combined) * layerSpec.layerScalar
        }
        eval(hs + (layerCache?.state ?? []))
      }

      if isLastGroup {
        for range in group.dropLast() {
          progress?(range.upperBound, totalPositions)
        }
        finalSliceHidden = hs[hs.count - 1]
      } else {
        for range in group {
          progress?(range.upperBound, totalPositions)
        }
      }
    }

    guard let lastHidden = finalSliceHidden else {
      throw CoreFailure(code: "provider_failure", message: "Grouped prefill produced no final slice.")
    }
    let normed = plan.finalNorm(lastHidden)
    let rawLogits: MLXArray
    if let lmHead = plan.lmHead {
      rawLogits = lmHead(normed)
    } else {
      rawLogits = plan.embedTokens.asLinear(normed)
    }
    let logits: MLXArray
    if let cap = plan.finalLogitSoftcapping, cap > 0 {
      logits = gemma4Softcap(rawLogits, cap: cap)
    } else {
      logits = rawLogits
    }
    progress?(totalPositions, totalPositions)
    return logits
  }

  private static func adjustMaskVLM(
    _ mask: MLXFast.ScaledDotProductAttentionMaskMode,
    keyLength: Int
  ) -> MLXFast.ScaledDotProductAttentionMaskMode {
    switch mask {
    case .array(let maskArray):
      let maskLength = maskArray.dim(-1)
      guard maskLength > keyLength else { return mask }
      return .array(maskArray[.ellipsis, (maskLength - keyLength)...])
    case .arrays, .causal, .none:
      return mask
    }
  }

  private static func gemma4Softcap(_ logits: MLXArray, cap: Float) -> MLXArray {
    let capArray = MLXArray(cap)
    if logits.dtype == .float16 || logits.dtype == .bfloat16 {
      return row2289CompiledGemma4Softcap(logits.asType(.float32), capArray)
    }
    return row2289CompiledGemma4Softcap(logits, capArray)
  }

  private static func textOnlyPromptTokens(_ input: LMInput) -> MLXArray {
    let tokens = input.text.tokens
    if tokens.ndim == 2, tokens.dim(0) == 1 { return tokens[0] }
    if tokens.ndim == 1 { return tokens }
    return tokens.flattened()
  }

  // MARK: - MLXLLM.Gemma4Model

  private struct DecodedLLMTextConfig: Decodable {
    let hiddenSize: Int
    let numHiddenLayers: Int
    let numAttentionHeads: Int
    let headDim: Int
    let globalHeadDim: Int
    let rmsNormEps: Float
    let numKeyValueHeads: Int
    let numGlobalKeyValueHeads: Int?
    let numKvSharedLayers: Int
    let hiddenSizePerLayerInput: Int
    let slidingWindow: Int
    let attentionKeqV: Bool
    let finalLogitSoftcapping: Float
    let enableMoEBlock: Bool
    let topKExperts: Int?
    let layerTypes: [String]

    enum CodingKeys: String, CodingKey {
      case hiddenSize = "hidden_size"
      case numHiddenLayers = "num_hidden_layers"
      case numAttentionHeads = "num_attention_heads"
      case headDim = "head_dim"
      case globalHeadDim = "global_head_dim"
      case rmsNormEps = "rms_norm_eps"
      case numKeyValueHeads = "num_key_value_heads"
      case numGlobalKeyValueHeads = "num_global_key_value_heads"
      case numKvSharedLayers = "num_kv_shared_layers"
      case hiddenSizePerLayerInput = "hidden_size_per_layer_input"
      case slidingWindow = "sliding_window"
      case attentionKeqV = "attention_k_eq_v"
      case finalLogitSoftcapping = "final_logit_softcapping"
      case enableMoEBlock = "enable_moe_block"
      case topKExperts = "top_k_experts"
      case layerTypes = "layer_types"
    }
  }

  private struct LLMGemma4LayerSpec {
    let isSliding: Bool
    let headDim: Int
    let numHeads: Int
    let numKVHeads: Int
    let useKEqV: Bool
    let inputLayernorm: RMSNorm
    let postAttentionLayernorm: RMSNorm
    let preFeedforwardLayernorm: RMSNorm
    let postFeedforwardLayernorm: RMSNorm
    let postFeedforwardLayernorm1: RMSNorm
    let postFeedforwardLayernorm2: RMSNorm
    let preFeedforwardLayernorm2: RMSNorm
    let mlpGate: any UnaryLayer
    let mlpUp: any UnaryLayer
    let mlpDown: any UnaryLayer
    let qProj: any UnaryLayer
    let kProj: any UnaryLayer
    let vProj: (any UnaryLayer)?
    let oProj: any UnaryLayer
    let qNorm: RMSNorm
    let kNorm: RMSNorm
    let rope: any RoPELayer
    let routerProj: any UnaryLayer
    let routerScale: MLXArray
    let perExpertScale: MLXArray
    let layerScalar: MLXArray
    let store: NativeGemma4ExpertStore
  }

  private struct LLMGemma4Plan {
    let hiddenSize: Int
    let numHiddenLayers: Int
    let slidingWindow: Int
    let rmsNormEps: Float
    let topKExperts: Int
    let finalLogitSoftcapping: Float
    let embedScale: Float
    let embedTokens: Embedding
    let finalNorm: RMSNorm
    let lmHead: Linear?
    let layers: [LLMGemma4LayerSpec]
  }

  private static func extractLLMGemma4Plan(model: MLXLLM.Gemma4Model) -> LLMGemma4Plan? {
    let inner = model.languageModel.model
    guard let configData = try? JSONEncoder().encode(inner.config),
      let cfg = try? JSONDecoder().decode(DecodedLLMTextConfig.self, from: configData),
      cfg.enableMoEBlock,
      cfg.numKvSharedLayers == 0,
      cfg.hiddenSizePerLayerInput == 0,
      cfg.rmsNormEps == 1e-6,
      let topKExperts = cfg.topKExperts, topKExperts > 0,
      cfg.layerTypes.count == cfg.numHiddenLayers
    else { return nil }

    let byPath = Dictionary(model.namedModules(), uniquingKeysWith: { first, _ in first })
    let params = Dictionary(model.parameters().flattened(), uniquingKeysWith: { first, _ in first })
    let lmHead = byPath["language_model.lm_head"] as? Linear

    var layers: [LLMGemma4LayerSpec] = []
    layers.reserveCapacity(cfg.numHiddenLayers)
    for l in 0..<cfg.numHiddenLayers {
      let prefix = "language_model.model.layers.\(l)"
      guard let gateLinear = byPath["\(prefix).experts.switch_glu.gate_proj"]
        as? NativeGemma4StreamedSwitchLinear
      else { return nil }
      let layerType = cfg.layerTypes[l]
      let isSliding = layerType == "sliding_attention"
      let headDim = isSliding ? cfg.headDim : cfg.globalHeadDim
      let numHeads = cfg.numAttentionHeads
      let useKEqV = cfg.attentionKeqV && !isSliding
      let numKVHeads: Int
      if useKEqV, let globalKV = cfg.numGlobalKeyValueHeads {
        numKVHeads = globalKV
      } else {
        numKVHeads = cfg.numKeyValueHeads
      }
      guard let inputLayernorm = byPath["\(prefix).input_layernorm"] as? RMSNorm,
        let postAttentionLayernorm = byPath["\(prefix).post_attention_layernorm"] as? RMSNorm,
        let preFeedforwardLayernorm = byPath["\(prefix).pre_feedforward_layernorm"] as? RMSNorm,
        let postFeedforwardLayernorm = byPath["\(prefix).post_feedforward_layernorm"] as? RMSNorm,
        let postFeedforwardLayernorm1 = byPath["\(prefix).post_feedforward_layernorm_1"] as? RMSNorm,
        let postFeedforwardLayernorm2 = byPath["\(prefix).post_feedforward_layernorm_2"] as? RMSNorm,
        let preFeedforwardLayernorm2 = byPath["\(prefix).pre_feedforward_layernorm_2"] as? RMSNorm,
        let mlpGate = byPath["\(prefix).mlp.gate_proj"] as? any UnaryLayer,
        let mlpUp = byPath["\(prefix).mlp.up_proj"] as? any UnaryLayer,
        let mlpDown = byPath["\(prefix).mlp.down_proj"] as? any UnaryLayer,
        let qProj = byPath["\(prefix).self_attn.q_proj"] as? any UnaryLayer,
        let kProj = byPath["\(prefix).self_attn.k_proj"] as? any UnaryLayer,
        let oProj = byPath["\(prefix).self_attn.o_proj"] as? any UnaryLayer,
        let qNorm = byPath["\(prefix).self_attn.q_norm"] as? RMSNorm,
        let kNorm = byPath["\(prefix).self_attn.k_norm"] as? RMSNorm,
        let rope = byPath["\(prefix).self_attn.rope"] as? any RoPELayer,
        let routerProj = byPath["\(prefix).router.proj"] as? any UnaryLayer,
        let routerScale = params["\(prefix).router.scale"],
        let perExpertScale = params["\(prefix).router.per_expert_scale"],
        let layerScalar = params["\(prefix).layer_scalar"]
      else { return nil }
      let vProj = byPath["\(prefix).self_attn.v_proj"] as? any UnaryLayer
      if !useKEqV && vProj == nil { return nil }
      layers.append(
        LLMGemma4LayerSpec(
          isSliding: isSliding,
          headDim: headDim,
          numHeads: numHeads,
          numKVHeads: numKVHeads,
          useKEqV: useKEqV,
          inputLayernorm: inputLayernorm,
          postAttentionLayernorm: postAttentionLayernorm,
          preFeedforwardLayernorm: preFeedforwardLayernorm,
          postFeedforwardLayernorm: postFeedforwardLayernorm,
          postFeedforwardLayernorm1: postFeedforwardLayernorm1,
          postFeedforwardLayernorm2: postFeedforwardLayernorm2,
          preFeedforwardLayernorm2: preFeedforwardLayernorm2,
          mlpGate: mlpGate,
          mlpUp: mlpUp,
          mlpDown: mlpDown,
          qProj: qProj,
          kProj: kProj,
          vProj: vProj,
          oProj: oProj,
          qNorm: qNorm,
          kNorm: kNorm,
          rope: rope,
          routerProj: routerProj,
          routerScale: routerScale,
          perExpertScale: perExpertScale,
          layerScalar: layerScalar,
          store: gateLinear.store
        )
      )
    }

    return LLMGemma4Plan(
      hiddenSize: cfg.hiddenSize,
      numHiddenLayers: cfg.numHiddenLayers,
      slidingWindow: cfg.slidingWindow,
      rmsNormEps: cfg.rmsNormEps,
      topKExperts: topKExperts,
      finalLogitSoftcapping: cfg.finalLogitSoftcapping,
      embedScale: inner.embedScale,
      embedTokens: inner.embedTokens,
      finalNorm: inner.norm,
      lmHead: lmHead,
      layers: layers
    )
  }

  private static func applyRoPE<R: RoPELayer>(
    _ rope: R, to x: MLXArray, offset: RoPEOffset?
  ) -> MLXArray {
    applyRotaryPosition(rope, to: x, offset: offset)
  }

  private static func executeLLMGemma4Resume(
    model: any LanguageModel,
    plan: LLMGemma4Plan,
    input: LMInput,
    cache: [KVCache],
    groups: [[Range<Int>]],
    separateFinalRange: Range<Int>?,
    finalPadding: Int,
    prefill: PrefillParameters
  ) throws -> LMOutput {
    let totalTokens = input.text.tokens.size
    let rootSize = pow(Float(plan.hiddenSize), -0.5)
    let topK = plan.topKExperts
    var foldedFinalHidden: MLXArray?
    var foldedLastCount = 0

    try withPreparedCache(cache, lengths: input.text.sequenceLengths) {
      for (gIdx, group) in groups.enumerated() {
        try Task.checkCancellation()
        let isFoldedFinalGroup = separateFinalRange == nil && gIdx == groups.count - 1
        var hs: [MLXArray] = group.enumerated().map { idx, range in
          let sliceText = input.text[text: .newAxis, range]
          let pad = (isFoldedFinalGroup && idx == group.count - 1) ? finalPadding : 0
          let piece = NativeShortPrefillPad.padded(sliceText, padding: pad)
          return plan.embedTokens(piece.tokens) * plan.embedScale
        }

        for (l, layerSpec) in plan.layers.enumerated() {
          let layerCache: KVCache? = l < cache.count ? cache[l] : nil
          var residuals: [MLXArray] = []
          var denses: [MLXArray] = []
          var sparseInputs: [MLXArray] = []
          var topKIndicesList: [MLXArray] = []
          var topKWeightsList: [MLXArray] = []
          var shapes: [(Int, Int, Int)] = []

          for k in 0..<hs.count {
            let x = hs[k]
            let B = x.dim(0), L = x.dim(1), H = x.dim(2)
            let mask = createAttentionMask(
              h: x,
              cache: layerCache,
              windowSize: layerSpec.isSliding ? plan.slidingWindow : nil
            )
            let normed = layerSpec.inputLayernorm(x)
            var queries = layerSpec.qProj(normed).reshaped(B, L, layerSpec.numHeads, layerSpec.headDim)
            queries = layerSpec.qNorm(queries)
            let activeOffset = layerCache?.ropeOffset

            let kRaw = layerSpec.kProj(normed).reshaped(B, L, layerSpec.numKVHeads, layerSpec.headDim)
            var kTensor = layerSpec.kNorm(kRaw).transposed(0, 2, 1, 3)
            kTensor = applyRoPE(layerSpec.rope, to: kTensor, offset: activeOffset)

            var vTensor: MLXArray
            if let vProj = layerSpec.vProj {
              vTensor = vProj(normed).reshaped(B, L, layerSpec.numKVHeads, layerSpec.headDim)
              vTensor = MLXFast.rmsNorm(vTensor, weight: MLXArray.mlxNone, eps: plan.rmsNormEps)
              vTensor = vTensor.transposed(0, 2, 1, 3)
            } else {
              vTensor = MLXFast.rmsNorm(kRaw, weight: MLXArray.mlxNone, eps: plan.rmsNormEps)
              vTensor = vTensor.transposed(0, 2, 1, 3)
            }

            queries = queries.transposed(0, 2, 1, 3)
            queries = applyRoPE(layerSpec.rope, to: queries, offset: activeOffset)

            let attnRaw: MLXArray
            if let attnCache = layerCache as? KVCacheAttentionProtocol {
              let adjMask = adjustMaskLLM(mask, keysSeqLen: (layerCache?.offset ?? 0) + kTensor.dim(2))
              attnRaw = attnCache.updateAndAttend(
                queries: queries,
                keys: kTensor,
                values: vTensor,
                scale: 1.0,
                mask: adjMask
              )
            } else if let quantizedCache = layerCache as? QuantizedKVCacheProtocol {
              let (qKeys, qValues) = quantizedCache.updateQuantized(keys: kTensor, values: vTensor)
              let adjMask = adjustMaskLLM(mask, keysSeqLen: qKeys.0.dim(-2))
              attnRaw = quantizedScaledDotProductAttention(
                queries: queries,
                quantizedKeys: qKeys,
                quantizedValues: qValues,
                scale: 1.0,
                mask: adjMask,
                groupSize: quantizedCache.groupSize,
                bits: quantizedCache.bits,
                mode: quantizedCache.mode
              )
            } else {
              if let layerCache {
                (kTensor, vTensor) = layerCache.update(keys: kTensor, values: vTensor)
              }
              let adjMask = adjustMaskLLM(mask, keysSeqLen: kTensor.dim(2))
              attnRaw = MLXFast.scaledDotProductAttention(
                queries: queries,
                keys: kTensor,
                values: vTensor,
                scale: 1.0,
                mask: adjMask
              )
            }
            let attnOut = layerSpec.oProj(attnRaw.transposed(0, 2, 1, 3).reshaped(B, L, -1))
            let outAfterAttn = row2289CompiledAddRMSNorm(
              x, attnOut, layerSpec.postAttentionLayernorm.weight)

            var dense = layerSpec.preFeedforwardLayernorm(outAfterAttn)
            dense = layerSpec.mlpDown(
              geluApproximate(layerSpec.mlpGate(dense)) * layerSpec.mlpUp(dense))
            dense = layerSpec.postFeedforwardLayernorm1(dense)

            let routerNormed = MLXFast.rmsNorm(
              outAfterAttn,
              weight: (layerSpec.routerScale * rootSize).asType(outAfterAttn.dtype),
              eps: plan.rmsNormEps
            )
            let scores = layerSpec.routerProj(routerNormed)
            let topKIndices = MLX.argPartition(scores, kth: -topK, axis: -1)[.ellipsis, (-topK)...]
            var topKWeights = MLX.takeAlong(scores, topKIndices, axis: -1)
            topKWeights = MLX.softmax(topKWeights, axis: -1)
            topKWeights = topKWeights * layerSpec.perExpertScale[topKIndices].asType(topKWeights.dtype)

            let sparseIn = layerSpec.preFeedforwardLayernorm2(outAfterAttn)
            residuals.append(outAfterAttn)
            denses.append(dense)
            sparseInputs.append(sparseIn.reshaped(B * L, H))
            topKIndicesList.append(topKIndices.reshaped(B * L, topK))
            topKWeightsList.append(topKWeights.reshaped(B * L, topK))
            shapes.append((B, L, H))
          }

          let sparseOutputs = try layerSpec.store.forwardSwitchGLUGroup(
            layer: l,
            inputs: sparseInputs,
            topKIndices: topKIndicesList,
            topKWeights: topKWeightsList,
            activation: { gate, up in geluApproximate(gate) * up }
          )

          for k in 0..<hs.count {
            let (B, L, H) = shapes[k]
            let sparse = layerSpec.postFeedforwardLayernorm2(sparseOutputs[k].reshaped(B, L, H))
            let combined = row2289CompiledAddRMSNorm(
              residuals[k], denses[k] + sparse, layerSpec.postFeedforwardLayernorm.weight)
            hs[k] = combined * layerSpec.layerScalar
          }
          eval(hs + (layerCache?.state ?? []))
        }

        if isFoldedFinalGroup {
          for range in group.dropLast() {
            prefill.progress?(range.upperBound, totalTokens)
          }
          foldedFinalHidden = hs[hs.count - 1]
          foldedLastCount = group[group.count - 1].count
        } else {
          for range in group {
            prefill.progress?(range.upperBound, totalTokens)
          }
        }
      }
    }

    if let separateFinalRange {
      try Task.checkCancellation()
      let last = input.text[separateFinalRange.lowerBound...]
      let lastCount = separateFinalRange.count
      let padding = NativeShortPrefillPad.padding(for: lastCount, cache: cache)
      let piece = NativeShortPrefillPad.padded(last[text: .newAxis], padding: padding)
      let result = withPreparedCache(
        cache, lengths: padding > 0 ? [lastCount + padding] : last.sequenceLengths
      ) {
        model(piece, cache: cache.isEmpty ? nil : cache, state: nil)
      }
      try NativeShortPrefillPad.trim(padding, cache: cache)
      prefill.progress?(totalTokens, totalTokens)
      var logits = result.logits
      if padding > 0, logits.ndim == 3, logits.dim(1) == lastCount + padding {
        logits = logits[0..., 0..<lastCount, 0...]
      }
      return LMOutput(logits: logits, state: result.state)
    }

    guard let finalHidden = foldedFinalHidden else {
      throw CoreFailure(code: "provider_failure", message: "Grouped LLM prefill produced no final slice.")
    }
    try NativeShortPrefillPad.trim(finalPadding, cache: cache)
    let normed = plan.finalNorm(finalHidden)
    var logits: MLXArray
    if let lmHead = plan.lmHead {
      logits = lmHead(normed)
    } else {
      logits = plan.embedTokens.asLinear(normed)
    }
    logits = tanh(logits / plan.finalLogitSoftcapping) * plan.finalLogitSoftcapping
    if finalPadding > 0, logits.ndim == 3, logits.dim(1) == foldedLastCount + finalPadding {
      logits = logits[0..., 0..<foldedLastCount, 0...]
    }
    prefill.progress?(totalTokens, totalTokens)
    return LMOutput(logits: logits)
  }

  private static func adjustMaskLLM(
    _ mask: MLXFast.ScaledDotProductAttentionMaskMode,
    keysSeqLen: Int
  ) -> MLXFast.ScaledDotProductAttentionMaskMode {
    if case .array(let maskArray) = mask, maskArray.dim(-1) != keysSeqLen {
      return .array(maskArray[.ellipsis, 0..<keysSeqLen])
    }
    return mask
  }

  // MARK: - NativeNaiveN05FlashModel + NativeJANGHExpertStore

  private static func hasStreamedJANGHStore(_ naive: NativeNaiveN05FlashModel) -> Bool {
    for (_, module) in naive.namedModules() {
      if let routed = module as? NativeJANGHExperts, routed.streaming != nil {
        return true
      }
    }
    return false
  }

  private static func executeNaiveN05Resume(
    model: any LanguageModel,
    naive: NativeNaiveN05FlashModel,
    input: LMInput,
    cache: [KVCache],
    groups: [[Range<Int>]],
    separateFinalRange: Range<Int>?,
    finalPadding: Int,
    prefill: PrefillParameters
  ) throws -> LMOutput? {
    let naiveCaches: [NativeNaiveN05Cache]?
    if cache.isEmpty {
      naiveCaches = nil
    } else {
      let casted = cache.compactMap { $0 as? NativeNaiveN05Cache }
      guard casted.count == naive.contract.layerCount else { return nil }
      naiveCaches = casted
    }
    let totalTokens = input.text.tokens.size
    var foldedFinalHidden: MLXArray?
    var foldedFinalPendingMLP: MLXArray?
    var foldedLastCount = 0

    try withPreparedCache(cache, lengths: input.text.sequenceLengths) {
      for (gIdx, group) in groups.enumerated() {
        try Task.checkCancellation()
        let isFoldedFinalGroup = separateFinalRange == nil && gIdx == groups.count - 1
        let basePast = naiveCaches?.first?.offset ?? 0

        struct SliceContext {
          var h: MLXArray
          var pendingMLP: MLXArray?
          let positions: MLXArray
          let paddingMask: MLXArray
          let rotaryTables: NativeNaiveN05Math.RotaryTables
          let paddingIsFull: Bool
        }

        var slices: [SliceContext] = []
        slices.reserveCapacity(group.count)
        var runningOffset = basePast
        for (idx, range) in group.enumerated() {
          let sliceText = input.text[text: .newAxis, range]
          let pad = (isFoldedFinalGroup && idx == group.count - 1) ? finalPadding : 0
          let piece = NativeShortPrefillPad.padded(sliceText, padding: pad)
          let tokens = piece.tokens
          let length = tokens.dim(1)
          let paddingMask = MLXArray.ones([tokens.dim(0), runningOffset + length], dtype: .bool)
          let positions: MLXArray
          let paddingIsFull: Bool
          if NativeNaiveN05Math.referenceDecode {
            positions = maximum(cumsum(paddingMask.asType(.int32), axis: -1) - 1, 0)[
              0..., runningOffset...]
            paddingIsFull = false
          } else {
            positions = broadcast(
              MLXArray(Int32(runningOffset)..<Int32(runningOffset + length)).expandedDimensions(
                axis: 0),
              to: tokens.shape
            )
            paddingIsFull = true
          }
          let rotaryTables = NativeNaiveN05Math.RotaryTables(positions: positions)
          slices.append(
            SliceContext(
              h: naive.model.embedding(tokens),
              pendingMLP: nil,
              positions: positions,
              paddingMask: paddingMask,
              rotaryTables: rotaryTables,
              paddingIsFull: paddingIsFull
            )
          )
          runningOffset += length
        }

        for (i, layer) in naive.model.layers.enumerated() {
          let layerCache = naiveCaches?[i]
          for k in 0..<slices.count {
            let normed: MLXArray
            if let mlpOutput = slices[k].pendingMLP {
              let fused = NativeNaiveN05Math.addRMSNorm(
                slices[k].h, mlpOutput, weight: layer.inputNorm.weight, eps: layer.inputNorm.eps)
              slices[k].h = fused.sum
              normed = fused.normed
            } else {
              normed = layer.inputNorm(slices[k].h)
            }
            let (nextH, nextMLP) = try layer.residualStep(
              slices[k].h,
              normed: normed,
              positions: slices[k].positions,
              padding: slices[k].paddingMask,
              cache: layerCache,
              rotaryTables: slices[k].rotaryTables,
              paddingIsFull: slices[k].paddingIsFull
            )
            slices[k].h = nextH
            slices[k].pendingMLP = nextMLP
            eval([nextH, nextMLP] + (layerCache?.state ?? []))
          }
        }

        if NativeNaiveN05FlashModel.clearAfterPrefill {
          // Preserve Naive-N0.5's post-prefill cache clear semantics on multi-token forwards.
        }

        if isFoldedFinalGroup {
          for range in group.dropLast() {
            prefill.progress?(range.upperBound, totalTokens)
          }
          foldedFinalHidden = slices[slices.count - 1].h
          foldedFinalPendingMLP = slices[slices.count - 1].pendingMLP
          foldedLastCount = group[group.count - 1].count
        } else {
          for range in group {
            prefill.progress?(range.upperBound, totalTokens)
          }
        }
      }
    }

    if let separateFinalRange {
      try Task.checkCancellation()
      let last = input.text[separateFinalRange.lowerBound...]
      let lastCount = separateFinalRange.count
      let padding = NativeShortPrefillPad.padding(for: lastCount, cache: cache)
      let piece = NativeShortPrefillPad.padded(last[text: .newAxis], padding: padding)
      let result = withPreparedCache(
        cache, lengths: padding > 0 ? [lastCount + padding] : last.sequenceLengths
      ) {
        model(piece, cache: cache.isEmpty ? nil : cache, state: nil)
      }
      try NativeShortPrefillPad.trim(padding, cache: cache)
      prefill.progress?(totalTokens, totalTokens)
      var logits = result.logits
      if padding > 0, logits.ndim == 3, logits.dim(1) == lastCount + padding {
        logits = logits[0..., 0..<lastCount, 0...]
      }
      return LMOutput(logits: logits, state: result.state)
    }

    guard let finalH = foldedFinalHidden else {
      throw CoreFailure(code: "provider_failure", message: "Grouped Naive-N0.5 prefill produced no final slice.")
    }
    try NativeShortPrefillPad.trim(finalPadding, cache: cache)
    let finalNormed = foldedFinalPendingMLP.map {
      NativeNaiveN05Math.addRMSNorm(
        finalH, $0, weight: naive.model.norm.weight, eps: naive.model.norm.eps
      ).normed
    } ?? naive.model.norm(finalH)
    var logits = naive.head(finalNormed)
    if finalPadding > 0, logits.ndim == 3, logits.dim(1) == foldedLastCount + finalPadding {
      logits = logits[0..., 0..<foldedLastCount, 0...]
    }
    prefill.progress?(totalTokens, totalTokens)
    return LMOutput(logits: logits)
  }
}
