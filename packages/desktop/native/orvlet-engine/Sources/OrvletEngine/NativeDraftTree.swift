// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation

/// Dynamic draft trees for EAGLE-3 heads (specs/orvlet-engine-dynamic-draft-trees.md). Orvlet's own
/// implementation from the open EAGLE-2 (dynamic tree from draft confidence) and Medusa (tree
/// attention) ideas; nothing here derives from EAGLE-4.
///
/// One round's candidate tree. Node scores are summed draft log-probabilities along the path, so a
/// child never scores above its parent.
struct NativeDraftTree: Sendable, Equatable {
  struct Node: Sendable, Equatable {
    let token: Int32
    /// Index of the parent node, or nil for a child of the round's root (the last emitted token).
    let parent: Int?
    let depth: Int
    let logScore: Double
    var probability: Double { exp(logScore) }
  }

  private(set) var nodes: [Node] = []

  /// Adds `token` under `parent` unless that parent already has a child with the same token
  /// (siblings must be distinct for the longest-path walk). Returns the new node's index.
  @discardableResult
  mutating func add(token: Int32, parent: Int?, logProbability: Double) -> Int? {
    guard logProbability.isFinite else { return nil }
    if nodes.contains(where: { $0.parent == parent && $0.token == token }) { return nil }
    let depth = parent.map { nodes[$0].depth + 1 } ?? 1
    let score = (parent.map { nodes[$0].logScore } ?? 0) + min(0, logProbability)
    nodes.append(Node(token: token, parent: parent, depth: depth, logScore: score))
    return nodes.count - 1
  }

  /// Node indices ranked best first: higher score, then shallower, then older. Because scores never
  /// rise along a path, every prefix of this ranking is closed under ancestors.
  var ranked: [Int] {
    nodes.indices.sorted { left, right in
      let a = nodes[left], b = nodes[right]
      if a.logScore != b.logScore { return a.logScore > b.logScore }
      if a.depth != b.depth { return a.depth < b.depth }
      return left < right
    }
  }

  /// The verified layout for the best `count` nodes: tree slots ordered by depth then score, each
  /// slot's parent slot (0 is the root, slot `i + 1` is `layout.nodes[i]`), and their depths.
  func layout(count: Int) -> Layout {
    var chosen = Set(ranked.prefix(max(0, count)))
    // Ancestor closure holds by construction; keep it explicit so a tie can never break it.
    for index in Array(chosen) {
      var parent = nodes[index].parent
      while let current = parent, !chosen.contains(current) { chosen.insert(current); parent = nodes[current].parent }
    }
    let ordered = chosen.sorted { left, right in
      let a = nodes[left], b = nodes[right]
      if a.depth != b.depth { return a.depth < b.depth }
      if a.logScore != b.logScore { return a.logScore > b.logScore }
      return left < right
    }
    var slot = [Int: Int]()
    for (position, index) in ordered.enumerated() { slot[index] = position + 1 }
    return Layout(nodes: ordered, tokens: ordered.map { nodes[$0].token },
      parentSlots: ordered.map { nodes[$0].parent.map { slot[$0]! } ?? 0 },
      depths: ordered.map { nodes[$0].depth },
      predictedAcceptance: ordered.reduce(0) { $0 + nodes[$1].probability })
  }

  struct Layout: Sendable, Equatable {
    /// Tree node indices in slot order (slot `i + 1`).
    let nodes: [Int]
    let tokens: [Int32]
    /// Parent slot of slot `i + 1`; 0 is the root.
    let parentSlots: [Int]
    let depths: [Int]
    /// Sum of the node probabilities: the expected accepted length if the draft were calibrated.
    let predictedAcceptance: Double

    var count: Int { nodes.count }

    /// Root alone, or every slot the child of the slot before it.
    var isChain: Bool { parentSlots.enumerated().allSatisfy { $0.element == $0.offset } }

    /// Row 2225: each slot's visible slots in path order (root first, the slot itself last).
    /// A gathered verify attends exactly these keys in this order, so a row's attention sum runs
    /// over the same values in the same order whatever other slots share its forward.
    var visibleSlots: [[Int]] {
      var paths: [[Int]] = [[0]]
      paths.reserveCapacity(count + 1)
      // A parent's slot is always lower than its child's (slots are ordered by depth).
      for parent in parentSlots { paths.append(paths[parent] + [paths.count]) }
      return paths
    }

    /// `slots x slots` visibility over root plus nodes, row-major: a slot sees itself, the root and
    /// its ancestors.
    var ancestorMask: [Bool] {
      let size = count + 1
      var mask = [Bool](repeating: false, count: size * size)
      for row in 0 ..< size {
        var current = row
        while true {
          mask[row * size + current] = true
          if current == 0 { break }
          current = parentSlots[current - 1]
        }
      }
      return mask
    }

