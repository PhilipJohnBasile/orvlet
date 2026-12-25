// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreGraphics
import CoreText
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import OrvletEngine

/// Real-weight proof for row 2163 (specs/orvlet-engine-vision.md, "Images in tool results"). Names
/// its vision-model folder in an environment variable and prints a skip without it, so a machine
/// without the weights does not fail the suite.
@Suite(.serialized) struct EngineVisionRow2163RealWeightsTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "9", count: 64)

  /// Serves one real MLX checkpoint from a library folder and hands the body its port and model id.
  static func withModel(_ folder: String, _ body: (UInt16, String, EngineModelHost) async throws -> Void) async throws {
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "vision-fixture", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models().filter { $0.kind == "chat" && $0.libraryFolderId == "vision-fixture" }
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

  static func post(_ port: UInt16, _ path: String, _ object: [String: Any]) async throws -> (status: Int, json: [String: Any], text: String) {
    let reply = try await http(port, "POST", path: path, token: token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    let text = String(decoding: reply.body, as: UTF8.self)
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:], text)
  }

  /// A solid red square, drawn with CoreGraphics.
  private func square() -> Data {
    let space = CGColorSpace(name: CGColorSpace.sRGB)!
    let context = CGContext(data: nil, width: 256, height: 256, bitsPerComponent: 8, bytesPerRow: 0, space: space,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    context.setFillColor(CGColor(srgbRed: 0.92, green: 0.06, blue: 0.06, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: 256, height: 256))
    let image = context.makeImage()!
    let data = NSMutableData()
    let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(destination, image, nil)
    CGImageDestinationFinalize(destination)
    return data as Data
  }

  private func dataURL(_ data: Data) -> String { "data:image/png;base64," + data.base64EncodedString() }

  /// A vision model that answers about an image carried in a tool result (row 2163): the image is
  /// embedded in the prompt (hoisted into a user turn) and the next reply describes it.
  @Test func visionToolResultImageIsDescribed() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_VISION_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_VISION_FOLDER to a vision+tool SmolVLM/Qwen folder for row 2163")
      return
    }
    try await Self.withModel(folder) { port, id, _ in
      let png = self.square()
      // Anthropic flow: the user asks for the color, the assistant calls a tool, the tool result
      // carries the screenshot. The engine hoists the image into a user turn the template reads.
      let anthropic = try await Self.post(port, "/v1/messages", [
        "model": id, "max_tokens": 48, "temperature": 0,
        "messages": [
          ["role": "user", "content": "Use the screenshot tool, then tell me what color the screenshot is. One word."],
          ["role": "assistant", "content": [["type": "tool_use", "id": "t1", "name": "screenshot", "input": [:]]]],
          ["role": "user", "content": [["type": "tool_result", "tool_use_id": "t1", "content": [
            ["type": "text", "text": "Here is the screenshot."],
            ["type": "image", "source": ["type": "base64", "media_type": "image/png", "data": png.base64EncodedString()]],
          ]]]],
        ],
      ])
      let anthropicText = ((anthropic.json["content"] as? [[String: Any]])?.first?["text"] as? String) ?? ""
      print("ROW2163 Anthropic tool_result reply:", anthropicText, "status:", anthropic.status,
        "error:", (anthropic.json["error"] as? [String: Any])?["message"] as? String ?? "none")
      #expect(anthropic.status == 200)
      #expect(!anthropicText.isEmpty)
      #expect(anthropicText.lowercased().contains("red"), "the reply describes the image in the tool result")

      // OpenAI flow: the same screenshot arrives in a tool message.
      let openAI = try await Self.post(port, "/v1/chat/completions", [
        "model": id, "max_tokens": 48, "temperature": 0,
        "messages": [
          ["role": "user", "content": "Use the screenshot tool, then tell me what color the screenshot is. One word."],
          ["role": "assistant", "content": "", "tool_calls": [["id": "c1", "type": "function",
            "function": ["name": "screenshot", "arguments": "{}"]]]],
          ["role": "tool", "tool_call_id": "c1", "content": [
            ["type": "text", "text": "Here is the screenshot."],
            ["type": "image_url", "image_url": ["url": self.dataURL(png)]]]],
        ],
      ])
      let openAIText = (((openAI.json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any])?["content"] as? String) ?? ""
      print("ROW2163 OpenAI tool message reply:", openAIText, "status:", openAI.status,
        "error:", (openAI.json["error"] as? [String: Any])?["message"] as? String ?? "none")
      #expect(openAI.status == 200)
      #expect(openAIText.lowercased().contains("red"), "the reply describes the image in the tool message")
    }
  }
}
