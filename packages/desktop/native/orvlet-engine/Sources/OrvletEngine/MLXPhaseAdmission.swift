// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXVLM

/// Conservative phase prices for qualified full-attention forwards, not measured calibration.
struct NativeMLXPhasePricing: Equatable, Sendable {
  let hiddenSize: Int
  let intermediateSize: Int
  let attentionWidth: Int
  let vocabularySize: Int

  struct Candidate: Sendable {
    let chunk: Int
    let promptTokens: Int
    let totalTokens: Int
    let prefillBytes: UInt64
    let decodeBytes: UInt64
    let estimate: NativeMemoryEstimate
  }

  /// Gate output rows remain logical intermediate width even when its weights are quantized.
  static func inspect(_ model: any LanguageModel, geometry: KVCacheGeometry?, vocabulary: Int?) -> Self? {
    guard type(of: model) == Qwen2Model.self || type(of: model) == Qwen3Model.self,
      let geometry, geometry.layers > 0, geometry.fullAttentionLayers == geometry.layers,
      geometry.slidingLayers == 0, geometry.stateLayers == 0, geometry.latent == nil,
      KVCacheGeometry.fusedPrefillHeadDims.contains(geometry.headDim),
      let vocabulary, (1...2_097_152).contains(vocabulary),
      (1...1_048_576).contains(geometry.hiddenSize) else { return nil }
    guard let caches = try? model.newCache(parameters: nil), !caches.isEmpty,
      caches.allSatisfy({ type(of: $0) == KVCacheSimple.self }) else { return nil }
    let widths = model.parameters().flattened().compactMap { name, array -> Int? in
      guard name.hasSuffix(".mlp.gate_proj.weight"), array.ndim == 2 else { return nil }
      return array.dim(0)
    }
    guard let intermediate = widths.max(), (1...1_048_576).contains(intermediate) else { return nil }
    let heads = geometry.attentionHeads.addingReportingOverflow(2 * geometry.kvHeads)
    let attention = heads.partialValue.multipliedReportingOverflow(by: geometry.headDim)
    guard !heads.overflow, !attention.overflow, (1...4_194_304).contains(attention.partialValue) else { return nil }
    return Self(hiddenSize: geometry.hiddenSize, intermediateSize: intermediate,
      attentionWidth: attention.partialValue, vocabularySize: vocabulary)
  }

  /// Pure phase-pricing geometry for an SSD-streamed Gemma 4 MoE checkpoint (row 1975).
  /// Prices the active dense shared MLP plus `top_k_experts × moe_intermediate_size` and the wider
  /// of its sliding vs global attention projections, avoiding the fixed 2.5 GiB ceiling that blocks
  /// 8 GB Mac admission while staying strictly above measured forward peak (~0.87 GB).
  static func gemma4StreamedPricing(
    configuration: [String: Any], geometry: KVCacheGeometry, vocabulary: Int
  ) -> Self? {
    guard NativeGemma4ExpertBudget.family(configuration) != nil,
      let g4 = try? NativeGemma4ExpertBudget.geometry(configuration),
      geometry.layers > 0,
      geometry.fullAttentionLayers + geometry.slidingLayers > 0,
      geometry.stateLayers == 0, geometry.latent == nil,
      (1...2_097_152).contains(vocabulary),
      (1...1_048_576).contains(g4.hiddenSize) else { return nil }
    let text = (configuration["text_config"] as? [String: Any]) ?? configuration
    let sharedIntermediate = (text["intermediate_size"] as? Int) ?? (configuration["intermediate_size"] as? Int) ?? 0
    guard sharedIntermediate > 0, g4.moeIntermediateSize > 0, g4.expertsPerToken > 0 else { return nil }
    let activeExperts = g4.expertsPerToken.multipliedReportingOverflow(by: g4.moeIntermediateSize)
    let intermediate = sharedIntermediate.addingReportingOverflow(activeExperts.partialValue)
    guard !activeExperts.overflow, !intermediate.overflow,
      (1...1_048_576).contains(intermediate.partialValue) else { return nil }
    let swaHeads = g4.headCount.addingReportingOverflow(2 * g4.keyValueHeads)
    let swaWidth = swaHeads.partialValue.multipliedReportingOverflow(by: g4.headDimension)
    let globalHeads = g4.headCount.addingReportingOverflow(2 * g4.globalKeyValueHeads)
    let globalWidth = globalHeads.partialValue.multipliedReportingOverflow(by: g4.globalHeadDimension)
    guard !swaHeads.overflow, !swaWidth.overflow, !globalHeads.overflow, !globalWidth.overflow else { return nil }
    let attentionWidth = max(swaWidth.partialValue, globalWidth.partialValue)
    guard (1...4_194_304).contains(attentionWidth) else { return nil }
    return Self(
      hiddenSize: g4.hiddenSize, intermediateSize: intermediate.partialValue,
      attentionWidth: attentionWidth, vocabularySize: vocabulary)
  }

  /// Phase pricing for a loaded Gemma 4 MoE model backed by `NativeGemma4ExpertStore` (row 1975).
  static func inspectGemma4Streamed(
    _ model: any LanguageModel, geometry: KVCacheGeometry?, vocabulary: Int?, directory: URL
  ) -> Self? {
    guard type(of: model) == MLXVLM.Gemma4.self
      || type(of: model) == MLXLLM.Gemma4TextModel.self
      || type(of: model) == MLXLLM.Gemma4Model.self,
      let geometry, let vocabulary else { return nil }
    guard let caches = try? model.newCache(parameters: nil), !caches.isEmpty,
      caches.allSatisfy({ type(of: $0) == KVCacheSimple.self || type(of: $0) == RotatingKVCache.self })
    else { return nil }
    guard let data = try? Data(contentsOf: directory.appendingPathComponent("config.json")),
      let configuration = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
    return gemma4StreamedPricing(configuration: configuration, geometry: geometry, vocabulary: vocabulary)
  }

