// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Overlong prompts (specs/orvlet-engine.md, "Overlong prompts"). The real-weight test runs with
/// `ORVLET_ENGINE_TEST_LIBRARY_FOLDER` pointing at a folder holding Qwen3-0.6B-4bit.
@Suite(.serialized) struct ContextOverflowWireTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "6", count: 64)

  @Test func overflowCarriesSizesAndMapsToTheClientForms() throws {
    #expect(throws: CoreFailure.self) { _ = try LocalAPIRequest.outputTokens(requested: 16, promptTokens: 900, contextTokens: 512) }
    do { _ = try LocalAPIRequest.outputTokens(requested: nil, promptTokens: 900, contextTokens: 512) } catch let failure as CoreFailure {
      #expect(failure.promptTokens == 900 && failure.contextTokens == 512)
      #expect(LocalModelServer.status(for: failure) == 400)
      #expect(LocalModelServer.wireCode(for: failure) == "context_length_exceeded")
      #expect(LocalModelServer.message(for: failure, anthropic: true) == "prompt is too long: 900 tokens > 512 maximum")
      #expect(LocalModelServer.message(for: failure).contains("900") && !LocalModelServer.message(for: failure).hasPrefix("prompt is too long"))
      #expect(LocalModelServer.errorCode(for: failure) == "context_too_large")
    }
    let other = CoreFailure(code: "context_too_large", message: "m")
    #expect(LocalModelServer.message(for: other, anthropic: true) == "m")
    #expect(LocalModelServer.wireCode(for: CoreFailure(code: "invalid_input", message: "m")) == nil)
  }

  private func post(_ port: UInt16, _ path: String, _ object: [String: Any]) async throws -> (status: Int, text: String, json: [String: Any]) {
    let reply = try await http(port, "POST", path: path, token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, String(decoding: reply.body, as: UTF8.self),
      (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:])
  }

  @Test func anOverlongPromptIsRefusedInTheClientFormsOnEveryRoute() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_LIBRARY_FOLDER with Qwen3-0.6B-4bit"); return
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "overflow-fixture", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let id = try #require(await host.models().first { $0.kind == "chat" && $0.libraryFolderId == "overflow-fixture" }?.id)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    _ = try await host.load(id, profile: NativeLoadProfile(context: .tokens(512)))
    let port = UInt16(try #require(server.endpoint?.port))
    let long = String(repeating: "The red fox runs across the wide green field. ", count: 200)
    let messages: [[String: Any]] = [["role": "user", "content": long]]
    for stream in [false, true] {
      let chat = try await post(port, "/v1/chat/completions", ["model": id, "messages": messages, "stream": stream, "max_tokens": 8])
      let error = try #require(chat.json["error"] as? [String: Any], "\(chat.text)")
      print("chat stream=\(stream): \(chat.status) \(chat.text)")
      #expect(chat.status == 400 && error["code"] as? String == "context_length_exceeded" && error["type"] as? String == "invalid_request_error")

      let responses = try await post(port, "/v1/responses", ["model": id, "input": long, "stream": stream, "max_output_tokens": 8])
      let responseError = try #require(responses.json["error"] as? [String: Any], "\(responses.text)")
      print("responses stream=\(stream): \(responses.status) \(responses.text)")
      #expect(responses.status == 400 && responseError["code"] as? String == "context_length_exceeded")

      let completions = try await post(port, "/v1/completions", ["model": id, "prompt": long, "stream": stream, "max_tokens": 8])
      let completionError = try #require(completions.json["error"] as? [String: Any], "\(completions.text)")
      print("completions stream=\(stream): \(completions.status) \(completions.text)")
      #expect(completions.status == 400 && completionError["code"] as? String == "context_length_exceeded")

      let messagesReply = try await post(port, "/v1/messages", ["model": id, "messages": messages, "stream": stream, "max_tokens": 8])
      let anthropic = try #require(messagesReply.json["error"] as? [String: Any], "\(messagesReply.text)")
      print("messages stream=\(stream): \(messagesReply.status) \(messagesReply.text)")
      let text = try #require(anthropic["message"] as? String)
      #expect(messagesReply.status == 400 && messagesReply.json["type"] as? String == "error")
      #expect(anthropic["type"] as? String == "invalid_request_error")
      #expect(text.range(of: #"^prompt is too long: \d+ tokens > 512 maximum$"#, options: .regularExpression) != nil, "\(text)")
    }
    let ok = try await post(port, "/v1/chat/completions",
      ["model": id, "messages": [["role": "user", "content": "Say hi."]], "max_tokens": 8, "temperature": 0])
    #expect(ok.status == 200, "a short prompt still answers: \(ok.text)")
    await host.shutdown()
  }
}
