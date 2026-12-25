// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Rows 3083 and 3084 on a real thinking Qwen. Names the folder in `ORVLET_ROW3083_QWEN_FOLDER` and
/// skips without it. Prints the reply fields so the receipt shows the committed control span.
@Suite(.serialized) struct ReasoningEarlyCloseRealModelRows3083To3084Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "5", count: 64)
  static let folder = ProcessInfo.processInfo.environment["ORVLET_ROW3083_QWEN_FOLDER"]

  private func post(_ port: UInt16, model: String, extra: [String: Any], prompt: String, maxTokens: Int) async throws -> [String: Any] {
    var body: [String: Any] = [
      "model": model, "temperature": 0, "max_tokens": maxTokens,
      "messages": [["role": "user", "content": prompt]],
    ]
    for (key, value) in extra { body[key] = value }
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    #expect(reply.status == 200, "\(String(decoding: reply.body, as: UTF8.self))")
    return (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
  }

  @Test func guidanceIsCommittedAtTheBudgetAndALoopConcludes() async throws {
    guard let folder = Self.folder else {
      print("skipped: set ORVLET_ROW3083_QWEN_FOLDER to a thinking Qwen folder")
      return
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "row3083-qwen", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let model = try #require(await host.models().first(where: { $0.kind == "chat" && $0.libraryFolderId == "row3083-qwen" })?.id)
    _ = try await host.load(model)
    var server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    // Row 3083: a short budget fires inside the open think block.
    let budgeted = try await post(port, model: model, extra: ["thinking_budget": 24],
      prompt: "What is 17 times 23? Think it through first.", maxTokens: 400)
    let message = ((budgeted["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
    let usage = budgeted["usage"] as? [String: Any]
    let reasoning = message["reasoning_content"] as? String ?? ""
    print("ROW3083 closed_by \(usage?["thinking_closed_by"] ?? "nil") model_thinking_tokens \(usage?["model_thinking_tokens"] ?? "nil")")
    print("ROW3083 reasoning tail: \(String(reasoning.suffix(160)).replacingOccurrences(of: "\n", with: "\\n"))")
    print("ROW3083 content: \(String((message["content"] as? String ?? "").prefix(120)).replacingOccurrences(of: "\n", with: "\\n"))")
    #expect(usage?["thinking_closed_by"] as? String == "thinking_budget")
    #expect(reasoning.contains("Considering the limited time by the user"), "the guidance streams as reasoning")
    #expect(!(message["content"] as? String ?? "").isEmpty, "the answer follows the committed span")

    // Row 3083 room rules: little room lowers the budget; no room leaves it unenforced. Neither is rejected.
    let lowered = try await post(port, model: model, extra: ["thinking_budget": 80],
      prompt: "What is 17 times 23? Think it through first.", maxTokens: 90)
    let loweredUsage = lowered["usage"] as? [String: Any]
    let loweredMessage = ((lowered["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
    print("ROW3083 lowered closed_by \(loweredUsage?["thinking_closed_by"] ?? "nil") model_thinking_tokens \(loweredUsage?["model_thinking_tokens"] ?? "nil") guidance \((loweredMessage["reasoning_content"] as? String ?? "").contains("Considering the limited time"))")
    let tight = try await post(port, model: model, extra: ["thinking_budget": 8],
      prompt: "What is 17 times 23? Think it through first.", maxTokens: 12)
    let tightUsage = tight["usage"] as? [String: Any]
    let tightMessage = ((tight["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
    print("ROW3083 unenforced closed_by \(tightUsage?["thinking_closed_by"] ?? "nil") guidance \((tightMessage["reasoning_content"] as? String ?? "").contains("Considering the limited time"))")
    #expect(loweredUsage?["thinking_closed_by"] as? String == "thinking_budget")
    #expect(tightUsage?["thinking_closed_by"] == nil)
    #expect(!(tightMessage["reasoning_content"] as? String ?? "").contains("Considering the limited time"))

    // Row 3084: induce a loop; conclude commits the span so the model still answers.
    let looping = try await post(port, model: model, extra: ["reasoning_loop": "conclude", "enable_thinking": true],
      prompt: "Count exactly how many prime numbers are below 5000. Work it out by hand and double check every "
        + "single step several times before you answer.", maxTokens: 4500)
    let loopMessage = ((looping["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
    let loopUsage = looping["usage"] as? [String: Any]
    print("ROW3084 closed_by \(loopUsage?["thinking_closed_by"] ?? "nil") model_thinking_tokens \(loopUsage?["model_thinking_tokens"] ?? "nil") finish \((looping["choices"] as? [[String: Any]])?.first?["finish_reason"] ?? "nil")")
    print("ROW3084 content: \(String((loopMessage["content"] as? String ?? "").prefix(120)).replacingOccurrences(of: "\n", with: "\\n"))")
    #expect(loopUsage?["thinking_closed_by"] as? String == "reasoning_loop")

    // Stop mode ends the same request with the length finish reason.
    let stopped = try await post(port, model: model, extra: ["reasoning_loop": "stop", "enable_thinking": true],
      prompt: "Count exactly how many prime numbers are below 5000. Work it out by hand and double check every "
        + "single step several times before you answer.", maxTokens: 4500)
    let stoppedChoice = (stopped["choices"] as? [[String: Any]])?.first
    let stoppedUsage = stopped["usage"] as? [String: Any]
    print("ROW3084 stop closed_by \(stoppedUsage?["thinking_closed_by"] ?? "nil") finish \(stoppedChoice?["finish_reason"] ?? "nil") model_thinking_tokens \(stoppedUsage?["model_thinking_tokens"] ?? "nil")")
    #expect(stoppedChoice?["finish_reason"] as? String == "length")
    #expect(stoppedUsage?["thinking_closed_by"] as? String == "reasoning_loop")
    await host.shutdown()
  }

  /// Row 3084's open clause: the loop guard also applies to a constrained request through the
  /// grammar-checked path. A JSON-schema request keeps thinking free and constrains only the answer,
  /// so the same loop prompt must still end the reasoning span with `reasoning_loop`.
  @Test func constrainedSchemaRequestStillConcludesALoop() async throws {
    guard let folder = Self.folder else {
      print("skipped: set ORVLET_ROW3083_QWEN_FOLDER to a thinking Qwen folder")
      return
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "row3084-qwen", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let model = try #require(await host.models().first(where: { $0.kind == "chat" && $0.libraryFolderId == "row3084-qwen" })?.id)
    _ = try await host.load(model)
    var server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    let schema: [String: Any] = [
      "type": "json_schema",
      "json_schema": [
        "name": "row3084_answer",
        "strict": true,
        "schema": [
          "type": "object",
          "properties": ["answer": ["type": "string"]],
          "required": ["answer"],
          "additionalProperties": false,
        ],
      ],
    ]
    let loopPrompt = "Count exactly how many prime numbers are below 7500. Work it out by hand and double check every "
      + "single step several times before you answer."
    let constrained = try await post(port, model: model, extra: [
      "reasoning_loop": "conclude", "enable_thinking": true, "response_format": schema,
    ], prompt: loopPrompt, maxTokens: 6000)
    let choice = (constrained["choices"] as? [[String: Any]])?.first
    let message = choice?["message"] as? [String: Any] ?? [:]
    let usage = constrained["usage"] as? [String: Any]
    print("ROW3084 constrained closed_by \(usage?["thinking_closed_by"] ?? "nil") model_thinking_tokens \(usage?["model_thinking_tokens"] ?? "nil") finish \(choice?["finish_reason"] ?? "nil")")
    let content = message["content"] as? String ?? ""
    print("ROW3084 constrained content: \(String(content.prefix(160)).replacingOccurrences(of: "\n", with: "\\n"))")
    #expect(usage?["thinking_closed_by"] as? String == "reasoning_loop")
    #expect(!content.isEmpty, "the constrained answer follows the committed reasoning span")
    let parsedJson = try? JSONSerialization.jsonObject(with: Data(content.utf8)) as? [String: Any]
    #expect((parsedJson?["answer"] as? String)?.isEmpty == false, "the post-close answer satisfies the JSON schema: \(content)")

    let constrainedStopped = try await post(port, model: model, extra: [
      "reasoning_loop": "stop", "enable_thinking": true, "response_format": schema,
    ], prompt: loopPrompt, maxTokens: 6000)
    let stoppedChoice = (constrainedStopped["choices"] as? [[String: Any]])?.first
    let stoppedUsage = constrainedStopped["usage"] as? [String: Any]
    print("ROW3084 constrained stop closed_by \(stoppedUsage?["thinking_closed_by"] ?? "nil") finish \(stoppedChoice?["finish_reason"] ?? "nil") model_thinking_tokens \(stoppedUsage?["model_thinking_tokens"] ?? "nil")")
    #expect(stoppedChoice?["finish_reason"] as? String == "length")
    #expect(stoppedUsage?["thinking_closed_by"] as? String == "reasoning_loop")
    await host.shutdown()
  }
}
