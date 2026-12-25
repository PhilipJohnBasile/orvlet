// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon
import Testing
@testable import OrvletEngine

private struct HybridBoundaryCase: Codable, Sendable {
  let processor: String
  let unwrappedTokens: [Int]
  let boundaryTokens: [Int]
  let retainedBoundary: Bool
}

private struct HybridPreparationReceipt: Codable, Sendable {
  let modelType: String
  let cacheTypes: [String]
  let trimmable: Bool
  let cases: [HybridBoundaryCase]
}

@Suite(.serialized) struct SamplingHybridRuntimeTests {
  @Test func trainedRecurrentModelPreservesProcessorsAndNeverReusesUnsafeState() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let folder = env["ORVLET_ENGINE_TEST_HYBRID_FOLDER"],
      let receipt = env["ORVLET_ENGINE_HYBRID_SAMPLING_RECEIPT"] else {
      print("skipped: real hybrid sampling requires explicit fixture and receipt paths")
      return
    }
    MetalLibraryAnchor.register
    var options = EngineOptions()
    options.home = "/nonexistent"; options.promptReuse = true; options.idleUnloadSeconds = 0
    options.libraryFolders = [.init(id: "hybrid-sampling", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let model = try #require(await host.models().first { $0.libraryFolderId == "hybrid-sampling" && $0.kind == "chat" })
    _ = try await host.load(model.id, profile: NativeLoadProfile(context: .tokens(4096)))
    let token = String(repeating: "d", count: 64)
    let server = LocalModelServer(responder: host, port: 0, accessToken: token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let originalPrompt = "Continue repeating the following word. Write one word only:" + String(repeating: " red", count: 12)
    let prompt = "Continue repeating the following word. Write one word only:\n" + String(repeating: "red\n", count: 12)
    func body(_ prompt: String, sampling: [String: Any] = [:]) -> [String: Any] {
      var body: [String: Any] = ["model": model.id, "temperature": 0, "max_tokens": 16, "seed": 42,
        "logprobs": true, "top_logprobs": 20, "prompt_cache_key": "hybrid-sampling",
        "chat_template_kwargs": ["enable_thinking": false],
        "messages": [["role": "user", "content": prompt]]]
      for (key, value) in sampling { body[key] = value }
      return body
    }
    func choice(_ json: [String: Any]) -> [String: Any] { (json["choices"] as? [[String: Any]])?.first ?? [:] }
    func text(_ json: [String: Any]) -> String { (choice(json)["message"] as? [String: Any])?["content"] as? String ?? "" }
    func first(_ json: [String: Any]) -> [String: Double] {
      let entries = (choice(json)["logprobs"] as? [String: Any])?["content"] as? [[String: Any]] ?? []
      let top = entries.first?["top_logprobs"] as? [[String: Any]] ?? []
      return Dictionary(uniqueKeysWithValues: top.compactMap { entry in
        guard let bytes = entry["bytes"] as? [Int], let value = entry["logprob"] as? Double else { return nil }
        return (bytes.map(String.init).joined(separator: ","), value)
      })
    }
    func chat(_ sampling: [String: Any], prompt: String) async throws -> [String: Any] {
      let reply = try await http(port, "POST", path: "/v1/chat/completions", token: token,
        body: JSONSerialization.data(withJSONObject: body(prompt, sampling: sampling)), contentType: "application/json")
      let json = try #require(JSONSerialization.jsonObject(with: reply.body) as? [String: Any])
      try #require(reply.status == 200, "\(json)")
      let usage = try #require(json["usage"] as? [String: Any])
      let cached = (usage["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int
      #expect(cached == 0, "A recurrent cache is never reused by the generic prefix store")
      let completionTokens = try #require(usage["completion_tokens"] as? Int)
      #expect((1...16).contains(completionTokens))
      let finish = try #require(choice(json)["finish_reason"] as? String)
      #expect(finish == "stop" || finish == "length")
      if finish == "length" { #expect(completionTokens == 16) }
      #expect(!first(json).isEmpty)
      return json
    }
    do {
      let request = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: body(prompt)), anthropic: false).inference
      let container = try #require(await host.engine.container)
      let preparation = try await container.perform { context in
        let caches = try context.model.newCache(parameters: GenerateParameters(maxTokens: 16))
        let cacheTypes = caches.map { String(describing: type(of: $0)) }
        try #require(cacheTypes.contains("MambaCache"), "The actual loaded model must contain recurrent state")
        try #require(caches.contains { $0.isTrimmable }, "The actual loaded model must also contain attention KV")
        try #require(!canTrimPromptCache(caches))
        var results: [HybridBoundaryCase] = []
        for name in ["baseline", "repetition_penalty", "presence_penalty", "frequency_penalty"] {
          let parameters = GenerateParameters(maxTokens: 16, temperature: 0,
            repetitionPenalty: name == "repetition_penalty" ? Float(1.5) : nil,
            presencePenalty: name == "presence_penalty" ? Float(1) : nil,
            frequencyPenalty: name == "frequency_penalty" ? Float(1) : nil,
            prefill: NativePromptBoundary.prefill, seed: 42)
          let (userInput, _) = try NativeChatInput.userInput(configuration: context.configuration, request: request)
          let input = try await context.processor.prepare(input: userInput)
          let tokens = input.text.tokens.asArray(Int.self)
          let unwrappedPipeline = NativeSamplingPipeline(parameters: parameters, promptTokens: tokens)
          var unwrapped = try TokenIterator(input: input, model: context.model,
            cache: context.model.newCache(parameters: parameters), parameters: unwrappedPipeline.parameters,
            components: unwrappedPipeline.components)
          var originalTokens: [Int] = []
          while let next = unwrapped.next() { originalTokens.append(next) }
          let boundary = NativePromptBoundary(context.model, schedule: NativePromptSchedule.forModel(context.model, tokens: tokens.count))
          let boundaryPipeline = NativeSamplingPipeline(parameters: parameters, promptTokens: tokens)
          var wrapped = try TokenIterator(input: input, model: boundary,
            cache: context.model.newCache(parameters: parameters), parameters: boundaryPipeline.parameters,
            components: boundaryPipeline.components)
          var actualTokens: [Int] = []
          while let next = wrapped.next() { actualTokens.append(next) }
          #expect(actualTokens == originalTokens, "\(name) retains the unwrapped model's default preparation")
          #expect(boundary.captured == nil)
          results.append(.init(processor: name, unwrappedTokens: originalTokens, boundaryTokens: actualTokens,
            retainedBoundary: boundary.captured != nil))
        }
        return HybridPreparationReceipt(modelType: String(describing: type(of: context.model)),
          cacheTypes: cacheTypes, trimmable: canTrimPromptCache(caches), cases: results)
      }
      let rendered = try await host.renderPrompt(model: model.id, request: request)
      let renderedTokens = try await host.tokenize(model: model.id, content: rendered.prompt,
        addSpecial: false, parseSpecial: true, pieces: false)
      try #require(renderedTokens.ids.count == rendered.tokens)
      let repeated = try await host.tokenize(model: model.id, content: "red", addSpecial: false, parseSpecial: true, pieces: false)
      try #require(repeated.ids.count == 1)
      let repeatedID = try #require(repeated.ids.first), history = Array(renderedTokens.ids.suffix(20))
      try #require(history.filter { $0 == repeatedID }.count >= 2, "Repeated token must be inside the active penalty window")
      let originalRequest = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: body(originalPrompt)), anthropic: false).inference
      let originalRendered = try await host.renderPrompt(model: model.id, request: originalRequest)
      let originalTokens = try await host.tokenize(model: model.id, content: originalRendered.prompt,
        addSpecial: false, parseSpecial: true, pieces: false)
      let originalHistory = Array(originalTokens.ids.suffix(20))
      #expect(!originalHistory.contains(repeatedID), "The adverse fixture repeated a different space-prefixed token")
      let baseline = try await chat([:], prompt: prompt), again = try await chat([:], prompt: prompt)
      #expect(!text(baseline).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      let baselineEntries = try #require((choice(baseline)["logprobs"] as? [String: Any])?["content"] as? [[String: Any]])
      let emittedBytes = try #require(baselineEntries.first?["bytes"] as? [Int])
      try #require(emittedBytes.allSatisfy { (0...255).contains($0) })
      let emitted = try await host.tokenize(model: model.id, content: String(decoding: emittedBytes.map(UInt8.init), as: UTF8.self),
        addSpecial: false, parseSpecial: true, pieces: false)
      try #require(emitted.ids == [repeatedID], "The actual first emitted token must be the repeated history token")
      #expect(text(baseline) == text(again) && first(baseline) == first(again))
      var results: [[String: Any]] = []
      for (key, value) in [("repetition_penalty", 1.5), ("presence_penalty", 1.0), ("frequency_penalty", 1.0)] {
        let penalized = try await chat([key: value], prompt: prompt), again = try await chat([key: value], prompt: prompt)
        let plain = first(baseline), changed = first(penalized)
        let maximum = changed.compactMap { token, score in plain[token].map { abs($0 - score) } }.max() ?? 0
        #expect(maximum > 0.01, "\(key) changes actual first-token scores")
        #expect(text(penalized) == text(again) && changed == first(again))
        results.append(["processor": key, "value": value, "maximumFirstScoreShift": maximum,
          "firstScores": changed, "text": text(penalized), "usage": penalized["usage"] ?? [:],
          "finishReason": choice(penalized)["finish_reason"] ?? "missing"])
      }
      let interleaved = try await chat([:], prompt: "Name an ocean in one word.")
      let restored = try await chat([:], prompt: prompt)
      #expect(text(baseline) == text(restored) && first(baseline) == first(restored), "Another request must not leak recurrent state")
      let statsReply = try await http(port, path: "/v1/cache/stats", token: token)
      let stats = try #require(JSONSerialization.jsonObject(with: statsReply.body) as? [String: Any])
      #expect(stats["entries"] as? Int == 0)
      #expect(stats["tokens"] as? Int == 0 && stats["bytes"] as? Int == 0)
      let result: [String: Any] = ["model": model.id, "scope": "Trained Qwen3.5 hybrid, unwrapped baseline, all three penalties, exact repeats, zero unsafe reuse",
        "preparation": try JSONSerialization.jsonObject(with: JSONEncoder().encode(preparation)),
        "baselineText": text(baseline), "baselineFirstScores": first(baseline), "baselineUsage": baseline["usage"] ?? [:],
        "baselineFinishReason": choice(baseline)["finish_reason"] ?? "missing", "cases": results, "cacheStats": stats,
        "penaltyWindow": 20, "repeatedTokenID": repeatedID, "qualifiedPromptHistory": history,
        "originalPromptHistory": originalHistory, "emittedTokenID": emitted.ids[0],
        "interleavedText": text(interleaved), "restoredText": text(restored), "requestCount": 10]
      try JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys]).write(to: URL(fileURLWithPath: receipt))
      await host.shutdown()
    } catch { await host.shutdown(); throw error }
  }
}