    /// The longest path whose tokens equal the target's choices. `greedy[s]` is the target's token
    /// after slot `s`. Returns the accepted slots in path order and the bonus token.
    func accept(greedy: [Int32]) -> (slots: [Int], bonus: Int32) {
      precondition(greedy.count == count + 1, "one target choice per slot")
      return accept { Int(greedy[$0]) }
    }

    /// The same walk with an arbitrary per-row target choice (seeded exact acceptance, row 2138):
    /// `target` is called exactly once per visited row — path order, the emission order — and its
    /// last call, the row the walk stopped at, supplies the bonus token.
    func accept(target: (Int) -> Int) -> (slots: [Int], bonus: Int32) {
      var children = [Int: [Int]]()
      for (index, parent) in parentSlots.enumerated() { children[parent, default: []].append(index + 1) }
      var current = 0, path: [Int] = []
      while true {
        let choice = target(current)
        guard let next = children[current]?.first(where: { tokens[$0 - 1] == choice }) else {
          return (path, Int32(choice))
        }
        path.append(next)
        current = next
      }
    }
  }
}

/// Per-Mac measured costs of the tree's two kinds of forward, keyed by the target model, the head
/// weights and the chip. Tables are measured at two cache lengths and interpolated.
struct NativeDraftTreeCostTable: Codable, Equatable, Sendable {
  static let currentVersion = 1

  var version: Int
  var chip: String
  var targetIdentity: String
  var headIdentity: String
  /// Two ascending cache lengths at which the rows were measured.
  var contexts: [Int]
  var verifyWidths: [Int]
  /// `[context][width]` milliseconds of one target tree forward (with feature emission and the
  /// host read of its greedy tokens).
  var verifyMilliseconds: [[Double]]
  var draftWidths: [Int]
  /// `[context][width]` milliseconds of one head step over `width` nodes, including the host read of
  /// their top candidates.
  var draftMilliseconds: [[Double]]
  var measuredAt: Double
  var engineVersion: String

  var key: String { Self.key(target: targetIdentity, head: headIdentity, chip: chip) }

