// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Session wipe review items (specs/orvlet-engine-cache-and-reasoning.md, "Session wipe"): a directory
/// in the cold-tier folder is never removed recursively, the batch snapshot copy leaves no unzeroed
/// host copy, and the GGUF kept context is cleared with llama.cpp's data-clearing memory clear.
@Suite(.serialized) struct PromptCacheSessionWipeRow1219ReviewTests {
  init() { MetalLibraryAnchor.register }

  private static let token = String(repeating: "8", count: 64)

  @Test func aDirectoryWithASnapshotNameIsNeverRemovedRecursively() throws {
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-wipe-dir-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: state) }
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    let store = AutomaticPromptCacheStore(stateDirectory: state)
    let partition = PromptCachePartition(key: "dir", salt: nil)
    let identity = AutomaticPromptCacheIdentity(partition: partition, cacheKey: "m")
    let folder = try store.prepareFolder()
    // Something planted a directory under a snapshot's name, with a file inside it.
    let directory = folder.appendingPathComponent(identity.fileName, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    let inner = directory.appendingPathComponent("keep.txt")
    try Data("must stay".utf8).write(to: inner)
    let receipt = try store.wipe(partition: partition)
    #expect(receipt.files == 0 && receipt.failed == 0)
    #expect(try Data(contentsOf: inner) == Data("must stay".utf8), "a non-empty directory is not deleted")
  }

  @Test func aBatchSnapshotCopyLeavesNoUnzeroedHostCopy() throws {
    let source = MLXArray((0..<64).map { Float($0) + 1 }, [1, 2, 8, 4])
    let (copy, scrubbedBytes, scrubbedClean) = NativePromptReuse.materializedScrubbingHostCopy(source)
    #expect(copy.asArray(Float.self) == source.asArray(Float.self), "the materialized copy keeps the values")
    #expect(scrubbedBytes == source.nbytes && scrubbedClean, "the intermediate host bytes were zeroed")
  }

  @Test func theGGUFKeptContextIsClearedWithItsDataBuffers() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let home = environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME for the GGUF session wipe acceptance")
      return
    }
    let repository = "bartowski/Llama-3.2-1B-Instruct-GGUF"
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-gguf-wipe-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: state) }
    var options = EngineOptions()
    options.home = home
    options.stateDirectory = state.path
    options.promptReuse = true
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let model = await host.models().first(where: {
      $0.kind == "chat" && ($0.id == repository || $0.id.hasPrefix(repository + "/"))
    })?.id else {
      print("skipped: \(repository) is not in the supplied model home")
      await host.shutdown()
      return
    }
    _ = try await host.load(model)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    func chat(_ key: String) async throws -> (status: Int, cached: Int) {
      let body: [String: Any] = ["model": model, "temperature": 0, "max_tokens": 8, "prompt_cache_key": key,
        "messages": [["role": "system", "content": (1...20).map { "Rule \($0): answer briefly about harbor \($0)." }.joined(separator: " ")],
                     ["role": "user", "content": "Where do ships dock?"]]]
      let response = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
        body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
      let json = (try? JSONSerialization.jsonObject(with: response.body) as? [String: Any]) ?? [:]
      let usage = json["usage"] as? [String: Any]
      return (response.status, ((usage?["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int) ?? -1)
    }
    let key = "row-1219-gguf-session"
    #expect(try await chat(key).status == 200)
    let hot = try await chat(key)
    #expect(hot.status == 200 && hot.cached > 0, "the kept llama.cpp context serves the session: \(hot.cached)")
    let reply = try await http(port, "POST", path: EngineCacheAPI.wipeRoute, token: Self.token,
      body: try JSONSerialization.data(withJSONObject: ["prompt_cache_key": key]), contentType: "application/json")
    #expect(reply.status == 200, "\(String(decoding: reply.body, as: UTF8.self))")
    let memory = ((try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:])["memory"] as? [String: Any]
    #expect(memory?["kept_entries_dropped"] as? Int == 1)
    #expect(memory?["gguf_zeroed"] as? Int == 1, "\(String(describing: memory))")
    #expect(memory?["gguf_not_zeroed"] as? Int == 0)
    #expect(memory?["overwritten"] as? Bool == true)
    let after = try await chat(key)
    #expect(after.status == 200 && after.cached == 0, "nothing of the session's context survives: \(after.cached)")
    await host.shutdown()
  }
}
