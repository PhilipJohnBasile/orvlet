// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 1066 (specs/speculative-edits.md, "Cancellation"): a cancelled draft-model request keeps the
/// prompt prefix both models already evaluated, so the next request of that partition does not repeat
/// the two-model prefill. Runs only with ORVLET_1066_CANCEL_TARGET and ORVLET_1066_CANCEL_DRAFT (local
/// MLX folders sharing a tokenizer); it never downloads a model.
@Suite(.serialized) struct Row1066DraftCancellationCacheTests {
  @Test func cancelledDraftRequestKeepsItsPromptPrefix() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let targetPath = env["ORVLET_1066_CANCEL_TARGET"], let draftPath = env["ORVLET_1066_CANCEL_DRAFT"] else {
      print("skipped: set ORVLET_1066_CANCEL_TARGET and ORVLET_1066_CANCEL_DRAFT to local MLX model folders")
      return
    }
    MetalLibraryAnchor.register
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.idleUnloadSeconds = 0
    options.libraryFolders = [.init(id: "main", path: targetPath), .init(id: "draft", path: draftPath)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    do {
      let models = await host.models()
      let main = try #require(models.first { $0.libraryFolderId == "main" })
      let draft = try #require(models.first { $0.libraryFolderId == "draft" })
      var profile = NativeLoadProfile(context: .tokens(4096))
      profile.draftModel = draft.id
      profile.draftTokens = 3
      let loaded = try await host.load(main.id, profile: profile)
      try #require(loaded.model?.draftModel == draft.id)

      let lines = (0..<40).map { "    total += order.items[\($0)].price * order.items[\($0)].quantity" }.joined(separator: "\n")
      let prompt = "Rename the variable total to subtotal everywhere in this Python function and return the whole"
        + " rewritten function only.\n\ndef cart_total(order):\n    total = 0\n\(lines)\n    return total\n"
      func request(_ maxTokens: Int) -> LocalInferenceRequest {
        LocalInferenceRequest(messages: [.init(role: .user, content: prompt)], tools: [], toolChoice: .none,
          parallelTools: false, maxTokens: maxTokens, temperature: 0)
      }
      try #require(NativeSpeculativeGeneration.acceptsPlainText(request(4)), "the editor request shape takes the draft path")

      let cold = try await host.complete(model: main.id, request: request(4))
      let warm = try await host.complete(model: main.id, request: request(4))
      #expect(cold.cachedPromptTokens == 0)
      #expect(warm.cachedPromptTokens == warm.promptTokens, "a completed draft request keeps its prompt prefix")

      // A long rewrite, cancelled once the target-verified text has started.
      let started = ContinuousClock.now
      let cancelled = try await host.stream(model: main.id, request: request(600))
      var sawText = false
      var cancelledError: Error?
      do {
        for try await event in cancelled.events {
          if case .text = event, !sawText { sawText = true; cancelled.cancel() }
        }
      } catch { cancelledError = error }
      await cancelled.wait()
      let cancelledAfter = started.duration(to: .now)
      try #require(sawText, "the request produced text before it was cancelled")
      #expect(cancelledError != nil, "the cancelled request ends with its cancellation, not an answer")

      let probeStarted = ContinuousClock.now
      let probe = try await host.complete(model: main.id, request: request(4))
      let probeDuration = probeStarted.duration(to: .now)
      print("1066 draft cancellation: prompt \(probe.promptTokens) tokens, cancelled request ended after \(cancelledAfter),"
        + " next request reused \(probe.cachedPromptTokens) tokens in \(probeDuration)")
      #expect(probe.cachedPromptTokens == probe.promptTokens,
        "the next request reuses the prompt prefix the cancelled draft request evaluated")
      #expect(probe.text == warm.text, "the kept prefix gives the same greedy answer")
      await host.shutdown()
    } catch {
      await host.shutdown()
      throw error
    }
  }
}