  static func key(target: String, head: String, chip: String, version: Int = currentVersion) -> String {
    let material = [String(version), target, head, chip].joined(separator: "\n")
    return SHA256.hash(data: Data(material.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  func validated() throws -> NativeDraftTreeCostTable {
    func ascending(_ values: [Int]) -> Bool { zip(values, values.dropFirst()).allSatisfy { $0 < $1 } }
    func rows(_ table: [[Double]], _ widths: [Int]) -> Bool {
      table.count == contexts.count && table.allSatisfy { $0.count == widths.count && $0.allSatisfy { $0.isFinite && $0 > 0 } }
    }
    guard version == Self.currentVersion, contexts.count == 2, ascending(contexts), contexts[0] >= 0,
      verifyWidths.first == 1, ascending(verifyWidths), draftWidths.first == 1, ascending(draftWidths),
      rows(verifyMilliseconds, verifyWidths), rows(draftMilliseconds, draftWidths), !chip.isEmpty,
      !targetIdentity.isEmpty, !headIdentity.isEmpty
    else { throw CoreFailure(code: "invalid_input", message: "The draft-tree cost table is malformed.") }
    return self
  }

  func verify(_ width: Int, context: Int) -> Double {
    Self.interpolate(widths: verifyWidths, rows: verifyMilliseconds, contexts: contexts, width: width, context: context)
  }

  func draft(_ width: Int, context: Int) -> Double {
    Self.interpolate(widths: draftWidths, rows: draftMilliseconds, contexts: contexts, width: width, context: context)
  }

  /// Linear in width between measured widths (extended along the last segment beyond them, never
  /// below the last value) and linear in cache length (clamped below the first, extended above).
  static func interpolate(widths: [Int], rows: [[Double]], contexts: [Int], width: Int, context: Int) -> Double {
    func along(_ row: [Double]) -> Double {
      let w = Double(max(1, width))
      if widths.count == 1 { return row[0] }
      var upper = widths.firstIndex { Double($0) >= w } ?? widths.count - 1
      upper = max(1, upper)
      let lower = upper - 1
      let x0 = Double(widths[lower]), x1 = Double(widths[upper])
      let value = row[lower] + (row[upper] - row[lower]) * (w - x0) / (x1 - x0)
      return w > Double(widths.last!) ? max(row.last!, value) : value
    }
    let low = along(rows[0]), high = along(rows[1])
    let c0 = Double(contexts[0]), c1 = Double(contexts[1])
    let c = max(c0, Double(context))
    return max(0.001, low + (high - low) * (c - c0) / (c1 - c0))
  }
}

/// The per-load estimate of how far draft confidence over- or under-states acceptance: accepted
/// over predicted tokens, both kept as exponential moving sums.
final class NativeDraftTreeAcceptance: @unchecked Sendable {
  static let range = 0.25 ... 1.5
  private let lock = NSLock()
  private var accepted = 1.0
  private var predicted = 1.0

  var scale: Double { lock.withLock { Self.clamp(accepted / predicted) } }

  func record(accepted value: Int, predicted estimate: Double) {
    guard estimate.isFinite, estimate >= 0 else { return }
    lock.withLock {
      accepted = 0.9 * accepted + Double(value)
      predicted = 0.9 * predicted + estimate
    }
  }

  private static func clamp(_ value: Double) -> Double {
    value.isFinite ? min(range.upperBound, max(range.lowerBound, value)) : 1
  }
}

/// Chooses each round's width (verified nodes) and depth (head steps) from the measured costs.
struct NativeDraftTreePlanner: Sendable {
  struct Bounds: Sendable, Equatable {
    /// The most children an expanded node may get; with `adaptiveBranching` the round's measured
    /// verify cost may choose fewer (row 1689).
    var childrenPerNode = 8
    var adaptiveBranching = true
    var maximumExpanded = 8
    var maximumDepth = 6
    var maximumNodes = 48
    /// Row 2166: verify exactly this many nodes when the round drafted at least that many, instead
    /// of the planner's rate choice. Nil keeps the planner. Used by the 16-row vs 8-row measurement.
    var fixedNodes: Int? = nil
    /// Row 2166: draft a single chain (one child per node). A chain's slots are contiguous by depth,
    /// so each verify row attends the same keys at the same indices plain decoding does — the only
    /// tree shape whose rows stay bit-exact above MLX's vector-attention and qmv row limits under
    /// per-token attention. Set together with `fixedNodes`; the wide block is always a chain.
    var chainBlock: Bool = false
  }

  let costs: NativeDraftTreeCostTable
  let bounds: Bounds
  let scale: Double
  let context: Int

  /// Children per expanded node this round (row 1689,
  /// specs/orvlet-engine-eagle4-speculation-rows-1688-1690.md): when verifying nine tokens costs
  /// at most 1.5x one token, verification is nearly free and nodes branch 8 ways; up to 3.5x, 4
  /// ways; otherwise 2. The planner's rate rule still decides which children are verified.
  var childrenPerNode: Int {
    guard bounds.adaptiveBranching else { return max(1, bounds.childrenPerNode) }
    let ratio = costs.verify(9, context: context) / costs.verify(1, context: context)
    let rule = ratio <= 1.5 ? 8 : ratio <= 3.5 ? 4 : 2
    return max(1, min(bounds.childrenPerNode, rule))
  }

  /// Fixed per-round head cost: the commit re-run that seeds the next round.
  var roundOverhead: Double { costs.draft(1, context: context) }

  /// Expected tokens per millisecond of verifying the best `m` of `probabilities` (sorted best
  /// first) after `draftMilliseconds` of drafting; the best `m` (0 means verify the root alone).
  func bestWidth(probabilities: [Double], draftMilliseconds: Double) -> (count: Int, rate: Double) {
    var best = (count: 0, rate: 1 / (roundOverhead + draftMilliseconds + costs.verify(1, context: context)))
    var mass = 0.0
    for (index, probability) in probabilities.prefix(bounds.maximumNodes).enumerated() {
      mass += scale * probability
      let rate = (1 + mass) / (roundOverhead + draftMilliseconds + costs.verify(index + 2, context: context))
      if rate > best.rate { best = (index + 1, rate) }
    }
    return best
  }

  /// Milliseconds one more verified node would add after `count` nodes.
  func marginalVerify(after count: Int) -> Double {
    max(0, costs.verify(count + 2, context: context) - costs.verify(count + 1, context: context))
  }

  /// How many of `frontier` (probabilities, best first) to expand: a node whose own expected value
  /// does not pay for one more verified slot cannot have children that do.
  func expansionCount(frontier: [Double], best: (count: Int, rate: Double)) -> Int {
    let threshold = best.rate * marginalVerify(after: best.count)
    return frontier.prefix(bounds.maximumExpanded).prefix { scale * $0 > threshold }.count
  }

  /// Whether one more head step over `expanded` (probabilities) could beat the best rate so far,
  /// if all their probability mass landed in the tree.
  func shouldDeepen(currentMass: Double, best: (count: Int, rate: Double), expanded: [Double],
    draftMilliseconds: Double) -> Bool {
    guard !expanded.isEmpty else { return false }
    let mass = currentMass + scale * expanded.reduce(0, +)
    let count = min(bounds.maximumNodes, best.count + expanded.count)
    let time = roundOverhead + draftMilliseconds + costs.draft(expanded.count, context: context)
      + costs.verify(count + 1, context: context)
    return (1 + mass) / time > best.rate
  }

  /// Scaled mass of the best `count` probabilities.
  func mass(_ probabilities: [Double], count: Int) -> Double {
    scale * probabilities.prefix(count).reduce(0, +)
  }
}
