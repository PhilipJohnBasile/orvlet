// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 1966: the transcript builder, the tool-call well-formedness parser and the flip-rate math
/// are pure and fixture-tested — no model is loaded. The real-weight replay is opt-in behind
/// `ORVLET_ENGINE_TEST_MODEL_HOME`.
struct EngineToolCallDivergenceCanaryRow1966Tests {
  init() { MetalLibraryAnchor.register }

  /// A deterministic stand-in for a tokenizer: words and punctuation separated by whitespace.
  static func wordCount(_ text: String) -> Int {
    text.split { $0.isWhitespace }.count
  }

  @Test func transcriptsAreDeterministicAndReachTheTokenTarget() throws {
    let first = EngineToolCallDivergenceCanary.transcript(seed: 7, targetTokens: 400, tokenCount: Self.wordCount)
    let second = EngineToolCallDivergenceCanary.transcript(seed: 7, targetTokens: 400, tokenCount: Self.wordCount)
    let other = EngineToolCallDivergenceCanary.transcript(seed: 8, targetTokens: 400, tokenCount: Self.wordCount)
    #expect(first == second, "same seed builds the same transcript")
    #expect(first != other, "a different seed builds a different transcript")
    #expect(first.revision == "orvlet-tool-transcript-v1")
    // Every probe prefix ends at a tool-result (user) turn, and the whole text reaches the target.
    let contents = first.turns.map(\.content)
    let total = contents.reduce(0) { $0 + Self.wordCount($1) }
    #expect(total >= 400)
    for turnCount in first.probeTurnCounts {
      #expect(turnCount > 0 && turnCount <= first.turns.count)
      #expect(first.turns[turnCount - 1].role == "user", "a probe ends at a tool result")
    }
    // Assistant turns carry a well-formed call; user turns after them carry the result.
    let messages = first.messages
    #expect(messages.count == first.turns.count)
    #expect(messages.allSatisfy { ["system", "user", "assistant"].contains($0.role.rawValue) })
  }

  @Test func transcriptsRoundTripThroughJSON() throws {
    let transcript = EngineToolCallDivergenceCanary.transcript(seed: 11, targetTokens: 200, tokenCount: Self.wordCount)
    let encoded = try JSONEncoder().encode(transcript)
    let decoded = try JSONDecoder().decode(EngineToolCallDivergenceCanary.Transcript.self, from: encoded)
    #expect(decoded == transcript)
  }

  @Test func wellFormedParsesACallAndRefusesGarbage() throws {
    let offered = ["read_file", "search"]
    let clean = EngineToolCallDivergenceCanary.wellFormedToolCall(
      in: #"{"name": "read_file", "arguments": {"path": "a.txt"}}"#, offered: offered)
    #expect(clean?.name == "read_file")
    #expect(clean?.arguments["path"] as? String == "a.txt")

    // Prose before and after does not hide a well-formed call.
    let withProse = EngineToolCallDivergenceCanary.wellFormedToolCall(
      in: "Let me look that up.\n" + #"{"name": "search", "arguments": {"query": "x"}}"# + "\nDone.",
      offered: offered)
    #expect(withProse?.name == "search")

    // Nested braces inside arguments do not end the object early.
    let nested = EngineToolCallDivergenceCanary.wellFormedToolCall(
      in: #"{"name": "read_file", "arguments": {"path": "a{b}.txt"}}"#, offered: offered)
    #expect(nested?.arguments["path"] as? String == "a{b}.txt")

    // A brace inside a string does not confuse the scanner.
    let braceString = EngineToolCallDivergenceCanary.wellFormedToolCall(
      in: #"{"name": "search", "arguments": {"query": "brace } inside"}}"#, offered: offered)
    #expect(braceString?.arguments["query"] as? String == "brace } inside")

    let refused: [String] = [
      "",                          // nothing
      "No call today.",            // no brace
      #"{"name": "write", "arguments": {}}"#,   // unoffered tool
      #"{"name": "read_file"}"#,   // no arguments
      #"{"name": "read_file", "arguments": "txt"}"#, // arguments not an object
      #"{"name": "read_file", "arguments": {"path": "a.txt""#, // truncated
    ]
    for text in refused {
      #expect(EngineToolCallDivergenceCanary.wellFormedToolCall(in: text, offered: offered) == nil, "must refuse: \(text)")
    }
  }

  @Test func flipRateCountsOnlyBothCapturedAndMismatched() throws {
    func arm(_ label: String, _ ids: [Int?], _ wellFormed: [Bool]) -> EngineToolCallDivergenceCanary.ArmRun {
      .init(arm: label, modelId: "m", kvBits: 16, contextTokens: 100,
        probes: zip(ids, wellFormed).map { .init(promptTokens: 10, firstTokenID: $0.0, wellFormedToolCall: $0.1) })
    }
    let baseline = arm("baseline", [1, 2, 3, nil], [true, true, false, true])
    let same = arm("same", [1, 2, 3, 9], [true, false, false, true])
    let flipped = arm("flipped", [1, 20, 3, 9], [true, true, true, true])

    let identical = try EngineToolCallDivergenceCanary.compare(baseline: baseline, candidate: same)
    #expect(identical.firstTokenFlips == 0, "the fourth probe lacks a baseline token, so it is not a flip")
    #expect(identical.probes == 4)
    #expect(identical.flipRate == 0)
    #expect(identical.baselineWellFormed == 3 && identical.candidateWellFormed == 2)
    #expect(identical.flipInterval95.lower >= 0 && identical.flipInterval95.upper <= 1)

    let diverged = try EngineToolCallDivergenceCanary.compare(baseline: baseline, candidate: flipped)
    #expect(diverged.firstTokenFlips == 1, "only probe two flips; probe four still lacks a baseline token")
    #expect(abs(diverged.flipRate - 0.25) < 1e-12)
    #expect(diverged.candidateWellFormed == 4)
  }

  @Test func compareRefusesMismatchedOrEmptyRows() throws {
    func row(_ ids: [Int?]) -> EngineToolCallDivergenceCanary.ArmRun {
      .init(arm: "a", modelId: "m", kvBits: 16, contextTokens: 100,
        probes: ids.map { .init(promptTokens: 10, firstTokenID: $0, wellFormedToolCall: true) })
    }
    #expect(throws: CoreFailure.self) {
      try EngineToolCallDivergenceCanary.compare(baseline: row([1]), candidate: row([1, 2]))
    }
    #expect(throws: CoreFailure.self) {
      try EngineToolCallDivergenceCanary.compare(baseline: row([]), candidate: row([]))
    }
    // All probes uncaptured on both sides: nothing to compare.
    #expect(throws: CoreFailure.self) {
      try EngineToolCallDivergenceCanary.compare(baseline: row([nil, nil]), candidate: row([nil, nil]))
    }
  }

