// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Adapts the MLX draft model's proposal count between completed requests by measured decode
/// throughput (specs/orvlet-engine-draft-depth-autotuning-v153-row-1347.md).
///
/// The loaded draft owns one instance. Since `SpeculativeTokenIterator` snapshots its depth at
/// construction, this controller only changes the depth selected for the next request. It is a
/// one-dimensional hill climb: measure the active depth over a window, move to a neighbour measured
/// clearly faster, and otherwise try an unmeasured neighbour (deeper first).
final class NativeDraftDepthAutotuner: @unchecked Sendable {
  static let depthRange = 1...8
  /// Generated tokens a depth must produce before its rate counts.
  static let minimumWindowTokens = 64
  /// A neighbour must be this much faster than the current depth to move to it.
  static let requiredGain = 1.05

  private let lock = NSLock()
  private var depth: Int
  private var windowTokens = 0
  private var windowSeconds = 0.0
  /// The latest measured generation rate (tokens per second) of each depth tried this session.
  private var rates: [Int: Double] = [:]

  init(initialDepth: Int) {
    precondition(Self.depthRange.contains(initialDepth), "The Engine validates draft depth before loading.")
    depth = initialDepth
  }

  var currentDepth: Int { lock.withLock { depth } }

  /// Adds one completed, validated request's generation result at `depthUsed`: tokens generated
  /// and seconds spent generating them. Invalid, empty, or stale feedback changes nothing.
  @discardableResult
  func record(depthUsed: Int, generatedTokens: Int, generationSeconds: Double) -> Int {
    lock.withLock {
      guard depthUsed == depth, Self.depthRange.contains(depthUsed), generatedTokens > 0,
        generationSeconds.isFinite, generationSeconds > 0 else { return depth }
      windowTokens += generatedTokens
      windowSeconds += generationSeconds
      guard windowTokens >= Self.minimumWindowTokens else { return depth }
      let rate = Double(windowTokens) / windowSeconds
      windowTokens = 0
      windowSeconds = 0
      rates[depth] = rate
      let neighbours = [depth + 1, depth - 1].filter { Self.depthRange.contains($0) }
      // A measured neighbour that is clearly faster wins; only otherwise is an unmeasured
      // neighbour tried (deeper first), so a slowing direction is never walked to its end.
      if let faster = neighbours.compactMap({ neighbour in rates[neighbour].map { (neighbour, $0) } })
        .filter({ $0.1 > rate * Self.requiredGain }).max(by: { $0.1 < $1.1 }) {
        depth = faster.0
      } else if let unexplored = neighbours.first(where: { rates[$0] == nil }) {
        depth = unexplored
      }
      return depth
    }
  }
}
