// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Rows 2537 and 2543: `/v1/models` states each model's supported reasoning efforts and default, read from the model's own
/// chat template, so a client offers exactly the valid levels (specs/orvlet-engine-serving.md). The template reader runs
/// over several template shapes with no weights; the listing itself runs over a real GGUF library folder
/// (`ORVLET_ROW2537_QWEN3_FOLDER`, `ORVLET_ROW2537_MINICPM_FOLDER`) and prints a skip without them.
@Suite(.serialized) struct ReasoningEffortsRows2537And2543Tests {
  init() { MetalLibraryAnchor.register }
  static let token = String(repeating: "3", count: 64)

  private func controls(_ template: String) -> EngineReasoningControls? { EngineReasoningControls.read(template: template) }

  @Test func templatesDeclareExactlyTheirOwnLevels() throws {
    // A switch only: off is the one extra level; nothing is invented.
    #expect(controls("{% if enable_thinking is false %}<think></think>{% endif %}")?.supportedEfforts == ["none"])
    // Efforts the template names, in the fixed low-to-high order, whatever order the template mentions them.
    let efforts = try #require(controls("{% if reasoning_effort == 'high' %}a{% elif reasoning_effort == \"minimal\" %}b{% elif reasoning_effort == 'medium' %}c{% endif %}"))
    #expect(efforts.supportedEfforts == ["minimal", "medium", "high"])
    // Effort levels plus a switch: the levels, then none.
    let both = try #require(controls("{% if enable_thinking %}{% endif %}{% if reasoning_effort == 'low' %}{% elif reasoning_effort == 'high' %}{% endif %}"))
    #expect(both.supportedEfforts == ["low", "high", "none"])
    // A word that is not a quoted level is not a level.
    #expect(controls("{{ reasoning_effort }} highly reasoned")?.supportedEfforts == [])
    // No reasoning at all: nothing is advertised.
    #expect(controls("{{ messages }}") == nil)
  }

  @Test func theWireStatesTheDefaultToo() throws {
    let harmony = try #require(controls("Reasoning: {{ reasoning_effort | default('medium') }} {% if reasoning_effort == 'low' %}{% elif reasoning_effort == 'high' %}{% endif %}"))
    #expect(harmony.wire["default_effort"] as? String == "low")
    #expect(harmony.wire["default_enabled"] as? Bool == true)
    #expect(harmony.wire["supported_efforts"] as? [String] == ["low", "medium", "high"])
    let switchOnly = try #require(controls("{% if enable_thinking %}{% endif %}<think>"))
    #expect(switchOnly.wire["default_enabled"] as? Bool == false)
    #expect(switchOnly.wire["default_effort"] == nil)
  }

  @Test func theLiveListingReportsEachModelsOwnLevels() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let qwen = environment["ORVLET_ROW2537_QWEN3_FOLDER"], let mini = environment["ORVLET_ROW2537_MINICPM_FOLDER"] else {
      print("skipped: set ORVLET_ROW2537_QWEN3_FOLDER and ORVLET_ROW2537_MINICPM_FOLDER to GGUF folders")
      return
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "qwen3", path: qwen), .init(id: "minicpm", path: mini)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let reply = try await http(port, "GET", path: "/v1/models", token: Self.token, body: nil, contentType: nil)
    let text = String(decoding: reply.body, as: UTF8.self)
    print("[rows 2537/2543] \(text)")
    #expect(reply.status == 200, "\(text)")
    let data = try #require((try JSONSerialization.jsonObject(with: reply.body) as? [String: Any])?["data"] as? [[String: Any]])
    let qwenEntry = try #require(data.first { ($0["id"] as? String)?.contains("Qwen3-1.7B") == true }, "\(text)")
    let reasoning = try #require(qwenEntry["reasoning"] as? [String: Any], "Qwen3 declares enable_thinking: \(qwenEntry)")
    #expect(reasoning["supported_efforts"] as? [String] == ["none"])
    #expect(reasoning["default_enabled"] as? Bool == false)
    let miniEntry = data.first { ($0["id"] as? String)?.contains("MiniCPM5") == true }
    #expect(miniEntry != nil, "\(text)")
    // Whatever the MiniCPM5 template declares is exactly what the listing states (nothing is invented for it).
    let template = try #require(try GGUFModelMetadata.inspect(URL(fileURLWithPath: mini).appendingPathComponent("MiniCPM5-2B-Q8_0.gguf")).template)
    let expected = EngineReasoningControls.read(template: template)
    #expect((miniEntry?["reasoning"] as? [String: Any])?["supported_efforts"] as? [String] == expected?.supportedEfforts)
    await host.shutdown()
  }
}
