// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import OrvletEngine

/// Row 2530: a conversation with an image continues from the engine's SSD prompt cache after the
/// host is gone, reuses its image prefix and answers faster than the cold turn. Names a real Gemma 4
/// vision folder in `ORVLET_ROW2530_VISION_FOLDER` and skips without it.
@Suite(.serialized) struct ImageConversationSSDCacheRow2530Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "3", count: 64)
  static let sessionKey = "row-2530-image-session"
  static let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2530_VISION_FOLDER"]

  private static let png: Data = {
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
  }()

  private func square() -> Data { Self.png }

  private func dataURL(_ data: Data) -> String { "data:image/png;base64," + data.base64EncodedString() }

  private func messages(assistant: String? = nil, followUp: String? = nil, image: Bool = true) -> [[String: Any]] {
    var content: [[String: Any]] = []
    if image {
      content.append(["type": "image_url", "image_url": ["url": dataURL(square())]])
    }
    content.append(["type": "text", "text": "What color fills this image? Answer with one word."])
    var list: [[String: Any]] = [["role": "system", "content": "Answer in one word."], ["role": "user", "content": content]]
    if let assistant { list.append(["role": "assistant", "content": assistant]) }
    if let followUp { list.append(["role": "user", "content": followUp]) }
    return list
  }

  private func makeHost(state: URL) throws -> EngineModelHost {
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "row2530-vision", path: Self.folder!)]
    options.promptReuse = true
    options.stateDirectory = state.path
    options.automaticPromptCachePersistence = true
    return EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
  }

  private func load(_ host: EngineModelHost) async -> String? {
    await host.models().first(where: { $0.kind == "chat" && $0.libraryFolderId == "row2530-vision" })?.id
  }

  private func post(_ port: UInt16, model: String, messages: [[String: Any]], maxTokens: Int,
    image: Bool = true) async throws -> (status: Int, cached: Int, text: String, milliseconds: Double) {
    let body: [String: Any] = [
      "model": model, "temperature": 0, "max_tokens": maxTokens,
      "prompt_cache_key": Self.sessionKey, "orvlet_prompt_cache_eligible": true, "messages": messages,
    ]
    let clock = ContinuousClock()
    let start = clock.now
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    let end = clock.now
    let elapsed = end - start
    let milliseconds = Double(elapsed.components.seconds) * 1000 + Double(elapsed.components.attoseconds) / 1e15
    let json = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
    let message = ((json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
    let usage = json["usage"] as? [String: Any]
    let cached = ((usage?["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int) ?? -1
    if reply.status != 200 {
      print("ROW2530 error:", String(decoding: reply.body, as: UTF8.self))
    }
    return (reply.status, cached, message["content"] as? String ?? "", milliseconds)
  }

  @Test func imageConversationResumesFromTheSSDCache() async throws {
    guard Self.folder != nil else {
      print("skipped: set ORVLET_ROW2530_VISION_FOLDER to a Gemma 4 vision folder")
      return
    }
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row2530-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: state) }

    let firstHost = try makeHost(state: state)
    guard let model = await load(firstHost) else {
      Issue.record("the Gemma 4 fixture was not admitted: \(Self.folder!)")
      await firstHost.shutdown()
      return
    }
    _ = try await firstHost.load(model)
    var server = LocalModelServer(responder: firstHost, port: 0, accessToken: Self.token)
    try server.start()
    let firstPort = UInt16(try #require(server.endpoint?.port))
    let cold = try await post(firstPort, model: model, messages: messages(), maxTokens: 8)
    #expect(cold.status == 200)
    #expect(cold.cached == 0)
    try? server.stop()
    await firstHost.shutdown()

    let snapshots = try FileManager.default.contentsOfDirectory(
      at: state.appendingPathComponent(AutomaticPromptCacheStore.folderName, isDirectory: true),
      includingPropertiesForKeys: nil).filter { $0.pathExtension == AutomaticPromptCacheStore.fileExtension }
    #expect(snapshots.count == 1, "the image turn wrote one SSD snapshot")
    let file = try #require(snapshots.first)
    let metadata = PromptCacheSlots.readMetadata(file)
    let digests = metadata["orvlet.mediaDigests"] ?? ""
    #expect(digests.count == 64, "the snapshot names the image it covers: \(digests)")
    #expect(Int(metadata["orvlet.mediaEnd"] ?? "0") ?? 0 > 0, "the snapshot records where the image ends")
    #expect(metadata["orvlet.mediaEnd"] != nil)

    // A new host has no RAM entry; only the SSD snapshot can serve the image prefix.
    let secondHost = try makeHost(state: state)
    guard let secondModel = await load(secondHost) else {
      Issue.record("the vision model is no longer available")
      await secondHost.shutdown()
      return
    }
    _ = try await secondHost.load(secondModel)
    server = LocalModelServer(responder: secondHost, port: 0, accessToken: Self.token)
    try server.start()
    let secondPort = UInt16(try #require(server.endpoint?.port))
    defer { try? server.stop() }
    let warm = try await post(secondPort, model: secondModel,
      messages: messages(assistant: cold.text, followUp: "Name the color again, one word."), maxTokens: 8)
    print("ROW2530 cold \(cold.milliseconds) ms cached \(cold.cached); warm \(warm.milliseconds) ms cached \(warm.cached)")
    #expect(warm.status == 200)
    #expect(warm.cached > 0, "the follow-up reused the image prompt from the SSD snapshot: \(warm.cached)")
    #expect(warm.milliseconds < cold.milliseconds, "a cache hit is faster than the cold image turn")

    // The same partition without an image never resumes from an image snapshot.
    let textOnly = try await post(secondPort, model: secondModel,
      messages: [["role": "user", "content": "Say hello."]], maxTokens: 4, image: false)
    #expect(textOnly.status == 200)
    #expect(textOnly.cached == 0)
    await secondHost.shutdown()
  }
}
