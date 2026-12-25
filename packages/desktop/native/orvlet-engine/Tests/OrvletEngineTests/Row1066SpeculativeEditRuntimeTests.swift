// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

private struct SpeculativeEditResult: Codable, Equatable {
  let text: String
  let finishReason: String
  let outputTokens: Int

  init(_ completion: LocalChatCompletion) {
    text = completion.text
    finishReason = completion.finishReason
    outputTokens = completion.outputTokens
  }
}

/// Real local target/drafter acceptance for the no-tool request shape used by editor edit suggestions.
/// It verifies the sampled target output against the same greedy request without a drafter; it does
/// not assert a speedup or accept a draft hunk by string comparison inside production code.
@Suite(.serialized) struct Row1066SpeculativeEditRuntimeTests {
  @Test func editSuggestionTextMatchesTargetWithAndWithoutLocalDraft() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let mainPath = env["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"],
      let draftPath = env["ORVLET_ENGINE_TEST_DRAFT_FOLDER"],
      let receiptPath = env["ORVLET_ENGINE_SPECULATIVE_EDIT_RECEIPT"] else {
      print("skipped: speculative edit runtime needs explicit local target, draft and receipt paths")
      return
    }

    MetalLibraryAnchor.register
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.idleUnloadSeconds = 0
    options.libraryFolders = [.init(id: "main", path: mainPath), .init(id: "draft", path: draftPath)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models()
    let main = try #require(models.first { $0.libraryFolderId == "main" })
    let draft = try #require(models.first { $0.libraryFolderId == "draft" })
    let prompt = [
      "You are a code editing engine. Update increment so it adds one to its input.",
      "Return only the rewritten region between <|editable_region_start|> and <|editable_region_end|>.",
      "File: counter.ts (typescript)",
      "<file>",
      "function increment(counter: number) {\n<|editable_region_start|>  return counter;\n<|editable_region_end|>",
      "</file>",
    ].joined(separator: "\n")
    var request = LocalInferenceRequest(messages: [.init(role: .user, content: prompt)], tools: [], toolChoice: .none,
      parallelTools: false, maxTokens: 160, temperature: 0)
    request.sampling.seed = 42

    var speculativeProfile = NativeLoadProfile(context: .tokens(4096))
    speculativeProfile.draftModel = draft.id
    speculativeProfile.draftTokens = 3
    let speculativeLoad = try await host.load(main.id, profile: speculativeProfile)
    try #require(speculativeLoad.model?.draftModel == draft.id)
    try #require(!request.needsToolProtocol)
    try #require(NativeSpeculativeGeneration.acceptsPlainText(request), "Plain editor rewrites must take the real speculative token path")
    let speculative = try await host.complete(model: main.id, request: request)
    let status = await host.status()
    try #require(status.model?.draftAcceptance != nil, "The Engine should record the completed speculative request")

    _ = try await host.unload()
    let ordinaryLoad = try await host.load(main.id, profile: .init(context: .tokens(4096)))
    try #require(ordinaryLoad.model?.draftModel == nil)
    let ordinary = try await host.complete(model: main.id, request: request)
    #expect(SpeculativeEditResult(speculative) == SpeculativeEditResult(ordinary),
      "Speculative verification must emit exactly the target model's greedy edit text")
    _ = try await host.unload()

    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    let receipt: [String: Any] = [
      "target": mainPath,
      "draft": draftPath,
      "speculative": try JSONSerialization.jsonObject(with: encoder.encode(SpeculativeEditResult(speculative))),
      "ordinary": try JSONSerialization.jsonObject(with: encoder.encode(SpeculativeEditResult(ordinary))),
      "draftAcceptance": status.model?.draftAcceptance as Any? ?? NSNull(),
      "scope": "Real local Engine edit-context generation; target output equality only, no speed or model-quality claim",
    ]
    let data = try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys])
    try data.write(to: URL(fileURLWithPath: receiptPath))
    print("Speculative edit runtime receipt: \(receiptPath)")
  }
}
