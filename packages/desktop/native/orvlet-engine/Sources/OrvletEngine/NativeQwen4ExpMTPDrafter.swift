// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Rows 2013 & 2616: the qwen4_exp native MTP head as an engine drafter
// (specs/qwen4-exp-architecture.md, specs/mtp-head-admission-rows-2010-2013.md).
//
// `NativeQwen4ExpMTPDraftModel` adapts `NativeQwen4ExpMTPHead` to `StatefulMTPDrafterModel`: the
// head owns its private QSA cache in `MTPDrafterState`, reads the target's pre-mixdown hyper state
// (`mtpLastHiddenStatesKey`), borrows the target's token embedding and `lm_head` through
// `OrvletMTPQwenTargetSource` (so `NativePromptBoundary`, `NativeMTPReusedPromptBoundary` and
// direct `NativeQwen4ExpModel` targets all work transparently), mixes its output streams through
// `mtp.hyper_connection_mixer`, and chains up to three draft candidates per round. Every emitted
// token is decided by the target verifier.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// Optional custom target source for tests that do not conform to `OrvletMTPQwenTargetSource`.
protocol NativeQwen4ExpMTPTargetParts {
  func mtpTargetParts() -> (embedding: Embedding, head: Linear)?
}

/// The qwen4_exp MTP head as a drafter. Stateless with respect to the target: every round's target
/// hidden state and tokens arrive as arguments, and the private cache lives in `MTPDrafterState`.
final class NativeQwen4ExpMTPDraftModel: Module, StatefulMTPDrafterModel {
  let contract: NativeQwen4ExpContract
  /// Three candidates per round: the head chains its own output; the target verifies all of them.
  let maximumBlockSize: Int? = 4
  /// The head has its own full-attention QSA cache and does not read the target's K/V.
  let requiresSharedTargetKV = false
  /// The head needs one forward over the prompt (shifted by one) before its first proposal.
  let requiresPromptPrefill = true
  /// Candidates are greedy; the verifier emits the target's own sample at every position.
  let requiresGreedySampling = false

  @ModuleInfo(key: "mtp") var mtp: NativeQwen4ExpMTPHead

  init(_ c: NativeQwen4ExpContract) {
    contract = c
    _mtp.wrappedValue = NativeQwen4ExpMTPHead(c)
    super.init()
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var output: [String: MLXArray] = [:]
    output.reserveCapacity(weights.count)
    for (key, value) in weights {
      guard let suffix = NativeQwen4ExpModel.mtpSuffix(key) else { continue }
      for (name, tensor) in NativeQwen4ExpModel.normalizeExperts(suffix, value) {
        output["mtp." + name] = tensor
      }
    }
    return output
  }

  /// Precomputes applied norm weights in the activation dtype.
  func prepare() throws {
    var derived: [MLXArray] = []
    for case let norm as NativeQwen4ExpRMSNorm in modules() {
      derived.append(norm.prepareEffectiveWeight(dtype: contract.computeType?.dtype ?? norm.weight.dtype))
    }
    eval(derived)
  }

  func makeState(parameters: GenerateParameters?) -> MTPDrafterState {
    MTPDrafterState(cache: (0..<max(1, contract.mtpLayers)).map { _ in NativeQwen4ExpQSACache() })
  }

  private func parts(_ target: any LanguageModel) -> (embedding: Embedding, head: Linear)? {
    if let source = target as? any OrvletMTPQwenTargetSource,
      let (embedding, head) = source.orvletMTPEmbeddingAndHead(), let head
    {
      return (embedding, head)
    }
    if let custom = target as? any NativeQwen4ExpMTPTargetParts {
      return custom.mtpTargetParts()
    }
    return nil
  }

  /// Greedy next token from the last position `[batch, 1, streams * hidden]` -> `[batch, 1]`.
  private func nextToken(
    _ lastHyper: MLXArray, _ target: (embedding: Embedding, head: Linear)
  ) -> MLXArray {
    let tail = lastHyper.dim(1) == 1 ? lastHyper : lastHyper[0..., (-1)..., 0...]
    return argMax(mtp.projectLogits(tail, head: target.head), axis: -1)
  }

  func prepareDrafterState(
    target: any LanguageModel,
    promptTokens: MLXArray,
    targetHidden: MLXArray,
    firstBonus: MLXArray,
    positionDeltas: MLXArray?,
    state: inout MTPDrafterState,
    sampler: any LogitSampler
  ) {
    guard let target = parts(target) else { return }
    let prompt = promptTokens.ndim == 1 ? promptTokens[.newAxis, 0...] : promptTokens
    let bonus = firstBonus.ndim == 1
      ? firstBonus.reshaped([firstBonus.dim(0), 1]) : firstBonus
    guard prompt.dim(-1) >= 1 else { return }
    // The head at position i reads token i+1 and the target hidden state at i.
    let shifted = concatenated([prompt[0..., 1...], bonus], axis: 1)
    let hidden = targetHidden[0..., ..<shifted.dim(1), 0...]
    let hyper = mtp.forward(
      embedding: target.embedding(shifted), hidden: hidden, tokens: shifted,
      caches: state.cache)
    let last = hyper[0..., (-1)..., 0...]
    state.nextPosition = shifted.dim(1)
    state.seedHidden = last
    state.seedToken = nextToken(last, target).reshaped([last.dim(0), 1])
    state.proposalAppended = 0
  }

