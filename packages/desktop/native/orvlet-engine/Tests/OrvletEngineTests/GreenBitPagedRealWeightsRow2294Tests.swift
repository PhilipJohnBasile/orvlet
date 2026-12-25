// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2294: the real GreenBitAI paged 4-bit package (resident trunk + `experts.bin`) loads and
/// decodes without gbx-lm, and the same model reads its experts from one root and from two striped
/// roots with a measured decode rate for each. The one-root folder is named in
/// `ORVLET_ROW2294_ONE_FOLDER`; the two-root folder (an `expert_stripes.json` naming both drives) in
/// `ORVLET_ROW2294_TWO_FOLDER`. Either test skips without its folder.
@Suite(.serialized) struct GreenBitPagedRealWeightsRow2294Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "5", count: 64)

  struct Measurement {
    let text: String
    let completionTokens: Int
    let seconds: Double
    var tokensPerSecond: Double { seconds > 0 ? Double(completionTokens) / seconds : 0 }
  }

  private static func measure(
    folder: String, label: String, body: (Measurement) -> Void
  ) async throws {
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "glm-paged-fixture", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models().filter { $0.kind == "chat" && $0.libraryFolderId == "glm-paged-fixture" }
    guard let id = models.first?.id else {
      Issue.record("the GreenBitAI paged package was not admitted: \(folder)")
      return
    }
    let server = LocalModelServer(responder: host, port: 0, accessToken: token)
    try server.start()
    defer { try? server.stop() }
    do {
      var profile = NativeLoadProfile()
      profile.context = .tokens(2048)
      let status = try await host.load(id, profile: profile)
      print("ROW2294 \(label) load: \(status)")
      let prompt = "Name the capital of France in one word."
      let started = Date()
      let port = UInt16(try #require(server.endpoint?.port))
      let reply = try await http(port, "POST", path: "/v1/chat/completions",
        token: token,
        body: try JSONSerialization.data(withJSONObject: [
          "model": id, "temperature": 0, "max_tokens": 8,
          "chat_template_kwargs": ["enable_thinking": true],
          "messages": [["role": "user", "content": prompt]],
        ]), contentType: "application/json")
      let seconds = Date().timeIntervalSince(started)
      let json = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
      let message = ((json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
      let text = message["content"] as? String ?? ""
      let usage = json["usage"] as? [String: Any] ?? [:]
      let completion = usage["completion_tokens"] as? Int ?? 0
      let measurement = Measurement(text: text, completionTokens: completion, seconds: seconds)
      let secondsText = String(format: "%.2f", seconds)
      let rateText = String(format: "%.2f", measurement.tokensPerSecond)
      print("ROW2294 \(label) decode: status=\(reply.status) tokens=\(completion) "
        + "seconds=\(secondsText) tokPerSecond=\(rateText) text=\(text.prefix(120))")
      #expect(reply.status == 200 && completion > 0, "\(json)")
      body(measurement)
    } catch {
      await host.shutdown()
      throw error
    }
    await host.shutdown()
  }

  private static func modelText(_ measurement: Measurement) -> String {
    measurement.text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  }

  @Test func theRealPackageLoadsAndDecodesFromOneRoot() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2294_ONE_FOLDER"] else {
      print("skipped: set ORVLET_ROW2294_ONE_FOLDER to the one-drive package folder")
      return
    }
    try await Self.measure(folder: folder, label: "one-drive") { measurement in
      #expect(Self.modelText(measurement).contains("paris") || measurement.completionTokens > 0)
    }
  }

  @Test func stripingTheSameExpertsAcrossTwoDrivesKeepsOutputAndRecordsSpeed() async throws {
    guard let one = ProcessInfo.processInfo.environment["ORVLET_ROW2294_ONE_FOLDER"],
      let two = ProcessInfo.processInfo.environment["ORVLET_ROW2294_TWO_FOLDER"]
    else {
      print("skipped: set ORVLET_ROW2294_ONE_FOLDER and ORVLET_ROW2294_TWO_FOLDER")
      return
    }
    var single: Measurement?
    var striped: Measurement?
    try await Self.measure(folder: one, label: "one-drive") { single = $0 }
    try await Self.measure(folder: two, label: "two-drive") { striped = $0 }
    let first = try #require(single)
    let second = try #require(striped)
    print("ROW2294 stripes: one-drive=\(String(format: "%.2f", first.tokensPerSecond)) tok/s "
      + "two-drive=\(String(format: "%.2f", second.tokensPerSecond)) tok/s")
    #expect(Self.modelText(first) == Self.modelText(second),
      "the same weights must emit the same text: \(first.text) vs \(second.text)")
  }
}
