import Foundation
import Testing

@testable import OrvletEngine

/// Row 2545: deferred tools stay out of the prompt until a tool_reference names them
/// (specs/orvlet-engine-deferred-tools.md).
@Suite struct DeferredToolsRow2545Tests {
  private func tool(_ index: Int, deferred: Bool, anthropic: Bool) -> [String: Any] {
    let schema: [String: Any] = ["type": "object", "properties": [
      "path": ["type": "string", "description": String(repeating: "Path argument for tool \(index). ", count: 6)],
      "mode": ["type": "string", "enum": ["read", "write", "append"]]], "required": ["path"]]
    let description = String(repeating: "Does operation \(index) on the workspace. ", count: 8)
    var item: [String: Any]
    if anthropic { item = ["name": "tool_\(index)", "description": description, "input_schema": schema] }
    else { item = ["type": "function", "function": ["name": "tool_\(index)", "description": description, "parameters": schema]] }
    if deferred { item["defer_loading"] = true }
    return item
  }

  private func request(deferred: Bool, anthropic: Bool, referencing: [String] = [], count: Int = 40) throws -> LocalAPIRequest {
    let tools = (0..<count).map { tool($0, deferred: deferred, anthropic: anthropic) }
    var messages: [[String: Any]] = [["role": "user", "content": "Use the tools."]]
    if !referencing.isEmpty {
      let refs = referencing.map { ["type": "tool_reference", "tool_name": $0] as [String: Any] }
      if anthropic {
        messages += [["role": "assistant", "content": [["type": "tool_use", "id": "toolu_1", "name": "tool_0", "input": ["path": "a"]]]],
          ["role": "user", "content": [["type": "tool_result", "tool_use_id": "toolu_1", "content": refs]]]]
      } else {
        messages += [["role": "assistant", "content": NSNull(), "tool_calls": [["id": "call_1", "type": "function",
          "function": ["name": "tool_0", "arguments": "{\"path\":\"a\"}"]]]],
          ["role": "tool", "tool_call_id": "call_1", "content": refs]]
      }
    }
    let body: [String: Any] = ["model": "m", "messages": messages, "tools": tools]
    return try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: body), anthropic: anthropic)
  }

  /// The characters the chat template receives as `tools`.
  private func promptToolChars(_ request: LocalAPIRequest) throws -> Int {
    let wire = try request.inference.enabledTools.map { try $0.wire }
    return try JSONSerialization.data(withJSONObject: wire).count
  }

  @Test func unreferencedDeferredToolsStayOutOfThePrompt() throws {
    for anthropic in [true, false] {
      let eager = try request(deferred: false, anthropic: anthropic)
      let lazy = try request(deferred: true, anthropic: anthropic)
      #expect(eager.inference.enabledTools.count == 40)
      #expect(lazy.inference.enabledTools.isEmpty)
      #expect(try promptToolChars(lazy) == 2)  // "[]"
      #expect(try promptToolChars(eager) > 20_000)
    }
  }

  @Test func referencedToolsExpandWithFullSchemaAndShrinkThePrompt() throws {
    for anthropic in [true, false] {
      let eager = try request(deferred: false, anthropic: anthropic, referencing: ["tool_7"])
      let lazy = try request(deferred: true, anthropic: anthropic, referencing: ["tool_7", "tool_21"])
      #expect(lazy.inference.enabledTools.map(\.name) == ["tool_7", "tool_21"])
      let expanded = try #require(lazy.inference.enabledTools.first)
      let eagerTool = try #require(eager.inference.enabledTools.first { $0.name == "tool_7" })
      #expect(expanded.parameters == eagerTool.parameters && expanded.description == eagerTool.description)
      let full = try promptToolChars(eager), small = try promptToolChars(lazy)
      print("row2545 anthropic=\(anthropic) eager=\(full) chars deferred=\(small) chars")
      #expect(small * 10 < full, "two of forty expanded must be far smaller than all forty")
      // The reference is kept in the history as a short text note.
      #expect(lazy.inference.messages.last?.content.contains("Tool loaded: tool_7") == true)
    }
  }

  @Test func unknownReferencesAreRefused() throws {
    for anthropic in [true, false] {
      #expect(throws: LocalAPIInputError.self) { _ = try request(deferred: true, anthropic: anthropic, referencing: ["missing_tool"]) }
    }
  }

  @Test func namedChoiceOfAnUnexpandedDeferredToolIsRefused() throws {
    let tools = (0..<3).map { tool($0, deferred: $0 > 0, anthropic: false) }
    let body: [String: Any] = ["messages": [["role": "user", "content": "x"]], "tools": tools,
      "tool_choice": ["type": "function", "function": ["name": "tool_2"]]]
    #expect(throws: LocalAPIInputError.self) {
      _ = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: body), anthropic: false)
    }
  }
}
