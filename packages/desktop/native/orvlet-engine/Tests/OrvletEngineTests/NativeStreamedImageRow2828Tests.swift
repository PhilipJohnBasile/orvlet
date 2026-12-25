// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreGraphics
import Foundation
import ImageIO
import MLX
import Testing
import UniformTypeIdentifiers
@testable import OrvletEngine

/// Row 2828: an image request to a model whose experts stream from the SSD answers (no GPU timeout) with the image encoded in
/// its own pass before prefill. `ORVLET_ENGINE_TEST_GEMMA4_26B_FOLDER` names the orvlet-pack folder;
/// `ORVLET_ENGINE_TEST_GEMMA4_BUDGET_MB` the streaming admission budget (default 6144).
@Suite(.serialized) struct NativeStreamedImageRow2828Tests {
  init() { MetalLibraryAnchor.register }
  static let token = String(repeating: "5", count: 64)

  private func image(_ side: Int = 448, hue: Int = 0) -> Data {
    let space = CGColorSpace(name: CGColorSpace.sRGB)!
    let context = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: 0, space: space,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    context.setFillColor(CGColor(srgbRed: [0.95, 0.1, 0.9][hue % 3], green: [0.1, 0.8, 0.8][hue % 3], blue: [0.1, 0.1, 0.1][hue % 3], alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: side, height: side))
    context.setFillColor(CGColor(srgbRed: 0.1, green: 0.2, blue: 0.95, alpha: 1))
    context.fill(CGRect(x: side / 4, y: side / 4, width: side / 2, height: side / 2))
    let data = NSMutableData()
    let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(destination, context.makeImage()!, nil)
    CGImageDestinationFinalize(destination)
    return data as Data
  }

