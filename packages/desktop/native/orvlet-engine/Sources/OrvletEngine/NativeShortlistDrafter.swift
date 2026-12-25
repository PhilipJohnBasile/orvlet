// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// Orvlet's shortlist drafter (specs/orvlet-engine-eagle4-speculation-rows-1688-1690.md, row 1688):
/// a single feature-level decoder layer fed by three target residual streams (EAGLE/EAGLE-3 style),
/// sliding-window attention over its private, append-only cache, and an output head that scores
/// the full target vocabulary in two passes: a rank-R preview picks K candidates and only those rows
/// of the full output matrix are scored exactly (the SVD-softmax idea of Shim et al., 2017). Without
/// shortlist factors the output head is dense.
///
/// The drafter only proposes. The target verifies every candidate, so only its samples are emitted.
struct NativeShortlistConfiguration: Equatable, Sendable {
  /// The decoder layer's shape. Its vocabulary fields both hold the full target vocabulary.
  let layer: NativeEagle3Configuration
  /// Attention window over drafter positions: a query at `p` sees `p - window < q <= p`.
  let window: Int
  /// Rank and candidate count of the shortlist, or nil for a dense output head.
  let rank: Int?
  let candidates: Int?
  /// Per-stream RMSNorm on the three target features before they are fused.
  let featureNorm: Bool

  var vocabularySize: Int { layer.targetVocabularySize }
  var hiddenSize: Int { layer.hiddenSize }
  var featureLayers: [Int] { layer.auxiliaryLayers }
}

/// The rank-R preview factors: `up(down(x))` approximates the full output scores.
final class NativeShortlistFactors: Module {
  @ModuleInfo(key: "down") var down: Linear
  @ModuleInfo(key: "up") var up: Linear

  init(hidden: Int, rank: Int, vocabulary: Int) {
    _down.wrappedValue = Linear(hidden, rank, bias: false)
    _up.wrappedValue = Linear(rank, vocabulary, bias: false)
    super.init()
  }
}

final class NativeShortlistDrafter: Module, StatefulMTPDrafterModel {
  let configuration: NativeShortlistConfiguration
  /// Up to three chained candidates per round, the same bound as the target's native rewind.
  let maximumBlockSize: Int? = 4
  let requiresSharedTargetKV = false
  let requiresPromptPrefill = true
  /// Candidates are the drafter's greedy choices; the verifier emits the target's own samples.
  let requiresGreedySampling = false

  @ModuleInfo(key: "embed") var embed: Embedding
  @ModuleInfo(key: "fuse") var fuse: Linear
  @ModuleInfo(key: "fuse_norms") var fuseNorms: [RMSNorm]
  @ModuleInfo(key: "layer") var layer: NativeEagle3Layer
  @ModuleInfo(key: "norm") var norm: RMSNorm
  @ModuleInfo(key: "output") var output: Linear
  @ModuleInfo(key: "shortlist") var shortlist: NativeShortlistFactors?

  init(_ configuration: NativeShortlistConfiguration) {
    self.configuration = configuration
    let layer = configuration.layer
    _embed.wrappedValue = Embedding(embeddingCount: configuration.vocabularySize, dimensions: layer.hiddenSize)
    _fuse.wrappedValue = Linear(layer.targetHiddenSize * 3, layer.hiddenSize, bias: false)
    _fuseNorms.wrappedValue = configuration.featureNorm
      ? (0 ..< 3).map { _ in RMSNorm(dimensions: layer.targetHiddenSize, eps: layer.rmsNormEps) } : []
    _layer.wrappedValue = NativeEagle3Layer(layer)
    _norm.wrappedValue = RMSNorm(dimensions: layer.hiddenSize, eps: layer.rmsNormEps)
    _output.wrappedValue = Linear(layer.hiddenSize, configuration.vocabularySize, bias: false)
    if let rank = configuration.rank {
      _shortlist.wrappedValue = NativeShortlistFactors(hidden: layer.hiddenSize, rank: rank,
        vocabulary: configuration.vocabularySize)
    } else {
      _shortlist.wrappedValue = nil
    }
    super.init()
  }

