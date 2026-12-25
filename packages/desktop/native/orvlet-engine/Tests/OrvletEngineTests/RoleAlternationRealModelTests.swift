// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Role alternation on a real MLX checkpoint whose template requires it (specs/orvlet-engine.md,
/// "Role alternation"). `ORVLET_ENGINE_TEST_ALTERNATION_MODEL` names a model folder already on this
/// Mac (for example `~/.orvlet/models/mlx-community--gemma-3-270m-it-4bit`); its parent is added as a
/// read-only library folder. Without it the test says it skipped. It never downloads a model.
@Suite(.serialized) struct RoleAlternationRealModelTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "6", count: 64)

  private func chat(_ port: UInt16, model: String, _ messages: [[String: String]], stream: Bool = false) async throws
    -> (status: Int, json: [String: Any], raw: String) {
    var body: [String: Any] = ["model": model, "messages": messages, "temperature": 0, "max_tokens": 16]
    if stream { body["stream"] = true }
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    let json = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
    return (reply.status, json, String(decoding: reply.body.prefix(800), as: UTF8.self))
  }

  @Test func templateThatRequiresAlternationAnswersAdjacentRolesAndRefusesTheRestWith400() async throws {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_ALTERNATION_MODEL"] else {
      print("skipped: set ORVLET_ENGINE_TEST_ALTERNATION_MODEL to an MLX model folder whose template requires alternation")
      return
    }
    let folder = URL(fileURLWithPath: (path as NSString).expandingTildeInPath).standardizedFileURL
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [EngineLibraryFolder(id: "alternation", path: folder.deletingLastPathComponent().path)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let entry = try #require(await host.models().first {
      $0.location.resolvingSymlinksInPath().standardizedFileURL.path == folder.resolvingSymlinksInPath().path
    }, "the model folder is listed")

    // What Orvlet's agent sends: its skills/reminder message, then the user's own message.
    let adjacentUsers = [["role": "system", "content": "You are a helpful assistant."],
      ["role": "user", "content": "<system-reminder>Skills: none.</system-reminder>"],
      ["role": "user", "content": "Say hello."]]
    let users = try await chat(port, model: entry.id, adjacentUsers)
    #expect(users.status == 200, "\(users.raw)")
    let usage = users.json["usage"] as? [String: Any]
    let streamed = try await chat(port, model: entry.id, adjacentUsers, stream: true)
    #expect(streamed.status == 200, "\(streamed.raw)")

    let adjacentSystems = [["role": "system", "content": "You are a helpful assistant."],
      ["role": "system", "content": "Answer in one word."], ["role": "user", "content": "Say hello."]]
    let systems = try await chat(port, model: entry.id, adjacentSystems)
    #expect(systems.status == 200, "\(systems.raw)")

    // The token utility renders the same merged conversation generation used.
    let template = try await http(port, "POST", path: "/apply-template", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: ["model": entry.id, "messages": adjacentUsers]),
      contentType: "application/json")
    #expect(template.status == 200, "\(String(decoding: template.body.prefix(400), as: UTF8.self))")
    let rendered = (try? JSONSerialization.jsonObject(with: template.body) as? [String: Any]) ?? [:]
    #expect(rendered["tokens"] as? Int == usage?["prompt_tokens"] as? Int, "\(rendered) \(usage ?? [:])")
    #expect((rendered["prompt"] as? String)?.contains("Skills: none.</system-reminder>\n\nSay hello.") == true,
      "\(rendered["prompt"] ?? "")")

    // No adjacent roles to merge, still rejected: a final 400, streamed or not, never a 502.
    let assistantFirst = [["role": "system", "content": "You are a helpful assistant."],
      ["role": "assistant", "content": "Hello."], ["role": "user", "content": "Say hello."]]
    for stream in [false, true] {
      let rejected = try await chat(port, model: entry.id, assistantFirst, stream: stream)
      #expect(rejected.status == 400, "\(rejected.raw)")
      let error = rejected.json["error"] as? [String: Any]
      #expect(error?["code"] as? String == "chat_template_rejected", "\(rejected.raw)")
      #expect((error?["message"] as? String)?.contains("Conversation roles must alternate") == true, "\(rejected.raw)")
    }
    let rejectedTemplate = try await http(port, "POST", path: "/apply-template", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: ["model": entry.id, "messages": assistantFirst]),
      contentType: "application/json")
    let templateError = ((try? JSONSerialization.jsonObject(with: rejectedTemplate.body) as? [String: Any])?["error"]) as? [String: Any]
    #expect(rejectedTemplate.status == 400 && templateError?["code"] as? String == "chat_template_rejected",
      "\(String(decoding: rejectedTemplate.body.prefix(400), as: UTF8.self))")

    // Its template renders no tools (specs/orvlet-engine.md, `supports_tools`): the listing says so,
    // and a request with tools is refused instead of reaching a template that would drop them.
    #expect(try await toolSupport(port, model: entry.id) == (listed: false, ollama: false))
    let withTools = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: ["model": entry.id, "max_tokens": 8, "messages": [["role": "user", "content": "Read a.txt"]],
        "tools": [["type": "function", "function": ["name": "Read", "description": "Reads a file.",
          "parameters": ["type": "object", "properties": ["path": ["type": "string"]], "required": ["path"]]]]]]),
      contentType: "application/json")
    let toolsError = ((try? JSONSerialization.jsonObject(with: withTools.body) as? [String: Any])?["error"]) as? [String: Any]
    #expect(withTools.status == 400, "\(String(decoding: withTools.body.prefix(400), as: UTF8.self))")
    #expect((toolsError?["message"] as? String)?.contains("does not support tool calls") == true)
    #expect(toolsError?["code"] as? String == "tools_unsupported", "\(toolsError ?? [:])")
  }

  /// `supports_tools` from `/v1/models` and `tools` in `/api/show` capabilities.
  private func toolSupport(_ port: UInt16, model: String) async throws -> (listed: Bool?, ollama: Bool?) {
    let models = try await http(port, "GET", path: "/v1/models", token: Self.token)
    let data = ((try? JSONSerialization.jsonObject(with: models.body) as? [String: Any])?["data"]) as? [[String: Any]] ?? []
    let listed = data.first { $0["id"] as? String == model }?["supports_tools"] as? Bool
    let show = try await http(port, "POST", path: "/api/show", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: ["model": model]), contentType: "application/json")
    let capabilities = ((try? JSONSerialization.jsonObject(with: show.body) as? [String: Any])?["capabilities"]) as? [String]
    return (listed, capabilities.map { $0.contains("tools") })
  }

  /// `ORVLET_ENGINE_TEST_TOOLS_MODEL` names an MLX model folder whose template renders tools (for
  /// example `~/.orvlet/models/mlx-community--Qwen3-0.6B-4bit`); it reports tool support before and
  /// after its first load.
  @Test func toolAwareTemplateReportsToolSupportLoadedOrNot() async throws {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_TOOLS_MODEL"] else {
      print("skipped: set ORVLET_ENGINE_TEST_TOOLS_MODEL to an MLX model folder whose template renders tools")
      return
    }
    let folder = URL(fileURLWithPath: (path as NSString).expandingTildeInPath).standardizedFileURL
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [EngineLibraryFolder(id: "tools", path: folder.deletingLastPathComponent().path)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let entry = try #require(await host.models().first {
      $0.location.resolvingSymlinksInPath().standardizedFileURL.path == folder.resolvingSymlinksInPath().path
    })
    #expect(try await toolSupport(port, model: entry.id) == (listed: true, ollama: true), "before the first load")
    let reply = try await chat(port, model: entry.id, [["role": "user", "content": "Say hi."]])
    #expect(reply.status == 200, "\(reply.raw)")
    #expect(try await toolSupport(port, model: entry.id) == (listed: true, ollama: true), "loaded")
  }
}
