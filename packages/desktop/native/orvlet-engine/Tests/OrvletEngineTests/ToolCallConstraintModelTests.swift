// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Constrained tool calls with real Qwen3 MLX models (specs/orvlet-engine-structured-output.md,
/// "Constrained tool calls on MLX"). Runs only when `ORVLET_ENGINE_TEST_MODEL_HOME` names a home whose
/// Hugging Face cache already holds the models; nothing is downloaded. Each model is sampled at
/// temperature 1 with the constraint, then (for comparison only, not asserted) without it.
@Suite(.serialized) struct ToolCallConstraintModelTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "9", count: 64)
  static var home: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] }
  static var samples: Int { Int(ProcessInfo.processInfo.environment["ORVLET_TOOL_CONSTRAINT_SAMPLES"] ?? "") ?? 20 }

  nonisolated(unsafe) static let weatherSchema: [String: Any] = [
    "type": "object",
    "properties": [
      "city": ["type": "string", "minLength": 1, "maxLength": 30],
      "unit": ["enum": ["celsius", "fahrenheit"]],
      "days": ["type": "integer", "minimum": 1, "maximum": 7],
    ],
    "required": ["city", "unit", "days"],
    "additionalProperties": false,
  ]

  nonisolated(unsafe) static let tools: [[String: Any]] = [
    ["type": "function", "function": ["name": "get_forecast", "description": "Weather forecast for a city.", "strict": true,
      "parameters": weatherSchema]],
    ["type": "function", "function": ["name": "get_time", "description": "Current time in a time zone.",
      "parameters": ["type": "object", "properties": ["zone": ["type": "string"]], "required": ["zone"]]]],
  ]

  /// An independent check of the forecast schema, written without the engine's validator.
  static func conforms(_ name: String, _ arguments: String) -> String? {
    guard let object = (try? JSONSerialization.jsonObject(with: Data(arguments.utf8))) as? [String: Any] else { return "not an object" }
    switch name {
    case "get_forecast":
      guard Set(object.keys) == ["city", "unit", "days"] else { return "keys \(object.keys.sorted())" }
      guard let city = object["city"] as? String, (1...30).contains(city.unicodeScalars.count) else { return "city" }
      guard let unit = object["unit"] as? String, ["celsius", "fahrenheit"].contains(unit) else { return "unit" }
      guard let days = object["days"] as? NSNumber, CFGetTypeID(days) != CFBooleanGetTypeID(),
        days.doubleValue == days.doubleValue.rounded(), (1...7).contains(days.intValue) else { return "days" }
      return nil
    case "get_time":
      return object["zone"] is String ? nil : "zone"
    default:
      return "undeclared tool \(name)"
    }
  }

  private func post(_ port: UInt16, _ object: [String: Any]) async throws -> (status: Int, text: String) {
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, String(decoding: reply.body, as: UTF8.self))
  }

  struct Tally: CustomStringConvertible {
    var calls = 0, text = 0, failures: [String] = [], reasoningWithCallSyntax = 0, tokens = 0
    var description: String {
      "\(calls) valid calls, \(text) text answers, \(failures.count) failures, \(reasoningWithCallSyntax) reasonings with call syntax, \(tokens) tokens"
    }
  }

  private func sample(_ id: String, port: UInt16, thinking: Bool, count: Int) async throws -> Tally {
    var tally = Tally()
    for index in 0..<count {
      let reply = try await post(port, ["model": id, "temperature": 1, "max_tokens": thinking ? 2048 : 300,
        "chat_template_kwargs": ["enable_thinking": thinking], "tools": Self.tools, "tool_choice": "auto",
        "messages": [["role": "user", "content": "I'm travelling to Lisbon. Get me the forecast for the next few days, in the unit Europeans use."]]])
      guard reply.status == 200 else { tally.failures.append("sample \(index): \(reply.status) \(reply.text.prefix(300))"); continue }
      let answer = (try? JSONSerialization.jsonObject(with: Data(reply.text.utf8))) as? [String: Any] ?? [:]
      tally.tokens += (answer["usage"] as? [String: Any])?["completion_tokens"] as? Int ?? 0
      let message = ((answer["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
      let reasoning = (message["reasoning_content"] as? String) ?? (message["reasoning"] as? String) ?? ""
      if reasoning.contains("<tool_call>") { tally.reasoningWithCallSyntax += 1 }
      let calls = message["tool_calls"] as? [[String: Any]] ?? []
      if calls.isEmpty { tally.text += 1; continue }
      for call in calls {
        let function = call["function"] as? [String: Any] ?? [:]
        let name = function["name"] as? String ?? ""
        if let problem = Self.conforms(name, function["arguments"] as? String ?? "") {
          tally.failures.append("sample \(index): \(name) \(problem): \(function["arguments"] ?? "")")
        } else { tally.calls += 1 }
      }
    }
    return tally
  }

  private func run(_ repository: String) async throws {
    guard let home = Self.home else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME to run real-model tool-call constraint tests")
      return
    }
    var options = EngineOptions()
    options.home = home
    options.modelsDirectory = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODELS_DIRECTORY"]
    options.promptReuse = true
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let id = await host.models().filter({ $0.kind == "chat" }).first(where: { $0.id == repository || $0.id.hasPrefix(repository + "/")
      || $0.id == "orvlet/" + repository.replacingOccurrences(of: "/", with: "--") })?.id else {
      print("skipped: \(repository) is not in \(home)")
      return
    }
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    _ = try await host.load(id)
    let port = UInt16(try #require(server.endpoint?.port))
    let count = Self.samples
    for thinking in [false, true] {
      let started = Date()
      let constrained = try await sample(id, port: port, thinking: thinking, count: thinking ? max(1, count / 4) : count)
      let seconds = Date().timeIntervalSince(started)
      print("[tool-constraint] \(id) thinking \(thinking) constrained: \(constrained) in \(String(format: "%.1f", seconds)) s")
      for failure in constrained.failures { print("[tool-constraint] failure: \(failure)") }
      #expect(constrained.failures.isEmpty, "\(id) thinking \(thinking): \(constrained.failures)")
      #expect(constrained.reasoningWithCallSyntax == 0)
      #expect(constrained.calls > 0, "\(id) thinking \(thinking) made no call")
    }
    // The unconstrained baseline, for the receipt only.
    ToolCallConstraint.disabledForComparison.value = true
    defer { ToolCallConstraint.disabledForComparison.value = false }
    let started = Date()
    let baseline = try await sample(id, port: port, thinking: false, count: count)
    print("[tool-constraint] \(id) thinking false unconstrained baseline: \(baseline) in \(String(format: "%.1f", Date().timeIntervalSince(started))) s")
    for failure in baseline.failures { print("[tool-constraint] baseline failure: \(failure)") }
    ToolCallConstraint.disabledForComparison.value = false
    await host.shutdown()
  }

  @Test func qwen3SmallConstrainedToolCalls() async throws {
    try await run("mlx-community/Qwen3-0.6B-4bit")
  }

  /// The `qwen3_5` XML family (row 1471): `<function=…>` `<parameter=…>` calls constrained the same way.
  @Test func qwen35SmallConstrainedXMLToolCalls() async throws {
    try await run("Qwen/Qwen3.5-0.8B")
  }

  @Test func qwen3EightBillionConstrainedToolCalls() async throws {
    guard ProcessInfo.processInfo.environment["ORVLET_TOOL_CONSTRAINT_8B"] == "1" else {
      print("skipped: set ORVLET_TOOL_CONSTRAINT_8B=1 to sample mlx-community/Qwen3-8B-4bit")
      return
    }
    try await run("mlx-community/Qwen3-8B-4bit")
  }
}
