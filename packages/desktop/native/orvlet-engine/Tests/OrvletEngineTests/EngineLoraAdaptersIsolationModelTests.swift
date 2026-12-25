// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Request-local adapters pass through the actual loopback API and model host. Runs only with
/// ORVLET_ENGINE_TEST_MODEL_HOME; the test writes disposable, shape-checked adapters to a temp folder.
@Suite(.serialized) struct EngineLoraAdaptersIsolationModelTests {
  init() { MetalLibraryAnchor.register }

  static let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]
  private static let token = String(repeating: "8", count: 64)

  private func writeAdapter(root: URL, id: String, baseModel: String, configuration: Data, neutral: Bool) async throws {
    let directory = root.appendingPathComponent(id, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let shapeModel = try await LLMTypeRegistry.shared.createModel(configuration: configuration, modelType: "qwen3")
    let container = try LoRAContainer.from(model: shapeModel,
      configuration: LoRAConfiguration(numLayers: 4, loraParameters: .init(rank: 4, scale: 10)))
    var arrays: [String: MLXArray] = [:]
    for (key, value) in container.parameters.flattened() {
      if neutral { arrays[key] = value * 0 }
      else if key.hasSuffix("lora_b") { arrays[key] = MLXRandom.normal(value.shape) * 0.2 }
      else { arrays[key] = MLXRandom.normal(value.shape) }
    }
    let weights = directory.appendingPathComponent("adapters.safetensors")
    try MLX.save(arrays: arrays, url: weights)
    try JSONSerialization.data(withJSONObject: ["fine_tune_type": "lora", "num_layers": 4,
      "lora_parameters": ["rank": 4, "scale": 10.0, "dropout": 0.0]] as [String: Any])
      .write(to: directory.appendingPathComponent("adapter_config.json"))
    try JSONSerialization.data(withJSONObject: ["format": "orvlet.adapter", "version": 1, "id": id,
      "baseModel": baseModel, "adapterSHA256": try EngineResolvedAdapter.sha256(weights)] as [String: Any])
      .write(to: directory.appendingPathComponent(".orvlet-adapter.json"))
  }

  private func completion(_ port: UInt16, model: String, adapterID: Int? = nil) async throws -> String {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
    request.httpMethod = "POST"
    request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    var body: [String: Any] = [
      "model": model,
      "messages": [["role": "user", "content": "Name three colors. /no_think"]],
      "temperature": 0,
      "seed": 97,
      "max_tokens": 64,
    ]
    if let adapterID { body["lora"] = [["id": adapterID, "scale": 1.0]] }
    request.httpBody = try JSONSerialization.data(withJSONObject: body)
    let (data, response) = try await URLSession.shared.data(for: request)
    guard let response = response as? HTTPURLResponse, response.statusCode == 200,
      let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      let choices = object["choices"] as? [[String: Any]],
      let message = choices.first?["message"] as? [String: Any],
      let text = message["content"] as? String else {
      throw CoreFailure(code: "provider_failure", message: "The request-local adapter test received a non-completion response.")
    }
    return text
  }

  private func replaceDefaults(_ port: UInt16, adapterID: Int) async throws {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/lora-adapters")!)
    request.httpMethod = "POST"
    request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: [["id": adapterID, "scale": 1.0]])
    let (_, response) = try await URLSession.shared.data(for: request)
    guard (response as? HTTPURLResponse)?.statusCode == 200 else {
      throw CoreFailure(code: "provider_failure", message: "The request-local adapter test could not replace API defaults.")
    }
  }

  private func ollamaChatStatus(_ port: UInt16, model: String) async throws -> Int {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/api/chat")!)
    request.httpMethod = "POST"
    request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: [
      "model": model,
      "messages": [["role": "user", "content": "Name three colors. /no_think"]],
      "stream": false,
      "options": ["temperature": 0, "seed": 97, "num_predict": 64],
    ] as [String: Any])
    let (_, response) = try await URLSession.shared.data(for: request)
    return (response as? HTTPURLResponse)?.statusCode ?? 0
  }

  private func waitForExclusiveWaiter(_ host: EngineModelHost) async throws {
    for _ in 0..<2_000 {
      let status = await host.status()
      if status.state == "busy", status.requestsWaiting > 0 { return }
      try await Task.sleep(for: .milliseconds(5))
    }
    Issue.record("a different-profile request did not queue behind the active adapter profile")
  }

  @Test func concurrentHTTPRequestsMatchIsolatedAdapterRunsAndRestoreTheLoadProfile() async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-lora-request-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }

    var options = EngineOptions()
    options.home = home
    options.adaptersDirectory = root.path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    var didShutdown = false
    defer { if !didShutdown { Task { await host.shutdown() } } }
    guard let model = await host.models().first(where: { $0.kind == "chat" && $0.id.hasPrefix("mlx-community/Qwen3-0.6B-4bit") }) else {
      print("skipped: Qwen3-0.6B-4bit is not in the test home"); return
    }
    let configuration = try Data(contentsOf: URL(fileURLWithPath: model.path).appendingPathComponent("config.json"))
    try await writeAdapter(root: root, id: "request-a", baseModel: model.id,
      configuration: configuration, neutral: true)
    try await writeAdapter(root: root, id: "request-b", baseModel: model.id,
      configuration: configuration, neutral: false)

    _ = try await host.load(model.id, profile: NativeLoadProfile(context: .tokens(2048)))
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let listingsRequest = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/lora-adapters")!)
    var authenticatedListings = listingsRequest
    authenticatedListings.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    let (listingData, listingResponse) = try await URLSession.shared.data(for: authenticatedListings)
    #expect((listingResponse as? HTTPURLResponse)?.statusCode == 200)
    let listings = try #require(try JSONSerialization.jsonObject(with: listingData) as? [[String: Any]])
    let adapterA = try #require(listings.first(where: { $0["path"] as? String == "request-a" })?["id"] as? Int)
    let adapterB = try #require(listings.first(where: { $0["path"] as? String == "request-b" })?["id"] as? Int)

    let expectedA = try await completion(port, model: model.id, adapterID: adapterA)
    let expectedB = try await completion(port, model: model.id, adapterID: adapterB)
    #expect(expectedA != expectedB, "the two fixture adapters must produce distinguishable responses")
    let concurrent = try await withThrowingTaskGroup(of: (Int, String).self) { group in
      group.addTask { (adapterA, try await self.completion(port, model: model.id, adapterID: adapterA)) }
      group.addTask { (adapterB, try await self.completion(port, model: model.id, adapterID: adapterB)) }
      try await self.waitForExclusiveWaiter(host)
      var values: [Int: String] = [:]
      for try await (adapter, value) in group { values[adapter] = value }
      return values
    }
    #expect(concurrent[adapterA] == expectedA, "request A matches its isolated adapter run")
    #expect(concurrent[adapterB] == expectedB, "request B matches its isolated adapter run")
    let restored = await host.status().model
    #expect(restored?.adapter == nil && restored?.adapters == nil,
      "request-local adapters restore the original load profile")

    // Reproduce a changed API default after a default-selected OpenAI request loaded the previous
    // selection. Ollama's no-load route must keep serving the profile already in its resident slot.
    try await replaceDefaults(port, adapterID: adapterB)
    let defaultedB = try await completion(port, model: model.id)
    #expect(defaultedB == expectedB, "OpenAI requests without lora inherit the configured API default")
    try await replaceDefaults(port, adapterID: adapterA)
    #expect(try await ollamaChatStatus(port, model: model.id) == 200,
      "Ollama no-load requests keep the resident slot profile after API defaults change")
    #expect(await host.status().model?.adapter == "request-b",
      "a no-load request does not change the resident adapter profile")
    await host.shutdown()
    didShutdown = true
  }

  @Test func failedRequestLocalRestoreUnloadsTheSlotInsteadOfLeavingAdaptersResident() async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-lora-restore-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    var options = EngineOptions()
    options.home = home
    options.adaptersDirectory = root.path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    var didShutdown = false
    defer { if !didShutdown { Task { await host.shutdown() } } }
    guard let model = await host.models().first(where: { $0.kind == "chat" && $0.id.hasPrefix("mlx-community/Qwen3-0.6B-4bit") }) else {
      print("skipped: Qwen3-0.6B-4bit is not in the test home"); return
    }
    let configuration = try Data(contentsOf: URL(fileURLWithPath: model.path).appendingPathComponent("config.json"))
    try await writeAdapter(root: root, id: "restore-b", baseModel: model.id, configuration: configuration, neutral: false)
    _ = try await host.load(model.id, profile: NativeLoadProfile(context: .tokens(2048)))
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    var listing = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/lora-adapters")!)
    listing.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    let (data, _) = try await URLSession.shared.data(for: listing)
    let entries = try #require(try JSONSerialization.jsonObject(with: data) as? [[String: Any]])
    let adapter = try #require(entries.first(where: { $0["path"] as? String == "restore-b" })?["id"] as? Int)

    await host.setFailNextAdapterRestoreForTesting(true)
    _ = try await completion(port, model: model.id, adapterID: adapter)
    let status = await host.status()
    #expect(status.model == nil, "a failed restore must not leave the request-local adapter resident")
    #expect(status.lastError?.contains("could not be restored") == true, "the failure is surfaced in status")
    #expect(try await ollamaChatStatus(port, model: model.id) != 200,
      "no-load routes are refused until the model is loaded again")
    // A load-capable request reloads cleanly with no adapter.
    _ = try await completion(port, model: model.id)
    let reloaded = await host.status().model
    #expect(reloaded?.id == model.id && reloaded?.adapter == nil && reloaded?.adapters == nil)
    await host.shutdown()
    didShutdown = true
  }
}
