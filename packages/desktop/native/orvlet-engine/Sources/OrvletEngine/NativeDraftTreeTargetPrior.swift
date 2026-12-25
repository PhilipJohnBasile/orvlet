// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

/// Target-model probability evidence for draft-tree allocation
/// (specs/target-probability-draft-tree-row-1994.md).
///
/// A tree round's verification forward returns the target's logits at every verified row. This
/// keeps two summaries of them for the next round, without another target call:
///
/// - **Token prior.** The target's top-1 token at every verified row, weighted by its own
///   probability. At the next round's expansion the highest-mass tokens become extra children
///   beside the head's candidates, so nodes are allocated to tokens the target actually prefers
///   rather than only to the head's own top-k.
/// - **Depth calibration.** Each depth's mean target top-1 probability and the head's mean top-child
///   probability. Their ratio scales that depth's node probabilities in the planner, so a depth
///   where the target is much less confident than the head receives fewer verified slots.
///
/// The prior never changes emitted tokens: the target still verifies and chooses every accepted
/// token. It changes only which nodes are drafted and how many are verified. One instance belongs
/// to one iterator; it is not shared between requests.
final class NativeDraftTreeTargetPrior: @unchecked Sendable {
  struct DepthStat {
    var target = 0.0
    var targetCount = 0
    var draft = 0.0
    var draftCount = 0
  }

  /// How many target-prior tokens may join one expansion. Their probabilities are the target's
  /// observed mass, so they rank below the head's confident candidates and above its weak ones.
  let candidates: Int
  /// Clamp on the per-depth calibration ratio: never shrink a depth below 0.5x or grow it above 2x.
  static let scaleRange = 0.5 ... 2.0
  static let minimumLogProbability = -12.0

  private var mass: [Int32: Double] = [:]
  private var totalMass = 0.0
  private var depths: [Int: DepthStat] = [:]

  init(candidates: Int = 2) {
    self.candidates = max(0, candidates)
  }

  var isEmpty: Bool { mass.isEmpty }

  /// Adds one verification pass to the evidence. `logits` is `[slots, vocabulary]` (root first),
  /// `layout` names those slots, and `tree` carries the head's own path probabilities.
  func record(logits: MLXArray, layout: NativeDraftTree.Layout, tree: NativeDraftTree) {
    guard logits.ndim == 2, logits.dim(0) == layout.count + 1, logits.dim(1) > 1 else { return }
    let rows = logits.asType(.float32)
    let maximum = rows.max(axis: -1)
    let shifted = rows - maximum[0..., .newAxis]
    let sums = exp(shifted).sum(axis: -1)
    let best = argMax(rows, axis: -1).asType(.int32)
    let bestProbabilities = exp(maximum - log(sums))
    eval(best, bestProbabilities)
    let tokens = best.asArray(Int32.self)
    let probabilities = bestProbabilities.asArray(Float.self)
    guard tokens.count == probabilities.count, tokens.count == layout.count + 1 else { return }
    for (index, token) in tokens.enumerated() {
      let probability = Double(probabilities[index])
      guard probability.isFinite, probability > 0 else { continue }
      mass[token, default: 0] += probability
      totalMass += probability
      // The root row predicts the first draft token; a slot row predicts its children, so its
      // confidence speaks for the next depth.
      let depth = index == 0 ? 0 : layout.depths[index - 1]
      depths[depth, default: DepthStat()].target += probability
      depths[depth, default: DepthStat()].targetCount += 1
    }
    for node in tree.nodes {
      let parentScore = node.parent.map { tree.nodes[$0].logScore } ?? 0
      let probability = exp(node.logScore - parentScore)
      guard probability.isFinite, probability > 0 else { continue }
      depths[node.depth, default: DepthStat()].draft += probability
      depths[node.depth, default: DepthStat()].draftCount += 1
    }
  }

  /// The planner's multiplier for a depth: target confidence over the head's confidence, clamped.
  func scale(depth: Int) -> Double {
    guard let stat = depths[depth], stat.targetCount > 0, stat.draftCount > 0, stat.draft > 0 else { return 1 }
    let target = stat.target / Double(stat.targetCount)
    let draft = stat.draft / Double(stat.draftCount)
    guard target.isFinite, draft.isFinite, draft > 0 else { return 1 }
    let ratio = target / draft
    return ratio.isFinite ? min(Self.scaleRange.upperBound, max(Self.scaleRange.lowerBound, ratio)) : 1
  }

  /// Highest-mass target tokens, best first.
  func topTokens(limit: Int? = nil) -> [Int32] {
    mass.sorted { left, right in
      if left.value != right.value { return left.value > right.value }
      return left.key < right.key
    }.prefix(limit ?? candidates).map(\.key)
  }

  /// The target's observed probability for a token, as a finite log-probability.
  func logProbability(token: Int32) -> Double {
    guard totalMass > 0 else { return Self.minimumLogProbability }
    let probability = (mass[token] ?? 0) / totalMass
    return max(Self.minimumLogProbability, log(max(probability, 1e-9)))
  }

  /// Extra children for one expansion: the most probable target tokens that the head did not
  /// already offer, best first.
  func extraChildren(existing: Set<Int32>, count: Int? = nil) -> [(token: Int32, logProbability: Double)] {
    let wanted = count ?? candidates
    guard wanted > 0, !mass.isEmpty else { return [] }
    var result: [(Int32, Double)] = []
    for token in topTokens(limit: max(wanted * 3, wanted)) where !existing.contains(token) {
      result.append((token, logProbability(token: token)))
      if result.count >= wanted { break }
    }
    return result
  }
}