  func draftBlock(
    target: any LanguageModel,
    lastToken: MLXArray,
    lastHidden: MLXArray,
    sharedKV: [String: (MLXArray, MLXArray)],
    positionDeltas: MLXArray?,
    queryOffset: Int,
    blockSize: Int,
    sampler: any LogitSampler
  ) -> MLXArray {
    var state = makeState(parameters: nil)
    return draftBlock(
      target: target, lastToken: lastToken, lastHidden: lastHidden, sharedKV: sharedKV,
      positionDeltas: positionDeltas, queryOffset: queryOffset, blockSize: blockSize,
      state: &state, sampler: sampler)
  }

  func draftBlock(
    target: any LanguageModel,
    lastToken: MLXArray,
    lastHidden: MLXArray,
    sharedKV: [String: (MLXArray, MLXArray)],
    positionDeltas: MLXArray?,
    queryOffset: Int,
    blockSize: Int,
    state: inout MTPDrafterState,
    sampler: any LogitSampler
  ) -> MLXArray {
    guard let target = parts(target), blockSize >= 2 else {
      return MLXArray.zeros([lastToken.dim(0), max(blockSize - 1, 0)], dtype: .int32)
    }
    var tokens: [MLXArray] = []
    var token = lastToken.ndim == 1 ? lastToken.reshaped([lastToken.dim(0), 1]) : lastToken
    var hidden = lastHidden.ndim == 3 ? lastHidden : lastHidden.expandedDimensions(axis: 1)
    if state.nextPosition == queryOffset, let seed = state.seedToken, let seedHidden = state.seedHidden {
      state.seedToken = nil
      state.seedHidden = nil
      tokens.append(seed)
      token = seed
      hidden = seedHidden.ndim == 3 ? seedHidden : seedHidden.expandedDimensions(axis: 1)
      let remaining = max(blockSize - 2, 0)
      state.proposalAppended = remaining
      for _ in 0..<remaining {
        let hyper = mtp.forward(
          embedding: target.embedding(token), hidden: hidden, tokens: token,
          caches: state.cache)
        let next = nextToken(hyper, target).reshaped([hyper.dim(0), 1])
        tokens.append(next)
        token = next
        hidden = hyper
      }
      state.nextPosition += remaining
    } else {
      state.seedToken = nil
      state.seedHidden = nil
      state.proposalAppended = blockSize - 1
      for _ in 0..<(blockSize - 1) {
        let hyper = mtp.forward(
          embedding: target.embedding(token), hidden: hidden, tokens: token,
          caches: state.cache)
        let next = nextToken(hyper, target).reshaped([hyper.dim(0), 1])
        tokens.append(next)
        token = next
        hidden = hyper
      }
      state.nextPosition += blockSize - 1
    }
    return concatenated(tokens, axis: 1)
  }

  func commitDrafterState(
    target: any LanguageModel,
    targetHidden: MLXArray,
    draftTokens: MLXArray,
    acceptedCount: Int,
    finalToken: MLXArray,
    positionDeltas: MLXArray?,
    state: inout MTPDrafterState,
    sampler: any LogitSampler
  ) {
    guard let target = parts(target) else { return }
    // Drop every tentative entry: they were conditioned on the head's own hidden states, while the
    // committed cache must describe exactly the emitted sequence with the target's hidden states.
    let trim = state.proposalAppended
    if trim > 0 {
      _ = trimPromptCache(state.cache, numTokens: trim)
      state.nextPosition -= trim
    }
    var tokens: [MLXArray] = []
    var hidden: [MLXArray] = []
    if acceptedCount > 0 {
      tokens.append(draftTokens[0..., 0..<acceptedCount])
      hidden.append(targetHidden[0..., 0..<acceptedCount, 0...])
    }
    let final = finalToken.ndim == 1
      ? finalToken.reshaped([finalToken.dim(0), 1]) : finalToken
    tokens.append(final)
    hidden.append(targetHidden[0..., acceptedCount..<(acceptedCount + 1), 0...])
    let committedTokens = concatenated(tokens, axis: 1)
    let committedHidden = concatenated(hidden, axis: 1)
    let hyper = mtp.forward(
      embedding: target.embedding(committedTokens), hidden: committedHidden,
      tokens: committedTokens, caches: state.cache)
    let last = hyper[0..., (-1)..., 0...]
    state.nextPosition += committedTokens.dim(1)
    state.seedHidden = last
    state.seedToken = nextToken(last, target).reshaped([last.dim(0), 1])
    state.proposalAppended = 0
  }
}

// MARK: - Registration

enum NativeQwen4ExpMTPRegistration {
  private static let registration = Task {
    await MTPDrafterTypeRegistry.shared.registerModelType("qwen4_exp") { data in
      try NativeQwen4ExpMTPDraftModel(NativeQwen4ExpContract(data: data))
    }
  }

  static func register() async { _ = await registration.value }
}

extension NativeQwen4ExpModel: OrvletMTPQwenTargetSource {
  func orvletMTPEmbeddingAndHead() -> (Embedding, Linear?)? {
    (text.embedding, head)
  }
}

extension NativeQwen4ExpModel: NativeQwen4ExpMTPTargetParts {
  func mtpTargetParts() -> (embedding: Embedding, head: Linear)? {
    (text.embedding, head)
  }
}

extension NativeQwen4ExpModel: SpeculativeCacheRewindModel {
  var maximumNativeTargetCacheRewind: Int { 3 }
}
