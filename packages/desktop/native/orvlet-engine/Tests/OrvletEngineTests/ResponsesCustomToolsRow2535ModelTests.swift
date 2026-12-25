// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Real-weight proof for row 2535: the Responses endpoint accepts a freeform custom tool (a
/// Codex-style `apply_patch`) whose `format` grammar is described to the model, and answers its call
/// with a `custom_tool_call` item carrying raw `input` (specs/orvlet-engine-runtime-parity.md,
/// "Custom and namespaced tools"). Skips without the Qwen3-0.6B-4bit folder.
@Suite(.serialized) struct ResponsesCustomToolsRow2535ModelTests {
  static let token = String(repeating: "7", count: 64)
  static let grammar = "start: begin_patch line+ end_patch\nline: /.*\\n/"

  /// The translated `tools` entry the model is offered for the patch tool.
  static func patchTool() -> [String: Any] {
    ["type": "custom", "name": "apply_patch",
      "description": "Apply a unified diff patch to a file.",
      "format": ["type": "grammar", "syntax": "lark", "definition": grammar]]
  }

  /// Serves one real MLX checkpoint from a library folder and hands the body its port and model id.
  static func withModel(_ folder: String, _ body: (UInt16, String) async throws -> Void) async throws {
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "text-fixture", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models().filter { $0.kind == "chat" && $0.libraryFolderId == "text-fixture" }
    guard let id = models.first?.id else { Issue.record("the fixture model was not admitted: \(folder)"); return }
    let server = LocalModelServer(responder: host, port: 0, accessToken: token)
    try server.start()
    defer { try? server.stop() }
    do {
      _ = try await host.load(id)
      try await body(UInt16(try #require(server.endpoint?.port)), id)
    } catch { await host.shutdown(); throw error }
    await host.shutdown()
  }

  static func post(_ port: UInt16, _ object: [String: Any]) async throws -> (status: Int, text: String) {
    let reply = try await http(port, "POST", path: "/v1/responses", token: token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, String(decoding: reply.body, as: UTF8.self))
  }

  /// The `response.completed` event's `response` from a streamed reply, or nil.
  static func completedResponse(_ text: String) -> [String: Any]? {
    for line in text.split(separator: "\n") where line.hasPrefix("data: ") {
      guard let object = try? JSONSerialization.jsonObject(with: Data(line.dropFirst(6).utf8)) as? [String: Any],
        object["type"] as? String == "response.completed", let response = object["response"] as? [String: Any] else { continue }
      return response
    }
    return nil
  }

  /// The grammar reaches the model as description text (not a constraint), and every accepted
  /// format shape is understood while an incomplete one is refused.
  @Test func grammarIsDescribedNotEnforced() throws {
    let translated = try ResponsesAPI.translate(["model": "m", "store": false, "input": "edit", "tools": [Self.patchTool()]])
    let functions = try #require(translated.body["tools"] as? [[String: Any]])
    let description = try #require((functions.first?["function"] as? [String: Any])?["description"] as? String)
    #expect(description.contains("lark"), "the syntax is named to the model")
    #expect(description.contains(Self.grammar), "the definition is described to the model")
    #expect(description.contains("not enforced"))
    #expect(translated.toolBindings["apply_patch"]?.custom == true, "the call comes back as a custom_tool_call")
  }

  /// The real model answers a streamed request carrying the grammar-described patch tool with a
  /// `custom_tool_call` whose `input` is raw text and which never carries JSON `arguments`.
  @Test func qwenAnswersGrammarDescribedPatchTool() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN3_06B_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_QWEN3_06B_FOLDER to a Qwen3-0.6B-4bit folder for row 2535")
      return
    }
    try await Self.withModel(folder) { port, id in
      var last = ""
      for attempt in 0..<5 {
        let reply = try await Self.post(port, [
          "model": id, "stream": true, "store": false, "max_output_tokens": 200,
          "temperature": Double(attempt) * 0.25,
          "tool_choice": ["type": "custom", "name": "apply_patch"],
          "tools": [Self.patchTool()],
          "input": "Apply this patch to a.txt: add one newline at the end of the file.",
        ])
        last = reply.text
        #expect(reply.status == 200)
        if let response = Self.completedResponse(reply.text),
          let output = response["output"] as? [[String: Any]],
          let item = output.first(where: { $0["type"] as? String == "custom_tool_call" }) {
          print("ROW2535 patch tool answered on attempt \(attempt)")
          #expect(reply.text.contains("response.custom_tool_call_input.delta"))
          #expect(reply.text.contains("response.custom_tool_call_input.done"))
          #expect(!reply.text.contains("response.function_call_arguments.delta"))
          #expect(item["name"] as? String == "apply_patch")
          #expect((item["input"] as? String)?.isEmpty == false, "the custom call carries the raw patch text")
          #expect(item["arguments"] == nil, "a custom_tool_call never carries arguments")
          return
        }
        print("ROW2535 attempt \(attempt) made no custom call; retrying with more heat")
      }
      Issue.record("no custom_tool_call in five real requests; last stream: \(last.suffix(600))")
    }
  }
}
