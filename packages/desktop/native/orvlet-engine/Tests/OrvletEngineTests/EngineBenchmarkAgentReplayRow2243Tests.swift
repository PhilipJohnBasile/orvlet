// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2243 (specs/orvlet-engine-runtime-parity.md, "Agent replay benchmark for prompt-cache
/// behaviour"): the engine benchmark replays a recorded 30-tool-call coding trace of two
/// interleaved conversations plus a second question, and reports per turn the cached-token share
/// from usage, the time to first token and the cache-miss turns — flagging any turn after its
/// conversation's first that re-prefills more than 10 % of its prompt. The fixture checks run
/// anywhere; the replay needs `ORVLET_ENGINE_TEST_MODEL_HOME` with real weights.
@Suite(.serialized) struct EngineBenchmarkAgentReplayRow2243Tests {
  init() { MetalLibraryAnchor.register }

  /// The committed fixture, resolved from this source file so the test finds it from any cwd.
  static var fixturePath: String {
    URL(fileURLWithPath: #filePath).deletingLastPathComponent() // Tests/OrvletEngineTests
      .deletingLastPathComponent() // Tests
      .deletingLastPathComponent() // package root
      .appendingPathComponent("bench/fixtures/agent-replay-coding-trace.json").path
  }

  @Test func theRecordedTraceCarriesThirtyToolCallsAcrossTwoConversationsAndASecondQuestion() throws {
    let fixture = try EngineBenchmarkAgentReplay.load(path: Self.fixturePath)
    #expect(fixture.toolCalls == 30, "the trace records 30 tool calls")
    #expect(fixture.conversations.count == 2, "two interleaved conversations")
    #expect(Set(fixture.conversations.map(\.promptCacheKey)).count == 2,
      "each conversation replays on its own cache partition")
    #expect(fixture.conversations.allSatisfy { !$0.tools.isEmpty },
      "every conversation carries its recorded tool list")
    // Strictly interleaved (row 2243: two interleaved conversations): the replay alternates.
    let order = fixture.turns.map(\.conversation)
    #expect(order.count >= 31, "30 tool-call turns plus the first turn and the second question")
    for (index, pair) in order.dropFirst().enumerated() {
      #expect(pair != order[index], "conversations alternate: \(order.prefix(6))")
    }
    // The second question is the recorded final turn of the main conversation.
    let second = try #require(fixture.secondQuestionTurn, "the fixture declares its second question")
    #expect(second == fixture.turns.count - 1, "the second question ends the trace")
    #expect(fixture.turns[second].conversation == "main")
    // Every turn after the first of its conversation extends that conversation's history, so the
    // kept prompt cache is genuinely reusable across consecutive turns of the same conversation.
    for (index, turn) in fixture.turns.enumerated() where index > 0 {
      if let previous = fixture.turns[..<index].last(where: { $0.conversation == turn.conversation }) {
        #expect(turn.messages.count > previous.messages.count,
          "a turn extends its own conversation's history (\(turn.conversation) at \(index))")
      }
    }
    // Recorded assistant tool calls and their tool results are real message shapes, not text.
    let last = fixture.turns.last!
    #expect(last.messages.filter { $0.role == .tool }.count >= 15)
    #expect(last.messages.contains { !$0.toolCalls.isEmpty })
    // No host identifiers travel with the report: only the fixture's file name.
    let report = EngineBenchmarkAgentReplay.Report(fixture: URL(fileURLWithPath: Self.fixturePath).lastPathComponent,
      name: "agent-replay-coding-trace", toolCalls: 30, conversations: ["main", "review"],
      secondQuestionTurn: fixture.turns.count - 1, turns: [], cacheMissTurns: [])
    #expect(report.fixture == "agent-replay-coding-trace.json" && !report.fixture.contains("/"))
  }

  @Test func theCacheMissFlagFiresOnlyAfterTheFirstTurnAndOnlyOverTenPercent() {
    // The first turn of a conversation prefills by construction: a full re-prompt of history it
    // never had cannot flag (previous = 0 by definition).
    #expect(EngineBenchmarkAgentReplay.rePromptedShare(promptTokens: 1700, cachedTokens: 0, previousTurnPromptTokens: 0) == 0)
    #expect(!EngineBenchmarkAgentReplay.isCacheMissTurn(isFirstOfConversation: true, rePromptedShare: 0.9))
    // A later turn that reuses everything new since its previous turn re-prompts nothing: the new
    // tokens it adds are not re-prefills.
    #expect(EngineBenchmarkAgentReplay.rePromptedShare(promptTokens: 1800, cachedTokens: 1700, previousTurnPromptTokens: 1700) == 0)
    #expect(!EngineBenchmarkAgentReplay.isCacheMissTurn(isFirstOfConversation: false, rePromptedShare: 0))
    // Re-prompting history past 10% flags; exactly 10% does not (the rule is `>`).
    let tenPercent = EngineBenchmarkAgentReplay.rePromptedShare(promptTokens: 1000, cachedTokens: 0, previousTurnPromptTokens: 100)
    #expect(tenPercent == 0.1)
    #expect(!EngineBenchmarkAgentReplay.isCacheMissTurn(isFirstOfConversation: false, rePromptedShare: tenPercent))
    let justOver = EngineBenchmarkAgentReplay.rePromptedShare(promptTokens: 999, cachedTokens: 0, previousTurnPromptTokens: 100)
    #expect(justOver > 0.10 && EngineBenchmarkAgentReplay.isCacheMissTurn(isFirstOfConversation: false, rePromptedShare: justOver))
    // A full miss on a later turn re-prompts its whole previous history: flagged.
    let miss = EngineBenchmarkAgentReplay.rePromptedShare(promptTokens: 5000, cachedTokens: 0, previousTurnPromptTokens: 4800)
    #expect(miss == 0.96 && EngineBenchmarkAgentReplay.isCacheMissTurn(isFirstOfConversation: false, rePromptedShare: miss))
    // The other conversation's turns are never this conversation's history: a fresh partition's
    // first turn reports previous = 0 through the replay loop, so interleaving cannot flag it.
    #expect(!EngineBenchmarkAgentReplay.isCacheMissTurn(isFirstOfConversation: true,
      rePromptedShare: EngineBenchmarkAgentReplay.rePromptedShare(promptTokens: 4000, cachedTokens: 0, previousTurnPromptTokens: 0)))
    // Degenerate inputs never fabricate a share.
    #expect(EngineBenchmarkAgentReplay.rePromptedShare(promptTokens: 0, cachedTokens: 0, previousTurnPromptTokens: 100) == 0)
    #expect(EngineBenchmarkAgentReplay.rePromptedShare(promptTokens: 100, cachedTokens: 500, previousTurnPromptTokens: 100) == 0,
      "more cached than history means nothing was re-prompted")
  }

  @Test func theBenchCommandParsesTheAgentReplayFlag() throws {
    #expect(try EngineBenchCommand.parse(["--model", "m", "--agent-replay", "trace.json"]).settings.agentReplayFixture == "trace.json")
    // The replay runs alone: pairs with it is refused, with a reason.
    #expect(throws: CoreFailure.self) {
      try EngineBenchCommand.parse(["--model", "m", "--agent-replay", "trace.json", "--pairs"])
    }
    #expect(throws: CoreFailure.self) {
      try EngineBenchCommand.parse(["--model", "m", "--agent-replay", "trace.json", "--follow-up"])
    }
  }

  /// Real weights: the recorded trace replayed through the ordinary request path, reporting the
  /// per-turn cached-token share, the first-token times and the cache-miss flag. Qwen3-0.6B keeps
  /// a reusable prompt (row 2172's runs prove it), so every later turn of a conversation should
  /// reuse its history — and the receipt must report exactly that, or flag it.
  @Test func theRecordedTraceReplaysAgainstRealWeightsWithPerTurnCacheReports() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return
    }
    var options = EngineOptions()
    options.home = home
    options.modelsDirectory = FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".orvlet/models").path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let model = await host.models(refresh: true).first(where: { $0.kind == "chat" && $0.id.contains("Qwen3-0.6B-4bit") })?.id else {
      print("skipped: Qwen3-0.6B-4bit is not in the test home"); await host.shutdown(); return
    }
    // A 128-token prefill chunk keeps the recorded turns chunk-aligned so consecutive turns of one
    // conversation genuinely reuse (specs/orvlet-engine-runtime-parity.md, "Reuse needs
    // chunk-aligned schedules"); a chunk at or above the prompt length could not.
    _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(16_384), prefillChunk: 128))
    var settings = EngineBenchmark.Settings()
    settings.maxTokens = 12
    settings.agentReplayFixture = Self.fixturePath
    let receipt = try await EngineBenchmark.run(host: host, model: model, settings: settings)
    let report = try #require(receipt.agentReplay, "the receipt carries the replay report")
    #expect(report.toolCalls == 30)
    #expect(report.conversations == ["main", "review"])
    #expect(report.turns.count == receipt.runs.count && report.turns.count >= 31)
    #expect(report.cacheMissTurns.allSatisfy { $0 > 0 && $0 < report.turns.count },
      "a flagged turn is never a conversation's first: \(report.cacheMissTurns)")
    #expect(report.medianCachedTokenShare != nil && report.medianTimeToFirstTokenMs != nil)

    var byConversation: [String: EngineBenchmarkAgentReplay.TurnReport] = [:]
    var laterTurnsWithReuse = 0, laterTurns = 0
    for turn in report.turns {
      let first = byConversation[turn.conversation] == nil
      if first {
        #expect(turn.cachedTokens == 0, "a conversation's first turn is a cache miss by construction")
        byConversation[turn.conversation] = turn
      } else {
        laterTurns += 1
        if turn.cachedTokens > 0 { laterTurnsWithReuse += 1 }
      }
      #expect(turn.promptSHA256.count == 64, "every turn is pinned by its message-list hash")
      #expect(turn.timeToFirstTokenMs > 0)
      #expect(turn.cachedTokenShare >= 0 && turn.cachedTokenShare <= 1)
      #expect(!turn.flag || (turn.rePromptedShare > 0.10 && !first),
        "only a later turn over 10% re-prompted carries the flag")
    }
    #expect(laterTurnsWithReuse == laterTurns,
      "every later turn reused its conversation's history; cache-miss turns reported below")
    print("[row 2243] replayed \(report.turns.count) turns, \(report.toolCalls) tool calls: median cached share "
      + "\(String(format: "%.4f", report.medianCachedTokenShare ?? -1)), median first token "
      + "\(Int(report.medianTimeToFirstTokenMs ?? -1)) ms, \(laterTurnsWithReuse)/\(laterTurns) later turns reused")
    for turn in report.turns {
      print("[row 2243] turn \(turn.index) \(turn.conversation): prompt \(turn.promptTokens), cached \(turn.cachedTokens) "
        + "(\(String(format: "%.1f", turn.cachedTokenShare * 100))%), first token \(Int(turn.timeToFirstTokenMs)) ms, "
        + "re-prompted \(String(format: "%.1f", turn.rePromptedShare * 100))%\(turn.flag ? " FLAGGED" : "")")
    }
    await host.shutdown()
  }
}