  func makeState(parameters: GenerateParameters?) -> MTPDrafterState {
    MTPDrafterState(cache: [KVCacheSimple()])
  }

  // MARK: - Pieces

  /// `[B, L, 3T]` target features to the drafter's hidden input `[B, L, H]`.
  func fused(_ features: MLXArray) -> MLXArray {
    guard !fuseNorms.isEmpty else { return fuse(features) }
    let parts = split(features, parts: 3, axis: -1)
    return fuse(concatenated(zip(fuseNorms, parts).map { $0(($1)) }, axis: -1))
  }

  /// The sliding-window causal mask for `count` new queries starting at drafter position `start`
  /// over a cache that will then hold `start + count` entries; nil when no key is outside the
  /// window, so the ordinary causal mask applies.
  static func windowMask(start: Int, count: Int, window: Int) -> MLXArray? {
    guard start + count > window else { return nil }
    let queries = MLXArray(Int32(start) ..< Int32(start + count)).expandedDimensions(axis: 1)
    let keys = MLXArray(Int32(0) ..< Int32(start + count)).expandedDimensions(axis: 0)
    return (keys .<= queries) .&& (keys .> (queries - Int32(window)))
  }

  /// Narrows a tree-step mask (`[W, columns]`, column `c` holds drafter position `c`) to the window
  /// of each row's position.
  static func windowed(_ mask: MLXArray, positions: [Int32], window: Int) -> MLXArray {
    guard let highest = positions.max(), Int(highest) >= window else { return mask }
    let keys = MLXArray(Int32(0) ..< Int32(mask.dim(1))).expandedDimensions(axis: 0)
    let floor = (MLXArray(positions) - Int32(window)).expandedDimensions(axis: 1)
    return mask .&& (keys .> floor)
  }

  private func step(tokens: MLXArray, hidden: MLXArray, cache: KVCache) -> MLXArray {
    let mask = Self.windowMask(start: cache.offset, count: tokens.dim(1), window: configuration.window)
    return layer(embeddings: embed(tokens), hidden: hidden, cache: cache, treeMask: mask)
  }

  /// Exact logits of each row's shortlist: `ids` `[W, K]` target ids and `logits` `[W, K]` (float32),
  /// for normalized hidden rows `n` `[W, H]`. Dense heads return every id.
  func scored(_ n: MLXArray) -> (ids: MLXArray, logits: MLXArray) {
    guard let shortlist, let candidates = configuration.candidates else {
      let logits = output(n).asType(.float32)
      let ids = broadcast(MLXArray(Int32(0) ..< Int32(configuration.vocabularySize)).expandedDimensions(axis: 0),
        to: logits.shape)
      return (ids, logits)
    }
    let preview = shortlist.up(shortlist.down(n))
    let ids = argPartition(-preview, kth: candidates - 1, axis: -1)[0..., ..<candidates].asType(.int32)
    let rows = output.weight[ids]  // [W, K, H]
    let exact = matmul(rows, n.expandedDimensions(axis: -1)).squeezed(axis: -1).asType(.float32)
    return (ids, exact)
  }

  /// The drafter's greedy candidate after the last row of `output` (`[1, L, H]`), as `[1, 1]`.
  private func candidate(after output: MLXArray) -> MLXArray {
    let n = norm(output[0, (-1)..., 0...])
    let (ids, logits) = scored(n)
    let best = argMax(logits, axis: -1, keepDims: true)
    return takeAlong(ids, best, axis: -1).asType(.int32).reshaped(1, 1)
  }

  private static func column(_ tokens: MLXArray) -> MLXArray {
    let batch = tokens.ndim == 1 ? tokens[.newAxis, 0...] : tokens
    return batch.dim(-1) == 1 ? batch : batch[0..., (-1)...]
  }

  // MARK: - Chain (MTPSpeculativeTokenIterator)

