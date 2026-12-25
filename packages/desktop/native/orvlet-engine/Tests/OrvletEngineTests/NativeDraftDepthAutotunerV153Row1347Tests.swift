// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Testing
@testable import OrvletEngine

struct NativeDraftDepthAutotunerV153Row1347Tests {
  /// Feeds one full window at the tuner's current depth with the given rate (tokens per second).
  private func measure(_ tuner: NativeDraftDepthAutotuner, rate: Double) -> Int {
    let depth = tuner.currentDepth
    return tuner.record(depthUsed: depth, generatedTokens: 64, generationSeconds: 64 / rate)
  }

  @Test func aggregatesSmallRequestsUntilTheMinimumWindow() {
    let tuner = NativeDraftDepthAutotuner(initialDepth: 3)
    #expect(tuner.record(depthUsed: 3, generatedTokens: 40, generationSeconds: 1) == 3)
    #expect(tuner.currentDepth == 3)
    #expect(tuner.record(depthUsed: 3, generatedTokens: 24, generationSeconds: 1) == 4, "explores deeper first")
  }

  @Test func climbsWhileDeeperIsFasterAndSettlesAtTheMeasuredBest() {
    // Rates peak at depth 5 for this simulated pair.
    let rate: [Int: Double] = [1: 40, 2: 55, 3: 70, 4: 80, 5: 90, 6: 85, 7: 70, 8: 60]
    let tuner = NativeDraftDepthAutotuner(initialDepth: 3)
    var visited: [Int] = []
    for _ in 0..<12 { visited.append(measure(tuner, rate: rate[tuner.currentDepth]!)) }
    #expect(tuner.currentDepth == 5, "visited \(visited)")
    #expect(zip([3] + visited, visited).allSatisfy { abs($0.0 - $0.1) <= 1 }, "one step per decision")
  }

  @Test func movesShallowerWhenDeeperIsSlower() {
    let rate: [Int: Double] = [1: 120, 2: 100, 3: 80, 4: 60]
    let tuner = NativeDraftDepthAutotuner(initialDepth: 3)
    var visited: [Int] = []
    for _ in 0..<8 { visited.append(measure(tuner, rate: rate[tuner.currentDepth]!)) }
    #expect(tuner.currentDepth == 1, "visited \(visited)")
    #expect(!visited.contains(5), "a slowing direction is not walked further")
  }

  @Test func aNeighbourWithinFivePercentDoesNotCauseAMove() {
    let tuner = NativeDraftDepthAutotuner(initialDepth: 3)
    _ = measure(tuner, rate: 100)  // 3 -> explore 4
    _ = measure(tuner, rate: 104)  // 4 -> explore 5
    _ = measure(tuner, rate: 90)   // 5 is slower; 4 is more than 5% faster than 5 -> back to 4
    #expect(tuner.currentDepth == 4)
    _ = measure(tuner, rate: 103)  // 4 again: 3 (100) and 5 (90) are not 5% faster -> stay
    #expect(tuner.currentDepth == 4)
  }

  @Test func emptyInvalidAndStaleFeedbackIsIgnored() {
    let tuner = NativeDraftDepthAutotuner(initialDepth: 3)
    #expect(tuner.record(depthUsed: 3, generatedTokens: 0, generationSeconds: 1) == 3)
    #expect(tuner.record(depthUsed: 3, generatedTokens: 100, generationSeconds: 0) == 3)
    #expect(tuner.record(depthUsed: 3, generatedTokens: 100, generationSeconds: .nan) == 3)
    #expect(tuner.record(depthUsed: 3, generatedTokens: 100, generationSeconds: -1) == 3)
    #expect(tuner.record(depthUsed: 2, generatedTokens: 100, generationSeconds: 1) == 3, "stale depth")
    #expect(tuner.record(depthUsed: 9, generatedTokens: 100, generationSeconds: 1) == 3)
    #expect(tuner.currentDepth == 3)
  }

  @Test func depthRemainsWithinOneToEight() {
    let top = NativeDraftDepthAutotuner(initialDepth: 8)
    for _ in 0..<6 { _ = measure(top, rate: 100 + Double(top.currentDepth)) }
    #expect(NativeDraftDepthAutotuner.depthRange.contains(top.currentDepth))
    let bottom = NativeDraftDepthAutotuner(initialDepth: 1)
    for _ in 0..<6 { _ = measure(bottom, rate: 120 - 20 * Double(bottom.currentDepth)) }
    #expect(bottom.currentDepth == 1)
  }
}
