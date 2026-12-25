// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation
import Testing
@testable import OrvletEngine

/// Encrypted cold snapshots on the real HTTP request path with a real local MLX model that is already
/// on disk (specs/orvlet-engine-cache-and-reasoning.md, "Encrypted cold snapshots"). Runs only with
/// `ORVLET_ENGINE_TEST_MODEL_HOME`; never downloads a model.
@Suite(.serialized) struct AutomaticPromptCacheSealedModelRow1218Tests {
  init() { MetalLibraryAnchor.register }

  private static let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]
  private static let modelPrefix = "mlx-community/Qwen3-0.6B-4bit"
  private static let token = String(repeating: "6", count: 64)
  private static let sessionKey = "row-1218-durable-session-fixture"
  private static let secretPhrase = "Synthetic-1218-harbor-ledger-entry"
  private static let messages: [[String: String]] = [
    ["role": "system", "content": (1...24).map {
      "Rule \($0): answer in plain English, stay brief, and keep \(secretPhrase) private for item \($0)."
    }.joined(separator: " ")],
    ["role": "user", "content": "Where do ships dock?"],
  ]
  private static let keyA = PromptCacheSealingKey(keyId: "0a1b2c3d4e5f6071", key: SymmetricKey(data: Data(repeating: 0x21, count: 32)))!
  private static let keyB = PromptCacheSealingKey(keyId: "7a6b5c4d3e2f1001", key: SymmetricKey(data: Data(repeating: 0x42, count: 32)))!

  private func withState(_ body: (URL) async throws -> Void) async throws {
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-sealed-cache-model-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: state) }
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    try await body(state)
  }

  private func options(state: URL, encrypted: Bool) -> EngineOptions {
    var options = EngineOptions()
    options.home = Self.home
    options.promptReuse = true
    options.stateDirectory = state.path
    options.automaticPromptCachePersistence = true
    options.automaticPromptCacheEncryption = encrypted
    return options
  }

  private func makeHost(state: URL, encrypted: Bool, key: PromptCacheSealingKey?) async throws -> EngineModelHost {
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options(state: state, encrypted: encrypted))
    if let key { try await host.setPromptCacheSealingKey(key) }
    return host
  }

  private func loadModel(on host: EngineModelHost) async throws -> String? {
    let id = await host.models().first(where: {
      $0.kind == "chat" && ($0.id == Self.modelPrefix || $0.id.hasPrefix(Self.modelPrefix + "/"))
    })?.id
    guard let id else { return nil }
    _ = try await host.load(id)
    return id
  }

  private func chat(_ host: EngineModelHost, model: String) async throws -> (status: Int, cached: Int, text: String) {
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let body: [String: Any] = [
      "model": model, "temperature": 0, "max_tokens": 24, "prompt_cache_key": Self.sessionKey,
      "orvlet_prompt_cache_eligible": true, "messages": Self.messages,
    ]
    let response = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    let json = (try? JSONSerialization.jsonObject(with: response.body) as? [String: Any]) ?? [:]
    let message = ((json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
    let usage = json["usage"] as? [String: Any]
    let cached = ((usage?["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int) ?? -1
    return (response.status, cached, message["content"] as? String ?? "")
  }

  private func snapshots(_ state: URL) throws -> [URL] {
    let folder = state.appendingPathComponent(AutomaticPromptCacheStore.folderName, isDirectory: true)
    guard FileManager.default.fileExists(atPath: folder.path) else { return [] }
    return try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
      .filter { !$0.lastPathComponent.hasPrefix(".") }
  }

  /// Text that a plaintext snapshot of this request holds in its header.
  private static let plaintextNeedles = [Data("orvlet.tokens".utf8), Data("__metadata__".utf8), Data("orvlet.model".utf8),
    Data(sessionKey.utf8), Data(secretPhrase.utf8)]

  @Test func sealedSnapshotsRestoreAcrossARealRestartOnlyWithTheirKey() async throws {
    guard Self.home != nil else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME for sealed cache acceptance"); return }
    try await withState { state in
      // 1. Encryption on with key A: the cold request writes one sealed snapshot.
      let first = try await makeHost(state: state, encrypted: true, key: Self.keyA)
      guard let model = try await loadModel(on: first) else {
        print("skipped: the supplied model home has no \(Self.modelPrefix) model")
        await first.shutdown()
        return
      }
      let cold = try await chat(first, model: model)
      #expect(cold.status == 200 && cold.cached == 0)
      let sealed = try snapshots(state)
      #expect(sealed.count == 1 && sealed.first?.pathExtension == "sealed")
      let file = try #require(sealed.first)
      let bytes = try Data(contentsOf: file)
      #expect(bytes.prefix(8) == Data("ORVPCS1\0".utf8))
      #expect(Self.plaintextNeedles.allSatisfy { bytes.range(of: $0) == nil }, "no snapshot metadata or prompt text on disk")
      var info = stat()
      #expect(lstat(file.path, &info) == 0 && info.st_mode & 0o777 == 0o600)
      let status = await first.status()
      #expect(status.promptCacheEncryption == PromptCacheEncryptionStatus(required: true, keyId: "0a1b2c3d4e5f6071"))
      await first.shutdown()

      // 2. A real restart with the same key: only the sealed disk entry can supply the prefix.
      let second = try await makeHost(state: state, encrypted: true, key: Self.keyA)
      _ = try await loadModel(on: second)
      let restored = try await chat(second, model: model)
      #expect(restored.status == 200)
      #expect(restored.cached >= 100, "the sealed snapshot restored the prompt prefix: \(restored.cached)")
      #expect(restored.text == cold.text, "a restored cache cannot change a temperature-0 answer")
      await second.shutdown()

      // 3. A restart without the key (the CLI daemon, a reset Keychain): nothing is read or written.
      let before = try Data(contentsOf: file)
      let keyless = try await makeHost(state: state, encrypted: true, key: nil)
      _ = try await loadModel(on: keyless)
      let withoutKey = try await chat(keyless, model: model)
      #expect(withoutKey.status == 200 && withoutKey.cached == 0, "no key: a cold prefill, never a plaintext fallback")
      #expect(try snapshots(state).map(\.lastPathComponent) == [file.lastPathComponent], "nothing new is written")
      #expect(try Data(contentsOf: file) == before, "the sealed snapshot is kept for its key")
      #expect(await keyless.status().promptCacheEncryption == PromptCacheEncryptionStatus(required: true, keyId: nil))
      await keyless.shutdown()

      // 4. Another key: the old key's snapshot is wiped; the next request seals with the new key.
      let rotated = try await makeHost(state: state, encrypted: true, key: Self.keyB)
      try await rotated.enforcePromptCacheTierMode()
      #expect(try snapshots(state).isEmpty, "snapshots of another key are wiped")
      _ = try await loadModel(on: rotated)
      let afterRotation = try await chat(rotated, model: model)
      #expect(afterRotation.status == 200 && afterRotation.cached == 0)
      let rotatedFiles = try snapshots(state)
      #expect(rotatedFiles.count == 1 && PromptCacheSnapshotSeal.keyId(of: rotatedFiles[0]) == "7a6b5c4d3e2f1001")

      // 5. Encryption off: the sealed snapshot is wiped and plaintext snapshots resume.
      try await rotated.configure(options(state: state, encrypted: false))
      #expect(try snapshots(state).isEmpty, "turning encryption off wipes the sealed snapshots")
      let plain = try await chat(rotated, model: model)
      #expect(plain.status == 200)
      #expect(try snapshots(state).map(\.pathExtension) == ["safetensors"])
      await rotated.shutdown()
    }
  }

  @Test func turningEncryptionOnWipesExistingPlaintextSnapshots() async throws {
    guard Self.home != nil else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME for sealed cache acceptance"); return }
    try await withState { state in
      let host = try await makeHost(state: state, encrypted: false, key: nil)
      guard let model = try await loadModel(on: host) else { await host.shutdown(); return }
      #expect(try await chat(host, model: model).status == 200)
      let plaintext = try snapshots(state)
      #expect(plaintext.map(\.pathExtension) == ["safetensors"])
      let plaintextBytes = try Data(contentsOf: plaintext[0])
      #expect(plaintextBytes.range(of: Data("orvlet.tokens".utf8)) != nil, "control: a plaintext snapshot exposes its metadata")

      try await host.configure(options(state: state, encrypted: true))
      #expect(try snapshots(state).isEmpty, "turning encryption on wipes the plaintext snapshot")
      // Required without a key: the cold tier is inactive.
      #expect(try await chat(host, model: model).status == 200)
      #expect(try snapshots(state).isEmpty)
      try await host.setPromptCacheSealingKey(Self.keyA)
      #expect(try await chat(host, model: model).status == 200)
      #expect(try snapshots(state).map(\.pathExtension) == ["sealed"])
      await host.shutdown()
    }
  }
}
