// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Real-model coverage for late MLX batch arrivals and slot reuse.
/// Set ORVLET_ENGINE_TEST_MODEL_HOME to a read-only local model home containing Qwen3-0.6B-4bit.
/// This test performs no model downloads. See specs/orvlet-engine-mlx-continuous-batching-v153-row-1120.md.
@Suite(.serialized) struct MLXContinuousBatchV153Row1120Tests {
  init() { MetalLibraryAnchor.register }

  static let modelRepository = "mlx-community/Qwen3-0.6B-4bit"
  static let token = String(repeating: "8", count: 64)

  private func modelID(_ host: EngineModelHost) async -> String? {
    await host.models().first {
      $0.kind == "chat" && $0.format == "mlx" && ($0.id == Self.modelRepository || $0.id.hasPrefix(Self.modelRepository + "/"))
    }?.id
  }

  private func apiRequest(_ port: UInt16, model: String, requestID: String, prompt: String, maxTokens: Int) throws -> URLRequest {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
    request.httpMethod = "POST"
    request.timeoutInterval = 180
    request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue(requestID, forHTTPHeaderField: "x-mtplx-request-id")
    request.httpBody = try JSONSerialization.data(withJSONObject: [
      "model": model,
      "messages": [["role": "user", "content": prompt]],
      "temperature": 0,
      "max_tokens": maxTokens,
    ])
    return request
  }

  private func completionText(_ data: Data) -> String? {
    guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let choices = object["choices"] as? [[String: Any]],
      let message = choices.first?["message"] as? [String: Any] else { return nil }
    return message["content"] as? String
  }

  private func waitForBatch(
    _ host: EngineModelHost,
    timeout: Duration = .seconds(30),
    matching predicate: (EngineBatchingStatus) -> Bool
  ) async throws -> EngineBatchingStatus? {
    let deadline = ContinuousClock.now + timeout
    while ContinuousClock.now < deadline {
      if let status = await host.status().batching, predicate(status) { return status }
      try await Task.sleep(for: .milliseconds(5))
    }
    return nil
  }

  @Test func lateRequestJoinsActiveDecodeAndReusesShortRowsSlot() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.modelRepository)")
      return
    }
    var options = EngineOptions()
    options.home = home
    options.idleUnloadSeconds = 0
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let model = await modelID(host) else {
      print("skipped: \(Self.modelRepository) is not installed in ORVLET_ENGINE_TEST_MODEL_HOME")
      await host.shutdown()
      return
    }

    do {
      let loaded = try await host.load(model, profile: NativeLoadProfile(context: .tokens(2048), parallel: 3))
      #expect(loaded.batching?.slots == 3, "the real MLX model loads with three decode rows")
      let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
      try server.start()
      defer { try? server.stop() }
      let port = UInt16(try #require(server.endpoint?.port))

      let starting = try #require(await host.status().batching)
      let longPrompt = "Write a long, complete story about a lighthouse keeper and a storm. "
        + String(repeating: "Describe the weather, sea, and rescue in detail. ", count: 12)
      async let longRequest = sessionData(for: try apiRequest(port, model: model,
        requestID: "row1120-long", prompt: longPrompt, maxTokens: 384))

      let firstDecoding = try #require(await waitForBatch(host) {
        $0.running == 1 && $0.steps > starting.steps
      }, "the first request reaches a real decode step before the late request arrives")

      async let shortRequest = sessionData(for: try apiRequest(port, model: model,
        requestID: "row1120-short", prompt: "Name the largest ocean. Answer with one word.", maxTokens: 16))
      let overlapping = try #require(await waitForBatch(host) {
        $0.running >= 2 && $0.sharedSteps > firstDecoding.sharedSteps
      }, "a request arriving during decode joins a subsequent multi-row model forward")
      #expect(overlapping.running <= overlapping.slots, "late arrival stays within the configured row capacity")
      #expect(overlapping.peak >= 2, "the actual batcher forwards multiple MLX rows")

      let (shortData, shortResponse) = try await shortRequest
      #expect((shortResponse as? HTTPURLResponse)?.statusCode == 200)
      #expect(completionText(shortData)?.lowercased().contains("pacific") == true)

      let oneSurvivor = try #require(await waitForBatch(host) {
        $0.running == 1 && $0.sharedSteps >= overlapping.sharedSteps
      }, "the short row exits while the original long request remains active")
      async let replacementRequest = sessionData(for: try apiRequest(port, model: model,
        requestID: "row1120-replacement", prompt: "What is 6 times 7? Answer with the number only.", maxTokens: 24))

      let reused = try #require(await waitForBatch(host) {
        $0.running >= 2 && $0.sharedSteps > oneSurvivor.sharedSteps
      }, "the long survivor shares a later forward with a request using the freed slot")
      #expect(reused.slots == 3)
      #expect(reused.peak <= reused.slots, "slot reuse never exceeds the loaded row capacity")
      #expect(reused.peak >= 2)

      let (replacementData, replacementResponse) = try await replacementRequest
      #expect((replacementResponse as? HTTPURLResponse)?.statusCode == 200)
      #expect(completionText(replacementData)?.contains("42") == true)
      let (longData, longResponse) = try await longRequest
      #expect((longResponse as? HTTPURLResponse)?.statusCode == 200)
      #expect(completionText(longData)?.isEmpty == false)

      let drained = try #require(await waitForBatch(host) { $0.running == 0 })
      #expect(drained.sharedSteps > 0)
      await host.shutdown()
    } catch {
      await host.shutdown()
      throw error
    }
  }
}
