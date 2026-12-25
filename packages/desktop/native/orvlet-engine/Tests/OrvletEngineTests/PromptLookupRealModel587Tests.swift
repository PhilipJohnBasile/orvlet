// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 587: MLX prompt-lookup decoding (PLD) with real cached models
/// (specs/orvlet-engine-prompt-lookup-v153.md, "Verification").
/// Runs only when `ORVLET_ENGINE_TEST_MODEL_HOME` names a home whose Hugging Face cache already holds
/// `mlx-community/Llama-3.2-1B-Instruct-4bit` and/or `mlx-community/Qwen3-0.6B-4bit`; otherwise each
/// test says it skipped. It never downloads a model.
@Suite(.serialized) struct PromptLookupRealModel587Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "7", count: 64)
  static var home: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] }
  static let maximumTokens = 160
  /// Interleaved timing repetitions per case; medians are printed as observations only.
  static let timingRepetitions = 5

  // Original fixture text written for this test.
  static let passage = """
    The harbor town woke slowly every autumn morning. Fishing boats left the stone pier before \
    sunrise, and the bakery on the corner opened its shutters at six. By seven the market square \
    filled with crates of apples, baskets of bread and stacks of folded nets. Children walked to \
    the school above the lighthouse road, and the ferry to the island left at half past eight. \
    In the afternoon the wind turned west, the boats came home, and the town counted its catch \
    on the long wooden tables beside the harbor wall.
    """

  static let code = """
    def summarize(orders):
        total = 0
        count = 0
        for order in orders:
            if order["status"] == "paid":
                total += order["amount"]
                count += 1
        average = total / count if count else 0
        return {"total": total, "count": count, "average": average}
    """

  enum Case: String, CaseIterable {
    case copy, codeEdit = "code-edit", open

    var prompt: String {
      switch self {
      case .copy:
        "Here is a passage:\n\n\(PromptLookupRealModel587Tests.passage)\n\n"
          + "Repeat the passage above exactly, word for word. Output only the passage."
      case .codeEdit:
        "Here is a Python function:\n\n\(PromptLookupRealModel587Tests.code)\n\n"
          + "Rewrite the function with the variable `total` renamed to `running_sum`. Output only the complete code."
      case .open:
        "Name three primary colors."
      }
    }
  }

  private func host(_ home: String) -> EngineModelHost {
    var options = EngineOptions()
    options.home = home
    return EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
  }

  private func id(_ host: EngineModelHost, _ repository: String) async -> String? {
    await host.models().filter { $0.kind == "chat" }.first { $0.id == repository || $0.id.hasPrefix(repository + "/") }?.id
  }

  private func post(_ port: UInt16, _ object: [String: Any]) async throws -> (status: Int, json: [String: Any], text: String) {
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:],
      String(decoding: reply.body, as: UTF8.self))
  }

  private struct APIResult {
    let status: Int
    let text: String
    let finishReason: String?
    let usage: [String: Any]
    let raw: String
    var lookup: [String: Any]? { usage["speculative_decoding"] as? [String: Any] }
  }

  private func complete(_ port: UInt16, model: String, prompt: String) async throws -> APIResult {
    let reply = try await post(port, ["model": model, "messages": [["role": "user", "content": prompt]],
      "temperature": 0, "max_tokens": Self.maximumTokens])
    let choice = (reply.json["choices"] as? [[String: Any]])?.first
    return APIResult(status: reply.status, text: (choice?["message"] as? [String: Any])?["content"] as? String ?? "",
      finishReason: choice?["finish_reason"] as? String, usage: reply.json["usage"] as? [String: Any] ?? [:],
      raw: String(reply.text.prefix(600)))
  }

  private func stream(_ port: UInt16, model: String, prompt: String) async throws -> APIResult {
    let reply = try await post(port, ["model": model, "messages": [["role": "user", "content": prompt]],
      "temperature": 0, "max_tokens": Self.maximumTokens, "stream": true, "stream_options": ["include_usage": true]])
    let frames = reply.text.split(separator: "\n").filter { $0.hasPrefix("data: ") }.map { String($0.dropFirst(6)) }
    #expect(frames.last == "[DONE]", "\(reply.text.prefix(400))")
    let chunks = frames.dropLast().compactMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
    var text = "", finish: String?, usage: [String: Any] = [:]
    for chunk in chunks {
      if let value = chunk["usage"] as? [String: Any] { usage = value }
      guard let choice = (chunk["choices"] as? [[String: Any]])?.first else { continue }
      text += (choice["delta"] as? [String: Any])?["content"] as? String ?? ""
      if let reason = choice["finish_reason"] as? String { finish = reason }
    }
    return APIResult(status: reply.status, text: text, finishReason: finish, usage: usage, raw: String(reply.text.prefix(600)))
  }

  private static func request(_ prompt: String) -> LocalInferenceRequest {
    LocalInferenceRequest(messages: [LocalChatMessage(role: .user, content: prompt)], tools: [],
      toolChoice: .none, parallelTools: false, maxTokens: maximumTokens, temperature: 0)
  }

  private static func milliseconds(_ duration: Duration) -> Double {
    let parts = duration.components
    return Double(parts.seconds) * 1000 + Double(parts.attoseconds) / 1e15
  }

  /// The production generator on the loaded container, with PLD available or not.
  private func generate(_ container: ModelContainer, prompt: String, contextLimit: Int, promptLookup: Bool)
    async throws -> (completion: LocalChatCompletion, milliseconds: Double) {
    let request = Self.request(prompt)
    let clock = ContinuousClock.now
    let completion = try await container.perform { context in
      try await NativeAPIGeneration.generate(context: context, request: request, contextLimit: contextLimit,
        promptLookup: promptLookup, onSnapshot: { _ in })
    }
    return (completion, Self.milliseconds(clock.duration(to: .now)))
  }

  private struct ForcedRun: Sendable {
    let promptTokens: [Int]
    let target: [Int]
    let lookup: [Int]
    let telemetry: SpeculativeDecodingTelemetry?
  }

  /// The production lookup iterator on the real target, bypassing only the request-level eligibility
  /// gate, against ordinary greedy decoding. Tokens are compared through the first end token.
  private func forced(_ container: ModelContainer, prompt: String) async throws -> ForcedRun {
    let request = Self.request(prompt)
    return try await container.perform { context in
      let (userInput, _) = try NativeChatInput.userInput(configuration: context.configuration, request: request)
      let input = try await context.processor.prepare(input: userInput)
      let promptTokens = input.text.tokens.asArray(Int.self)
      var ends = context.configuration.eosTokenIds
      if let eos = context.tokenizer.eosTokenId { ends.insert(eos) }
      for token in context.configuration.extraEOSTokens {
        if let id = context.tokenizer.convertTokenToId(token) { ends.insert(id) }
      }
      let parameters = GenerateParameters(maxTokens: Self.maximumTokens, temperature: 0)
      var ordinary = try TokenIterator(input: input, model: context.model,
        cache: try context.model.newCache(parameters: parameters), parameters: parameters)
      var target = [Int]()
      while let token = ordinary.next() {
        target.append(token)
        if ends.contains(token) { break }
      }
      var speculative = try NativePromptLookupIterator.prepare(input: input, model: context.model,
        cache: try context.model.newCache(parameters: parameters), index: PromptLookupDraftIndex(history: promptTokens),
        parameters: parameters, components: .init())
      var lookup = [Int]()
      while let token = speculative.next() {
        lookup.append(token)
        if ends.contains(token) { break }
      }
      return ForcedRun(promptTokens: promptTokens, target: target, lookup: lookup,
        telemetry: speculative.speculativeDecodingTelemetry)
    }
  }

  private static func count(_ object: [String: Any]?, _ key: String) -> Int { object?[key] as? Int ?? -1 }

  /// `productionLookup`: whether this model's rendered chat prompt ends with an n-gram that recurs earlier,
  /// which the request-level gate requires before PLD engages without an original-text prediction.
  private func run(repository: String, productionLookup: Bool) async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    let host = host(home)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    guard let model = await id(host, repository) else {
      print("skipped: \(repository) is not in the test home")
      await host.shutdown()
      return
    }

    var acceptedProductionDrafts = 0
    for item in Case.allCases {
      let api = try await complete(port, model: model, prompt: item.prompt)
      #expect(api.status == 200, "\(api.raw)")
      let streamed = try await stream(port, model: model, prompt: item.prompt)
      #expect(streamed.status == 200, "\(streamed.raw)")

      let engine = await host.engine
      let container = try #require(await engine.container, "the API request loads the model")
      let selection = try #require(await engine.selection)

      let target = try await generate(container, prompt: item.prompt, contextLimit: selection.contextTokens,
        promptLookup: false)
      let lookup = try await generate(container, prompt: item.prompt, contextLimit: selection.contextTokens,
        promptLookup: true)
      let forcedRun = try await forced(container, prompt: item.prompt)
      let eligible = PromptLookupDraftIndex(history: forcedRun.promptTokens).lookup(maximum: 1) != nil

      // Greedy output is identical with and without PLD: target-only, direct PLD, API and streamed API.
      #expect(target.completion.promptLookupUsage == nil, "the target-only path reports no lookup counters")
      #expect(lookup.completion.text == target.completion.text, "[\(model) \(item.rawValue)] direct PLD text differs")
      #expect(lookup.completion.outputTokens == target.completion.outputTokens)
      #expect(lookup.completion.finishReason == target.completion.finishReason)
      #expect(api.text == target.completion.text, "[\(model) \(item.rawValue)] API text differs from target-only text")
      #expect(api.usage["completion_tokens"] as? Int == target.completion.outputTokens)
      #expect(api.finishReason == target.completion.finishReason)
      #expect(streamed.text == api.text, "[\(model) \(item.rawValue)] streamed text differs")
      #expect(streamed.usage["completion_tokens"] as? Int == target.completion.outputTokens)

      // Token-level verifier parity on the real target, independent of the request gate.
      #expect(forcedRun.lookup == forcedRun.target, "[\(model) \(item.rawValue)] verified lookup tokens differ from greedy tokens")
      let forcedTelemetry = try #require(forcedRun.telemetry)

      // Reporting follows the gate: counters exactly when PLD ran, never on the target-only path.
      #expect(eligible == productionLookup,
        "[\(model) \(item.rawValue)] production lookup eligibility \(eligible), expected \(productionLookup)")
      if eligible {
        let usage = try #require(lookup.completion.promptLookupUsage, "an eligible request runs PLD")
        #expect(api.lookup?["method"] as? String == "prompt-lookup", "\(api.usage)")
        #expect(streamed.lookup?["method"] as? String == "prompt-lookup", "\(streamed.usage)")
        #expect(Self.count(api.lookup, "accepted_tokens") == usage.acceptedTokens)
        #expect(Self.count(api.lookup, "proposed_tokens") == usage.proposedTokens)
        #expect(Self.count(api.lookup, "accepted_tokens") + Self.count(api.lookup, "rejected_tokens")
          == Self.count(api.lookup, "proposed_tokens"))
        #expect(Self.count(streamed.lookup, "accepted_tokens") == usage.acceptedTokens)
        #expect(api.usage["completion_tokens_details"] == nil)
        acceptedProductionDrafts += Self.count(api.lookup, "accepted_tokens")
        if item == .copy { #expect(Self.count(api.lookup, "accepted_tokens") > 0, "\(api.usage)") }
      } else {
        #expect(lookup.completion.promptLookupUsage == nil)
        #expect(api.lookup == nil, "\(api.usage)")
        #expect(streamed.lookup == nil, "\(streamed.usage)")
      }
      if item == .copy { #expect(forcedTelemetry.acceptedDraftTokenCount > 0) }

      // Interleaved repetitions (alternating order) on a shared machine; every repetition must also
      // reproduce the same greedy text.
      var targetTimes = [target.milliseconds], lookupTimes = [lookup.milliseconds]
      for repetition in 1..<Self.timingRepetitions {
        for lookupFirst in repetition % 2 == 0 ? [true, false] : [false, true] {
          let run = try await generate(container, prompt: item.prompt, contextLimit: selection.contextTokens,
            promptLookup: lookupFirst)
          #expect(run.completion.text == target.completion.text, "[\(model) \(item.rawValue)] repetition text differs")
          if lookupFirst { lookupTimes.append(run.milliseconds) } else { targetTimes.append(run.milliseconds) }
        }
      }
      func median(_ values: [Double]) -> Double {
        let sorted = values.sorted()
        return sorted.count % 2 == 1 ? sorted[sorted.count / 2] : (sorted[sorted.count / 2 - 1] + sorted[sorted.count / 2]) / 2
      }
      let targetMedian = median(targetTimes), lookupMedian = median(lookupTimes)
      let tokensPerSecond = { (milliseconds: Double) in
        milliseconds > 0 ? Double(target.completion.outputTokens) * 1000 / milliseconds : 0
      }
      let report: [String: Any] = [
        "model": model, "case": item.rawValue, "promptTokens": forcedRun.promptTokens.count,
        "productionEligible": eligible, "outputTokens": target.completion.outputTokens,
        "finish": target.completion.finishReason, "textsIdentical": lookup.completion.text == target.completion.text
          && api.text == target.completion.text && streamed.text == api.text,
        "apiSpeculativeDecoding": api.lookup ?? NSNull(), "streamSpeculativeDecoding": streamed.lookup ?? NSNull(),
        "timingRepetitions": Self.timingRepetitions,
        "medianTargetOnlyMs": (targetMedian * 10).rounded() / 10, "medianLookupMs": (lookupMedian * 10).rounded() / 10,
        "medianTargetOnlyTokensPerSecond": (tokensPerSecond(targetMedian) * 10).rounded() / 10,
        "medianLookupTokensPerSecond": (tokensPerSecond(lookupMedian) * 10).rounded() / 10,
        "medianSpeedup": lookupMedian > 0 ? (targetMedian / lookupMedian * 100).rounded() / 100 : 0,
        "forcedTokens": forcedRun.target.count, "forcedTokensIdentical": forcedRun.lookup == forcedRun.target,
        "forcedRounds": forcedTelemetry.roundCount, "forcedProposed": forcedTelemetry.draftTokenCount,
        "forcedAccepted": forcedTelemetry.acceptedDraftTokenCount, "forcedTargetCalls": forcedTelemetry.targetModelCallCount,
      ]
      let line = String(decoding: try JSONSerialization.data(withJSONObject: report, options: [.sortedKeys]), as: UTF8.self)
      print("[row-587] \(line)")
    }
    if productionLookup { #expect(acceptedProductionDrafts > 0, "[\(model)] no production lookup draft was accepted") }
    await host.shutdown()
  }

  /// The original-text prediction path (`prediction`, specs/speculative-edits.md) uses the same lookup
  /// iterator for any template: its counters stay in `completion_tokens_details` and the greedy text is
  /// the target-only text.
  @Test func originalTextPredictionKeepsGreedyOutputAndItsOwnCounters() async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    for repository in ["mlx-community/Qwen3-0.6B-4bit", "mlx-community/Llama-3.2-1B-Instruct-4bit"] {
      let host = host(home)
      let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host)
      try server.start()
      defer { try? server.stop() }
      let port = UInt16(try #require(server.endpoint?.port))
      guard let model = await id(host, repository) else {
        print("skipped: \(repository) is not in the test home")
        await host.shutdown()
        continue
      }
      let reply = try await post(port, ["model": model, "messages": [["role": "user", "content": Case.copy.prompt]],
        "temperature": 0, "max_tokens": Self.maximumTokens, "prediction": ["type": "content", "content": Self.passage]])
      #expect(reply.status == 200, "\(reply.text.prefix(600))")
      let text = ((reply.json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any])?["content"] as? String ?? ""
      let usage = reply.json["usage"] as? [String: Any] ?? [:]
      let details = usage["completion_tokens_details"] as? [String: Int]
      let engine = await host.engine
      let container = try #require(await engine.container)
      let selection = try #require(await engine.selection)
      let target = try await generate(container, prompt: Case.copy.prompt, contextLimit: selection.contextTokens,
        promptLookup: false)
      #expect(text == target.completion.text, "[\(model)] prediction changed the greedy text")
      #expect(usage["completion_tokens"] as? Int == target.completion.outputTokens)
      #expect((details?["accepted_prediction_tokens"] ?? 0) > 0, "\(usage)")
      #expect(usage["speculative_decoding"] == nil, "only the prediction counters are reported")
      print("[row-587-prediction] \(model) outputTokens=\(target.completion.outputTokens) identical=\(text == target.completion.text) details=\(details ?? [:])")
      await host.shutdown()
    }
  }

  @Test func llamaPromptLookupAcceptsDraftsWithIdenticalGreedyOutput() async throws {
    // The Llama 3 template's generation prompt ends with the header terminator and blank line that
    // also follow the system and user headers, so the request-level gate admits PLD.
    try await run(repository: "mlx-community/Llama-3.2-1B-Instruct-4bit", productionLookup: true)
  }

  @Test func qwen3PromptLookupKeepsGreedyOutputAndReportsOnlyWhenItRuns() async throws {
    // Qwen3 with thinking off ends its generation prompt with an empty think block that occurs nowhere
    // earlier, so single-turn chats take the target-only path; the forced lookup iterator still runs.
    try await run(repository: "mlx-community/Qwen3-0.6B-4bit", productionLookup: false)
  }
}
