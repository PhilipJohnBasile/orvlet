// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Real-weight proof for row 2160 (specs/orvlet-engine-runtime-parity.md, "Custom and namespaced
/// tools"). Names its Qwen3-0.6B-4bit folder in an environment variable and prints a skip without
/// it, so a machine without the weights does not fail the suite.
@Suite(.serialized) struct EngineVisionRow2160RealWeightsTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "9", count: 64)

  /// Serves one real MLX checkpoint from a library folder and hands the body its port and model id.
  static func withModel(_ folder: String, _ body: (UInt16, String, EngineModelHost) async throws -> Void) async throws {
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
      try await body(UInt16(try #require(server.endpoint?.port)), id, host)
    } catch { await host.shutdown(); throw error }
    await host.shutdown()
  }

  static func post(_ port: UInt16, _ object: [String: Any]) async throws -> (status: Int, json: [String: Any], text: String) {
    let reply = try await http(port, "POST", path: "/v1/responses", token: token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    let text = String(decoding: reply.body, as: UTF8.self)
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:], text)
  }

  /// The `response.completed` event's `response` from a streamed reply, or nil.
  private static func completedResponse(_ text: String) -> [String: Any]? {
    for line in text.split(separator: "\n") where line.hasPrefix("data: ") {
      guard let object = try? JSONSerialization.jsonObject(with: Data(line.dropFirst(6).utf8)) as? [String: Any],
        object["type"] as? String == "response.completed", let response = object["response"] as? [String: Any] else { continue }
      return response
    }
    return nil
  }

  /// One forced tool call, retried with a little more sampling heat while the small model answers
  /// without calling. Each attempt is a real streamed request; the first that returns a tool call is
  /// returned. The engine's translation of that call is deterministic, so heat only helps the model
  /// choose to emit it — it does not change the item shape being proven.
  @discardableResult
  private static func forceCall(_ port: UInt16, id: String, tools: [Any], choice: Any,
    input: String, label: String) async throws -> (status: Int, text: String) {
    var last = (status: 0, text: "")
    for attempt in 0..<5 {
      let reply = try await post(port, [
        "model": id, "stream": true, "store": false, "max_output_tokens": 160,
        "temperature": Double(attempt) * 0.25, "tool_choice": choice, "tools": tools, "input": input,
      ])
      last = (reply.status, reply.text)
      if let response = completedResponse(reply.text),
        let output = response["output"] as? [[String: Any]],
        output.contains(where: { $0["type"] as? String == "custom_tool_call" || $0["type"] as? String == "function_call" }) {
        print("ROW2160 \(label) attempt \(attempt) made the call")
        return last
      }
      print("ROW2160 \(label) attempt \(attempt) got no tool call (status \(reply.status)); retrying")
    }
    return last
  }

  /// A Codex-style request carrying a freeform `apply_patch` custom tool and a namespaced function
  /// tool. Forcing each with `tool_choice` makes the real model emit the call; the reply must come
  /// back as a streamed `custom_tool_call` with raw text input and a `function_call` carrying the
  /// namespace, instead of the old refusal of custom tools.
  @Test func qwenStreamedCustomAndNamespacedTools() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN3_06B_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_QWEN3_06B_FOLDER to a Qwen3-0.6B-4bit folder for row 2160")
      return
    }
    try await Self.withModel(folder) { port, id, _ in
      let tools: [Any] = [
        ["type": "custom", "name": "apply_patch", "description": "Apply a unified diff patch to a file.",
          "format": ["type": "text"]],
        ["type": "namespace", "name": "files", "description": "File operations.", "tools": [
          ["type": "function", "name": "read", "description": "Read a file.",
            "parameters": ["type": "object", "properties": ["path": ["type": "string"]], "required": ["path"]]],
        ]],
      ]
      // Custom tool: the model fills the single `input` string; the engine answers a custom_tool_call.
      let custom = try await Self.forceCall(port, id: id, tools: tools,
        choice: ["type": "custom", "name": "apply_patch"],
        input: "Apply this patch to a.txt: add one newline at the end.", label: "custom")
      #expect(custom.text.contains("response.custom_tool_call_input.delta"), "a custom tool streams input deltas")
      #expect(custom.text.contains("response.custom_tool_call_input.done"))
      #expect(!custom.text.contains("response.function_call_arguments.delta"))
      let customResponse = try #require(Self.completedResponse(custom.text))
      let customOutput = try #require(customResponse["output"] as? [[String: Any]])
      let customItem = try #require(customOutput.first { $0["type"] as? String == "custom_tool_call" })
      #expect(customItem["name"] as? String == "apply_patch")
      #expect((customItem["input"] as? String)?.isEmpty == false, "the custom call carries raw text input")
      #expect(customItem["arguments"] == nil, "a custom_tool_call never carries arguments")

      // Namespaced function tool: the model calls the flat name; the engine answers a function_call
      // carrying the namespace and the declared name. Only the namespace tool is offered here, so a
      // required choice points the small model at exactly the one tool being proven.
      let namespaceTool: [Any] = [tools[1]]
      let namespaced = try await Self.forceCall(port, id: id, tools: namespaceTool,
        choice: "required",
        input: "Call the read tool to read the file at path notes.txt.", label: "namespaced")
      let namespacedResponse = try #require(Self.completedResponse(namespaced.text))
      let namespacedOutput = try #require(namespacedResponse["output"] as? [[String: Any]])
      let namespacedItem = try #require(namespacedOutput.first { $0["type"] as? String == "function_call" })
      #expect(namespacedItem["name"] as? String == "read", "the declared name, not the flat name")
      #expect(namespacedItem["namespace"] as? String == "files", "the function_call carries the namespace")
      #expect(namespacedItem["arguments"] != nil)
    }
  }
}
