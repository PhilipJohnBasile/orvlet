// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Draft-tree candidates for Flint speculative decoding (row 2125,
/// specs/orvlet-engine-flint-draft-tree-row-2125.md).
///
/// The tree is built from prompt-copy continuations: each occurrence of the request history's suffix
/// supplies one continuation, and its first tokens become branches. Every branch below a node carries
/// a distinct token. Verification is defined by the acceptance walk: the target's own choice at each
/// visited node selects the child, and the first missing child supplies the bonus token. Only the
/// target's tokens are emitted, so a verified tree cannot change greedy output.
///
/// This type is the planner and acceptance core. `NativeFlintTreeRound` lays the tree out for one
/// forward, `NativeFlintTreeCacheView` runs it through the model's caches, and
/// `NativeFlintTreeGeneration` is the decode loop that ties them together.
struct NativeFlintDraftTree: Sendable, Equatable {
  struct Node: Sendable, Equatable {
    let token: Int32
    /// Parent slot, `nil` for a child of the round's root (the last emitted token).
    let parent: Int?
    let depth: Int
  }

  private(set) var nodes: [Node] = []

  /// Adds `token` under `parent`, or returns the existing child with that token so a shared prefix
  /// continues instead of being dropped.
  @discardableResult
  mutating func add(_ token: Int32, parent: Int?) -> Int {
    if let existing = nodes.firstIndex(where: { $0.parent == parent && $0.token == token }) { return existing }
    let depth = parent.map { nodes[$0].depth + 1 } ?? 1
    nodes.append(Node(token: token, parent: parent, depth: depth))
    return nodes.count - 1
  }

  /// Adds a whole continuation as a chain from `parent`. Returns the last slot.
  @discardableResult
  mutating func add(chain: [Int32], parent: Int? = nil) -> Int? {
    var parent = parent
    for token in chain { parent = add(token, parent: parent) }
    return parent
  }

  /// Slots in breadth-first order. Slot `i + 1` is `nodes[i]`; slot 0 is the root.
  var slots: [Node] { nodes }

  /// Visibility over root plus nodes, row-major: a slot sees itself, the root and its ancestors.
  var ancestorMask: [Bool] {
    let size = nodes.count + 1
    var mask = [Bool](repeating: false, count: size * size)
    for row in 0..<size {
      var current = row
      while true {
        mask[row * size + current] = true
        if current == 0 { break }
        current = nodes[current - 1].parent.map { $0 + 1 } ?? 0
      }
    }
    return mask
  }

  /// The longest root-to-leaf path whose tokens equal the target's choices. `target(slot)` is called
  /// once per visited slot, in path order; its last call, at the slot with no matching child, supplies
  /// the bonus token.
  func accept(target: (Int) -> Int32) -> (slots: [Int], bonus: Int32) {
    var children = [Int: [Int]]()
    for (index, node) in nodes.enumerated() { children[node.parent.map { $0 + 1 } ?? 0, default: []].append(index + 1) }
    var current = 0, path: [Int] = []
    while true {
      let choice = target(current)
      guard let next = children[current]?.first(where: { nodes[$0 - 1].token == choice }) else {
        return (path, choice)
      }
      path.append(next)
      current = next
    }
  }

  /// Builds a tree from zero or more continuations. An empty continuation is ignored; duplicates at
  /// the same parent are merged, so sibling tokens stay distinct.
  static func build(continuations: [[Int32]], maximumDepth: Int = 4, maximumNodes: Int = 32) -> Self {
    var tree = Self()
    for continuation in continuations where !continuation.isEmpty {
      var parent: Int? = nil
      for token in continuation.prefix(maximumDepth) {
        guard tree.nodes.count < maximumNodes else { return tree }
        parent = tree.add(token, parent: parent)
      }
    }
    return tree
  }

  /// Prompt-copy branches for `history`: for every earlier occurrence of a suffix of at least two
  /// tokens, one continuation up to `maximumDepth`. The first children are distinct tokens; a child
  /// with a duplicate first token is skipped because its branch would share the same prefix.
  static func candidates(history: [Int], maximumBranches: Int = 4, maximumDepth: Int = 4,
    minimumMatch: Int = 2) -> [[Int32]] {
    guard maximumBranches > 0, maximumDepth > 0, history.count >= minimumMatch * 2 else { return [] }
    var continuation: [[Int32]] = []
    var roots = Set<Int32>()
    let longest = min(8, history.count / 2)
    for length in stride(from: longest, through: minimumMatch, by: -1) {
      let suffix = Array(history.suffix(length))
      let lastStart = history.count - length - 1
      guard lastStart >= 0 else { continue }
      for start in stride(from: lastStart, through: 0, by: -1) where Array(history[start..<(start + length)]) == suffix {
        let next = start + length
        guard next < history.count else { continue }
        let token = Int32(history[next])
        if roots.insert(token).inserted {
          continuation.append(Array(history[next..<min(history.count, next + maximumDepth)].map(Int32.init)))
          if continuation.count >= maximumBranches { return continuation }
        }
      }
    }
    return continuation
  }

  /// A rolling bigram index over the request history (prompt plus emitted tokens) that returns the same
  /// branches as `candidates(history:)` without rescanning the history every round: a 4K-token prompt
  /// costs a handful of dictionary lookups per round instead of tens of thousands of array copies.
  ///
  /// Occurrences are examined most recent first, at most `maximumExamined` of them, so a degenerate
  /// history (one token repeated) still costs a bounded amount per round.
  struct Index: Sendable {
    private(set) var history: [Int32] = []
    private var bigrams: [UInt64: [Int32]] = [:]
    let maximumExamined: Int

    init(history: [Int32] = [], maximumExamined: Int = 64) {
      self.maximumExamined = max(1, maximumExamined)
      for token in history { append(token) }
    }

    private static func key(_ a: Int32, _ b: Int32) -> UInt64 { UInt64(UInt32(bitPattern: a)) << 32 | UInt64(UInt32(bitPattern: b)) }

    mutating func append(_ token: Int32) {
      if let previous = history.last { bigrams[Self.key(previous, token), default: []].append(Int32(history.count)) }
      history.append(token)
    }

    /// Branches ordered by match length (longest first, up to eight tokens) and then recency, one per
    /// distinct next token, each up to `maximumDepth` tokens long.
    func candidates(maximumBranches: Int = 4, maximumDepth: Int = 4, minimumMatch: Int = 2) -> [[Int32]] {
      let count = history.count
      guard maximumBranches > 0, maximumDepth > 0, minimumMatch >= 2, count >= minimumMatch * 2,
        let occurrences = bigrams[Self.key(history[count - 2], history[count - 1])] else { return [] }
      let longest = min(8, count / 2)
      var found: [(length: Int, end: Int)] = []
      var examined = 0
      for end in occurrences.reversed() {
        let end = Int(end)
        guard end <= count - 2 else { continue }
        examined += 1
        if examined > maximumExamined { break }
        var length = 2
        while length < longest, end - length >= 0, history[end - length] == history[count - 1 - length] { length += 1 }
        if length >= minimumMatch { found.append((length, end)) }
      }
      // Stable by recency inside one length: `found` is already most recent first.
      let ordered = found.enumerated().sorted { ($0.element.length, -$0.offset) > ($1.element.length, -$1.offset) }.map(\.element)
      var roots = Set<Int32>()
      var result: [[Int32]] = []
      for item in ordered {
        let next = item.end + 1
        guard next < count, roots.insert(history[next]).inserted else { continue }
        result.append(Array(history[next..<min(count, next + maximumDepth)]))
        if result.count >= maximumBranches { break }
      }
      return result
    }
  }
}
