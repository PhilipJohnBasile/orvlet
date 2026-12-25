// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing

@testable import OrvletEngine

@Suite struct MiniCPMToolCallsRow2551Tests {
  private let tools = [
    LocalToolDefinition(name: "bash", description: "run", parameters: Data(
      #"{"type":"object","properties":{"command":{"type":"string"},"timeout":{"type":"integer"},"verbose":{"type":"boolean"}}}"#.utf8)),
    LocalToolDefinition(name: "read", description: "read", parameters: Data(
      #"{"type":"object","properties":{"path":{"type":"string"},"lines":{"type":"array"}}}"#.utf8)),
  ]

  @Test func testParsesTypedParametersAndCDATA() throws {
    let text = "Running it.<function name=\"bash\"><param name=\"command\"><![CDATA[echo \"a<b\" && ls\nwc]]></param><param name=\"timeout\">30</param><param name=\"verbose\">true</param></function>"
    let split = MiniCPMToolCalls.split(text, tools: tools)
    #expect(split.text == "Running it.")
    #expect(split.malformed == 0)
    let call = try #require(split.calls.first)
    #expect(call.name == "bash")
    let object = try #require(JSONSerialization.jsonObject(with: Data(call.arguments.utf8)) as? [String: Any])
    #expect(object["command"] as? String == "echo \"a<b\" && ls\nwc")
    #expect(object["timeout"] as? Int == 30)
    #expect(object["verbose"] as? Bool == true)
  }

  @Test func testSeveralCallsAndUndeclaredToolIsNotACall() {
    let text = "<function name=\"read\"><param name=\"path\">a.txt</param></function><function name=\"rm\"><param name=\"path\">/</param></function><function name=\"read\"><param name=\"path\">b.txt</param><param name=\"lines\">[1,2]</param></function>"
    let split = MiniCPMToolCalls.split(text, tools: tools)
    #expect(split.calls.map(\.name) == ["read", "read"])
    #expect(split.malformed == 1, "an undeclared tool is rejected, never dispatched")
  }

  @Test func testUnterminatedCallIsMalformed() {
    let split = MiniCPMToolCalls.split("<function name=\"bash\"><param name=\"command\">ls", tools: tools)
    #expect(split.calls.isEmpty)
    #expect(split.malformed == 1)
  }

  @Test func testVisibleTextHidesSpansAndPartialOpeners() {
    #expect(MiniCPMToolCalls.visibleText("Hello <fun") == "Hello ")
    #expect(MiniCPMToolCalls.visibleText("Hello <function name=\"ba") == "Hello ")
    #expect(MiniCPMToolCalls.visibleText("a < b") == "a < b")
  }

  @Test func testStreamingFilterHoldsSplitMarkersAndCollectsSpans() {
    var filter = MiniCPMToolCallFilter()
    var shown = ""
    for chunk in ["Sure. <fu", "nction name=\"read\"><param na", "me=\"path\">x</param></func", "tion> done"] {
      shown += filter.append(chunk)
    }
    shown += filter.finish()
    #expect(shown == "Sure.  done")
    #expect(filter.spans.count == 1)
    #expect(MiniCPMToolCalls.parse(span: filter.spans[0], tools: tools)?.name == "read")
  }
}
