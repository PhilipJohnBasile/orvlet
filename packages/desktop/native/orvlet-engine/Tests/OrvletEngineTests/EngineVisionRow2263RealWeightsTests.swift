// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreGraphics
import CoreText
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import OrvletEngine

/// Real-weight proof for row 2263 (specs/orvlet-engine-vision.md, "Responses image input"). Names
/// its vision-model folder in an environment variable and prints a skip without it, so a machine
/// without the weights does not fail the suite.
@Suite(.serialized) struct EngineVisionRow2263RealWeightsTests {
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

  /// A solid blue square, drawn with CoreGraphics.
  private func square() -> Data {
    let space = CGColorSpace(name: CGColorSpace.sRGB)!
    let context = CGContext(data: nil, width: 256, height: 256, bitsPerComponent: 8, bytesPerRow: 0, space: space,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    context.setFillColor(CGColor(srgbRed: 0.06, green: 0.10, blue: 0.92, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: 256, height: 256))
    let image = context.makeImage()!
    let data = NSMutableData()
    let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(destination, image, nil)
    CGImageDestinationFinalize(destination)
    return data as Data
  }

  private func dataURL(_ data: Data) -> String { "data:image/png;base64," + data.base64EncodedString() }

  /// A vision model answers about a Responses `input_image` data URL in a user message and in a
  /// `function_call_output` (row 2263), where the engine previously refused image inputs with 400.
  @Test func responsesInputImageIsDescribed() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_VISION_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_VISION_FOLDER to a vision+tool SmolVLM/Qwen folder for row 2263")
      return
    }
    try await Self.withModel(folder) { port, id, _ in
      let url = self.dataURL(self.square())
      // A user message carrying an input_image data URL is embedded and described.
      let userMessage = try await Self.post(port, "/v1/responses", [
        "model": id, "store": false, "max_output_tokens": 48, "temperature": 0,
        "input": [[
          "role": "user", "content": [
            ["type": "input_text", "text": "What color is this image? One word."],
            ["type": "input_image", "image_url": url],
          ],
        ]],
      ])
      let userText = userMessage.json["output_text"] as? String
        ?? (((userMessage.json["output"] as? [[String: Any]])?.first?["content"] as? [[String: Any]])?.first?["text"] as? String) ?? ""
      print("ROW2263 user-message reply:", userText, "status:", userMessage.status,
        "error:", (userMessage.json["error"] as? [String: Any])?["message"] as? String ?? "none")
      #expect(userMessage.status == 200, "input_image in a user message is no longer refused with 400")
      #expect(userText.lowercased().contains("blue"), "the reply describes the input_image")

      // A function_call_output carrying an input_image is embedded and described.
      let outputFlow = try await Self.post(port, "/v1/responses", [
        "model": id, "store": false, "max_output_tokens": 64, "temperature": 0,
        "input": [
          ["role": "user", "content": "Fetch the image and tell me its color. One word."],
          ["type": "function_call", "call_id": "c1", "name": "fetch_image", "arguments": "{}"],
          ["type": "function_call_output", "call_id": "c1", "output": [
            ["type": "input_text", "text": "Here is the image."],
            ["type": "input_image", "image_url": url],
          ]],
        ],
      ])
      let outputText = outputFlow.json["output_text"] as? String
        ?? (((outputFlow.json["output"] as? [[String: Any]])?.first?["content"] as? [[String: Any]])?.first?["text"] as? String) ?? ""
      print("ROW2263 function_call_output reply:", outputText, "status:", outputFlow.status,
        "error:", (outputFlow.json["error"] as? [String: Any])?["message"] as? String ?? "none")
      #expect(outputFlow.status == 200, "input_image in a function_call_output is no longer refused with 400")
      #expect(outputText.lowercased().contains("blue"), "the reply describes the input_image in the tool output")
    }
  }
}
