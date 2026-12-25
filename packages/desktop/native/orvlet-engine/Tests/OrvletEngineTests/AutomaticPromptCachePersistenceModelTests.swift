// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

/// Exercises the HTTP request path with a real local MLX model when one is already present. These
/// acceptance tests never download a model and remain separate from the cache-store file tests.
@Suite(.serialized) struct AutomaticPromptCachePersistenceModelTests {
  init() { MetalLibraryAnchor.register }

  private static let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]
  private static let modelPrefix = "mlx-community/Qwen3-0.6B-4bit"
  private static let token = String(repeating: "5", count: 64)
  private static let sessionKey = "row-510-session-private-fixture"
  private static let prompt = "Where do ships dock?"
  private static let messages: [[String: String]] = [
    ["role": "system", "content": (1...24).map {
      "Rule \($0): answer in plain English, stay brief, and never invent facts about item \($0)."
    }.joined(separator: " ")],
    ["role": "user", "content": prompt],
  ]

  private func withState(_ body: (URL) async throws -> Void) async throws {
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-automatic-cache-model-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: state) }
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    try await body(state)
  }

  private func makeHost(state: URL, persistent: Bool = true) throws -> EngineModelHost {
    guard let home = Self.home else { throw FixtureUnavailable() }
    var options = EngineOptions()
    options.home = home
    options.promptReuse = true
    options.stateDirectory = state.path
    options.automaticPromptCachePersistence = persistent
    return EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
  }

  private func loadModel(on host: EngineModelHost) async throws -> String? {
    let id = await host.models().first(where: {
      $0.kind == "chat" && ($0.id == Self.modelPrefix || $0.id.hasPrefix(Self.modelPrefix + "/"))
    })?.id
    guard let id else { return nil }
    _ = try await host.load(id)
    return id
  }

  private func startServer(for host: EngineModelHost) throws -> (LocalModelServer, UInt16) {
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    return (server, UInt16(try #require(server.endpoint?.port)))
  }

  private func chat(_ port: UInt16, model: String, promptCacheEligible: Bool?, key: String = Self.sessionKey) async throws
    -> (status: Int, cached: Int, text: String) {
    var body: [String: Any] = [
      "model": model,
      "temperature": 0,
      "max_tokens": 24,
      "prompt_cache_key": key,
      "messages": Self.messages,
    ]
    if let promptCacheEligible { body["orvlet_prompt_cache_eligible"] = promptCacheEligible }
    let response = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    let json = (try? JSONSerialization.jsonObject(with: response.body) as? [String: Any]) ?? [:]
    let message = ((json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
    let usage = json["usage"] as? [String: Any]
    let cached = ((usage?["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int) ?? -1
    return (response.status, cached, message["content"] as? String ?? "")
  }

  private func chatWithMalformedEligibility(_ port: UInt16, model: String) async throws -> Int {
    let body: [String: Any] = [
      "model": model,
      "temperature": 0,
      "max_tokens": 24,
      "prompt_cache_key": "row-510-session-with-malformed-eligibility",
      "orvlet_prompt_cache_eligible": "true",
      "messages": Self.messages,
    ]
    return try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json").status
  }

  private func snapshotFiles(in state: URL) throws -> [URL] {
    let folder = state.appendingPathComponent(AutomaticPromptCacheStore.folderName, isDirectory: true)
    guard FileManager.default.fileExists(atPath: folder.path) else { return [] }
    return try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
      .filter { $0.pathExtension == AutomaticPromptCacheStore.fileExtension }
  }

  @Test func eligiblePromptCacheSurvivesARealEngineRestartAndPreservesTheAnswer() async throws {
    guard Self.home != nil else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME for automatic cache restart acceptance"); return }
    try await withState { state in
      let firstHost = try makeHost(state: state)
      guard let model = try await loadModel(on: firstHost) else {
        print("skipped: the supplied model home has no \(Self.modelPrefix) model")
        await firstHost.shutdown()
        return
      }
      let (firstServer, firstPort) = try startServer(for: firstHost)
      let cold = try await chat(firstPort, model: model, promptCacheEligible: true)
      #expect(cold.status == 200 && cold.cached == 0)
      let files = try snapshotFiles(in: state)
      #expect(files.count == 1, "an eligible successful request writes one cold snapshot")
      if let file = files.first {
        var info = stat()
        #expect(lstat(file.path, &info) == 0 && info.st_mode & 0o777 == 0o600)
        let directory = file.deletingLastPathComponent()
        #expect(lstat(directory.path, &info) == 0 && info.st_mode & 0o777 == 0o700)
        #expect(!file.lastPathComponent.contains(Self.sessionKey))
        let metadata = PromptCacheSlots.readMetadata(file)
        let metadataText = String(describing: metadata)
        #expect(!metadataText.contains(Self.sessionKey) && !metadataText.contains(Self.prompt))
      }
      try? firstServer.stop()
      await firstHost.shutdown()

      // A new host has no RAM entry. A hit here must have come from the engine-owned disk tier.
      let secondHost = try makeHost(state: state)
      guard let secondModel = try await loadModel(on: secondHost) else {
        Issue.record("The model used before restart is no longer available")
        await secondHost.shutdown()
        return
      }
      #expect(secondModel == model)
      let (secondServer, secondPort) = try startServer(for: secondHost)
      let restored = try await chat(secondPort, model: secondModel, promptCacheEligible: true)
      #expect(restored.status == 200)
      #expect(restored.cached >= 100, "the request reused the on-disk prompt prefix after restart: \(restored.cached)")
      #expect(restored.text == cold.text, "restoring a KV cache cannot change a temperature-0 answer")
      let isolated = try await chat(secondPort, model: secondModel, promptCacheEligible: true,
        key: "row-510-different-durable-session")
      #expect(isolated.status == 200 && isolated.cached == 0,
        "another durable session cannot restore the first session's prompt state")
      #expect(try snapshotFiles(in: state).count == 2,
        "the second session gets its own opaque snapshot")
      let cleared = try await http(secondPort, "POST", path: "/orvlet/cache/clear", token: Self.token,
        body: Data("{}".utf8), contentType: "application/json")
      #expect(cleared.status == 200)
      #expect(try snapshotFiles(in: state).isEmpty, "Clear cache removes every automatic prompt snapshot")
      try? secondServer.stop()
      await secondHost.shutdown()
    }
  }

  @Test func disabledSettingAndNonPersistentSessionRequestsNeverReadOrWriteTheColdTier() async throws {
    guard Self.home != nil else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME for persistence opt-in acceptance"); return }
    try await withState { state in
      // EngineOptions defaults to off. Even a positive per-request signal cannot enable persistence.
      let disabledHost = try makeHost(state: state, persistent: false)
      guard let disabledModel = try await loadModel(on: disabledHost) else {
        print("skipped: the supplied model home has no \(Self.modelPrefix) model")
        await disabledHost.shutdown()
        return
      }
      let (disabledServer, disabledPort) = try startServer(for: disabledHost)
      let disabled = try await chat(disabledPort, model: disabledModel, promptCacheEligible: true)
      #expect(disabled.status == 200 && disabled.cached == 0)
      #expect(try snapshotFiles(in: state).isEmpty)
      try? disabledServer.stop()
      await disabledHost.shutdown()

      // Seed a durable entry, then recreate the engine and model a temporary/deferred caller with
      // no positive eligibility marker. It must cold-prefill without touching the saved file.
      let durableHost = try makeHost(state: state)
      guard let durableModel = try await loadModel(on: durableHost) else {
        Issue.record("The local test model disappeared between host restarts")
        await durableHost.shutdown()
        return
      }
      let (durableServer, durablePort) = try startServer(for: durableHost)
      #expect(try await chat(durablePort, model: durableModel, promptCacheEligible: true).status == 200)
      let files = try snapshotFiles(in: state)
      #expect(files.count == 1)
      guard let file = files.first else {
        try? durableServer.stop()
        await durableHost.shutdown()
        return
      }
      let oldDate = Date(timeIntervalSince1970: 1_600_000_000)
      try FileManager.default.setAttributes([.modificationDate: oldDate], ofItemAtPath: file.path)
      try? durableServer.stop()
      await durableHost.shutdown()

      let temporaryHost = try makeHost(state: state)
      guard let temporaryModel = try await loadModel(on: temporaryHost) else {
        Issue.record("The local test model disappeared between host restarts")
        await temporaryHost.shutdown()
        return
      }
      let (temporaryServer, temporaryPort) = try startServer(for: temporaryHost)
      let temporary = try await chat(temporaryPort, model: temporaryModel, promptCacheEligible: false)
      #expect(temporary.status == 200 && temporary.cached == 0, "a non-persistent request cannot restore the durable session's cache")
      #expect(try snapshotFiles(in: state).map(\.lastPathComponent) == [file.lastPathComponent])
      let touched = try FileManager.default.attributesOfItem(atPath: file.path)[.modificationDate] as? Date
      #expect(touched == oldDate, "a non-persistent request does not even touch the disk entry")
      let missingMarker = try await chat(temporaryPort, model: temporaryModel, promptCacheEligible: nil,
        key: "row-510-session-without-eligibility")
      #expect(missingMarker.status == 200 && missingMarker.cached == 0)
      #expect(try snapshotFiles(in: state).map(\.lastPathComponent) == [file.lastPathComponent],
        "a missing marker cannot create another cold entry")
      #expect(try await chatWithMalformedEligibility(temporaryPort, model: temporaryModel) == 400,
        "the runtime-only eligibility field accepts strict booleans only")
      #expect(try snapshotFiles(in: state).map(\.lastPathComponent) == [file.lastPathComponent])
      try? temporaryServer.stop()
      await temporaryHost.shutdown()
    }
  }

  @Test func turningGlobalPersistenceOffErasesExistingSnapshotsAndCannotBeOverriddenPerRequest() async throws {
    guard Self.home != nil else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME for persistence opt-out acceptance"); return }
    try await withState { state in
      let host = try makeHost(state: state)
      guard let model = try await loadModel(on: host) else {
        print("skipped: the supplied model home has no \(Self.modelPrefix) model")
        await host.shutdown()
        return
      }
      let (server, port) = try startServer(for: host)
      #expect(try await chat(port, model: model, promptCacheEligible: true).status == 200)
      #expect(try snapshotFiles(in: state).count == 1)

      var disabled = EngineOptions()
      disabled.home = Self.home
      disabled.promptReuse = true
      disabled.stateDirectory = state.path
      disabled.automaticPromptCachePersistence = false
      try await host.configure(disabled)
      #expect(try snapshotFiles(in: state).isEmpty, "turning the setting off erases only the automatic tier")

      // The opt-out governs only the automatic disk tier (specs/orvlet-engine-cache-and-reasoning.md
      // "Automatic cold tier"); the in-memory hot tier of the still-loaded model may legitimately
      // serve this prefix, so the cached-token count is not a disk-tier signal here.
      let attemptedOverride = try await chat(port, model: model, promptCacheEligible: true)
      #expect(attemptedOverride.status == 200)
      #expect(try snapshotFiles(in: state).isEmpty, "a request marker cannot override the global opt-out")
      try? server.stop()
      await host.shutdown()

      // After a restart only the disk tier could supply the prefix; with the opt-out it must not.
      let restarted = try makeHost(state: state, persistent: false)
      guard let restartedModel = try await loadModel(on: restarted) else { await restarted.shutdown(); return }
      let (restartedServer, restartedPort) = try startServer(for: restarted)
      let afterRestart = try await chat(restartedPort, model: restartedModel, promptCacheEligible: true)
      #expect(afterRestart.status == 200 && afterRestart.cached == 0, "nothing was restored from disk after the opt-out")
      #expect(try snapshotFiles(in: state).isEmpty)
      try? restartedServer.stop()
      await restarted.shutdown()
    }
  }

  @Test func aCorruptColdSnapshotFallsBackToSuccessfulColdPrefill() async throws {
    guard Self.home != nil else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME for corrupt snapshot acceptance"); return }
    try await withState { state in
      let firstHost = try makeHost(state: state)
      guard let model = try await loadModel(on: firstHost) else {
        print("skipped: the supplied model home has no \(Self.modelPrefix) model")
        await firstHost.shutdown()
        return
      }
      let (firstServer, firstPort) = try startServer(for: firstHost)
      let initial = try await chat(firstPort, model: model, promptCacheEligible: true)
      #expect(initial.status == 200 && initial.cached == 0)
      let files = try snapshotFiles(in: state)
      #expect(files.count == 1)
      guard let file = files.first else {
        try? firstServer.stop()
        await firstHost.shutdown()
        return
      }
      try? firstServer.stop()
      await firstHost.shutdown()

      try Data("not a safetensors snapshot".utf8).write(to: file, options: .atomic)
      try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
      let corrupt = try Data(contentsOf: file)
      let nextHost = try makeHost(state: state)
      guard let nextModel = try await loadModel(on: nextHost) else {
        Issue.record("The local test model disappeared between host restarts")
        await nextHost.shutdown()
        return
      }
      let (nextServer, nextPort) = try startServer(for: nextHost)
      let fallback = try await chat(nextPort, model: nextModel, promptCacheEligible: true)
      #expect(fallback.status == 200, "a corrupt performance cache never fails inference")
      #expect(fallback.cached == 0, "a corrupt disk entry is rejected before cold prefill")
      #expect(try Data(contentsOf: file) != corrupt, "the successful cold request replaces the corrupt entry")
      #expect(!PromptCacheSlots.readMetadata(file).isEmpty, "the replacement is a validated engine snapshot")
      try? nextServer.stop()
      await nextHost.shutdown()
    }
  }

  private struct FixtureUnavailable: Error {}
}
