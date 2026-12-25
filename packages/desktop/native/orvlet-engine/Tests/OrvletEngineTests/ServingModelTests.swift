// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

private final class ScriptedSystemAvailability: @unchecked Sendable {
  private let lock = NSLock()
  private var refusals = 0

  func refuseNextReads(_ count: Int) {
    lock.withLock { refusals = count }
  }

  func read() -> UInt64? {
    lock.withLock {
      guard refusals > 0 else { return UInt64.max }
      refusals -= 1
      return 0
    }
  }
}

/// Continuous batching with chunked prefill and prefix sharing on a real GGUF model
/// (specs/orvlet-engine-serving.md). Runs only with `ORVLET_ENGINE_TEST_MODEL_HOME` (read-only Hugging
/// Face cache links); otherwise it says it skipped.
@Suite(.serialized) struct ServingModelTests {
  init() { MetalLibraryAnchor.register }

  static let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]
  static let ggufModel = "bartowski/Llama-3.2-1B-Instruct-GGUF"
  static let mlxModel = "mlx-community/Qwen3-0.6B-4bit"
  static let token = String(repeating: "6", count: 64)
  static let reusableSystem = (1...24).map {
    "Rule \($0): answer briefly in plain English and keep the response factual."
  }.joined(separator: " ")

  private func host(governor: EngineGovernor? = nil, configure: (inout EngineOptions) -> Void = { _ in }) -> EngineModelHost? {
    guard let home = Self.home else { return nil }
    var options = EngineOptions()
    options.home = home
    configure(&options)
    return EngineModelHost(governor: governor ?? EngineGovernor(observeSystem: false), options: options)
  }

  private func id(_ host: EngineModelHost, _ repository: String) async -> String? {
    await host.models().filter { $0.kind == "chat" }.first { $0.id == repository || $0.id.hasPrefix(repository + "/") }?.id
  }

  private func request(_ text: String, system: String? = nil, maxTokens: Int = 24) -> LocalInferenceRequest {
    var messages: [LocalChatMessage] = []
    if let system { messages.append(.init(role: .system, content: system)) }
    messages.append(.init(role: .user, content: text))
    return LocalInferenceRequest(messages: messages, tools: [], toolChoice: .none, parallelTools: false, maxTokens: maxTokens, temperature: 0)
  }

  private func apiChat(_ port: UInt16, model: String, user: String = "What is 2 + 2? Answer with one number.") async throws
    -> (status: Int, cached: Int, text: String) {
    let body = try JSONSerialization.data(withJSONObject: [
      "model": model, "temperature": 0, "max_tokens": 8,
      "messages": [["role": "system", "content": Self.reusableSystem], ["role": "user", "content": user]],
    ])
    let response = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: body, contentType: "application/json")
    let json = try #require(try JSONSerialization.jsonObject(with: response.body) as? [String: Any])
    let choices = json["choices"] as? [[String: Any]] ?? []
    let message = choices.first?["message"] as? [String: Any] ?? [:]
    let usage = json["usage"] as? [String: Any] ?? [:]
    let prompt = usage["prompt_tokens_details"] as? [String: Any] ?? [:]
    return (response.status, prompt["cached_tokens"] as? Int ?? -1, message["content"] as? String ?? "")
  }

  /// Streams a request; returns when its first text arrived and its completion.
  private func timedStream(_ host: EngineModelHost, _ model: String, _ request: LocalInferenceRequest,
    started: ContinuousClock.Instant) async throws -> (first: Duration, completion: LocalChatCompletion) {
    let stream = try await host.stream(model: model, request: request)
    var first: Duration?
    var completion: LocalChatCompletion?
    for try await event in stream.events {
      switch event {
      case .text(let delta) where !delta.isEmpty && first == nil: first = started.duration(to: .now)
      case .completion(let receipt): completion = receipt
      default: break
      }
    }
    return (first ?? started.duration(to: .now), try #require(completion))
  }

  @Test func concurrentRequestsShareForwardPasses() async throws {
    guard let host = host(), let model = await id(host, Self.ggufModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.ggufModel)"); return
    }
    let questions = [("What is 2+2? Answer with one number.", "4"), ("Name the capital of France in one word.", "paris"),
      ("What color is a clear daytime sky? One word.", "blue"), ("How many legs does a spider have? One number.", "8|eight")]
    _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096)))
    let sequentialStart = ContinuousClock.now
    for (question, _) in questions { _ = try await host.complete(model: model, request: request(question)) }
    let sequential = sequentialStart.duration(to: .now)

    let loaded = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096), parallel: 4))
    #expect(loaded.batching?.slots == 4)
    // The batched context's allocation was measured at load (and reserved when above the estimate).
    print("serving: batched context allocated \(loaded.batching?.allocatedBytes ?? 0) bytes")
    #expect((loaded.batching?.allocatedBytes ?? 0) > 0)
    let batchedStart = ContinuousClock.now
    let answers = try await withThrowingTaskGroup(of: (Int, String).self) { group in
      for (index, (question, _)) in questions.enumerated() {
        group.addTask { (index, try await host.complete(model: model, request: request(question)).text) }
      }
      var results = [String](repeating: "", count: questions.count)
      for try await (index, text) in group { results[index] = text }
      return results
    }
    let batched = batchedStart.duration(to: .now)
    print("serving: 4 requests sequential \(sequential), batched \(batched); answers \(answers)")
    for (answer, (_, expected)) in zip(answers, questions) {
      #expect(expected.split(separator: "|").contains { answer.lowercased().contains($0) }, "\(answer) should contain \(expected)")
    }
    let batching = try #require(await host.status().batching)
    print("serving: batching \(batching)")
    #expect(batching.peak >= 2, "more than one request shared a forward pass")
    #expect(batching.sharedSteps > 0)
    await host.shutdown()
  }

  @Test func chunkedPrefillAndPrefixSharing() async throws {
    guard let host = host(), let model = await id(host, Self.ggufModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.ggufModel)"); return
    }
    _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(8192), parallel: 2))
    // A long prompt (about 3,500 tokens) and, just after it, a short one: with chunked prefill the
    // short request's first token does not wait for the long prompt to be read.
    let long = request("Here is a text. " + String(repeating: "The quick brown fox jumps over the lazy dog. ", count: 350)
      + "How many times does the word fox appear? Answer briefly.", maxTokens: 8)
    let started = ContinuousClock.now
    async let longResult = timedStream(host, model, long, started: started)
    try await Task.sleep(for: .milliseconds(30))
    let shortResult = try await timedStream(host, model, request("Say hi in one word.", maxTokens: 4), started: started)
    let longTimed = try await longResult
    print("serving: long first token \(longTimed.first), short first token \(shortResult.first)")
    #expect(shortResult.first < longTimed.first, "the short request answered while the long prompt was still being read")

    // A shared system prompt: the second request reuses the first one's cells for it.
    let system = "You are a careful assistant for a hardware store. " + String(repeating: "Always be polite and precise. ", count: 20)
    let first = Task { try await host.complete(model: model, request: request("Count from 1 to 40, separated by commas.", system: system, maxTokens: 120)) }
    for _ in 0..<400 {
      if let batching = await host.status().batching, batching.running >= 1, batching.steps > 3 { break }
      try await Task.sleep(for: .milliseconds(5))
    }
    let second = try await host.complete(model: model, request: request("Name one tool sold in a hardware store.", system: system))
    _ = try await first.value
    print("serving: shared prompt tokens \(second.cachedPromptTokens) of \(second.promptTokens)")
    #expect(second.cachedPromptTokens >= 32, "the system prompt's cells were shared")
    #expect(await host.status().batching?.sharesPrefixes == true)
    await host.shutdown()
  }

  /// MLX decode batching accepts the pinned Qwen3 text model at full precision and refuses a
  /// parallel profile with a quantized cache (specs/orvlet-engine-serving.md).
  @Test func aParallelMLXLoadBatchesOnlyAFullPrecisionTextCache() async throws {
    guard let host = host(), let model = await id(host, Self.mlxModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.mlxModel)"); return
    }
    do {
      _ = try await host.load(model, profile: NativeLoadProfile(kvPrecision: .int8, context: .tokens(2048), parallel: 2))
      Issue.record("A parallel MLX load with an 8-bit cache unexpectedly loaded")
    } catch {
      #expect((error as? CoreFailure)?.code == "unavailable_capability")
    }
    let loaded = try await host.load(model, profile: NativeLoadProfile(context: .tokens(2048), parallel: 2))
    #expect(loaded.batching?.slots == 2, "the Qwen3 MLX model loads with two decode rows")
    let answer = try await host.complete(model: model, request: request("What is 2+2? Answer with one number.", maxTokens: 16))
    #expect(answer.outputTokens > 0, "a request on the batched profile generates")
    await host.shutdown()
  }

  /// A GGUF model loaded by default keeps its rolling context between requests; `Clear cache`
  /// releases it, so the next identical request reuses nothing (specs/orvlet-engine-context-shift.md).
  @Test func clearCacheReleasesTheRollingGGUFContext() async throws {
    guard let host = host(configure: { $0.idleUnloadSeconds = 0 }), let model = await id(host, Self.ggufModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.ggufModel)"); return
    }
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    _ = try await host.load(model, profile: NativeLoadProfile())
    let first = try await apiChat(port, model: model)
    let reused = try await apiChat(port, model: model)
    #expect(first.status == 200 && reused.status == 200)
    #expect(reused.cached > 0, "the repeated prompt reuses the kept context")

    let clear = try await http(port, "POST", path: "/orvlet/cache/clear", token: Self.token,
      body: Data("{}".utf8), contentType: "application/json")
    let clearReply = try #require(try JSONSerialization.jsonObject(with: clear.body) as? [String: Any])
    print("serving: GGUF clear \(clearReply)")
    #expect(clear.status == 200 && clearReply["cleared"] as? Int == 1, "Clear cache releases the kept context")
    #expect((clearReply["tokens"] as? Int ?? 0) >= reused.cached)
    #expect(await host.ggufKeptForTesting().native == nil, "llama.cpp's kept context is freed")
    let after = try await apiChat(port, model: model)
    #expect(after.status == 200 && after.cached == 0, "nothing is reused after Clear cache")
    #expect(after.text == reused.text, "the answer is the same with and without reuse")
    await host.shutdown()
  }

  /// MLX decode batching (specs/orvlet-engine-serving.md): a full-precision Qwen3 text model loads
  /// with two parallel slots and answers; a quantized cache or a draft model with parallel slots is
  /// refused before anything is loaded.
  @Test func mlxParallelLoadIsAcceptedOnlyForAnEligibleProfile() async throws {
    guard let host = host(), let model = await id(host, Self.mlxModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.mlxModel)"); return
    }
    _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(2048), parallel: 2))
    #expect(await host.engineForModel(model) != nil, "Qwen3 with parallel: 2 is resident")
    let reply = try await host.complete(model: model, request: request("What is 2 + 2? Answer with one number.", maxTokens: 8))
    #expect(reply.promptTokens > 0, "the batched model answers a real request")
    await host.shutdown()

    guard let fresh = self.host() else { return }
    do {
      _ = try await fresh.load(model, profile: NativeLoadProfile(kvPrecision: .int8, context: .tokens(2048), parallel: 2))
      Issue.record("an 8-bit cache with parallel slots was accepted")
    } catch let failure as CoreFailure {
      #expect(failure.code == "unavailable_capability")
      #expect(failure.message.contains("decode batching"))
    }
    do {
      _ = try await fresh.load(model, profile: NativeLoadProfile(context: .tokens(2048), draftModel: model, parallel: 2))
      Issue.record("a draft model with parallel slots was accepted")
    } catch let failure as CoreFailure {
      #expect(failure.code == "unavailable_capability" || failure.code == "invalid_input", "refused as ineligible: \(failure.code)")
    }
    #expect(await fresh.engineForModel(model) == nil, "an ineligible parallel profile loads nothing")
    await fresh.shutdown()
  }

  /// Two cached checkpoints stay resident in separate engines, and A/B/A API calls return to A's
  /// own prompt cache instead of retargeting the active model.
  @Test func twoResidentModelsRouteABACallsThroughTheirOwnCaches() async throws {
    guard let host = host(configure: { $0.idleUnloadSeconds = 0 }),
      let mlx = await id(host, Self.mlxModel), let gguf = await id(host, Self.ggufModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with both (Self.mlxModel) and (Self.ggufModel)")
      return
    }
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    _ = try await host.load(mlx, profile: NativeLoadProfile(context: .tokens(2048)))
    let first = try await apiChat(port, model: mlx)
    let reused = try await apiChat(port, model: mlx)
    #expect(first.status == 200 && reused.status == 200)
    #expect(reused.cached > 0, "model A's repeated system prompt is retained")
    let mlxEngine = try #require(await host.engineForModel(mlx))

    _ = try await host.load(gguf, profile: NativeLoadProfile(context: .tokens(4096)))
    let ggufEngine = try #require(await host.engineForModel(gguf))
    #expect(mlxEngine !== ggufEngine, "each resident slot owns a distinct native engine")
    #expect(Set(await host.modelIdentifiers()) == Set([mlx, gguf]))
    let listings = await host.modelListing()
    #expect(listings.first { $0.id == mlx }?.loaded == true)
    #expect(listings.first { $0.id == gguf }?.loaded == true)

    let b = try await apiChat(port, model: gguf)
    let bReused = try await apiChat(port, model: gguf)
    let aAgain = try await apiChat(port, model: mlx)
    #expect(b.status == 200 && bReused.status == 200 && aAgain.status == 200)
    #expect(bReused.cached > 0, "model B keeps its own rolling prompt cache")
    #expect(aAgain.cached > 0, "model A keeps its prompt cache after serving model B")
    #expect(try #require(await host.engineForModel(mlx)) === mlxEngine)
    #expect(await host.status().model?.id == mlx, "the active model follows the latest admitted request")

    let clear = try await http(port, "POST", path: "/orvlet/cache/clear", token: Self.token,
      body: Data("{}".utf8), contentType: "application/json")
    let clearReply = try #require(try JSONSerialization.jsonObject(with: clear.body) as? [String: Any])
    // Clear fans out over every resident engine (EngineModelHost.clearPromptCache): both kept caches
    // (MLX rolling cache and the kept GGUF context) are counted, and neither model reuses anything after.
    #expect(clear.status == 200 && (clearReply["cleared"] as? Int ?? 0) >= 2,
      "Clear cache reaches both resident model engines")
    #expect(try await apiChat(port, model: mlx).cached == 0)
    #expect(try await apiChat(port, model: gguf).cached == 0)

    let openAIModels = try await http(port, path: "/v1/models", token: Self.token)
    #expect(openAIModels.status == 200)
    // Decode the JSON: the raw body escapes "/" in model ids.
    let openAIJSON = try #require(try JSONSerialization.jsonObject(with: openAIModels.body) as? [String: Any])
    let openAIIDs = Set((openAIJSON["data"] as? [[String: Any]] ?? []).compactMap { $0["id"] as? String })
    #expect(openAIIDs.isSuperset(of: [mlx, gguf]))
    let ollamaPS = try await http(port, path: "/api/ps", token: Self.token)
    #expect(ollamaPS.status == 200)
    let ps = try #require(try JSONSerialization.jsonObject(with: ollamaPS.body) as? [String: Any])
    let residentNames = Set((ps["models"] as? [[String: Any]] ?? []).compactMap { $0["name"] as? String })
    #expect(residentNames.isSuperset(of: [mlx, gguf]))

    await host.signaturePolicyChanged()
    #expect(await host.modelIdentifiers().isEmpty, "signature invalidation retires every resident slot")
    await host.shutdown()
    #expect(await host.modelIdentifiers().isEmpty, "shutdown leaves no resident model")
  }

  /// A transient reservation refusal evicts the least-recently-used unpinned slot and retries the
  /// actual cached-model load. Critical pressure remains fail-closed and does not evict.
  @Test func memoryPressureUsesEligibleLRUAndPreservesSlotsAtCriticalPressure() async throws {
    guard let home = Self.home else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with both test models")
      return
    }
    let availability = ScriptedSystemAvailability()
    let governor = EngineGovernor(observeSystem: false, systemAvailable: { availability.read() })
    var options = EngineOptions()
    options.home = home
    options.idleUnloadSeconds = 0
    let host = EngineModelHost(governor: governor, options: options)
    guard let mlx = await id(host, Self.mlxModel), let gguf = await id(host, Self.ggufModel) else {
      print("skipped: (Self.mlxModel) and (Self.ggufModel) must both be present in the supplied model home")
      return
    }

    _ = try await host.load(mlx, profile: NativeLoadProfile(context: .tokens(2048)))
    availability.refuseNextReads(2)
    _ = try await host.load(gguf, profile: NativeLoadProfile(context: .tokens(4096)))
    #expect(await host.engineForModel(mlx) == nil, "a resource-pressure retry evicts the eligible LRU slot")
    #expect(await host.engineForModel(gguf) != nil)

    governor.record(NativeSystemConditions(memoryPressure: 2, thermalState: 0, lowPowerMode: false))
    do {
      _ = try await host.load(mlx, profile: NativeLoadProfile(context: .tokens(2048)))
      Issue.record("Critical memory pressure unexpectedly loaded another model")
    } catch {
      #expect((error as? CoreFailure)?.code == "resource_pressure")
    }
    #expect(await host.engineForModel(gguf) != nil, "critical pressure never evicts the remaining resident model")
    await host.shutdown()
  }

  static let mlxModelB = "mlx-community/Llama-3.2-1B-Instruct-4bit"
  static let mlxModelLarge = "mlx-community/Qwen3-8B-4bit"

  /// Three resident models: Clear reaches every one of them, and memory-pressure eviction follows use
  /// order, not load order. Loads A, B, C; uses A then C, so B is least recently used although A was
  /// loaded first. A refused reservation for D evicts B only; the next one evicts A (used before C).
  @Test func threeResidentModelsClearEveryCacheAndEvictInUseOrder() async throws {
    guard let home = Self.home else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with the test models"); return
    }
    let availability = ScriptedSystemAvailability()
    let governor = EngineGovernor(observeSystem: false, systemAvailable: { availability.read() })
    var options = EngineOptions()
    options.home = home
    options.idleUnloadSeconds = 0
    let host = EngineModelHost(governor: governor, options: options)
    guard let a = await id(host, Self.mlxModel), let b = await id(host, Self.ggufModel),
      // c is a second MLX chat model that keeps a prompt cache (Qwen3-8B); d only triggers eviction.
      let c = await id(host, Self.mlxModelLarge), let d = await id(host, Self.mlxModelB) else {
      print("skipped: \(Self.mlxModel), \(Self.ggufModel), \(Self.mlxModelB) and \(Self.mlxModelLarge) must be present")
      return
    }
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    _ = try await host.load(a, profile: NativeLoadProfile(context: .tokens(2048)))
    _ = try await host.load(b, profile: NativeLoadProfile(context: .tokens(4096)))
    _ = try await host.load(c, profile: NativeLoadProfile(context: .tokens(2048)))
    #expect(Set(await host.modelIdentifiers()) == Set([a, b, c]), "three models are resident together")
    for model in [a, b, c] {
      _ = try await apiChat(port, model: model)
      #expect(try await apiChat(port, model: model).cached > 0, "\(model) keeps its own prompt cache")
    }
    let clear = try await http(port, "POST", path: "/orvlet/cache/clear", token: Self.token,
      body: Data("{}".utf8), contentType: "application/json")
    let clearReply = try #require(try JSONSerialization.jsonObject(with: clear.body) as? [String: Any])
    #expect(clear.status == 200 && (clearReply["cleared"] as? Int ?? 0) >= 3, "Clear counts every resident model's cache")
    for model in [a, b, c] {
      #expect(try await apiChat(port, model: model).cached == 0, "Clear reached \(model)")
    }

    // Use order now a, b, c; use a then c, so b is least recently used.
    _ = try await apiChat(port, model: a)
    _ = try await apiChat(port, model: c)
    availability.refuseNextReads(2)
    _ = try await host.load(d, profile: NativeLoadProfile(context: .tokens(2048)))
    #expect(Set(await host.modelIdentifiers()) == Set([a, c, d]), "the least recently used model (b) was evicted, not the first loaded (a)")

    availability.refuseNextReads(2)
    _ = try await host.load(b, profile: NativeLoadProfile(context: .tokens(4096)))
    #expect(Set(await host.modelIdentifiers()) == Set([c, d, b]), "next the least recently used is a (used before c)")
    await host.shutdown()
  }

  /// Pinned slots have no idle expiry; an unpinned slot follows its own preset TTL independently.
  @Test func pinnedAndExpiringSlotsFollowPerModelIdleSettings() async throws {
    guard let home = Self.home else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with both test models")
      return
    }
    var options = EngineOptions()
    options.home = home
    options.idleUnloadSeconds = 1
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let mlx = await id(host, Self.mlxModel), let gguf = await id(host, Self.ggufModel) else {
      print("skipped: (Self.mlxModel) and (Self.ggufModel) must both be present in the supplied model home")
      return
    }
    var pinned = EngineModelPreset(model: mlx)
    pinned.keepLoaded = true
    pinned.idleUnloadSeconds = 1
    var expiring = EngineModelPreset(model: gguf)
    expiring.idleUnloadSeconds = 1
    options.presets = [pinned, expiring]
    try await host.configure(options)

    _ = try await host.load(mlx, profile: NativeLoadProfile(context: .tokens(2048)))
    _ = try await host.load(gguf, profile: NativeLoadProfile(context: .tokens(4096)))
    let expiryLimit = ContinuousClock.now.advanced(by: .seconds(5))
    while await host.engineForModel(gguf) != nil, ContinuousClock.now < expiryLimit {
      try await Task.sleep(for: .milliseconds(25))
    }
    #expect(await host.engineForModel(gguf) == nil, "the unpinned slot expires on its own TTL")
    #expect(await host.engineForModel(mlx) != nil, "the pinned slot remains resident")
    let loaded = await host.loadedModels()
    #expect(loaded.first { $0.id == mlx }?.expiresAt == nil)
    await host.shutdown()
    #expect(await host.engineForModel(mlx) == nil, "shutdown unloads pinned slots too")
  }
}