  @Test func streamedModelAnswersAboutAnImage() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_GEMMA4_26B_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_GEMMA4_26B_FOLDER"); return
    }
    let gib: UInt64 = 1 << 30
    let budgetMB = UInt64(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_GEMMA4_BUDGET_MB"].flatMap(UInt64.init) ?? 6144)
    let governor = EngineGovernor(
      budget: NativeMemoryBudget(physical: 128 * gib, recommended: 120 * gib), observeSystem: false, systemAvailable: { 100 * gib })
    governor.configureWiredLimit(bytes: budgetMB << 20)
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "gemma4-fixture", path: folder)]
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-2828-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: state) }
    options.stateDirectory = state.path
    let host = EngineModelHost(governor: governor, options: options)
    let id = try #require(await host.models().first { $0.kind == "chat" && $0.libraryFolderId == "gemma4-fixture" }?.id)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    var profile = NativeLoadProfile()
    profile.context = .tokens(4096)
    _ = try await host.load(id, profile: profile)
    let port = UInt16(try #require(server.endpoint?.port))
    func ask(_ side: Int) async throws -> (Int, Double, String) {
      let url = "data:image/png;base64," + image(side).base64EncodedString()
      let body: [String: Any] = ["model": id, "temperature": 0, "max_tokens": 48, "messages": [["role": "user", "content": [
        ["type": "text", "text": "What colour is the large square, and what colour is the smaller square inside it?"],
        ["type": "image_url", "image_url": ["url": url]]]]]]
      let started = DispatchTime.now().uptimeNanoseconds
      let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
        body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
      let seconds = Double(DispatchTime.now().uptimeNanoseconds - started) / 1e9
      let json = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
      let message = ((json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
      return (reply.status, seconds, message["content"] as? String ?? String(decoding: reply.body, as: UTF8.self))
    }
    let slots = await host.slots
    let engine = try #require(slots[id]?.engine)
    let small = try await ask(448)
    let afterSmall = await engine.imageFeatureCacheStatistics()
    let large = try await ask(1344)
    let afterLarge = await engine.imageFeatureCacheStatistics()
    let repeated = try await ask(1344)
    let afterRepeat = await engine.imageFeatureCacheStatistics()
    let model = (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(await host.status())) as? [String: Any])?["model"] as? [String: Any]
    print("[row 2828] residency \(model?["weightResidency"] ?? "?")")
    for (label, result, stats) in [("448px", small, afterSmall), ("1344px", large, afterLarge), ("1344px repeat", repeated, afterRepeat)] {
      print("[row 2828] \(label): status \(result.0) in \(result.1)s, encoderRuns \(stats?.encoderRuns ?? -1), hits \(stats?.hits ?? -1), encoderSeconds \(stats?.encoderSeconds ?? -1), answer: \(result.2)")
    }
    #expect(small.0 == 200 && large.0 == 200 && repeated.0 == 200)
    #expect((afterSmall?.encoderRuns ?? 0) == 1, "the encoder ran once, in its own evaluated pass, for the first image")
    #expect((afterLarge?.encoderRuns ?? 0) == 2)
    #expect((afterRepeat?.hits ?? 0) >= 1)
    await host.shutdown()
  }

  /// Row 2437: media cache keys are isolated per image, so a request that appends an image to earlier ones encodes only the new
  /// image and serves the earlier ones from the feature cache.
  @Test func appendedImagesKeepEarlierImageFeatures() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_GEMMA4_26B_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_GEMMA4_26B_FOLDER"); return
    }
    let gib: UInt64 = 1 << 30
    let governor = EngineGovernor(
      budget: NativeMemoryBudget(physical: 128 * gib, recommended: 120 * gib), observeSystem: false, systemAvailable: { 100 * gib })
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "gemma4-fixture", path: folder)]
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-2437-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: state) }
    options.stateDirectory = state.path
    let host = EngineModelHost(governor: governor, options: options)
    let id = try #require(await host.models().first { $0.kind == "chat" && $0.libraryFolderId == "gemma4-fixture" }?.id)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    var profile = NativeLoadProfile()
    profile.context = .tokens(8192)
    _ = try await host.load(id, profile: profile)
    let port = UInt16(try #require(server.endpoint?.port))
    let urls = (0..<3).map { "data:image/png;base64," + image(448, hue: $0).base64EncodedString() }
    func ask(_ count: Int) async throws -> (status: Int, cached: Int, prompt: Int) {
      var content: [[String: Any]] = [["type": "text", "text": "How many images are there? Name each image's background colour in order."]]
      for url in urls.prefix(count) { content.append(["type": "image_url", "image_url": ["url": url]]) }
      let body: [String: Any] = ["model": id, "temperature": 0, "max_tokens": 48, "messages": [["role": "user", "content": content]]]
      let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
        body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
      let object = (try? JSONSerialization.jsonObject(with: reply.body)) as? [String: Any]
      let usage = object?["usage"] as? [String: Any]
      let details = usage?["prompt_tokens_details"] as? [String: Any]
      let cached = details?["cached_tokens"] as? Int ?? -1
      let prompt = usage?["prompt_tokens"] as? Int ?? -1
      print("[row 2437] \(count) image(s): status \(reply.status), prompt \(prompt), cached \(cached) \(String(decoding: reply.body, as: UTF8.self).prefix(220))")
      return (reply.status, cached, prompt)
    }
    let slots = await host.slots
    let engine = try #require(slots[id]?.engine)
    let first = try await ask(1)
    #expect(first.status == 200)
    let one = await engine.imageFeatureCacheStatistics()
    let second = try await ask(2)
    let two = await engine.imageFeatureCacheStatistics()
    let third = try await ask(3)
    let three = await engine.imageFeatureCacheStatistics()
    print("[row 2437] encoderRuns/hits after 1, 2, 3 images: \(one?.encoderRuns ?? -1)/\(one?.hits ?? -1), \(two?.encoderRuns ?? -1)/\(two?.hits ?? -1), \(three?.encoderRuns ?? -1)/\(three?.hits ?? -1)")
    #expect(one?.encoderRuns == 1 && two?.encoderRuns == 2 && three?.encoderRuns == 3, "only the appended image is encoded")
    // The earlier images are not sent again at all once their KV prefix is reused, so the feature
    // cache may see no hit; the appended image alone runs the encoder each turn.
    // Row 2437, KV side: the appended-image turn reuses the earlier prompt's language-model prefix,
    // and only the tokens after it (the new image and its markers) are prefilled.
    #expect(second.status == 200 && third.status == 200)
    #expect(second.cached > 0, "the second turn reused the first prompt's KV prefix")
    #expect(third.cached >= second.cached, "the third turn reused at least the second turn's prefix")
    #expect(second.cached < second.prompt && third.cached < third.prompt, "the appended image is not claimed as cached")
    await host.shutdown()
  }
}
