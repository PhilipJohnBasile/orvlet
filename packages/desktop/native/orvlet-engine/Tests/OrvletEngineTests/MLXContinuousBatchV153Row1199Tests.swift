// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Real-model MLX batch acceptance through the authenticated loopback API.
/// Set ORVLET_ENGINE_TEST_MODEL_HOME to a read-only local model home containing Qwen3-0.6B-4bit.
/// This test performs no model downloads. See specs/orvlet-engine-mlx-continuous-batching-v153-row-1120.md.
@Suite(.serialized) struct MLXContinuousBatchV153Row1199Tests {
  init() { MetalLibraryAnchor.register }

  static let modelRepository = "mlx-community/Qwen3-0.6B-4bit"
  static let token = String(repeating: "9", count: 64)
  static let firstPrompt = "Write an 80-word story about a lighthouse in a storm. Use complete sentences."
  static let secondPrompt = "Write an 80-word story about a mountain lake at sunrise. "
    + String(repeating: "Describe the shore, light, trees, weather, and distant peaks. ", count: 24)
    + "Use complete sentences."

  private func modelID(_ host: EngineModelHost) async -> String? {
    await host.models().first {
      $0.kind == "chat" && $0.format == "mlx" && ($0.id == Self.modelRepository || $0.id.hasPrefix(Self.modelRepository + "/"))
    }?.id
  }

  private func inference(_ prompt: String, maxTokens: Int) -> LocalInferenceRequest {
    LocalInferenceRequest(messages: [.init(role: .user, content: prompt)], tools: [], toolChoice: .none,
      parallelTools: false, maxTokens: maxTokens, temperature: 0)
  }

  private func apiRequest(_ port: UInt16, model: String, requestID: String, prompt: String, maxTokens: Int) throws -> URLRequest {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
    request.httpMethod = "POST"
    request.timeoutInterval = 120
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

  /// Waits until `running` rows are active and that many rows have shared one real forward. Prompt
  /// chunks alternate with decode steps, so the first shared step may still lack a row whose longer
  /// prompt is being read; the peak, not the first shared step, proves that all of them joined.
  private func waitForBatch(_ host: EngineModelHost, running: Int) async throws -> EngineBatchingStatus? {
    for _ in 0..<3_000 {
      if let status = await host.status().batching, status.running >= running, status.peak >= running,
        status.sharedSteps > 0 { return status }
      try await Task.sleep(for: .milliseconds(5))
    }
    return nil
  }

  @Test func mlxRequestsShareRealForwardStepsAndCancellationStaysRowLocal() async throws {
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
      let serialProfile = NativeLoadProfile(context: .tokens(2048), parallel: 1)
      _ = try await host.load(model, profile: serialProfile)
      let serialFirst = try await host.complete(model: model, request: inference(Self.firstPrompt, maxTokens: 96)).text
      let serialSecond = try await host.complete(model: model, request: inference(Self.secondPrompt, maxTokens: 64)).text

      let batchProfile = NativeLoadProfile(context: .tokens(2048), parallel: 3)
      let loaded = try await host.load(model, profile: batchProfile)
      #expect(loaded.batching?.slots == 3, "the real MLX model loads with three batch rows")

      let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
      try server.start()
      defer { try? server.stop() }
      let port = UInt16(try #require(server.endpoint?.port))

      async let cancelledResult = sessionData(for: try apiRequest(port, model: model,
        requestID: "row1199-cancel", prompt: "Write a very long story about an astronaut exploring a silent ocean planet.", maxTokens: 1_000))
      async let firstResult = sessionData(for: try apiRequest(port, model: model,
        requestID: "row1199-survivor-a", prompt: Self.firstPrompt, maxTokens: 96))
      async let secondResult = sessionData(for: try apiRequest(port, model: model,
        requestID: "row1199-survivor-b", prompt: Self.secondPrompt, maxTokens: 64))

      let activeBatch = try #require(await waitForBatch(host, running: 3),
        "three real MLX requests must share at least one model forward step before cancellation")
      #expect(activeBatch.running >= 3, "all three request rows are active together")
      #expect(activeBatch.peak >= 3)
      #expect(activeBatch.sharedSteps > 0)

      let cancellation = try await http(port, "POST", path: "/v1/mtplx/cancel/chatcmpl-row1199-cancel", token: Self.token)
      let cancellationBody = (try? JSONSerialization.jsonObject(with: cancellation.body)) as? [String: Any] ?? [:]
      #expect(cancellation.status == 200 && cancellationBody["cancelled"] as? Bool == true,
        "the active request row is cancelled by ID")

      let (cancelledData, cancelledResponse) = try await cancelledResult
      let cancelledStatus = (cancelledResponse as? HTTPURLResponse)?.statusCode
      #expect(cancelledStatus == 499, "the cancelled request returns no success receipt: \(String(decoding: cancelledData, as: UTF8.self))")
      #expect(completionText(cancelledData) == nil)

      let (firstData, firstResponse) = try await firstResult
      let (secondData, secondResponse) = try await secondResult
      #expect((firstResponse as? HTTPURLResponse)?.statusCode == 200)
      #expect((secondResponse as? HTTPURLResponse)?.statusCode == 200)
      let firstText = try #require(completionText(firstData))
      let secondText = try #require(completionText(secondData))
      #expect(firstText == serialFirst, "batched greedy output for row A matches serial MLX")
      #expect(secondText == serialSecond, "batched greedy output for row B matches serial MLX")

      for _ in 0..<2_000 {
        let running = await host.status().batching?.running
        if running == 0 { break }
        try await Task.sleep(for: .milliseconds(5))
      }
      let afterBatch = try #require(await host.status().batching)
      #expect(afterBatch.running == 0, "all request rows release after completion or cancellation")
      #expect(afterBatch.sharedSteps > 0)

      let followUp = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
        body: try JSONSerialization.data(withJSONObject: ["model": model, "temperature": 0, "max_tokens": 8,
          "messages": [["role": "user", "content": "Say hello in one word."]]]), contentType: "application/json")
      #expect(followUp.status == 200, "the model serves the next API request after cancellation")
      await host.shutdown()
    } catch {
      await host.shutdown()
      throw error
    }
  }
}
