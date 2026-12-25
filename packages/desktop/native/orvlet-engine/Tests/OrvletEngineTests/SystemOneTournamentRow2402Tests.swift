// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct SystemOneTournamentRow2402Tests {
  /// A scorer that favors `target` strongly wherever it appears and is otherwise uniform; counts the groups it scores.
  private final class Scorer: @unchecked Sendable {
    private let lock = NSLock()
    private(set) var calls = 0
    private(set) var groupsScored = 0
    let target: Int
    let weight: Double
    init(target: Int, weight: Double = 50) { self.target = target; self.weight = weight }
    func score(_ groups: [[Int]]) -> [[Double]] {
      lock.withLock { calls += 1; groupsScored += groups.count }
      return groups.map { group in
        let raw = group.map { $0 == target ? weight : 1.0 }
        let total = raw.reduce(0, +)
        return raw.map { $0 / total }
      }
    }
  }

  @Test func groupsAreBalancedAndNeverASingleCandidate() {
    for count in [2, 3, 13, 26, 27, 100, 257, 512] {
      for size in [3, 5, 12, 26] {
        let groups = SystemOneTournament.partition(count: count, size: size)
        #expect(groups.reduce(0) { $0 + $1.count } == count)
        #expect(groups.allSatisfy { $0.count <= size && (count < 2 || $0.count >= 2) }, "\(count)/\(size)")
        #expect((groups.map(\.count).max() ?? 0) - (groups.map(\.count).min() ?? 0) <= 1)
      }
    }
  }

  @Test func theTournamentFindsTheFavoriteAmongHundredsWithFarFewerScoresThanOptions() async throws {
    for target in [0, 57, 311, 499] {
      let scorer = Scorer(target: target)
      let outcome = try await SystemOneTournament.narrow(count: 500, config: .init()) { scorer.score($0) }
      #expect(outcome.winner == target, "target \(target)")
      #expect(outcome.scoredGroups == scorer.groupsScored && outcome.scoredGroups < 150, "scored \(outcome.scoredGroups) groups for 500 options")
      #expect(outcome.rounds.count >= 2 && outcome.rounds.last!.survivors <= 12)
      #expect(outcome.finalists.contains(target))
    }
  }

  @Test func anUnsureGroupKeepsMoreMembersSoTheRunnerUpSurvives() async throws {
    // Candidate 1 is the best, candidate 0 the leader of its group; the group is nearly flat, so the model is unsure.
    let flat: @Sendable ([[Int]]) async throws -> [[Double]] = { groups in
      groups.map { group in
        let raw = group.map { $0 == 0 ? 1.05 : $0 == 1 ? 1.04 : 1.0 }
        let total = raw.reduce(0, +)
        return raw.map { $0 / total }
      }
    }
    let gated = try await SystemOneTournament.narrow(count: 30, config: .init(groupSize: 10, advance: 1, minConfidence: 0.5), score: flat)
    #expect(gated.rounds.first?.lowConfidenceGroups == 3, "every flat group is flagged")
    #expect(gated.rounds.first?.survivors == 6, "each unsure group kept 2 members, not 1")
    #expect(gated.finalists.contains(0) && gated.finalists.contains(1))
    let ungated = try await SystemOneTournament.narrow(count: 30, config: .init(groupSize: 10, advance: 1, minConfidence: 0), score: flat)
    #expect(ungated.rounds.first?.lowConfidenceGroups == 0 && ungated.rounds.first?.survivors == 3)
  }

  @Test func everyRoundNarrowsEvenWhenTheModelIsAlwaysUnsure() async throws {
    let uniform: @Sendable ([[Int]]) async throws -> [[Double]] = { groups in groups.map { Array(repeating: 1.0 / Double($0.count), count: $0.count) } }
    let outcome = try await SystemOneTournament.narrow(count: 512, config: .init(groupSize: 8, advance: 4, minConfidence: 1), score: uniform)
    #expect(outcome.winner == 0 && outcome.finalists.count <= 8)
    #expect(zip(outcome.rounds, outcome.rounds.dropFirst()).allSatisfy { $0.survivors > $1.survivors })
    #expect(outcome.rounds.allSatisfy { $0.survivors < $0.candidatesIn })
  }

  @Test func scorerFailuresAndBadProbabilitiesFailTheWholeTournament() async {
    await #expect(throws: CoreFailure.self) {
      _ = try await SystemOneTournament.narrow(count: 40, config: .init()) { groups in groups.map { _ in [Double.nan, 0.5] } }
    }
    await #expect(throws: CoreFailure.self) {
      _ = try await SystemOneTournament.narrow(count: 40, config: .init()) { _ in [] }
    }
    await #expect(throws: CoreFailure.self) { _ = try await SystemOneTournament.narrow(count: 1, config: .init()) { _ in [[1]] } }
  }

  @Test func requestsAreValidatedAndRoundBodiesAreValidSystemOneRequests() throws {
    var criteria = (0..<40).map { "\"opt\($0)\":\"description \($0)\"" }
    criteria[3] = "\"opt3\":null"
    let body = Data("{\"model\":\"m\",\"state\":{\"facts\":[1,2]},\"instructions\":\"Pick the best.\",\"criteria\":{\(criteria.joined(separator: ","))},\"group_size\":10,\"advance\":3,\"min_confidence\":0.4}".utf8)
    let request = try SystemOneTournamentAPI.Request(body: body)
    #expect(request.keys.count == 40 && request.keys[0] == "opt0" && request.keys[39] == "opt39")
    #expect(request.config == .init(groupSize: 10, advance: 3, minConfidence: 0.4))
    #expect(request.descriptions[3] == "opt3")
    let groups = SystemOneTournament.partition(count: 40, size: 10).map { Array($0) }
    let system = try SystemOneRequest(body: SystemOneTournamentAPI.roundBody(request, groups: groups))
    #expect(system.questions.count == 4 && system.questions[0].keys == (0..<10).map { "opt\($0)" })
    #expect(system.questions[2].keys.first == "opt20")
    let bad: [String] = [
      "{\"model\":\"m\",\"state\":\"s\",\"instructions\":\"i\",\"criteria\":{\"only\":null}}",
      "{\"model\":\"m\",\"state\":\"s\",\"instructions\":\"i\",\"criteria\":{\"a\":null,\"b\":null},\"group_size\":2}",
      "{\"model\":\"m\",\"state\":\"s\",\"instructions\":\"i\",\"criteria\":{\"a\":null,\"b\":null},\"group_size\":4,\"advance\":4}",
      "{\"model\":\"m\",\"state\":\"s\",\"instructions\":\"i\",\"criteria\":{\"a\":null,\"b\":null},\"min_confidence\":2}",
      "{\"model\":\"m\",\"state\":\"s\",\"instructions\":\"i\",\"criteria\":{\"a\":null,\"b\":null},\"stream\":true}",
      "{\"model\":\"m\",\"state\":\"s\",\"instructions\":\"i\",\"criteria\":{\"a\":1,\"b\":null}}",
    ]
    for text in bad { #expect(throws: (any Error).self, "\(text)") { _ = try SystemOneTournamentAPI.Request(body: Data(text.utf8)) } }
    // 512 options in groups of 7 would need 74 groups in one round.
    let many = (0..<512).map { "\"k\($0)\":null" }.joined(separator: ",")
    #expect(throws: (any Error).self) {
      _ = try SystemOneTournamentAPI.Request(body: Data("{\"model\":\"m\",\"state\":\"s\",\"instructions\":\"i\",\"criteria\":{\(many)},\"group_size\":7}".utf8))
    }
  }
}
