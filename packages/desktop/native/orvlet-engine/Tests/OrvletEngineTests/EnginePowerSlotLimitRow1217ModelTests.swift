// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 1217 with real models: an injected heavy battery drain limits a three-slot MLX and GGUF model to
/// one decoding request at a time, every request still completes, and clearing the condition lets
/// requests decode together again (specs/orvlet-engine-power-and-diagnostics.md, "Decode slot limit").
/// Runs only when `ORVLET_ENGINE_TEST_MODEL_HOME` already holds the models; it never downloads one.
@Suite(.serialized) struct EnginePowerSlotLimitRow1217ModelTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "4", count: 64)
  static let models = ["mlx-community/Qwen3-0.6B-4bit", "bartowski/Llama-3.2-1B-Instruct-GGUF"]
  static var home: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] }

  private func apiRequest(_ port: UInt16, model: String, prompt: String) throws -> URLRequest {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
    request.httpMethod = "POST"
    request.timeoutInterval = 240
    request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: [
      "model": model, "messages": [["role": "user", "content": prompt]], "temperature": 0, "max_tokens": 96,
    ])
    return request
  }

  private struct Observed { var maximumRunning = 0; var maximumWaiting = 0; var slots = 0 }

  /// Sends three requests at once and samples the batching status until all have answered.
  private func burst(_ host: EngineModelHost, port: UInt16, model: String) async throws -> (Observed, [Int]) {
    let prompts = ["Write four sentences about the sea.", "Write four sentences about mountains.",
      "Write four sentences about forests."]
    let requests = try prompts.map { try apiRequest(port, model: model, prompt: $0) }
    let sampler = Task { () -> Observed in
      var observed = Observed()
      while !Task.isCancelled {
        if let status = await host.status().batching {
          observed.maximumRunning = max(observed.maximumRunning, status.running)
          observed.maximumWaiting = max(observed.maximumWaiting, status.waiting)
          observed.slots = status.slots
        }
        try? await Task.sleep(for: .milliseconds(2))
      }
      return observed
    }
    let statuses = try await withThrowingTaskGroup(of: Int.self) { group in
      for request in requests {
        group.addTask { ((try await sessionData(for: request)).1 as? HTTPURLResponse)?.statusCode ?? -1 }
      }
      var codes: [Int] = []
      for try await code in group { codes.append(code) }
      return codes
    }
    sampler.cancel()
    return (await sampler.value, statuses)
  }

  @Test func heavyBatteryDrainLimitsBatchedDecodeToOneSlotOnMLXAndGGUF() async throws {
    guard let home = Self.home else { TestModelHomeFiles.missing("ORVLET_ENGINE_TEST_MODEL_HOME is not set"); return }
    let power = EnginePower.shared
    power.setMode("balanced")
    defer { power.record(.nominal) }
    var ran = 0
    for repository in Self.models {
      var options = EngineOptions()
      options.home = home
      options.idleUnloadSeconds = 0
      let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
      guard let model = await host.models().first(where: {
        $0.kind == "chat" && ($0.id == repository || $0.id.hasPrefix(repository + "/"))
      })?.id else {
        TestModelHomeFiles.missing("\(repository) is not in the test home")
        await host.shutdown()
        continue
      }
      let loaded = try await host.load(model, profile: NativeLoadProfile(context: .tokens(2048), parallel: 3))
      #expect(loaded.batching?.slots == 3, "\(repository) loads with three decode slots")
      let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
      try server.start()
      let port = UInt16(try #require(server.endpoint?.port))

      // Injected: on battery, discharging at 50 W.
      power.record(EnginePowerConditions(thermalState: 0, lowPowerMode: false, powerSource: .battery,
        batteryDischargeWatts: 50))
      #expect(power.decodeSlotLimit == 1)
      let (limited, limitedCodes) = try await burst(host, port: port, model: model)
      #expect(limitedCodes == [200, 200, 200], "\(repository): \(limitedCodes)")
      #expect(limited.maximumRunning == 1, "\(repository) ran \(limited.maximumRunning) at once under the limit")
      #expect(limited.maximumWaiting >= 1, "\(repository): requests waited for the one admitted slot")

      power.record(.nominal)
      #expect(power.decodeSlotLimit == nil)
      let (open, openCodes) = try await burst(host, port: port, model: model)
      #expect(openCodes == [200, 200, 200], "\(repository): \(openCodes)")
      #expect(open.maximumRunning >= 2, "\(repository) decodes requests together without the limit")
      print("row1217 \(repository): limited max running \(limited.maximumRunning), max waiting \(limited.maximumWaiting); "
        + "unlimited max running \(open.maximumRunning) of \(open.slots) slots")
      try? server.stop()
      await host.shutdown()
      ran += 1
    }
    if ran == 0 { print("skipped: no model for row 1217") }
  }
}
