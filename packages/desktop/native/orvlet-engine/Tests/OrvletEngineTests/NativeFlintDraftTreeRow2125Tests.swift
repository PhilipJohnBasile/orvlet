// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2125: the Flint draft-tree planner and acceptance walk. The one-pass Flint forward over a
/// tree and its 4K speed measurement are not implemented; this suite proves the tree/acceptance core
/// that a one-pass verifier must preserve.
struct NativeFlintDraftTreeRow2125Tests {
  @Test func continuationsBuildADistinctSiblingTree() {
    let tree = NativeFlintDraftTree.build(continuations: [[10, 11, 12], [10, 13], [20, 21]])
    #expect(tree.nodes.count == 6)
    #expect(tree.nodes[0] == .init(token: 10, parent: nil, depth: 1))
    #expect(tree.nodes[1] == .init(token: 11, parent: 0, depth: 2))
    #expect(tree.nodes[2] == .init(token: 12, parent: 1, depth: 3))
    #expect(tree.nodes[3] == .init(token: 13, parent: 0, depth: 2))
    #expect(tree.nodes[4] == .init(token: 20, parent: nil, depth: 1))
    #expect(tree.nodes[5] == .init(token: 21, parent: 4, depth: 2))
    // A duplicate sibling is merged, not added twice.
    let merged = NativeFlintDraftTree.build(continuations: [[7], [7, 8]])
    #expect(merged.nodes.count == 2)
    #expect(merged.nodes[1].parent == 0)
  }

  @Test func theMaskShowsOnlyTheRootAndAncestors() {
    let tree = NativeFlintDraftTree.build(continuations: [[1, 2], [3]])
    let mask = tree.ancestorMask
    let size = tree.nodes.count + 1
    func sees(_ row: Int, _ column: Int) -> Bool { mask[row * size + column] }
    #expect(sees(0, 0))
    #expect(sees(1, 0) && sees(1, 1) && !sees(1, 2))
    #expect(sees(2, 0) && sees(2, 1) && sees(2, 2) && !sees(2, 3))
    #expect(sees(3, 0) && sees(3, 3) && !sees(3, 1))
  }

  @Test func theLongestMatchingPathIsAcceptedAndTheFirstMissIsTheBonus() {
    let tree = NativeFlintDraftTree.build(continuations: [[10, 11, 12], [10, 11, 99], [20]])
    // Slots: 1=10, 2=11, 3=12, 4=99, 5=20. Target follows 10, 11, 12 then says 77.
    let result = tree.accept { slot in
      [0: 10, 1: 11, 2: 12, 3: 77][slot] ?? -1
    }
    #expect(result.slots == [1, 2, 3])
    #expect(result.bonus == 77)
    // A miss at depth 1 accepts nothing and emits the target's choice as the bonus.
    let short = tree.accept { _ in 55 }
    #expect(short.slots.isEmpty)
    #expect(short.bonus == 55)
  }

  @Test func promptCopyBranchesComeFromEarlierSuffixMatches() {
    // Suffix [1, 2] occurs at 0, 5 and 9; continuations are [3, 4, 5] and [6, 7, 1].
    let candidates = NativeFlintDraftTree.candidates(history: [1, 2, 3, 4, 5, 1, 2, 6, 7, 1, 2],
      maximumBranches: 4, maximumDepth: 3)
    #expect(candidates == [[6, 7, 1], [3, 4, 5]])
    let tree = NativeFlintDraftTree.build(continuations: candidates)
    #expect(tree.nodes.first?.token == 6)
    #expect(tree.nodes.contains { $0.token == 3 && $0.parent == nil })
    // No history suffix means no tree, and the round is an ordinary decode step.
    #expect(NativeFlintDraftTree.candidates(history: [1, 2]).isEmpty)
  }

  @Test func acceptedTokensMatchPlainGreedyOnAFixedTarget() {
    let tree = NativeFlintDraftTree.build(continuations: [[10, 11, 12], [10, 13], [20]])
    let plain = [10, 11, 12, 14]
    var target: [Int: Int32] = [0: 10, 1: 11, 2: 12, 3: 14, 4: 20]
    let accepted = tree.accept { target[$0] ?? -1 }
    var emitted = accepted.slots.map { Int(tree.nodes[$0 - 1].token) }
    emitted.append(Int(accepted.bonus))
    #expect(emitted == plain)
  }
}
