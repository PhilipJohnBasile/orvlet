// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Real-weight proof for row 2637 (specs/orvlet-engine-vision.md, "Live image resolution"). Names a
/// vision checkpoint folder (Qwen3.5-0.8B) in `ORVLET_ROW2637_VISION_FOLDER` and prints a skip without it.
/// The ceiling is changed through `EngineModelHost.configure` on the running server, as Main does.
@Suite(.serialized) struct EngineImageResolutionRow2637RealWeightsTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "5", count: 64)

  private func count(_ port: UInt16, model: String, png: Data) async throws -> Int {
    let body: [String: Any] = ["model": model, "messages": [["role": "user", "content": [
      ["type": "image", "source": ["type": "base64", "media_type": "image/png", "data": png.base64EncodedString()]],
      ["type": "text", "text": "What color is this image?"],
    ]]]]
    let reply = try await http(port, "POST", path: "/v1/messages/count_tokens", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    let text = String(decoding: reply.body, as: UTF8.self)
    #expect(reply.status == 200, "\(text)")
    let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any], Comment(rawValue: text))
    return try #require(json["input_tokens"] as? Int, Comment(rawValue: text))
  }

  private func promptTokens(_ port: UInt16, model: String, png: Data) async throws -> Int {
    let body: [String: Any] = ["model": model, "max_tokens": 4, "temperature": 0, "messages": [["role": "user", "content": [
      ["type": "image_url", "image_url": ["url": visionDataURL(png)]],
      ["type": "text", "text": "What color is this image?"],
    ]]]]
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    let text = String(decoding: reply.body, as: UTF8.self)
    #expect(reply.status == 200, "\(text)")
    let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any], Comment(rawValue: text))
    let usage = try #require(json["usage"] as? [String: Any], Comment(rawValue: text))
    return try #require(usage["prompt_tokens"] as? Int, Comment(rawValue: text))
  }

  @Test func changingTheCeilingWhileTheServerRunsChangesTheNextRequestsTokenCounts() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2637_VISION_FOLDER"] else {
      print("skipped: set ORVLET_ROW2637_VISION_FOLDER to a vision checkpoint (Qwen3.5-0.8B)"); return
    }
    defer { try? EngineImageLimits.setModelPixels(EngineImageLimits.defaultModelPixels) }
    try EngineImageLimits.setModelPixels(EngineImageLimits.defaultModelPixels)
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "vision-fixture", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let id = try #require(await host.models().first { $0.kind == "chat" && $0.libraryFolderId == "vision-fixture" }?.id)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    _ = try await host.load(id)
    let port = UInt16(try #require(server.endpoint?.port))
    let png = visionTestImage(width: 2400, height: 1600, text: "HELLO")

    let counted = try await count(port, model: id, png: png)
    let served = try await promptTokens(port, model: id, png: png)
    print("ROW2637 default ceiling \(EngineImageLimits.modelPixels): count_tokens \(counted), prompt_tokens \(served)")

    var next = await host.options
    next.imageMaxPixels = 262_144
    try await host.configure(next)
    let loweredCount = try await count(port, model: id, png: png)
    let loweredServed = try await promptTokens(port, model: id, png: png)
    print("ROW2637 ceiling 262144: count_tokens \(loweredCount), prompt_tokens \(loweredServed)")
    #expect(loweredCount < counted && loweredServed < served, "fewer pixels reach the model, so fewer image tokens")
    #expect(loweredCount == loweredServed, "count_tokens and the served prompt agree")

    next.imageMaxPixels = nil
    try await host.configure(next)
    let restored = try await count(port, model: id, png: png)
    print("ROW2637 restored ceiling \(EngineImageLimits.modelPixels): count_tokens \(restored)")
    #expect(restored == counted, "restoring the default restores the count")
    await host.shutdown()
  }
}
