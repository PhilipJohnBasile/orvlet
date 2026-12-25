// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

private struct DraftRuntimeOutput: Codable, Equatable {
  let text: String
  let calls: [String]
  let finishReason: String
  let promptTokens: Int
  let outputTokens: Int
  let cachedPromptTokens: Int
  init(_ result: LocalChatCompletion) {
    text = result.text; calls = result.toolCalls.map { $0.name + ":" + $0.arguments }
    finishReason = result.finishReason; promptTokens = result.promptTokens
    outputTokens = result.outputTokens; cachedPromptTokens = result.cachedPromptTokens
  }
  func sameResult(_ other: Self) -> Bool {
    text == other.text && calls == other.calls && finishReason == other.finishReason && outputTokens == other.outputTokens
  }
}
private struct DraftRuntimeCase: Codable {
  let frequency: Double
  let cold: DraftRuntimeOutput
  let coldRepeat: DraftRuntimeOutput
  let warm: DraftRuntimeOutput
  let warmRepeat: DraftRuntimeOutput
  let coldRepeatExact: Bool
  let warmRepeatExact: Bool
  let coldWarmExact: Bool
  let draftAcceptance: Double?
}

@Suite(.serialized) struct SamplingDraftRuntimeTests {
  @Test func actualDistinctDraftToolTurnsAndPenaltyCacheHistory() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let mainPath = env["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"],
      let draftPath = env["ORVLET_ENGINE_TEST_DRAFT_FOLDER"],
      let receiptPath = env["ORVLET_ENGINE_DRAFT_RUNTIME_RECEIPT"] else {
      print("skipped: draft runtime needs explicit main/draft fixture and receipt paths")
      return
    }
    MetalLibraryAnchor.register
    var options = EngineOptions(); options.home = "/nonexistent"; options.idleUnloadSeconds = 0
    options.promptReuse = true
    options.libraryFolders = [.init(id: "main", path: mainPath), .init(id: "draft", path: draftPath)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models()
    let main = try #require(models.first { $0.libraryFolderId == "main" })
    let draft = try #require(models.first { $0.libraryFolderId == "draft" })
    var profile = NativeLoadProfile(context: .tokens(4096))
    profile.draftModel = draft.id; profile.draftTokens = 3
    let loaded = try await host.load(main.id, profile: profile)
    try #require(loaded.model?.draftModel == draft.id)
    let tool = LocalToolDefinition(name: "sampling_probe", description: "Return a supplied value.", parameters:
      Data(#"{"type":"object","properties":{"value":{"type":"string"}},"required":["value"]}"#.utf8))
    var turn = LocalInferenceRequest(messages: [.init(role: .user, content:
      "Call sampling_probe with value exactly ok. Use the tool now.")], tools: [tool], toolChoice: .required,
      parallelTools: true, maxTokens: 256, temperature: 0)
    turn.sampling.seed = 42; turn.sampling.repetitionPenalty = 1.1
    turn.sampling.presencePenalty = 0.1; turn.sampling.frequencyPenalty = 0.1
    try #require(NativeSpeculativeGeneration.accepts(turn))
    let toolResult = try await host.complete(model: main.id, request: turn)
    try #require(toolResult.finishReason == "tool_calls" && !toolResult.toolCalls.isEmpty)
    for call in toolResult.toolCalls {
      #expect(call.name == "sampling_probe")
      #expect(try JSONSerialization.jsonObject(with: Data(call.arguments.utf8)) as? [String: String] == ["value": "ok"])
    }
    let statusAfterTool = await host.status()
    try #require(statusAfterTool.model?.draftAcceptance != nil, "Actual proposals must be recorded")
    let followMessages = turn.messages + [.init(role: .assistant, content: toolResult.text, toolCalls: toolResult.toolCalls)]
      + toolResult.toolCalls.map { LocalChatMessage(role: .tool, content: "The tool returned ok. Tell the user briefly.", toolCallID: $0.id) }
    var follow = LocalInferenceRequest(messages: followMessages, tools: [tool], toolChoice: .none,
      parallelTools: true, maxTokens: 96, temperature: 0)
    follow.sampling = turn.sampling
    let followResult = try await host.complete(model: main.id, request: follow)
    #expect(!followResult.text.isEmpty && followResult.toolCalls.isEmpty)
    var acceptanceProbes: [DraftRuntimeOutput] = []
    for content in ["Continue this sequence: 1, 2, 3, 4, 5,", "Copy this exactly: Hello world.",
      "Complete the alphabet: A B C D E F"] {
      var probe = LocalInferenceRequest(messages: [.init(role: .user, content: content)], tools: [tool],
        toolChoice: .none, parallelTools: true, maxTokens: 24, temperature: 0)
      probe.sampling = turn.sampling
      acceptanceProbes.append(DraftRuntimeOutput(try await host.complete(model: main.id, request: probe)))
    }
    let acceptanceStatus = await host.status()
    #expect((acceptanceStatus.model?.draftAcceptance ?? 0) > 0, "Exercise at least one genuinely accepted draft proposal")
    var cases: [DraftRuntimeCase] = []
    for frequency in [0.0, 2.0] {
      var request = LocalInferenceRequest(messages: [.init(role: .user, content:
        "Continue repeating red only, with no explanation: red red red red red red red red red red red red")],
        tools: [tool], toolChoice: .none, parallelTools: true, maxTokens: 16, temperature: 0)
      request.sampling.seed = 42; request.sampling.frequencyPenalty = frequency
      request.sampling.repetitionPenalty = 1; request.sampling.presencePenalty = 0
      request.cachePartition = PromptCachePartition(key: "draft-\(frequency)-a", salt: nil)
      let cold = DraftRuntimeOutput(try await host.complete(model: main.id, request: request))
      let warm = DraftRuntimeOutput(try await host.complete(model: main.id, request: request))
      let warmRepeat = DraftRuntimeOutput(try await host.complete(model: main.id, request: request))
      request.cachePartition = PromptCachePartition(key: "draft-\(frequency)-b", salt: nil)
      let coldRepeat = DraftRuntimeOutput(try await host.complete(model: main.id, request: request))
      let status = await host.status()
      cases.append(.init(frequency: frequency, cold: cold, coldRepeat: coldRepeat, warm: warm, warmRepeat: warmRepeat,
        coldRepeatExact: cold.sameResult(coldRepeat), warmRepeatExact: warm.sameResult(warmRepeat),
        coldWarmExact: cold.sameResult(warm), draftAcceptance: status.model?.draftAcceptance))
      #expect(cold.cachedPromptTokens == 0 && warm.cachedPromptTokens == cold.promptTokens)
      #expect(cold.sameResult(warm), "Strong-frequency exact reuse must preserve the cold result")
      #expect(cold.sameResult(coldRepeat))
      #expect(warm.sameResult(warmRepeat))
    }
    let final = await host.status()
    _ = try await host.unload()
    let encoder = JSONEncoder(); encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    func json<T: Encodable>(_ value: T) throws -> Any { try JSONSerialization.jsonObject(with: encoder.encode(value)) }
    let receipt: [String: Any] = ["main": mainPath, "draft": draftPath, "loaded": try json(loaded),
      "toolTurn": try json(DraftRuntimeOutput(toolResult)), "toolFollow": try json(DraftRuntimeOutput(followResult)),
      "acceptanceProbes": try json(acceptanceProbes), "acceptanceStatus": try json(acceptanceStatus),
      "statusAfterTool": try json(statusAfterTool), "cases": try json(cases), "final": try json(final),
      "scope": "Real native owner and speculative tool pipeline; output equality recorded, not presumed; no speed or quality claim"]
    try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys])
      .write(to: URL(fileURLWithPath: receiptPath))
    print("Draft runtime receipt: \(receiptPath)")
  }
}