  // MARK: Real weights (opt-in)

  @Test(.serialized) func temporaryFlintProbeChecksCaptureAndTurboQuant() async throws {
    guard ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] != nil,
      ProcessInfo.processInfo.environment["K5A_FLINT_PROBE"] == "1" else { return }
    let host = try await probeHost()
    defer { Task { await host.shutdown() } }
    let catalog = await host.models(refresh: true)
    guard let flint = catalog.first(where: { $0.id.lowercased().contains("flint") && $0.kind == "chat" }) else {
      print("FLINT-PROBE no flint in catalog: \(catalog.map(\.id))")
      return
    }
    print("FLINT-PROBE entry \(flint.id) context=\(flint.contextTokens.map(String.init) ?? "?")")
    // 1) TurboQuant KV on Flint: loads, or refused by the sink/topology guard?
    do {
      var profile = NativeLoadProfile()
      profile.kvCacheMode = .turboQuantBalanced
      _ = try await host.load(flint.id, profile: profile)
      print("FLINT-PROBE turboQuant KV LOAD=OK kvBits=\(await host.status().model?.kvBits.map(String.init) ?? "nil")")
      _ = try await host.unload()
    } catch {
      print("FLINT-PROBE turboQuant KV REFUSED: \(error)")
    }
    // 2) Default load: does the qualification capture produce a first token on Flint?
    _ = try await host.load(flint.id)
    let transcript = EngineToolCallDivergenceCanary.transcript(seed: 5, targetTokens: 400,
      tokenCount: { $0.split { $0.isWhitespace }.count }, maxProbes: 2)
    do {
      let run = try await host.divergenceRun(arm: .init(label: "flint-default", modelID: flint.id),
        transcript: transcript, maxTokens: 32)
      print("FLINT-PROBE run=\(String(decoding: try JSONEncoder().encode(run), as: UTF8.self))")
    } catch {
      print("FLINT-PROBE capture FAILED: \(error)")
    }
    await host.shutdown()
  }

  private func probeHost() async throws -> EngineModelHost {
    var options = EngineOptions()
    options.home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]
    options.modelsDirectory = FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".orvlet/models").path
    options.idleUnloadSeconds = 0
    return EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
  }

  @Test(.serialized) func theRealPairReplaysATranscriptAndReportsFlipRate() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME")
      return
    }
    var options = EngineOptions()
    options.home = home
    options.modelsDirectory = FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".orvlet/models").path
    options.idleUnloadSeconds = 0
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    defer { Task { await host.shutdown() } }
    let catalog = await host.models(refresh: true)
    guard let baseline = catalog.first(where: { $0.id.contains("Qwen3-0.6B-bf16") && $0.kind == "chat" }),
      let quantized = catalog.first(where: { $0.id.contains("Qwen3-0.6B-4bit") && $0.kind == "chat" }) else {
      print("skipped: the Qwen3-0.6B bf16/4-bit pair is not both under the model home")
      return
    }
    // Size the transcript with the baseline model's own tokenizer, then keep only probes that fit
    // inside the pair's 40,960-token window with room for the continuation.
    let tokenizer = try await NativeMLXTokenizerLoader().load(from: URL(fileURLWithPath: baseline.path)) as? NativeMLXTokenizer
    let transcript = EngineToolCallDivergenceCanary.transcript(seed: 1966, targetTokens: 3_000,
      tokenCount: { tokenizer?.encode(text: $0, addSpecialTokens: false).count ?? Self.wordCount($0) })
    let receipt = try await host.divergenceCanary(
      baseline: .init(label: "bf16-fp16kv", modelID: baseline.id, kvPrecision: .float16),
      candidate: .init(label: "4bit-fp16kv", modelID: quantized.id, kvPrecision: .float16),
      transcript: transcript, maxTokens: 64)
    #expect(receipt.object == "orvlet.tool-call-divergence-canary")
    #expect(receipt.baseline.probes.count == receipt.candidate.probes.count)
    #expect(!receipt.baseline.probes.isEmpty)
    #expect(receipt.comparison.probes == receipt.baseline.probes.count)
    #expect(receipt.comparison.flipInterval95.lower >= 0 && receipt.comparison.flipInterval95.upper <= 1)
    for run in [receipt.baseline, receipt.candidate] {
      #expect(run.modelId.contains("Qwen3-0.6B"))
      #expect(run.probes.allSatisfy { $0.promptTokens > 0 }, "every probe prefilled its prefix")
    }
    print("ROW1966-RECEIPT " + String(decoding: try JSONEncoder().encode(receipt), as: UTF8.self))
  }
}
