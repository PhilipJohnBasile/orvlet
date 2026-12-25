// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// An EAGLE-3 draft head (specs/orvlet-engine-eagle3-speculation-row-603.md) in the `speculators`
/// checkpoint layout: one Llama-style decoder layer whose attention reads the concatenation of the
/// next token's embedding and a hidden state; `fc` fuses three target residual streams into that
/// hidden state, and the layer's own output stands in for it when the head chains. Its output head
/// covers a reduced draft vocabulary that `d2t` maps back to target token ids.
///
/// The head is a stateful MTP drafter for the pinned `MTPSpeculativeTokenIterator`: the iterator
/// owns its private key/value cache, the target verifies every candidate, and only the target's own
/// samples are emitted.
struct NativeEagle3Configuration: Equatable, Sendable {
  let hiddenSize: Int
  let intermediateSize: Int
  let attentionHeads: Int
  let kvHeads: Int
  let headDimension: Int
  let rmsNormEps: Float
  let ropeTheta: Float
  let targetVocabularySize: Int
  let draftVocabularySize: Int
  let targetHiddenSize: Int
  let normBeforeResidual: Bool
  /// Target decoder layers whose input residual stream feeds `fc`, in order.
  let auxiliaryLayers: [Int]
}

/// Keeps a constant array out of `Module` parameter reflection.
private final class NativeEagle3Constant: @unchecked Sendable {
  let value: MLXArray
  init(_ value: MLXArray) { self.value = value }
}

final class NativeEagle3Attention: Module {
  let heads: Int
  let kvHeads: Int
  let headDimension: Int
  let scale: Float
  @ModuleInfo(key: "q_proj") var wq: Linear
  @ModuleInfo(key: "k_proj") var wk: Linear
  @ModuleInfo(key: "v_proj") var wv: Linear
  @ModuleInfo(key: "o_proj") var wo: Linear
  let rope: RoPE

  init(_ configuration: NativeEagle3Configuration) {
    heads = configuration.attentionHeads
    kvHeads = configuration.kvHeads
    headDimension = configuration.headDimension
    scale = pow(Float(headDimension), -0.5)
    let input = configuration.hiddenSize * 2
    _wq.wrappedValue = Linear(input, heads * headDimension, bias: false)
    _wk.wrappedValue = Linear(input, kvHeads * headDimension, bias: false)
    _wv.wrappedValue = Linear(input, kvHeads * headDimension, bias: false)
    _wo.wrappedValue = Linear(heads * headDimension, configuration.hiddenSize, bias: false)
    rope = RoPE(dimensions: headDimension, traditional: false, base: configuration.ropeTheta)
    super.init()
  }

  /// `positions` (one per token, a single row) gives each token its own rotary position, as a
  /// draft-tree step needs (specs/orvlet-engine-dynamic-draft-trees.md); nil keeps consecutive
  /// positions from the cache offset.
  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache,
    positions: MLXArray? = nil) -> MLXArray {
    let (batch, length) = (x.dim(0), x.dim(1))
    let offset = cache.offset
    var queries = wq(x).reshaped(batch, length, heads, headDimension).transposed(0, 2, 1, 3)
    var keys = wk(x).reshaped(batch, length, kvHeads, headDimension).transposed(0, 2, 1, 3)
    if let positions {
      queries = OrvletTokenPositions.rotate(rope, queries, positions: positions)
      keys = OrvletTokenPositions.rotate(rope, keys, positions: positions)
    } else {
      queries = rope(queries, offset: offset)
      keys = rope(keys, offset: offset)
    }
    let values = wv(x).reshaped(batch, length, kvHeads, headDimension).transposed(0, 2, 1, 3)
    let output = attentionWithCacheUpdate(queries: queries, keys: keys, values: values, cache: cache, scale: scale,
      mask: mask)
    return wo(output.transposed(0, 2, 1, 3).reshaped(batch, length, -1))
  }
}

