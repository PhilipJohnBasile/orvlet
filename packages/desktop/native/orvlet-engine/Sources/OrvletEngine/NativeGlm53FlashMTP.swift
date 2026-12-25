// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// Collect only complete, equally shaped expert banks. Leaving incomplete banks
/// in their source namespace lets strict module loading identify a bad pack.
enum NativeGlmExpertWeights {
  static func stack(_ weights: inout [String: MLXArray], stem: String, count: Int) {
    for projection in ["gate_proj", "up_proj", "down_proj"] {
      for field in ["weight", "scales", "biases", "weight_scale_inv"] {
        let destination = "\(stem).switch_mlp.\(projection).\(field)"
        guard weights[destination] == nil else { continue }
        let keys = (0..<count).map { "\(stem).experts.\($0).\(projection).\(field)" }
        let tensors = keys.compactMap { weights[$0] }
        guard tensors.count == count, let first = tensors.first,
          tensors.allSatisfy({ $0.shape == first.shape && $0.dtype == first.dtype }) else { continue }
        weights[destination] = stacked(tensors)
        for key in keys { weights.removeValue(forKey: key) }
      }
    }
  }
}

final class NativeGlm53FlashMTPHead: Module {
  let enorm: RMSNorm
  let hnorm: RMSNorm
  @ModuleInfo(key: "eh_proj") var fusion: Linear
  @ModuleInfo(key: "input_layernorm") var inputNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postNorm: RMSNorm
  @ModuleInfo(key: "shared_norm") var finalNorm: RMSNorm
  @ModuleInfo(key: "self_attn") var attention: NativeGlm5NextSparseAttention
  let mlp: NativeGlm5NextMoE

  init(_ c: NativeGlm5NextContract) {
    func norm() -> RMSNorm { RMSNorm(dimensions: c.hiddenSize, eps: c.rmsNormEps) }
    enorm = norm()
    hnorm = norm()
    _fusion.wrappedValue = Linear(2 * c.hiddenSize, c.hiddenSize, bias: false)
    _inputNorm.wrappedValue = norm()
    _postNorm.wrappedValue = norm()
    _finalNorm.wrappedValue = norm()
    _attention.wrappedValue = NativeGlm5NextSparseAttention(c)
    mlp = NativeGlm5NextMoE(c, banks: nil)
    super.init()
  }

  func forward(embedding: MLXArray, hidden: MLXArray, cache: NativeGlm5NextIndexedCache?) -> MLXArray {
    let fused = fusion(concatenated([enorm(embedding), hnorm(hidden)], axis: -1))
    let residual = fused + attention(inputNorm(fused), cache: cache)
    return finalNorm(residual + mlp(postNorm(residual)))
  }
}

final class NativeGlm53FlashDrafter: Module, StatefulMTPDrafterModel {
  let mtp: NativeGlm53FlashMTPHead
  let experts: Int
  let maximumBlockSize: Int? = 2
  let requiresPromptPrefill = true
  let requiresSharedTargetKV = false
  let requiresGreedySampling = true

  init(_ c: NativeGlm5NextContract) throws {
    guard c.mtpLayerCount == 1 else { throw NativeGlm5NextContract.invalid("Expected one GLM NextN head.") }
    mtp = NativeGlm53FlashMTPHead(c)
    experts = c.expertCount
    super.init()
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var result = weights
    for (source, dest) in [("mtp.shared_head.norm.weight", "mtp.shared_norm.weight"),
      ("mtp.mlp.gate.e_score_correction_bias", "mtp.mlp.e_score_correction_bias")] {
      if result[dest] == nil { result[dest] = result.removeValue(forKey: source) }
    }
    NativeGlmExpertWeights.stack(&result, stem: "mtp.mlp", count: experts)
    return result
  }

  func makeState(parameters: GenerateParameters?) -> MTPDrafterState {
    MTPDrafterState(cache: [NativeGlm5NextIndexedCache()])
  }

  private func predict(target: any LanguageModel, tokens: MLXArray, hidden: MLXArray,
    cache: NativeGlm5NextIndexedCache?) -> MLXArray {
    guard let parts = (target as? OrvletMTPQwenTargetSource)?.orvletMTPEmbeddingAndHead(),
      let head = parts.1 else { preconditionFailure("GLM NextN requires its target embedding and vocabulary head") }
    let ids = tokens.reshaped(hidden.dim(0), -1)
    let output = mtp.forward(embedding: parts.0(ids), hidden: hidden, cache: cache)
    return argMax(head(output[0..., (-1)..., 0...]), axis: -1)
  }

  func prepareDrafterState(target: any LanguageModel, promptTokens: MLXArray, targetHidden: MLXArray,
    firstBonus: MLXArray, positionDeltas: MLXArray?, state: inout MTPDrafterState, sampler: any LogitSampler) {
    let prompt = promptTokens.reshaped(targetHidden.dim(0), -1)
    let shifted = concatenated([prompt[0..., 1...], firstBonus.reshaped(prompt.dim(0), 1)], axis: 1)
    state.seedToken = predict(target: target, tokens: shifted, hidden: targetHidden, cache: state.cache[0] as? NativeGlm5NextIndexedCache)
    state.nextPosition = prompt.dim(1)
  }

  func draftBlock(target: any LanguageModel, lastToken: MLXArray, lastHidden: MLXArray,
    sharedKV: [String: (MLXArray, MLXArray)], positionDeltas: MLXArray?, queryOffset: Int,
    blockSize: Int, sampler: any LogitSampler) -> MLXArray {
    predict(target: target, tokens: lastToken, hidden: lastHidden, cache: nil)
  }

  func draftBlock(target: any LanguageModel, lastToken: MLXArray, lastHidden: MLXArray,
    sharedKV: [String: (MLXArray, MLXArray)], positionDeltas: MLXArray?, queryOffset: Int,
    blockSize: Int, state: inout MTPDrafterState, sampler: any LogitSampler) -> MLXArray {
    precondition(blockSize == 2)
    if let seed = state.seedToken { return seed }
    return predict(target: target, tokens: lastToken, hidden: lastHidden, cache: state.cache[0] as? NativeGlm5NextIndexedCache)
  }

  func commitDrafterState(target: any LanguageModel, targetHidden: MLXArray, draftTokens: MLXArray,
    acceptedCount: Int, finalToken: MLXArray, positionDeltas: MLXArray?, state: inout MTPDrafterState,
    sampler: any LogitSampler) {
    let final = finalToken.reshaped(targetHidden.dim(0), 1)
    let committed = acceptedCount == 0 ? final : concatenated([draftTokens[0..., ..<acceptedCount], final], axis: 1)
    state.seedToken = predict(target: target, tokens: committed, hidden: targetHidden[0..., ..<committed.dim(1), 0...],
      cache: state.cache[0] as? NativeGlm5NextIndexedCache)
    state.nextPosition += committed.dim(1)
  }
}

extension NativeGlm5NextModel: OrvletMTPQwenTargetSource, SpeculativeCacheRewindModel {
  var maximumNativeTargetCacheRewind: Int { 1 }
  func orvletMTPEmbeddingAndHead() -> (Embedding, Linear?)? { (text.embedding, head) }
}

extension NativeGlm53FlashDrafter {
  private static let registration = Task {
    await MTPDrafterTypeRegistry.shared.registerModelType("glm5_next") { data in
      try NativeGlm53FlashDrafter(NativeGlm5NextContract(data: data))
    }
  }

  static func register() async { await registration.value }
}
