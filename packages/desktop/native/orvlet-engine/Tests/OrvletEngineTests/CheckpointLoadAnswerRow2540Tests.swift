// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2540: a quantized checkpoint (MLX nvfp4, Model Optimizer or compressed-tensors NVFP4/FP8) loads
/// in the engine and answers a prompt. Names the folder in `ORVLET_ROW2540_FOLDER` and skips without it;
/// prints the outcome so a receipt shows what loaded and what the engine refused.
@Suite(.serialized) struct CheckpointLoadAnswerRow2540Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "7", count: 64)
  static let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2540_FOLDER"]

  @Test func theCheckpointLoadsAndAnswers() async throws {
    guard let folder = Self.folder else {
      print("skipped: set ORVLET_ROW2540_FOLDER to a quantized checkpoint folder")
      return
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "row2540", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let model = await host.models().first(where: { $0.libraryFolderId == "row2540" })?.id else {
      print("ROW2540 not admitted: the engine did not list \(URL(fileURLWithPath: folder).lastPathComponent) as a model")
      Issue.record("the checkpoint was not admitted")
      await host.shutdown()
      return
    }
    do { _ = try await host.load(model) } catch {
      print("ROW2540 load refused: \(error)")
      Issue.record("load refused: \(error)")
      await host.shutdown()
      return
    }
    var server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    // A non-thinking answer first (a thinking model stops inside its reasoning at a small token cap and proves nothing); a model
    // that always reasons refuses that request, so it is asked again with thinking on and room to finish.
    func ask(thinking: Bool, maxTokens: Int) async throws -> (status: Int, text: String) {
      let body: [String: Any] = ["model": model, "temperature": 0, "max_tokens": maxTokens,
        "chat_template_kwargs": ["enable_thinking": thinking],
        "messages": [["role": "user", "content": "What is the capital of France? Answer in one word."]]]
      let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
        body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
      let json = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
      let message = ((json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
      return (reply.status, (message["content"] as? String ?? "") + " " + (message["reasoning_content"] as? String ?? ""))
    }
    var answer = try await ask(thinking: false, maxTokens: 64)
    if answer.status == 400 { answer = try await ask(thinking: true, maxTokens: 2048) }
    print("ROW2540 status \(answer.status) answer: \(answer.text.replacingOccurrences(of: "\n", with: "\\n"))")
    #expect(answer.status == 200)
    #expect(answer.text.lowercased().contains("paris"), "the answer names Paris: \(answer.text)")
    await host.shutdown()
  }
}
