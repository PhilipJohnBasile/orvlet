// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// Keeps full-attention keys and values quantized from the first token.
///
/// The pinned Foundation Models bridge builds its GenerateParameters without
/// kvBits, so the cache is chosen where the loaded model creates it: every
/// KVCacheSimple becomes a QuantizedKVCache, and sliding windows and recurrent
/// state stay as the model keeps them. Quantized attention is not a fused
/// kernel, so prefill runs in smaller chunks to keep the scores it materializes
/// small. Wraps the model in its container like LabPagedModelAdapter; it is not
/// a second loader.
final class LabQuantizedKVModelAdapter: Module, LanguageModel {
  let base: any LanguageModel
  let bits: Int
  let groupSize: Int
  let prefillChunk: Int
  var toolCallFormat: ToolCallFormat? { base.toolCallFormat }
  var reasoningConfig: ReasoningConfig? { base.reasoningConfig }

  init(base: any LanguageModel, bits: Int, groupSize: Int, prefillChunk: Int) {
    precondition([4, 8].contains(bits) && [32, 64, 128].contains(groupSize) && prefillChunk > 0)
    self.base = base
    self.bits = bits
    self.groupSize = groupSize
    self.prefillChunk = prefillChunk
    super.init()
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    base.sanitize(weights: weights)
  }
  func sanitize(weights: [String: MLXArray], metadata: [String: String]) -> [String: MLXArray] {
    base.sanitize(weights: weights, metadata: metadata)
  }
  func prepare() throws { try base.prepare() }
  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?,
               prefill: PrefillParameters) throws -> PrepareResult {
    var chunked = prefill
    chunked.stepSize = min(prefill.stepSize ?? prefillChunk, prefillChunk)
    return try base.prepare(input, cache: cache, state: state, prefill: chunked)
  }
  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput {
    base(input, cache: cache, state: state)
  }
  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    base(inputs, cache: cache)
  }
  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    try base.newCache(parameters: parameters).map { cache -> KVCache in
      guard type(of: cache) == KVCacheSimple.self else { return cache }
      // 8-bit and 4-bit decode read the codes in one fused kernel (row 2267); unsupported group widths use the pinned path.
      if bits == 8, [32, 64, 128].contains(groupSize) {
        return NativeFusedInt8KVCache(groupSize: groupSize, bits: bits)
      }
      if bits == 4, [32, 64, 128].contains(groupSize) {
        return NativeFusedInt4KVCache(groupSize: groupSize, bits: bits)
      }
      return QuantizedKVCache(groupSize: groupSize, bits: bits)
    }
  }
}

/// Quantize the loaded text model's cache, or leave it alone at full precision.
///
/// The group is the load's requested width (32 by default for 8-bit), resolved against the head
/// width the pinned QuantizedKVCache can group; a head it cannot group would stop the process
/// there, so such a model is refused here instead.
func configureQuantizedKVModel(
  container: ModelContainer, precision: KVCachePrecision, geometry: KVCacheGeometry?,
  groupSize requestedGroup: Int? = nil
) async throws -> Bool {
  guard let bits = precision.bits else { return false }
  guard let geometry, geometry.supports(precision), let group = geometry.quantizationGroup(requested: requestedGroup) else {
    throw CoreFailure(
      code: "unavailable_capability",
      message: "This model's key/value cache cannot be stored at \(precision.label) in groups of \(requestedGroup ?? 32). Load it at full precision.")
  }
  await container.update { context in
    // 8-bit and 4-bit prefill dequantize the history into MLX's fused attention (no score matrix), so they
    // run in the 16-bit chunk when fused prefill is enabled.
    let usesFusedPrefill = (bits == 8 && NativeFusedInt8KVCache.fusedPrefillEnabled)
      || (bits == 4 && NativeFusedInt4KVCache.fusedPrefillEnabled)
    context.model = LabQuantizedKVModelAdapter(
      base: context.model, bits: bits, groupSize: group,
      prefillChunk: usesFusedPrefill ? KVCacheGeometry.prefillChunkTokens : KVCacheGeometry.quantizedPrefillChunkTokens)
  }
  return true
}
