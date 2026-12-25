// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Tool-call argument spelling (specs/orvlet-engine-cache-and-reasoning.md, "Tool-call argument spelling").
@Suite struct ToolArgumentSpellingTests {
  static let raw = "<tool_call>\n<function=run>\n<parameter=flag>\nTrue\n</parameter>\n<parameter=items>\n[1,2, 3]\n</parameter>\n<parameter=path>\n/tmp/a\n</parameter>\n</function>\n</tool_call>"
  static let parsed: [String: MLXLMCommon.JSONValue] = ["flag": .bool(true), "items": .array([.int(1), .int(2), .int(3)]), "path": .string("/tmp/a")]

  @Test func framesKeepTheModelsText() {
    let frames = ToolArgumentSpelling.frames(in: Self.raw)
    #expect(frames == [.init(name: "run", parameters: ["flag": "True", "items": "[1,2, 3]", "path": "/tmp/a"])])
  }

  @Test func onlyDifferingValuesAreRememberedAndRespelled() {
    let store = ToolArgumentSpellingStore(capacity: 4)
    store.record(rawText: Self.raw, calls: [("run", Self.parsed)])
    #expect(store.spelling(name: "run", arguments: Self.parsed) == ["flag": "True", "items": "[1,2, 3]"])
    let respelled = store.respelled(name: "run", arguments: Self.parsed)
    #expect(respelled["flag"] == .string("True"))
    #expect(respelled["items"] == .string("[1,2, 3]"))
    #expect(respelled["path"] == .string("/tmp/a"))
  }

  @Test func ordinaryCallsAndOtherCallsAreUntouched() {
    let store = ToolArgumentSpellingStore(capacity: 4)
    let plain = "<function=run>\n<parameter=flag>\ntrue\n</parameter>\n</function>"
    store.record(rawText: plain, calls: [("run", ["flag": .bool(true)])])
    #expect(store.spelling(name: "run", arguments: ["flag": .bool(true)]) == nil)
    store.record(rawText: Self.raw, calls: [("run", Self.parsed)])
    #expect(store.respelled(name: "other", arguments: Self.parsed) == Self.parsed)
  }

  @Test func mismatchedCallCountRemembersNothingAndStoreIsBounded() {
    let store = ToolArgumentSpellingStore(capacity: 2)
    store.record(rawText: Self.raw, calls: [])
    #expect(store.spelling(name: "run", arguments: Self.parsed) == nil)
    for n in 0..<3 { store.remember(name: "t\(n)", arguments: [:], raw: ["a": "B"]) }
    #expect(store.spelling(name: "t0", arguments: [:]) == nil)
    #expect(store.spelling(name: "t2", arguments: [:]) == ["a": "B"])
  }

  @Test func recordingIteratorDropsDiscardedTokens() {
    struct Fake: TokenIteratorProtocol {
      var ids = [5, 6, 7]
      var maxTokens: Int? { nil }
      var tokenCount: Int { 0 }
      var promptPrefillTime: TimeInterval { 0 }
      var state: LMOutput.State? { nil }
      var speculativeDecodingTelemetry: SpeculativeDecodingTelemetry? { nil }
      mutating func discardGeneratedToken() {}
      mutating func next() -> Int? { ids.isEmpty ? nil : ids.removeFirst() }
    }
    let sink = ToolSpellingRecordingIterator<Fake>.Sink()
    var it = ToolSpellingRecordingIterator(Fake(), sink: sink)
    _ = it.next(); _ = it.next(); it.discardGeneratedToken()
    #expect(sink.tokens == [5])
  }
}
