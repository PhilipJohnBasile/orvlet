// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// A loopback server over a real Qwen3-0.6B-4bit for the engine API receipt rows (2022, 2023, 2228, 2287).
/// Skips without `ORVLET_ENGINE_TEST_MODEL_HOME`; nothing is downloaded.
struct EngineAPIReceiptsRig {
  static let token = String(repeating: "7", count: 64)
  static let system = (1...80).map {
    "Guideline \($0): answer in plain English, keep the reply short, and never invent facts about record \($0)."
  }.joined(separator: " ")

  let host: EngineModelHost
  let server: LocalModelServer
  let port: UInt16
  let model: String
  let state: URL

  static func start() async throws -> EngineAPIReceiptsRig? {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return nil
    }
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-receipts-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    var options = EngineOptions()
    options.home = home
    options.promptReuse = true
    options.stateDirectory = state.path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let model = await host.models().first(where: { $0.kind == "chat" && $0.id.contains("Qwen3-0.6B-4bit") })?.id else {
      print("skipped: no Qwen3-0.6B-4bit under the model home"); await host.shutdown(); return nil
    }
    _ = try await host.load(model)
    let server = LocalModelServer(responder: host, port: 0, accessToken: token)
    try server.start()
    return EngineAPIReceiptsRig(host: host, server: server, port: UInt16(try #require(server.endpoint?.port)), model: model, state: state)
  }

  func finish() async {
    try? server.stop()
    await host.shutdown()
    try? FileManager.default.removeItem(at: state)
  }

  func json(_ method: String = "GET", _ path: String, _ body: [String: Any]? = nil) async throws
    -> (status: Int, object: [String: Any]) {
    let response = try await http(port, method, path: path, token: Self.token,
      body: try body.map { try JSONSerialization.data(withJSONObject: $0) }, contentType: "application/json")
    return (response.status, (try? JSONSerialization.jsonObject(with: response.body) as? [String: Any]) ?? [:])
  }
}