  func prepareDrafterState(target: any LanguageModel, promptTokens: MLXArray, targetHidden: MLXArray,
    firstBonus: MLXArray, positionDeltas: MLXArray?, state: inout MTPDrafterState, sampler: any LogitSampler) {
    let prompt = promptTokens.ndim == 1 ? promptTokens[.newAxis, 0...] : promptTokens
    guard prompt.dim(-1) > 0 else { return }
    // Entry p pairs the target's features at position p with the token at p + 1.
    let shifted = concatenated([prompt[0..., 1...], Self.column(firstBonus)], axis: 1)
    let output = step(tokens: shifted, hidden: fused(targetHidden[0..., ..<shifted.dim(1), 0...]), cache: state.cache[0])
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
    guard let seed = state.seedToken, var hidden = state.seedHidden else {
      return MLXArray.zeros([1, blockSize - 1], dtype: .int32)
    }
    state.seedToken = nil
    state.seedHidden = nil
    var tokens = [seed]
    var token = seed
    // Chained steps append tentative entries (never rewriting older ones); commit trims them all.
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
    let output = step(tokens: committed, hidden: fused(targetHidden[0..., 0 ..< (acceptedCount + 1), 0...]),
      cache: state.cache[0])
    state.nextPosition += committed.dim(1)
    state.seedHidden = output[0..., (-1)..., 0...]
    state.seedToken = candidate(after: output)
    state.proposalAppended = 0
  }
}

// MARK: - Draft trees (row 1689)

extension NativeShortlistDrafter: NativeDraftTreeHead {
  var treeHiddenSize: Int { configuration.hiddenSize }
  var treeDType: DType { fuse.weight.dtype }
  var treeVocabularySize: Int { configuration.vocabularySize }
  var treeAuxiliaryLayers: [Int]? { configuration.featureLayers }

  func takeSeedHidden(_ state: inout MTPDrafterState) -> MLXArray? {
    guard let hidden = state.seedHidden else { return nil }
    state.seedHidden = nil
    state.seedToken = nil
    return hidden
  }

  /// The `k` best candidates after each row of `output` (`[1, W, H]`), with log-probabilities
  /// renormalized over the row's shortlist (or the full vocabulary for a dense head).
  func topCandidates(after output: MLXArray, k: Int) -> [NativeEagle3Drafter.Candidates] {
    let (ids, logits) = scored(norm(output[0]))
    let pool = logits.dim(-1)
    let width = max(1, min(k, pool))
    let logProbabilities = logits - logSumExp(logits, axis: -1, keepDims: true)
    let order = width == pool
      ? argSort(-logProbabilities, axis: -1)
      : argPartition(-logProbabilities, kth: width - 1, axis: -1)[0..., ..<width]
    let values = takeAlong(logProbabilities, order, axis: -1)
    let targets = takeAlong(ids, order, axis: -1)
    eval(values, targets)
    let flatValues = values.asArray(Float.self), flatTargets = targets.asType(.int32).asArray(Int32.self)
    return (0 ..< output.dim(1)).map { row in
      let range = (row * width) ..< ((row + 1) * width)
      let ordered = range.sorted { flatValues[$0] > flatValues[$1] || (flatValues[$0] == flatValues[$1] && $0 < $1) }
      return NativeEagle3Drafter.Candidates(tokens: ordered.map { flatTargets[$0] },
        logProbabilities: ordered.map { Double(flatValues[$0]) })
    }
  }

  func treeStep(tokens: [Int32], hidden: MLXArray, positions: [Int32], mask: MLXArray,
    state: inout MTPDrafterState) -> MLXArray {
    precondition(tokens.count == positions.count && tokens.count == hidden.dim(1), "one hidden row and position per node")
    let output = layer(embeddings: embed(MLXArray(tokens)[.newAxis, 0...]), hidden: hidden, cache: state.cache[0],
      treeMask: Self.windowed(mask, positions: positions, window: configuration.window), positions: MLXArray(positions))
    state.proposalAppended += tokens.count
    state.nextPosition += tokens.count
    return output
  }
}