  /// Bounds norm/residual/projection/MLP/logit arrays at float32, with a workspace floor.
  private func workspace(tokens: Int) throws -> UInt64 {
    let width = try Self.sum([
      try LocalMLXModel.checkedProduct([UInt64(hiddenSize), 16]),
      try LocalMLXModel.checkedProduct([UInt64(intermediateSize), 4]),
      try LocalMLXModel.checkedProduct([UInt64(attentionWidth), 4]), UInt64(vocabularySize),
    ])
    let arrays = try LocalMLXModel.checkedProduct([UInt64(max(1, tokens)), width, 4])
    return try Self.sum([128 << 20, arrays])
  }

  func minimumWorkingBytes() throws -> UInt64 {
    try Self.sum([max(workspace(tokens: 512), workspace(tokens: 32)), NativeTurnAdmissionPlan.overheadBytes])
  }

  /// Row 2607: working memory of one prefill forward at `chunk` tokens plus the fixed overhead.
  /// The load settles a requested context against this, so a smaller step can keep the context a
  /// larger step would reject.
  func workingBytes(chunk: Int) throws -> UInt64 {
    try Self.sum([workspace(tokens: max(1, chunk)), NativeTurnAdmissionPlan.overheadBytes])
  }

  /// Row 2607: the steps a load may try, from its ceiling down to the 32-token floor. A turn tries
  /// only the three largest; a load keeps lowering until the requested context fits.
  static func loadChunkCandidates(preferredChunk: Int?) -> [Int] {
    var chunks = chunkCandidates(preferredChunk: preferredChunk)
    var chunk = chunks.last ?? 32
    while chunk > 32 {
      chunk = max(32, chunk / 2 / 32 * 32)
      if !chunks.contains(chunk) { chunks.append(chunk) }
    }
    return chunks
  }

  /// The load's explicit `prefillChunk`, else the runtime's default step (512, the pre-row-1450
  /// default), then half and a quarter of it on 32-token edges. Memory pressure may only lower the
  /// chunk from that ceiling, never raise it, so an uncapped request keeps the default's output.
  static func chunkCandidates(preferredChunk: Int?) -> [Int] {
    let ceiling = max(1, min(preferredChunk ?? PrefillParameters.defaultStepSize, 2048))
    func lowered(_ divisor: Int) -> Int { min(ceiling, max(32, ceiling / divisor / 32 * 32)) }
    var chunks: [Int] = []
    for chunk in [ceiling, lowered(2), lowered(4)] where !chunks.contains(chunk) { chunks.append(chunk) }
    return chunks
  }

  func candidates(plan: NativeTurnAdmissionPlan, promptTokens: Int, totalTokens: Int,
    preferredChunk: Int?) throws -> [Candidate] {
    let chunks = Self.chunkCandidates(preferredChunk: preferredChunk)
    let prompt = min(plan.contextTokens, max(1, promptTokens))
    let total = min(plan.contextTokens, max(prompt, totalTokens))
    let promptKV = try plan.growth(covering: prompt, held: 0)?.estimate.cacheBytes ?? 0
    let fullKV = try plan.growth(covering: total, held: 0)?.estimate.cacheBytes ?? 0
    // Lookup verification can evaluate a bounded proposal suffix as well as a decode token.
    let decode = try Self.sum([fullKV, workspace(tokens: 32), NativeTurnAdmissionPlan.overheadBytes])
    var result: [Candidate] = []
    for chunk in chunks where !result.contains(where: { $0.chunk == chunk }) {
      let prefill = try Self.sum([promptKV, workspace(tokens: min(chunk, prompt)), NativeTurnAdmissionPlan.overheadBytes])
      let peak = max(prefill, decode)
      if let last = result.last, try last.estimate.total() <= peak { continue }
      result.append(Candidate(chunk: chunk, promptTokens: prompt, totalTokens: total,
        prefillBytes: prefill, decodeBytes: decode,
        estimate: NativeMemoryEstimate(cacheBytes: fullKV,
          scratchBytes: peak - fullKV - NativeTurnAdmissionPlan.overheadBytes,
          overheadBytes: NativeTurnAdmissionPlan.overheadBytes)))
    }
    return result
  }

  /// Moves the retained entry's chunk to the front when it is a candidate; the order is otherwise kept.
  static func retainedFirst(_ candidates: [Candidate], retainedChunk: Int?) -> [Candidate] {
    guard let retainedChunk, let index = candidates.firstIndex(where: { $0.chunk == retainedChunk }), index > 0 else {
      return candidates
    }
    var ordered = candidates
    ordered.insert(ordered.remove(at: index), at: 0)
    return ordered
  }

  private static func sum(_ values: [UInt64]) throws -> UInt64 {
    try values.reduce(0) { total, next in
      let sum = total.addingReportingOverflow(next)
      guard !sum.overflow else { throw CoreFailure(code: "invalid_input", message: "Model phase memory geometry overflows.") }
      return sum.partialValue
    }
  }
}
