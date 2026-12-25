// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2357 (specs/orvlet-engine-hybrid-moe-lookaside.md §3.1).
struct NativeOrderedCandidateSourcesRow2357Tests {
  private final class Stub: NativeSpeculativeCandidateSource, @unchecked Sendable {
    let identifier: String
    var answer: [Int]
    var proposedCount = 0, acceptedCount = 0, isActive = true
    var emittedSeen: [Int] = []
    init(_ id: String, _ answer: [Int]) { identifier = id; self.answer = answer }
    func propose(limit: Int) -> [Int] { Array(answer.prefix(limit)) }
    func record(proposed: Int, accepted: Int, emitted: [Int]) {
      proposedCount += proposed; acceptedCount += accepted; emittedSeen += emitted
    }
  }

  @Test func firstProviderWithCandidatesWinsAndOnlyItsCountersMove() {
    let a = Stub("promptLookup", []), b = Stub("lookaside", [7, 8, 9])
    let mux = NativeOrderedCandidateSources([a, b])
    #expect(mux.propose(limit: 2) == [7, 8])
    mux.record(proposed: 2, accepted: 1, emitted: [7, 5])
    #expect(mux.counts(for: "lookaside") == .init(proposed: 2, accepted: 1, suppliedRounds: 1))
    #expect(mux.counts(for: "promptLookup") == .init())
    #expect(a.emittedSeen == [7, 5])
    a.answer = [1]
    #expect(mux.propose(limit: 4) == [1])
  }

  @Test func headRoundsDoNotCountForAnySource() {
    let a = Stub("promptLookup", [])
    let mux = NativeOrderedCandidateSources([a])
    #expect(mux.propose(limit: 3).isEmpty)
    mux.record(proposed: 3, accepted: 3, emitted: [1, 2, 3, 4])
    #expect(mux.counts(for: "promptLookup") == .init())
  }

  @Test func lookasideProposesTheFollowingTokensAndRetiresAtLowAcceptance() {
    let source = NativeLookasideCandidateSource(snippets: [[1, 2, 3, 4, 5, 6]], promptTokens: [9, 1, 2, 3])
    #expect(source.propose(limit: 2) == [4, 5])
    for _ in 0..<4 { source.record(proposed: 2, accepted: 0, emitted: [1, 2, 3]) }
    #expect(!source.isActive)
    #expect(source.propose(limit: 2).isEmpty)
  }

  @Test func summaryCountsHeadRoundsAndReportsActualRetirement() {
    let source = NativeLookasideCandidateSource(snippets: [[1, 2, 3, 4, 5]], promptTokens: [1, 2, 3])
    let mux = NativeOrderedCandidateSources([source])
    for _ in 0..<4 {
      #expect(mux.propose(limit: 2) == [4, 5])
      mux.record(proposed: 2, accepted: 0, emitted: [1, 2, 3])
    }
    #expect(mux.propose(limit: 2).isEmpty)
    mux.record(proposed: 2, accepted: 2, emitted: [9])
    #expect(mux.counts(for: "lookaside") == .init(proposed: 8, accepted: 0, suppliedRounds: 4))
    #expect(mux.summary == "verificationRounds 5; lookaside proposed 8, accepted 0, suppliedRounds 4, isActive false")
  }

  private static func request(_ extra: [String: Any]) throws -> LocalAPIRequest {
    var body: [String: Any] = ["messages": [["role": "user", "content": "Hi"]]]
    for (key, value) in extra { body[key] = value }
    return try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: body), anthropic: false)
  }

  @Test func lookasideCandidatesArriveAsBoundedTokenIDs() throws {
    let parsed = try Self.request(["orvlet_lookaside_candidates": [[1, 2, 3, 4], [7, 8]]])
    #expect(parsed.inference.lookasideCandidates == [[1, 2, 3, 4], [7, 8]])

    let source = NativeLookasideCandidateSource(
      snippets: (parsed.inference.lookasideCandidates ?? []).map { $0.map(Int.init) },
      promptTokens: [9, 1, 2, 3])
    #expect(source.propose(limit: 2) == [4])
  }

  @Test func malformedOrOversizedLookasideCandidatesAreDropped() throws {
    #expect(try Self.request(["orvlet_lookaside_candidates": "not a list"]).inference.lookasideCandidates == nil)
    #expect(try Self.request(["orvlet_lookaside_candidates": [[1]]]).inference.lookasideCandidates == nil)
    #expect(try Self.request(["orvlet_lookaside_candidates": [[1, -2]]]).inference.lookasideCandidates == nil)
    #expect(try Self.request(["orvlet_lookaside_candidates": [[1, 2.5]]]).inference.lookasideCandidates == nil)
    #expect(try Self.request(["orvlet_lookaside_candidates": [[1, 2], [3]]]).inference.lookasideCandidates == nil)
    let tooManyBlocks = Array(repeating: [1, 2], count: NativeLookasideCandidateSource.maximumWireBlocks + 1)
    #expect(try Self.request(["orvlet_lookaside_candidates": tooManyBlocks]).inference.lookasideCandidates == nil)
    let tooManyTokens = [Array(0..<NativeLookasideCandidateSource.maximumWireTokens), [1, 2]]
    #expect(try Self.request(["orvlet_lookaside_candidates": tooManyTokens]).inference.lookasideCandidates == nil)
  }
}
