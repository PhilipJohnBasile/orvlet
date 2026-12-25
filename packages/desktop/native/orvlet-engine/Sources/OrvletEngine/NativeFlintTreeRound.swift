// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The model-side layout of one Flint draft-tree verification pass (row 2125,
/// specs/orvlet-engine-flint-draft-tree-row-2125.md).
///
/// A tree round runs one forward over `[root] + nodes`, where the root is the last emitted token
/// (it is not in the cache yet) and every node is a candidate continuation. Two things make those
/// rows differ from an ordinary decode block:
///
/// - **Positions.** Slot `s` sits at `base + depth(s)`, where `base` is the length of the cache
///   before the round (the root is depth 0). A sibling therefore shares its parent's next position
///   instead of following the previous sibling.
/// - **Visibility.** A slot sees the whole retained prefix and only its own ancestors in the block.
///   A sibling's key is not visible, which is what makes one pass over a branching tree equal to
///   one pass per branch.
///
/// After acceptance only the root and the accepted path are kept. The path is a chain, so those rows
/// already carry consecutive positions (`base`, `base + 1`, ...); compaction gathers them out of the
/// block in path order. This type computes that layout and the compaction plan;
/// `NativeFlintTreeCacheView` applies it to the model's caches.
struct NativeFlintTreeRound: Sendable, Equatable {
  /// Cache length before the round: prompt tokens plus every token emitted so far, the root excluded.
  let base: Int
  let tree: NativeFlintDraftTree

  init(base: Int, tree: NativeFlintDraftTree) {
    self.base = max(0, base)
    self.tree = tree
  }

  /// Rows in the forward: the root plus one per node.
  var width: Int { tree.nodes.count + 1 }

  /// The tokens of the forward in slot order: `root`, then every node's token.
  func tokens(root: Int32) -> [Int32] { [root] + tree.nodes.map(\.token) }

  /// The rotary position of every block row, in slot order (the root first).
  var positions: [Int] { [base] + tree.nodes.map { base + $0.depth } }

  /// The block's own visibility: row-major `width x width`, a slot sees itself, the root and its ancestors.
  var blockMask: [Bool] { tree.ancestorMask }

  /// Row-major visibility over `prefix + width` key columns.
  ///
  /// Columns `0..<prefix` are the retained cache (all visible to every row); columns
  /// `prefix..<prefix + width` are the block's own rows.
  func mask(prefix: Int) -> [Bool] {
    let prefix = max(0, prefix)
    let size = prefix + width
    let block = blockMask
    var mask = [Bool](repeating: false, count: width * size)
    for row in 0..<width {
      for column in 0..<prefix { mask[row * size + column] = true }
      for column in 0..<width { mask[row * size + prefix + column] = block[row * width + column] }
    }
    return mask
  }

  /// The block slots a committed round keeps, in order: the root, then the accepted path.
  func commitSlots(path: [Int]) -> [Int] { [0] + path.filter { $0 >= 1 && $0 < width } }

  /// The physical cache rows a committed round keeps, in order.
  ///
  /// `path` holds tree slots (1-based, as `NativeFlintDraftTree.accept` returns them). The retained
  /// prefix keeps its rows unchanged; the root and the accepted block rows follow in path order.
  func commitIndices(path: [Int]) -> [Int] { Array(0..<base) + commitSlots(path: path).map { base + $0 } }

  /// Block rows to drop after `path` is committed. Every rejected node is one appended row.
  func trimCount(path: [Int]) -> Int { width - commitSlots(path: path).count }

  /// The cache length the next round starts from: the prefix, the root and the accepted path.
  func nextBase(path: [Int]) -> Int { base + commitSlots(path: path).count }

  /// Runs the acceptance walk and returns the cache plan for the same target choices.
  ///
  /// `target(slot)` is the target's own choice at that slot, exactly as
  /// `NativeFlintDraftTree.accept(target:)` defines it: slot 0 is the root, a visited node's slot
  /// asks for the token that follows it, and the first miss is the bonus token.
  func accept(target: (Int) -> Int32) -> (path: [Int], bonus: Int32, commit: [Int], trim: Int, nextBase: Int) {
    let accepted = tree.accept(target: target)
    return (accepted.slots, accepted.bonus, commitIndices(path: accepted.slots),
      trimCount(path: accepted.slots), nextBase(path: accepted.slots))
  }

  /// Rejects a plan whose base cannot describe the cache it will run against. Kept explicit so a
  /// caller never silently verifies a tree at positions that do not continue the cache.
  func validate(cacheOffset: Int) throws {
    guard cacheOffset == base else {
      throw CoreFailure(code: "invalid_input",
        message: "The Flint tree round was planned for cache position \(base), not \(cacheOffset).")
    }
    guard width > 1 else {
      throw CoreFailure(code: "invalid_input", message: "A Flint tree round needs at least one candidate node.")
    }
    guard positions.allSatisfy({ $0 >= 0 }) else {
      throw CoreFailure(code: "invalid_input", message: "A Flint tree round cannot start before position 0.")
    }
  }
}
