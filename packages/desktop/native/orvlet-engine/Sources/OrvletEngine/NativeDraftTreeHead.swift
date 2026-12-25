// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// A feature-level draft head that can grow and score draft trees
/// (specs/orvlet-engine-dynamic-draft-trees.md, extended by row 1689 in
/// specs/orvlet-engine-eagle4-speculation-rows-1688-1690.md). The row 603 EAGLE-3 head and the row
/// 1688 shortlist drafter implement it. Prefill and commit are the chain's own
/// (`StatefulMTPDrafterModel`), so a tree round leaves the head exactly as a chain round would.
protocol NativeDraftTreeHead: StatefulMTPDrafterModel, AnyObject {
  /// Width of the head's layer output (the hidden input of a chained step).
  var treeHiddenSize: Int { get }
  /// Parameter precision, for synthetic calibration inputs.
  var treeDType: DType { get }
  /// Target ids the head can propose are below this bound.
  var treeVocabularySize: Int { get }
  /// Takes the round's seed hidden state (`[1, 1, H]`).
  func takeSeedHidden(_ state: inout MTPDrafterState) -> MLXArray?
  /// The `k` best candidates after each row of `output` (`[1, W, H]`), as target ids, best first.
  func topCandidates(after output: MLXArray, k: Int) -> [NativeEagle3Drafter.Candidates]
  /// One step over tree nodes at their own positions under `mask` (`[W, cache + W]`); appends `W`
  /// tentative entries the next commit trims.
  func treeStep(tokens: [Int32], hidden: MLXArray, positions: [Int32], mask: MLXArray,
    state: inout MTPDrafterState) -> MLXArray
  /// Decoder layers whose input residual streams this head fuses (three layers for EAGLE-3 and
  /// shortlist drafters), or nil when the target's emitted `mtpLastHiddenStatesKey` is used directly.
  var treeAuxiliaryLayers: [Int]? { get }
}

extension NativeDraftTreeHead {
  var treeAuxiliaryLayers: [Int]? { nil }
}

extension NativeEagle3Drafter: NativeDraftTreeHead {
  var treeHiddenSize: Int { configuration.hiddenSize }
  var treeDType: DType { fc.weight.dtype }
  var treeVocabularySize: Int { configuration.targetVocabularySize }
  var treeAuxiliaryLayers: [Int]? { configuration.auxiliaryLayers }
}
