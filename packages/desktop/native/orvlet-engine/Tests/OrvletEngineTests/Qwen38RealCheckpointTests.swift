// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Opt-in real-checkpoint acceptance for mlx-community/Qwen3.8-27B-4bit
/// (specs/orvlet-engine-qwen38-27b-mlx-4bit.md, "Acceptance"). It never downloads anything and skips
/// without its variables.
///
/// - `ORVLET_ENGINE_TEST_QWEN38_FOLDER`: the checkpoint folder, added read-only as a library folder (the
///   real folder, not a symbolic link). The engine host discovers it and loads it on the first chat request.
/// - `ORVLET_ENGINE_TEST_QWEN38_REFS`: the greedy references (qwen38/ref/make_refs.py output: 8 prompts with
///   thinking off and on, and two image prompts).
/// - `ORVLET_ENGINE_TEST_QWEN38_SORTED_REFS` (optional): the same prompts rendered with sorted tool-schema keys
///   (plain Jinja2), which is how the engine's template path renders tools.
/// - `ORVLET_ENGINE_TEST_QWEN38_IMAGES` (optional): the folder with the reference images (`chart.png`).
/// - `ORVLET_ENGINE_TEST_QWEN38_HOME` (optional): an empty home for the host; `ORVLET_ENGINE_TEST_QWEN38_RECEIPT`
///   (optional): where the JSON receipt is written.
@Suite(.serialized) struct Qwen38RealCheckpointTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "8", count: 64)
  static var environment: [String: String] { ProcessInfo.processInfo.environment }
  /// A greedy sequence may part from the reference only at or after this token, or at a step where the
  /// reference's own top-2 gap is at most one bfloat16 step of a logit below 64 (0.25).
  static let minimumDivergence = 64
  static let tieGap = 0.25

  static func json(_ path: String) throws -> [String: Any] {
    try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String: Any])
  }

  static func request(messages: [[String: Any]], tools: [[String: Any]]?, thinking: Bool, maxTokens: Int) throws
    -> LocalInferenceRequest {
    let chat = try messages.map { message -> LocalChatMessage in
      let roleText = try #require(message["role"] as? String)
      let role = try #require(LocalChatMessage.Role(rawValue: roleText))
      return LocalChatMessage(role: role, content: try #require(message["content"] as? String))
    }
    let definitions = try (tools ?? []).map { tool -> LocalToolDefinition in
      let function = try #require(tool["function"] as? [String: Any])
      return LocalToolDefinition(name: try #require(function["name"] as? String),
        description: function["description"] as? String ?? "",
        parameters: try JSONSerialization.data(withJSONObject: function["parameters"] ?? [:]))
    }
    var request = LocalInferenceRequest(messages: chat, tools: definitions, toolChoice: definitions.isEmpty ? .none : .auto,
      parallelTools: true, maxTokens: maxTokens, temperature: 0)
    request.thinking = thinking
    return request
  }

  /// The prompt ids the loaded model's own processor prepares for a request (the chat route's input).
  static func templateIDs(_ container: ModelContainer, _ request: LocalInferenceRequest) async throws -> [Int] {
    try await container.perform { context in
      let (input, _) = try NativeChatInput.userInput(configuration: context.configuration, request: request)
      return try await context.processor.prepare(input: input).text.tokens.asArray(Int.self)
    }
  }

  /// The ten largest first-step logits (float32) after one prefill of `prompt`, the lower id first on a tie.
  static func firstStep(_ container: ModelContainer, prompt: [Int]) async throws -> (top: [Int], logits: [Float]) {
    try await container.perform { context in
      let cache = try context.model.newCache(parameters: nil)
      let output = context.model(LMInput.Text(tokens: MLXArray(prompt.map(Int32.init))[.newAxis, .ellipsis]),
        cache: cache, state: nil)
      let values = output.logits[0, -1].asType(.float32).asArray(Float.self)
      var top: [Int] = []
      for index in values.indices where top.count < 10 || values[index] > values[top[top.count - 1]] {
        top.insert(index, at: top.firstIndex { values[index] > values[$0] } ?? top.count)
        if top.count > 10 { top.removeLast() }
      }
      return (top, top.map { values[$0] })
    }
  }

  static func divergence(_ a: [Int], _ b: [Int]) -> Int? {
    zip(a, b).enumerated().first { $0.element.0 != $0.element.1 }?.offset
      ?? (a.count == b.count ? nil : min(a.count, b.count))
  }

  static func chat(_ port: UInt16, _ body: [String: Any]) async throws -> [String: Any] {
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    var result = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
    result["httpStatus"] = reply.status
    return result
  }

  static func message(_ reply: [String: Any]) -> [String: Any] {
    ((reply["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
  }

  @Test func checkpointLoadsThroughTheVisionLoaderAndMatchesTheReference() async throws {
    guard let folder = Self.environment["ORVLET_ENGINE_TEST_QWEN38_FOLDER"],
      let refsPath = Self.environment["ORVLET_ENGINE_TEST_QWEN38_REFS"] else {
      print("skipped: set ORVLET_ENGINE_TEST_QWEN38_FOLDER and ORVLET_ENGINE_TEST_QWEN38_REFS")
      return
    }
    var receipt: [String: Any] = ["folder": folder, "refs": refsPath,
      "mlxEnableTF32": Self.environment["MLX_ENABLE_TF32"] ?? NSNull()]
    func write() throws {
      guard let path = Self.environment["ORVLET_ENGINE_TEST_QWEN38_RECEIPT"] else { return }
      try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys])
        .write(to: URL(fileURLWithPath: path))
    }
    var options = EngineOptions()
    options.home = Self.environment["ORVLET_ENGINE_TEST_QWEN38_HOME"] ?? "/nonexistent"
    options.libraryFolders = [EngineLibraryFolder(id: "qwen38", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    // Library listing and fit estimate, from metadata alone.
    let entry = try #require(await host.models(refresh: true).first {
      URL(fileURLWithPath: $0.path).standardizedFileURL.path == URL(fileURLWithPath: folder).standardizedFileURL.path
    }, "no catalog entry for \(folder)")
    receipt["catalog"] = ["id": entry.id, "kind": entry.kind, "format": entry.format, "readiness": entry.readiness,
      "capabilities": entry.capabilities ?? [], "contextTokens": entry.contextTokens ?? 0, "layers": entry.layers ?? 0,
      "kvHeads": entry.kvHeads ?? 0, "headSize": entry.headSize ?? 0, "kvBytesPerToken": entry.kvBytesPerToken ?? 0,
      "sizeBytes": entry.sizeBytes, "quantization": entry.quantization ?? ""] as [String: Any]
    #expect(entry.kind == "chat", "\(entry.readiness)")
    #expect(Set(entry.capabilities ?? []).isSuperset(of: ["text", "tools", "reasoning", "vision"]))
    #expect(entry.contextTokens == 262_144)
    #expect(entry.kvBytesPerToken == 65_536)
    try write()

    // The production path: a loopback chat request loads the checkpoint just in time and answers.
    let first = try await Self.chat(port, ["model": entry.id, "temperature": 0, "max_tokens": 32,
      "messages": [["role": "user", "content": "What is 2 plus 2? Answer with the number only."]]])
    receipt["firstChat"] = first
    #expect(first["httpStatus"] as? Int == 200, "\(first)")
    let firstContent = Self.message(first)["content"] as? String ?? ""
    #expect(firstContent.trimmingCharacters(in: .whitespacesAndNewlines) == "4", "\(first)")

    let engine = await host.engine
    let container = try #require(await engine.container, "the chat request loads the model")
    let selection = try #require(await engine.selection)
    let eosIDs = await container.perform { $0.configuration.eosTokenIds.sorted() }
    let toolFormat = await container.perform { $0.configuration.toolCallFormat.map { "\($0)" } ?? "" }
    receipt["loaded"] = ["loader": selection.loader.rawValue, "contextTokens": selection.contextTokens,
      "weightsBytes": selection.weightsBytes, "kvBytesPerToken": selection.kvBytesPerToken,
      "eosTokenIds": eosIDs, "toolCallFormat": toolFormat] as [String: Any]
    #expect(selection.loader == .vision)
    #expect(selection.kvBytesPerToken == 65_536)
    #expect(Set(eosIDs).isSuperset(of: [248_044, 248_046]))
    try write()

    let refs = try Self.json(refsPath)
    let sorted = try Self.environment["ORVLET_ENGINE_TEST_QWEN38_SORTED_REFS"].map(Self.json)
    let sortedCases = Dictionary(((sorted?["cases"] as? [[String: Any]]) ?? []).compactMap { c in
      (c["id"] as? String).map { ($0, c) } }, uniquingKeysWith: { a, _ in a })
    var cases: [[String: Any]] = []
    for reference in try #require(refs["cases"] as? [[String: Any]]) {
      let id = try #require(reference["id"] as? String)
      let promptIDs = try #require(reference["prompt_ids"] as? [Int])
      let expected = try #require(reference["greedy_ids"] as? [Int])
      let gaps = reference["top2_logit_gap_per_step"] as? [Double] ?? []
      let thinking = try #require(reference["enable_thinking"] as? Bool)
      let tools = reference["tools"] as? [[String: Any]]
      var record: [String: Any] = ["id": id, "promptTokens": promptIDs.count, "referenceGreedyCount": expected.count]

      // The chat route's own rendering of the same conversation.
      let rendered = try await Self.templateIDs(container, try Self.request(
        messages: try #require(reference["messages"] as? [[String: Any]]), tools: tools, thinking: thinking, maxTokens: 128))
      record["templateIDsEqualReference"] = rendered == promptIDs
      if let sortedPrompt = sortedCases[id]?["prompt_ids"] as? [Int], tools != nil {
        record["templateIDsEqualSortedToolRender"] = rendered == sortedPrompt
        #expect(rendered == sortedPrompt, "\(id): the tool render differs from the sorted-key render")
      } else if tools == nil {
        #expect(rendered == promptIDs, "\(id): template ids differ (first at \(Self.divergence(rendered, promptIDs) ?? -1))")
      }

      // Greedy decoding through the host's normal request path on the reference's literal prompt ids.
      let (run, _) = try await EngineBenchmark.measure(host: host, model: entry.id, messages: [], maxTokens: 128,
        qualificationTokenIDs: true, qualificationInputTokenIDs: promptIDs)
      let produced = try #require(run.qualificationTokenIDs)
      let divergence = Self.divergence(produced, expected)
      let gap = divergence.flatMap { $0 < gaps.count ? gaps[$0] : nil }
      record["engineGreedyCount"] = produced.count
      record["engineFinishReason"] = run.tokenIdentityFinishReason ?? ""
      record["greedyIDsEqual"] = produced == expected
      record["firstDivergence"] = divergence ?? NSNull()
      record["referenceGapAtDivergence"] = gap ?? NSNull()
      if divergence != nil { record["engineIDs"] = produced }
      if let divergence {
        #expect(divergence >= Self.minimumDivergence || (gap ?? .infinity) <= Self.tieGap,
          "\(id): parts from the reference at \(divergence) where its top-2 gap is \(gap ?? -1)")
      }
      if tools != nil, rendered != promptIDs {
        let (own, _) = try await EngineBenchmark.measure(host: host, model: entry.id, messages: [], maxTokens: 128,
          qualificationTokenIDs: true, qualificationInputTokenIDs: rendered)
        let ownIDs = try #require(own.qualificationTokenIDs)
        record["engineRenderGreedyIDsEqualReference"] = ownIDs == expected
        record["engineRenderFirstDivergence"] = Self.divergence(ownIDs, expected) ?? NSNull()
      }

      // First-step logits against the reference's top 10 (one prefill of the same ids).
      let reference10 = (reference["first_step_top10_logits"] as? [[String: Any]]) ?? []
      let step = try await Self.firstStep(container, prompt: promptIDs)
      let referenceValues = Dictionary(uniqueKeysWithValues: reference10.compactMap { item in
        (item["id"] as? Int).flatMap { id in (item["logit"] as? Double).map { (id, $0) } } })
      record["firstStepTop10"] = step.top
      record["firstStepTop10EqualsReference"] = step.top == reference10.compactMap { $0["id"] as? Int }
      record["firstStepMaxAbsLogitDifference"] = zip(step.top, step.logits)
        .compactMap { id, value in referenceValues[id].map { abs(Double(value) - $0) } }.max() ?? NSNull()
      cases.append(record)
      receipt["cases"] = cases
      try write()
      print("[qwen38-real] \(id): template \(rendered == promptIDs) greedy \(produced == expected) divergence \(divergence.map(String.init) ?? "none")")
    }
    let thinkingOff = cases.filter { ($0["id"] as? String)?.hasSuffix("-nothink") == true }
    receipt["summary"] = ["greedyIdentical": cases.filter { $0["greedyIDsEqual"] as? Bool == true }.count,
      "thinkingOffIdentical": thinkingOff.filter { $0["greedyIDsEqual"] as? Bool == true }.count, "cases": cases.count]
    #expect(cases.count == 16)

    // A structured tool call through the chat route.
    if let tool = (refs["cases"] as? [[String: Any]])?.first(where: { $0["id"] as? String == "p7-tools-nothink" }) {
      let messages = tool["messages"] as? [[String: Any]] ?? []
      let tools = tool["tools"] as? [[String: Any]] ?? []
      let reply = try await Self.chat(port, ["model": entry.id, "temperature": 0, "max_tokens": 128,
        "messages": messages, "tools": tools])
      receipt["toolCall"] = reply
      let calls = Self.message(reply)["tool_calls"] as? [[String: Any]] ?? []
      let function = calls.first?["function"] as? [String: Any]
      let arguments = (function?["arguments"] as? String).flatMap {
        try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: String] }
      #expect(function?["name"] as? String == "get_weather", "\(reply)")
      #expect(arguments == ["city": "Paris", "unit": "celsius"], "\(reply)")
    }

    // An image prompt through the chat route.
    if let images = Self.environment["ORVLET_ENGINE_TEST_QWEN38_IMAGES"] {
      let png = try Data(contentsOf: URL(fileURLWithPath: images).appendingPathComponent("chart.png"))
      let reply = try await Self.chat(port, ["model": entry.id, "temperature": 0, "max_tokens": 256,
        "messages": [["role": "user", "content": [
          ["type": "image_url", "image_url": ["url": "data:image/png;base64," + png.base64EncodedString()]],
          ["type": "text", "text": "Look at this bar chart. Which region has the highest value and what is it? Then list every region with its value."],
        ]]]])
      receipt["image"] = reply
      let text = Self.message(reply)["content"] as? String ?? ""
      #expect(text.contains("South") && text.contains("87"), "\(reply)")
    }
    try write()
  }
}