final class NativeEagle3MLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear

  init(hidden: Int, intermediate: Int) {
    _gate.wrappedValue = Linear(hidden, intermediate, bias: false)
    _up.wrappedValue = Linear(hidden, intermediate, bias: false)
    _down.wrappedValue = Linear(intermediate, hidden, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray { down(silu(gate(x)) * up(x)) }
}

final class NativeEagle3Layer: Module {
  let normBeforeResidual: Bool
  @ModuleInfo(key: "self_attn") var attention: NativeEagle3Attention
  @ModuleInfo(key: "mlp") var mlp: NativeEagle3MLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "hidden_norm") var hiddenNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ configuration: NativeEagle3Configuration) {
    normBeforeResidual = configuration.normBeforeResidual
    _attention.wrappedValue = NativeEagle3Attention(configuration)
    _mlp.wrappedValue = NativeEagle3MLP(hidden: configuration.hiddenSize, intermediate: configuration.intermediateSize)
    _inputLayerNorm.wrappedValue = RMSNorm(dimensions: configuration.hiddenSize, eps: configuration.rmsNormEps)
    _hiddenNorm.wrappedValue = RMSNorm(dimensions: configuration.hiddenSize, eps: configuration.rmsNormEps)
    _postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: configuration.hiddenSize, eps: configuration.rmsNormEps)
    super.init()
  }

  /// `embeddings` and `hidden` are `[B, L, H]`; returns the layer's residual output (before the
  /// head's final norm), which is also the hidden state a chained step consumes.
  /// A draft-tree step passes its own `treeMask` and per-token `positions`.
  func callAsFunction(embeddings: MLXArray, hidden: MLXArray, cache: KVCache, treeMask: MLXArray? = nil,
    positions: MLXArray? = nil) -> MLXArray {
    let normedHidden = hiddenNorm(hidden)
    let residual = normBeforeResidual ? normedHidden : hidden
    let input = concatenated([inputLayerNorm(embeddings), normedHidden], axis: -1)
    let mask = treeMask.map { .array($0) } ?? createAttentionMask(h: input, cache: [cache], returnArray: false)
    let h = residual + attention(input, mask: mask, cache: cache, positions: positions)
    return h + mlp(postAttentionLayerNorm(h))
  }
}

final class NativeEagle3Drafter: Module, StatefulMTPDrafterModel {
  let configuration: NativeEagle3Configuration
  /// Up to three chained candidates per round, the same bound as the target's native rewind.
  let maximumBlockSize: Int? = 4
  let requiresSharedTargetKV = false
  let requiresPromptPrefill = true
  /// Candidates are the head's greedy choices; the verifier emits the target's own samples.
  let requiresGreedySampling = false

  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  @ModuleInfo(key: "fc") var fc: Linear
  @ModuleInfo(key: "layers") var layers: [NativeEagle3Layer]
  @ModuleInfo(key: "norm") var norm: RMSNorm
  @ModuleInfo(key: "lm_head") var lmHead: Linear
  private var draftToTarget: NativeEagle3Constant

  init(_ configuration: NativeEagle3Configuration) {
    self.configuration = configuration
    _embedTokens.wrappedValue = Embedding(
      embeddingCount: configuration.targetVocabularySize, dimensions: configuration.hiddenSize)
    _fc.wrappedValue = Linear(configuration.targetHiddenSize * 3, configuration.hiddenSize, bias: false)
    _layers.wrappedValue = [NativeEagle3Layer(configuration)]
    _norm.wrappedValue = RMSNorm(dimensions: configuration.hiddenSize, eps: configuration.rmsNormEps)
    _lmHead.wrappedValue = Linear(configuration.hiddenSize, configuration.draftVocabularySize, bias: false)
    draftToTarget = NativeEagle3Constant(MLXArray.zeros([configuration.draftVocabularySize], dtype: .int32))
    super.init()
  }

