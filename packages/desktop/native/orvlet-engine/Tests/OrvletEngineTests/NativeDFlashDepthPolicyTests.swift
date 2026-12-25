// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Testing
@testable import OrvletEngine

/// Row 2614: the depth policy's decisions, with no model (the real-weight identity and speed are in
/// `NativeNanbeigeDFlashRow2614DiagnosticTests`).
struct NativeDFlashDepthPolicyTests {
  @Test func theColdPolicyVerifiesAShallowBlockNotTheWholeOne() {
    var policy = NativeDFlashDepthPolicy.denseLlama
    let depth = policy.nextDepth(limit: 7)
    #expect((1 ... 3).contains(depth), "the measured cost table makes a 7-proposal verify a loss; chose \(depth)")
  }

  @Test func fullAcceptanceDeepensTheBlock() {
    var policy = NativeDFlashDepthPolicy.denseLlama
    for _ in 0 ..< 60 { policy.record(depth: 7, accepted: 7) }
    #expect(policy.nextDepth(limit: 7) == 7)
  }

  @Test func poorAcceptanceFallsBackToPlainRoundsAndProbes() {
    var policy = NativeDFlashDepthPolicy.denseLlama
    for _ in 0 ..< 80 { policy.record(depth: 1, accepted: 0) }
    var depths: [Int] = []
    for _ in 0 ..< 16 { depths.append(policy.nextDepth(limit: 7)) }
    #expect(depths.prefix(7).allSatisfy { $0 == 0 })
    #expect(depths.contains(1), "a plain round must be retried with a drafted one")
  }

  @Test func theLimitAndTheTableBoundTheDepth() {
    var policy = NativeDFlashDepthPolicy.denseLlama
    for _ in 0 ..< 60 { policy.record(depth: 7, accepted: 7) }
    #expect(policy.nextDepth(limit: 3) == 3)
    #expect(policy.nextDepth(limit: 1) == 1)
    #expect(policy.nextDepth(limit: 0) == 0)
    #expect(policy.nextDepth(limit: 99) == 7)
  }

  @Test func decisionsDependOnCountsOnly() {
    var first = NativeDFlashDepthPolicy.denseLlama, second = NativeDFlashDepthPolicy.denseLlama
    var firstDepths: [Int] = [], secondDepths: [Int] = []
    for round in 0 ..< 40 {
      let accepted = round % 3
      let a = first.nextDepth(limit: 7), b = second.nextDepth(limit: 7)
      firstDepths.append(a)
      secondDepths.append(b)
      if a > 0 { first.record(depth: a, accepted: Swift.min(accepted, a)) }
      if b > 0 { second.record(depth: b, accepted: Swift.min(accepted, b)) }
    }
    #expect(firstDepths == secondDepths)
  }

  @Test func rowExactDenseLlamaPolicyStartsDeeperDraftsAtModerateAcceptanceAndStillFallsBack() {
    var policy = NativeDFlashDepthPolicy.denseLlamaRowExact
    // With single-weight-read multi-row verification, cold start verifies the full 7-proposal block
    // rather than capping at width 4.
    #expect(policy.nextDepth(limit: 7) == 7)

    // Shallow acceptance on later positions smoothly adapts the depth down from 7 without disabling drafting.
    var shallow = NativeDFlashDepthPolicy.denseLlamaRowExact
    for _ in 0 ..< 30 { shallow.record(depth: 7, accepted: 1) }
    let adapted = shallow.nextDepth(limit: 7)
    #expect((1 ... 4).contains(adapted), "expected shallow adaptation below 7, got \(adapted)")

    // Moderate acceptance (0.40) still beats plain decoding under the row-exact verify table.
    var moderate = NativeDFlashDepthPolicy.denseLlamaRowExact
    for round in 0 ..< 50 {
      moderate.record(depth: 2, accepted: round % 5 < 2 ? 1 : 0)
    }
    #expect(moderate.nextDepth(limit: 7) >= 1)

    // High acceptance widens all the way to the full 7-proposal block.
    var strong = NativeDFlashDepthPolicy.denseLlamaRowExact
    for _ in 0 ..< 40 { strong.record(depth: 7, accepted: 7) }
    #expect(strong.nextDepth(limit: 7) == 7)

    // Collapsed acceptance still falls back to plain rounds with periodic re-probes.
    var collapsed = NativeDFlashDepthPolicy.denseLlamaRowExact
    for _ in 0 ..< 80 { collapsed.record(depth: 1, accepted: 0) }
    var depths: [Int] = []
    for _ in 0 ..< 16 { depths.append(collapsed.nextDepth(limit: 7)) }
    #expect(depths.prefix(7).allSatisfy { $0 == 0 })
    #expect(depths.contains(1))
  }
}
