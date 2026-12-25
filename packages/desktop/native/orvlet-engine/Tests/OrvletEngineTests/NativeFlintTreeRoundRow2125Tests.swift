// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2125: the model-side layout of a one-pass Flint tree forward. These tests prove the per-row
/// positions, the tree visibility mask and the cache compaction plan; the model forward that applies
/// them is in NativeFlintTreeForwardRow2125Tests.
struct NativeFlintTreeRoundRow2125Tests {
  @Test func positionsFollowDepthNotSlotOrder() {
    // Slots: 0=root, 1=10, 2=11, 3=12, 4=99, 5=20. A sibling shares its parent's next position.
    let tree = NativeFlintDraftTree.build(continuations: [[10, 11, 12], [10, 99], [20]])
    let round = NativeFlintTreeRound(base: 100, tree: tree)
    #expect(round.positions == [100, 101, 102, 103, 102, 101])
    #expect(round.tokens(root: 9) == [9, 10, 11, 12, 99, 20])
  }

  @Test func theMaskShowsThePrefixAndOnlyAncestors() {
    let tree = NativeFlintDraftTree.build(continuations: [[1, 2], [3]])
    let round = NativeFlintTreeRound(base: 40, tree: tree)
    let prefix = 3
    let mask = round.mask(prefix: prefix)
    let size = prefix + round.width
    func sees(_ row: Int, _ column: Int) -> Bool { mask[row * size + column] }
    // Every block row sees the whole retained prefix.
    for row in 0..<round.width {
      #expect(sees(row, 0) && sees(row, 1) && sees(row, 2))
    }
    // The root sees itself only; slot 1 sees the root and itself; slot 2 sees the root, 1 and itself; slot 3
    // sees the root and itself, not 1 or 2.
    #expect(sees(0, 3) && !sees(0, 4) && !sees(0, 5) && !sees(0, 6))
    #expect(sees(1, 3) && sees(1, 4) && !sees(1, 5) && !sees(1, 6))
    #expect(sees(2, 3) && sees(2, 4) && sees(2, 5) && !sees(2, 6))
    #expect(sees(3, 3) && !sees(3, 4) && !sees(3, 5) && sees(3, 6))
  }

  @Test func acceptanceKeepsThePathRowsInOrderAndTrimsTheRest() {
    let tree = NativeFlintDraftTree.build(continuations: [[10, 11, 12], [10, 99], [20, 21]])
    let round = NativeFlintTreeRound(base: 100, tree: tree)
    let result = round.accept { slot in [0: 10, 1: 11, 2: 12, 3: 77][slot] ?? -1 }
    #expect(result.path == [1, 2, 3])
    #expect(result.bonus == 77)
    #expect(result.commit == Array(0..<100) + [100, 101, 102, 103])
    #expect(result.trim == round.width - 4)
    #expect(result.nextBase == 104)
  }

  @Test func aMissAtTheBranchPointKeepsThePrefixAndTheRoot() {
    let tree = NativeFlintDraftTree.build(continuations: [[10], [20]])
    let round = NativeFlintTreeRound(base: 7, tree: tree)
    let result = round.accept { _ in 55 }
    #expect(result.path.isEmpty)
    #expect(result.bonus == 55)
    #expect(result.commit == Array(0..<7) + [7])
    #expect(result.trim == 2)
    #expect(result.nextBase == 8)
  }

  @Test func aPlanMustMatchTheCacheItRunsAgainst() throws {
    let tree = NativeFlintDraftTree.build(continuations: [[1, 2]])
    let round = NativeFlintTreeRound(base: 64, tree: tree)
    try round.validate(cacheOffset: 64)
    #expect(throws: Error.self) { try round.validate(cacheOffset: 63) }
    #expect(throws: Error.self) {
      try NativeFlintTreeRound(base: 64, tree: .build(continuations: [])).validate(cacheOffset: 64)
    }
  }
}