  /// Installs the draft-to-target offsets (`target id = draft id + d2t[draft id]`), checked to land
  /// inside the target vocabulary.
  func setDraftToTarget(_ offsets: MLXArray) throws {
    guard offsets.ndim == 1, offsets.dim(0) == configuration.draftVocabularySize else {
      throw CoreFailure(code: "invalid_input", message: "The EAGLE-3 head's d2t map does not cover its draft vocabulary.")
    }
    let mapped = MLXArray(0 ..< Int32(configuration.draftVocabularySize)) + offsets.asType(.int32)
    let low = mapped.min().item(Int32.self), high = mapped.max().item(Int32.self)
    guard low >= 0, Int(high) < configuration.targetVocabularySize else {
      throw CoreFailure(code: "invalid_input", message: "The EAGLE-3 head's d2t map leaves the target vocabulary.")
    }
    draftToTarget = NativeEagle3Constant(mapped)
  }

  func makeState(parameters: GenerateParameters?) -> MTPDrafterState {
    MTPDrafterState(cache: [KVCacheSimple()])
  }

  private func step(tokens: MLXArray, hidden: MLXArray, cache: KVCache) -> MLXArray {
    layers[0](embeddings: embedTokens(tokens), hidden: hidden, cache: cache)
  }

  /// The head's greedy candidate after `output` (its layer output at one position), as a target id.
  private func candidate(after output: MLXArray) -> MLXArray {
    let logits = lmHead(norm(output[0..., (-1)..., 0...]))
    let draftID = argMax(logits[0..., -1, 0...], axis: -1)
    return draftToTarget.value[draftID].reshaped(-1, 1)
  }

  private static func column(_ tokens: MLXArray) -> MLXArray {
    let batch = tokens.ndim == 1 ? tokens[.newAxis, 0...] : tokens
    return batch.dim(-1) == 1 ? batch : batch[0..., (-1)...]
  }

  func prepareDrafterState(target: any LanguageModel, promptTokens: MLXArray, targetHidden: MLXArray,
    firstBonus: MLXArray, positionDeltas: MLXArray?, state: inout MTPDrafterState, sampler: any LogitSampler) {
    let prompt = promptTokens.ndim == 1 ? promptTokens[.newAxis, 0...] : promptTokens
    guard prompt.dim(-1) > 0 else { return }
    // Entry p pairs the target's hidden state at position p with the token at p + 1.
    let shifted = concatenated([prompt[0..., 1...], Self.column(firstBonus)], axis: 1)
    let fused = fc(targetHidden[0..., ..<shifted.dim(1), 0...])
    let output = step(tokens: shifted, hidden: fused, cache: state.cache[0])
    state.nextPosition = shifted.dim(1)
    state.seedHidden = output[0..., (-1)..., 0...]
    state.seedToken = candidate(after: output)
    state.proposalAppended = 0
  }

  func draftBlock(target: any LanguageModel, lastToken: MLXArray, lastHidden: MLXArray,
    sharedKV: [String: (MLXArray, MLXArray)], positionDeltas: MLXArray?, queryOffset: Int, blockSize: Int,
    sampler: any LogitSampler) -> MLXArray {
    var state = makeState(parameters: nil)
    return draftBlock(target: target, lastToken: lastToken, lastHidden: lastHidden, sharedKV: sharedKV,
      positionDeltas: positionDeltas, queryOffset: queryOffset, blockSize: blockSize, state: &state, sampler: sampler)
  }

  func draftBlock(target: any LanguageModel, lastToken: MLXArray, lastHidden: MLXArray,
    sharedKV: [String: (MLXArray, MLXArray)], positionDeltas: MLXArray?, queryOffset: Int, blockSize: Int,
    state: inout MTPDrafterState, sampler: any LogitSampler) -> MLXArray {
    // The seed is always present after prefill and after every commit; without one there is no
    // conditioning state, so propose nothing the target could accept by accident.
    guard let seed = state.seedToken, var hidden = state.seedHidden else {
      return MLXArray.zeros([1, blockSize - 1], dtype: .int32)
    }
    state.seedToken = nil
    state.seedHidden = nil
    var tokens = [seed]
    var token = seed
    // Chained steps append tentative cache entries; commit trims them all.
    for _ in 0 ..< max(0, blockSize - 2) {
      let output = step(tokens: token, hidden: hidden, cache: state.cache[0])
      hidden = output
      token = candidate(after: output)
      tokens.append(token)
    }
    state.proposalAppended = blockSize - 2
    state.nextPosition += state.proposalAppended
    return concatenated(tokens, axis: 1)
  }

