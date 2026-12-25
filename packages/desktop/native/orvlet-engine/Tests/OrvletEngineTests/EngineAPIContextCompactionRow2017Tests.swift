// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Deterministic memory-note folding for API overflow compaction
/// (specs/orvlet-engine.md, "Automatic context-overflow compaction (row 2017)").
@Suite struct EngineAPIContextCompactionRow2017Tests {
  private func message(_ role: LocalChatMessage.Role, _ content: String,
    calls: [LocalToolCall] = [], callID: String? = nil) -> LocalChatMessage {
    LocalChatMessage(role: role, content: content, toolCalls: calls, toolCallID: callID)
  }

  @Test func theNoteIsDeterministicAndKeepsExactNamesNumbersAndFiles() {
    let folded = [
      message(.user, "Please fix the build failure in /src/app.swift. You must never touch packages/desktop/DESKTOP_APP.swift."),
      message(.assistant, "I will use the patch tool.", calls: [LocalToolCall(id: "call_1", name: "patch",
        arguments: #"{"path":"/src/app.swift"}"#)]),
      message(.tool, "schema_validation_1 failed at line 512 after 42 retries.", callID: "call_1"),
      message(.user, "Keep the timeout at 512 ms and the retry count at 42."),
      message(.assistant, "Decided to use schema_validation_1 for the parser."),
    ]
    let first = EngineAPIMemoryNote.extract(goal: "Please fix the build failure in /src/app.swift.", messages: folded)
    let second = EngineAPIMemoryNote.extract(goal: "Please fix the build failure in /src/app.swift.", messages: folded)
    #expect(first == second)
    #expect(first.goal.hasPrefix("Please fix the build failure"))
    #expect(first.constraints.contains { $0.contains("never touch packages/desktop/DESKTOP_APP.swift") })
    #expect(first.names.contains("schema_validation_1"))
    #expect(first.files.contains("/src/app.swift"))
    #expect(first.files.contains("packages/desktop/DESKTOP_APP.swift"))
    #expect(first.numbers.contains("512") && first.numbers.contains("42"))
    #expect(first.progress.contains { $0.hasPrefix("user: Please fix") })
    #expect(first.decisions.contains { $0.contains("Decided to use schema_validation_1") })
    // The exact text is stable, so a later request that resends the history gets the same note.
    #expect(first.text(byteLimit: 3072) == second.text(byteLimit: 3072))
    #expect(first.text(byteLimit: 3072).hasPrefix("[orvlet memory]\ngoal: Please fix"))
  }

  @Test func aLaterCompactionUpdatesTheNoteWithoutDuplicates() {
    var note = EngineAPIMemoryNote.extract(goal: "Build the parser.", messages: [
      message(.user, "Build the parser. The limit is 512."), message(.assistant, "Started."),
    ])
    let before = note.progress.count
    note.merge(EngineAPIMemoryNote.extract(goal: "Build the parser.", messages: [
      message(.user, "Build the parser. The limit is 512."), message(.assistant, "Started."),
      message(.user, "Now add schema_validation_1."), message(.assistant, "Added it."),
    ]))
    #expect(note.progress.count > before)
    #expect(note.progress.last == "assistant: Added it.")
    #expect(note.names.contains("schema_validation_1"))
    #expect(note.progress.filter { $0 == "user: Build the parser. The limit is 512." }.count == 1)
  }

  @Test func theNoteRespectsItsByteLimit() {
    let messages = (0..<40).map { index in
      message(index % 2 == 0 ? .user : .assistant, "step \(index) in /src/file_\(index).swift uses name_\(index) with \(index)")
    }
    let note = EngineAPIMemoryNote.extract(goal: "Do the work.", messages: messages)
    let text = note.text(byteLimit: 400)
    #expect(text.utf8.count <= 400)
    #expect(text.hasPrefix("[orvlet memory]"))
    #expect(text.hasSuffix("[/orvlet memory]"))
  }

  @Test func turnsNeverSeparateAToolCallFromItsResult() {
    let messages = [
      message(.system, "system"),
      message(.user, "one"),
      message(.assistant, "calling", calls: [LocalToolCall(id: "call_1", name: "read", arguments: "{}")]),
      message(.tool, "result", callID: "call_1"),
      message(.user, "two"),
      message(.assistant, "answered"),
      message(.user, "three"),
      message(.assistant, "done"),
    ]
    let turns = EngineAPIContextCompactor.turns(of: messages)
    #expect(turns.count == 3)
    #expect(turns[0].count == 3)
    #expect(turns[0].map(\.message.role) == [.user, .assistant, .tool])
  }

  @Test func compactionFoldsOlderTurnsAndReportsCounts() async throws {
    let compactor = EngineAPIContextCompactor(options: .init(enabled: true, keepRecentTurns: 2, noteByteLimit: 512))
    let messages = Self.longConversation(turns: 6)
    var request = LocalInferenceRequest(messages: messages, tools: [], toolChoice: .none, parallelTools: true,
      maxTokens: 16, temperature: 0)
    request.compactionRequested = true
    let prepared = try await compactor.prepare(request, contextTokens: 300, reserve: 16) { trial in
      Self.tokens(trial.messages)
    }
    let result = try #require(prepared)
    #expect(result.report.compactions == 1)
    #expect(result.report.foldedTurns >= 4)
    #expect(result.report.contextWindow == 300)
    #expect(result.report.contextUsed + 16 <= 300)
    #expect(result.report.note.contains("[orvlet memory]"))
    // The system prompt stays first and verbatim; the note follows it.
    #expect(result.request.messages.first?.content == "You are the fixture agent.")
    #expect(result.request.messages[1].role == .system && result.request.messages[1].content.contains("[orvlet memory]"))
    // The newest turn stays verbatim, and the folded one is in the note.
    #expect(result.request.messages.last?.content == "finish")
    #expect(result.report.note.contains("assistant: turn"))

    let again = try await compactor.prepare(result.request, contextTokens: 300, reserve: 16) { trial in
      Self.tokens(trial.messages)
    }
    // Nothing older is left in the compacted request: the note is carried, not re-folded.
    #expect(again == nil)
  }

  @Test func aSecondConversationRequestCountsAndUpdatesTheNote() async throws {
    let compactor = EngineAPIContextCompactor(options: .init(enabled: true, keepRecentTurns: 1, noteByteLimit: 1024))
    let first = try #require(try await compactor.prepare(Self.request(Self.longConversation(turns: 6)), contextTokens: 300,
      reserve: 16) { Self.tokens($0.messages) })
    #expect(first.report.compactions == 1)
    let grown = Self.request(Self.longConversation(turns: 8))
    let second = try #require(try await compactor.prepare(grown, contextTokens: 300, reserve: 16) { Self.tokens($0.messages) })
    #expect(second.report.compactions == 2)
    #expect(second.report.foldedTurns > first.report.foldedTurns)
    #expect(!second.report.note.isEmpty)
  }

  @Test func nothingIsFoldedWhenTheWindowIsComfortable() async throws {
    let compactor = EngineAPIContextCompactor(options: .init(enabled: true))
    #expect(try await compactor.prepare(Self.request(Self.longConversation(turns: 6)), contextTokens: 100_000,
      reserve: 16) { Self.tokens($0.messages) } == nil)
  }

  static func longConversation(turns: Int) -> [LocalChatMessage] {
    var messages = [LocalChatMessage(role: .system, content: "You are the fixture agent.")]
    for index in 0..<turns {
      messages.append(.init(role: .user, content: "turn \(index) user asks for work number \(index + 1) in /src/turn_\(index).swift " + String(repeating: "detail ", count: 30)))
      messages.append(.init(role: .assistant, content: "turn \(index) assistant did the work with value \(index * 7) " + String(repeating: "detail ", count: 30)))
    }
    messages.append(.init(role: .user, content: "finish"))
    return messages
  }

  static func request(_ messages: [LocalChatMessage]) -> LocalInferenceRequest {
    var request = LocalInferenceRequest(messages: messages, tools: [], toolChoice: .none, parallelTools: true,
      maxTokens: 16, temperature: 0)
    request.compactionRequested = true
    return request
  }

  /// A deterministic stand-in for the model tokenizer: one token per four bytes, at least one.
  static func tokens(_ messages: [LocalChatMessage]) -> Int {
    max(1, messages.reduce(0) { total, message in
      total + message.content.utf8.count + message.toolCalls.reduce(0) { $0 + $1.arguments.utf8.count }
    } / 4)
  }
}
