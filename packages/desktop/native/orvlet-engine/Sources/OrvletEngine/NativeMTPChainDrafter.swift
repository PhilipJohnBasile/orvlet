// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// A Qwen3.5-family MTP head as a chained block drafter for the DFlash 2 decode loop
/// (specs/orvlet-engine-bonsai-speculative-decoding.md, "Borrowed MTP head"). The head predicts the
/// token after next from a pair (target hidden of row i, token of row i + 1); a round's first
/// proposal comes from the pair (last committed row, anchor), and each further proposal from the
/// head's own output and the token it just proposed. Proposals are the head's argmax (a one-hot q),
/// so the loop's lossless acceptance applies unchanged at any temperature.
///
/// Only committed rows reach the head's cache: tentative chain entries are trimmed before the next
/// round, and the verified rows are re-run with the target's own hidden states.
final class NativeMTPChainDrafter: NativeDFlashDrafter {
  let blockSize: Int
  private(set) var contextLength = 0
  private let head: any StatefulMTPDrafterModel
  private let target: any LanguageModel
  private var state: MTPDrafterState
  private let sampler = ArgMaxSampler()
  /// Committed rows the head has not consumed yet: their target hidden rows and their tokens.
  private var pendingHidden: [MLXArray] = []
  private var pendingTokens: [Int] = []
  private var primed = false
  /// The previous round's proposals, and how many tentative chain entries they left in the cache.
  private var lastProposals: [Int] = []
  private var tentative = 0

  /// `proposals` per round (the chain depth), 1 or more.
  init(head: any StatefulMTPDrafterModel, target: any LanguageModel, proposals: Int) {
    self.head = head
    self.target = target
    blockSize = proposals + 1
    state = head.makeState(parameters: nil)
  }

  func commit(_ features: MLXArray) throws {
    throw CoreFailure(code: "provider_failure", message: "The MTP drafter needs the committed rows' tokens.")
  }

  func commit(_ features: MLXArray, tokens: [Int]) throws {
    guard features.ndim == 2, features.dim(0) == tokens.count else {
      throw CoreFailure(code: "provider_failure", message: "The MTP drafter received mismatched rows and tokens.")
    }
    guard !tokens.isEmpty else { return }
    pendingHidden.append(features)
    pendingTokens += tokens
    contextLength += tokens.count
  }

  func propose(anchor: Int, target _: NativeDFlashTarget) throws -> NativeDFlashProposalScores {
    guard !pendingHidden.isEmpty else {
      throw CoreFailure(code: "provider_failure", message: "The MTP drafter has no committed rows to draft from.")
    }
    let hidden = concatenated(pendingHidden, axis: 0)[.newAxis, 0..., 0...]
    let anchorToken = MLXArray([Int32(anchor)])
    if !primed {
      // Prompt pairs (h_i, x_{i+1}), the last one with the anchor; seeds the first proposal.
      head.prepareDrafterState(target: target, promptTokens: MLXArray(pendingTokens.map(Int32.init))[.newAxis, 0...],
        targetHidden: hidden, firstBonus: anchorToken, positionDeltas: nil, state: &state, sampler: sampler)
      primed = true
    } else {
      // Drop the previous chain's tentative entries, then re-run the head over the verified pairs
      // with the target's own hidden rows (the committed rows are [previous anchor, accepted...]).
      if tentative > 0 {
        _ = trimPromptCache(state.cache, numTokens: tentative)
        state.nextPosition -= tentative
        tentative = 0
      }
      state.proposalAppended = 0
      let accepted = pendingTokens.count - 1
      guard accepted >= 0, accepted <= lastProposals.count else {
        throw CoreFailure(code: "provider_failure", message: "The MTP drafter lost track of the accepted proposals.")
      }
      let proposals = MLXArray((lastProposals.isEmpty ? [Int32(anchor)] : lastProposals.map(Int32.init)))[.newAxis, 0...]
      head.commitDrafterState(target: target, targetHidden: hidden, draftTokens: proposals, acceptedCount: accepted,
        finalToken: anchorToken, positionDeltas: nil, state: &state, sampler: sampler)
    }
    pendingHidden = []
    pendingTokens = []
    guard let seed = state.seedToken, let seedHidden = state.seedHidden else {
      throw CoreFailure(code: "provider_failure", message: "The MTP head produced no proposal.")
    }
    state.seedToken = nil
    state.seedHidden = nil
    var chained = seed.reshaped(1, 1)
    if blockSize > 2 {
      let rest = head.draftBlock(target: target, lastToken: chained, lastHidden: seedHidden, sharedKV: [:],
        positionDeltas: nil, queryOffset: state.nextPosition, blockSize: blockSize - 1, state: &state, sampler: sampler)
      tentative = state.proposalAppended
      chained = concatenated([chained, rest.reshaped(1, -1)], axis: 1)
    }
    let tokens = chained.asArray(Int32.self).map(Int.init)
    lastProposals = tokens
    let positions = tokens.count
    return NativeDFlashProposalScores(candidates: tokens.map { [$0] }, unary: Array(repeating: [0], count: positions),
      edges: (0 ..< positions).map { _ in [[0]] })
  }
}