  func commitDrafterState(target: any LanguageModel, targetHidden: MLXArray, draftTokens: MLXArray,
    acceptedCount: Int, finalToken: MLXArray, positionDeltas: MLXArray?, state: inout MTPDrafterState,
    sampler: any LogitSampler) {
    if state.proposalAppended > 0 {
      trimPromptCache(state.cache, numTokens: state.proposalAppended)
      state.nextPosition -= state.proposalAppended
    }
    var tokens = [MLXArray]()
    for index in 0 ..< acceptedCount { tokens.append(draftTokens[0..., index ..< (index + 1)]) }
    tokens.append(Self.column(finalToken))
    let committed = concatenated(tokens, axis: 1)
    let fused = fc(targetHidden[0..., 0 ..< (acceptedCount + 1), 0...])
    let output = step(tokens: committed, hidden: fused, cache: state.cache[0])
    state.nextPosition += committed.dim(1)
    state.seedHidden = output[0..., (-1)..., 0...]
    state.seedToken = candidate(after: output)
    state.proposalAppended = 0
  }
}

/// Draft-tree steps for the same head (specs/orvlet-engine-dynamic-draft-trees.md). The tree shares
/// the chain's commit: tentative entries are trimmed and the head re-runs over the accepted tokens.
extension NativeEagle3Drafter {
  struct Candidates {
    let tokens: [Int32]
    /// Draft log-probabilities, best first.
    let logProbabilities: [Double]
  }

  /// Takes the round's seed hidden state (`[1, 1, H]`), as `draftBlock` does.
  func takeSeedHidden(_ state: inout MTPDrafterState) -> MLXArray? {
    guard let hidden = state.seedHidden else { return nil }
    state.seedHidden = nil
    state.seedToken = nil
    return hidden
  }

  /// The `k` best draft candidates after each row of `output` (`[1, W, H]`), as target ids.
  func topCandidates(after output: MLXArray, k: Int) -> [Candidates] {
    let width = max(1, min(k, configuration.draftVocabularySize))
    let logits = lmHead(norm(output))[0].asType(.float32)
    let logProbabilities = logits - logSumExp(logits, axis: -1, keepDims: true)
    let ids = width == configuration.draftVocabularySize
      ? argSort(-logProbabilities, axis: -1)
      : argPartition(-logProbabilities, kth: width - 1, axis: -1)[0..., ..<width]
    let values = takeAlong(logProbabilities, ids, axis: -1)
    let targets = draftToTarget.value[ids]
    eval(values, targets)
    let flatValues = values.asArray(Float.self), flatTargets = targets.asArray(Int32.self)
    return (0 ..< output.dim(1)).map { row in
      let range = (row * width) ..< ((row + 1) * width)
      let ordered = range.sorted { flatValues[$0] > flatValues[$1] || (flatValues[$0] == flatValues[$1] && $0 < $1) }
      return Candidates(tokens: ordered.map { flatTargets[$0] }, logProbabilities: ordered.map { Double(flatValues[$0]) })
    }
  }

  /// One head step over tree nodes: `tokens` (target ids) with their input hidden states
  /// (`[1, W, H]`), each at its own position, under `mask` (`[W, cache + W]`). Appends `W`
  /// tentative entries that the next commit trims; returns the layer outputs (`[1, W, H]`).
  func treeStep(tokens: [Int32], hidden: MLXArray, positions: [Int32], mask: MLXArray,
    state: inout MTPDrafterState) -> MLXArray {
    precondition(tokens.count == positions.count && tokens.count == hidden.dim(1), "one hidden row and position per node")
    let output = layers[0](embeddings: embedTokens(MLXArray(tokens)[.newAxis, 0...]), hidden: hidden,
      cache: state.cache[0], treeMask: mask, positions: MLXArray(positions))
    state.proposalAppended += tokens.count
    state.nextPosition += tokens.count
    return output
  }
}
