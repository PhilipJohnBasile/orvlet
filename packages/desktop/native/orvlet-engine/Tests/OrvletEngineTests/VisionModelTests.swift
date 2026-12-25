// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Image input with a real MLX vision model (specs/orvlet-engine-vision.md). Runs only when
/// `ORVLET_ENGINE_TEST_VISION_HOME` names a home whose Hugging Face cache holds
/// `mlx-community/SmolVLM2-500M-Video-Instruct-mlx`; otherwise it says it skipped.
@Suite(.serialized) struct VisionModelTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "7", count: 64)
  static let model = "mlx-community/SmolVLM2-500M-Video-Instruct-mlx"

  private func post(_ port: UInt16, _ path: String, _ object: [String: Any]) async throws -> (status: Int, json: [String: Any]) {
    let reply = try await http(port, "POST", path: path, token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:])
  }

  @Test func describesARedSquare() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_VISION_HOME"] else {
      print("skipped: set ORVLET_ENGINE_TEST_VISION_HOME to run the real vision model test")
      return
    }
    var options = EngineOptions()
    options.home = home
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let entry = try #require(await host.models().first { $0.id == Self.model }, "\(Self.model) is not in \(home)")
    #expect(entry.kind == "chat")
    #expect(entry.capabilities?.contains("vision") == true)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    let listing = try await http(port, path: "/v1/models", token: Self.token)
    let models = (try JSONSerialization.jsonObject(with: listing.body) as? [String: Any])?["data"] as? [[String: Any]] ?? []
    #expect((models.first { $0["id"] as? String == Self.model }?["capabilities"] as? [String])?.contains("vision") == true)

    let png = visionTestImage(width: 384, height: 384, text: "ORVLET")
    let question = "What color is the background of this image? Answer with one word."
    let openAI = try await post(port, "/v1/chat/completions", [
      "model": Self.model, "temperature": 0, "max_tokens": 24,
      "messages": [["role": "user", "content": [
        ["type": "image_url", "image_url": ["url": visionDataURL(png)]],
        ["type": "text", "text": question],
      ]]],
    ])
    let openAIText = (((openAI.json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any])?["content"] as? String) ?? ""
    print("vision answer (OpenAI):", openAIText, "usage:", openAI.json["usage"] ?? "none")
    #expect(openAI.status == 200)
    #expect(openAIText.lowercased().contains("red"))

    let anthropic = try await post(port, "/v1/messages", [
      "model": Self.model, "temperature": 0, "max_tokens": 48,
      "messages": [["role": "user", "content": [
        ["type": "image", "source": ["type": "base64", "media_type": "image/png", "data": png.base64EncodedString()]],
        ["type": "text", "text": "Describe this image in one sentence, naming its main color."],
      ]]],
    ])
    let anthropicText = ((anthropic.json["content"] as? [[String: Any]])?.first?["text"] as? String) ?? ""
    print("vision answer (Anthropic):", anthropicText)
    #expect(anthropic.status == 200)
    #expect(anthropicText.lowercased().contains("red"))

    // A blue image gets a different answer, so the model reads the pixels.
    let blue = visionTestImage(width: 384, height: 384, red: 0.05, green: 0.1, blue: 0.9, text: nil)
    let other = try await post(port, "/v1/chat/completions", [
      "model": Self.model, "temperature": 0, "max_tokens": 24,
      "messages": [["role": "user", "content": [
        ["type": "image_url", "image_url": ["url": visionDataURL(blue)]],
        ["type": "text", "text": question],
      ]]],
    ])
    let blueText = (((other.json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any])?["content"] as? String) ?? ""
    print("vision answer (blue):", blueText)
    #expect(blueText.lowercased().contains("blue"))

    // A video (specs/orvlet-engine-vision.md, "Video input"): solid red frames.
    let clip = try await videoTestClip(seconds: 2, fps: 4)
    let video = try await post(port, "/v1/chat/completions", [
      "model": Self.model, "temperature": 0, "max_tokens": 32,
      "messages": [["role": "user", "content": [
        ["type": "video_url", "video_url": ["url": videoDataURL(clip)]],
        ["type": "text", "text": "What color fills this video? Answer with one word."],
      ]]],
    ])
    let videoText = (((video.json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any])?["content"] as? String) ?? ""
    print("vision answer (video):", videoText, "usage:", video.json["usage"] ?? "none", video.status == 200 ? "" : "\(video.json)")
    #expect(video.status == 200)
    #expect(videoText.lowercased().contains("red"))

    // The token utilities render the same video with the same frame plan (review H1): the rendered
    // prompt has exactly the prompt tokens the chat request reported.
    let rendered = try await post(port, "/apply-template", [
      "model": Self.model,
      "messages": [["role": "user", "content": [
        ["type": "video_url", "video_url": ["url": videoDataURL(clip)]],
        ["type": "text", "text": "What color fills this video? Answer with one word."],
      ]]],
    ])
    print("apply-template (video) tokens:", rendered.json["tokens"] ?? "none", rendered.status == 200 ? "" : "\(rendered.json)")
    #expect(rendered.status == 200)
    #expect(rendered.json["tokens"] as? Int == (video.json["usage"] as? [String: Any])?["prompt_tokens"] as? Int)

    // A remote URL is refused without loading anything new.
    let remote = try await post(port, "/v1/chat/completions", [
      "model": Self.model, "messages": [["role": "user", "content": [
        ["type": "image_url", "image_url": ["url": "https://example.com/a.png"]]]]],
    ])
    #expect(remote.status == 400)
    await host.shutdown()
  }
}
