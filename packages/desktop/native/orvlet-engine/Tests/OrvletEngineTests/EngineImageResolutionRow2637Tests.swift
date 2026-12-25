// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// A fixture engine that counts image tokens the way a patch-based vision processor does: one
/// token per 28 × 28 pixels of the image the engine prepared (specs/orvlet-engine-vision.md,
/// "Live image resolution", row 2637). It runs without weights; a real vision model is the
/// separate proof.
private struct ImageTokenFixture: LocalModelResponding, LocalTokenUtilityResponding {
  static let id = "image-token-fixture"
  func modelIdentifiers() async -> [String] { [Self.id] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: "ok", promptTokens: 1, outputTokens: 1)
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "not used")
  }
  func tokenize(model: String?, content: String, addSpecial: Bool, parseSpecial: Bool, pieces: Bool) async throws
    -> (model: String, ids: [Int], pieces: [NativeTokenPiece]?) { (Self.id, [], nil) }
  func detokenize(model: String?, tokens: [Int]) async throws -> (model: String, content: String) { (Self.id, "") }
  func renderPrompt(model: String?, request: LocalInferenceRequest) async throws -> (model: String, prompt: String, tokens: Int) {
    let pixels = request.messages.flatMap(\.images).reduce(0) { $0 + $1.modelWidth * $1.modelHeight }
    return (Self.id, "", 16 + pixels / 784)
  }
}

@Suite(.serialized) struct EngineImageResolutionRow2637Tests {
  static let token = String(repeating: "8", count: 64)

  private func countTokens(_ port: UInt16, png: Data) async throws -> Int {
    let body: [String: Any] = ["model": ImageTokenFixture.id, "messages": [["role": "user", "content": [
      ["type": "image", "source": ["type": "base64", "media_type": "image/png", "data": png.base64EncodedString()]],
      ["type": "text", "text": "Describe it."],
    ]]]]
    let reply = try await http(port, "POST", path: "/v1/messages/count_tokens", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    #expect(reply.status == 200, "\(String(decoding: reply.body, as: UTF8.self))")
    let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any])
    return try #require(json["input_tokens"] as? Int)
  }

  private func resetCeiling() throws {
    try EngineImageLimits.setModelPixels(EngineImageLimits.defaultModelPixels)
  }

  @Test func theCeilingChangesTheNextRequestsTokenCountWhileTheServerRuns() async throws {
    defer { try? resetCeiling() }
    try resetCeiling()
    let server = LocalModelServer(responder: ImageTokenFixture(), port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let png = visionTestImage(width: 2400, height: 1600, text: nil)

    let atDefault = try await countTokens(port, png: png)
    try EngineImageLimits.setModelPixels(262_144)
    #expect(EngineImageLimits.modelPixels == 262_144)
    let lowered = try await countTokens(port, png: png)
    #expect(lowered < atDefault / 3, "a quarter of the pixels is about a quarter of the image tokens: \(lowered) vs \(atDefault)")
    try EngineImageLimits.setModelPixels(65_536)
    #expect(EngineImageLimits.modelPixels == 65_536)
    let smallest = try await countTokens(port, png: png)
    #expect(smallest < lowered)
    try resetCeiling()
    #expect(try await countTokens(port, png: png) == atDefault, "restoring the default restores the count")
  }

  @Test func desktopRangeIsNarrowerThanStoreAndLowDetailNeverExceedsIt() throws {
    defer { try? resetCeiling() }
    try resetCeiling()
    #expect(!EngineImageDesktopRange.isValid(EngineImageDesktopRange.minimumPixels - 1))
    #expect(!EngineImageDesktopRange.isValid(EngineImageDesktopRange.maximumPixels + 1))
    #expect(EngineImageLimits.lowDetailPixels == 262_144)
    try EngineImageLimits.setModelPixels(100_000)
    #expect(EngineImageLimits.lowDetailPixels == 100_000)
    #expect(throws: LocalAPIInputError.self) { try EngineImageLimits.setModelPixels(EngineImageLimits.minimumModelPixels - 1) }
    #expect(EngineImageLimits.modelPixels == 100_000, "a refused store write leaves the ceiling as it was")
  }

  @Test func configureAppliesValidatesAndRestoresTheCeiling() async throws {
    defer { try? resetCeiling() }
    try resetCeiling()
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: EngineOptions())
    var options = await host.options
    options.imageMaxPixels = 262_144
    try await host.configure(options)
    #expect(EngineImageLimits.modelPixels == 262_144)
    options.imageMaxPixels = 10
    await #expect(throws: CoreFailure.self) { try await host.configure(options) }
    #expect(EngineImageLimits.modelPixels == 262_144, "a refused configure leaves the ceiling as it was")
    options.imageMaxPixels = nil
    try await host.configure(options)
    #expect(EngineImageLimits.modelPixels == EngineImageLimits.defaultModelPixels)
  }
}
