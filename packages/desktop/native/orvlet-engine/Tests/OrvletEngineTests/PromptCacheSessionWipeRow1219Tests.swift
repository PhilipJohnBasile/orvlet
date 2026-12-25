// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Session wipe (specs/orvlet-engine-cache-and-reasoning.md, "Session wipe"): the cold tier's
/// zero-overwrite, the loopback route and its receipt, and a real-model acceptance that is skipped
/// unless a local model home is supplied.
@Suite(.serialized) struct PromptCacheSessionWipeRow1219Tests {
  init() { MetalLibraryAnchor.register }

  private static let token = String(repeating: "9", count: 64)

  // MARK: Store

  private func withStore(_ body: (AutomaticPromptCacheStore, URL) throws -> Void) throws {
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-session-wipe-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: state) }
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    try body(AutomaticPromptCacheStore(stateDirectory: state), state)
  }

  private func identity(_ key: String, partition: String, role: AutomaticPromptCacheIdentity.Role = .main)
    -> AutomaticPromptCacheIdentity {
    AutomaticPromptCacheIdentity(partition: PromptCachePartition(key: partition, salt: nil), cacheKey: key, role: role)
  }

  /// Reads a file through a descriptor opened before the wipe. The descriptor keeps the inode, so it
  /// shows what the wipe wrote into the file's own blocks even after the name is unlinked.
  private final class OpenFile {
    let descriptor: Int32
    init(_ url: URL) { descriptor = open(url.path, O_RDONLY) }
    deinit { if descriptor >= 0 { close(descriptor) } }
    func contents(_ count: Int) -> Data {
      var buffer = [UInt8](repeating: 0xEE, count: count)
      let got = buffer.withUnsafeMutableBytes { pread(descriptor, $0.baseAddress, count, 0) }
      return Data(buffer.prefix(max(0, got)))
    }
  }

  @Test func overwritesTheSelectedPartitionInPlaceAndLeavesEverythingElse() throws {
    try withStore { store, state in
      let secret = Data((0..<3_000_000).map { UInt8(truncatingIfNeeded: $0 &* 31 &+ 7) | 1 })
      let wiped = identity("model-a", partition: "session-to-wipe")
      let wipedDraft = identity("model-a", partition: "session-to-wipe", role: .draft)
      let other = identity("model-a", partition: "other-session")
      for item in [wiped, wipedDraft, other] {
        try store.save(item, estimatedBytes: UInt64(secret.count)) { try secret.write(to: $0) }
      }
      let wipedFile = try #require(try store.existing(wiped))
      let draftFile = try #require(try store.existing(wipedDraft))
      let otherFile = try #require(try store.existing(other))
      let wipedHandle = OpenFile(wipedFile)
      let draftHandle = OpenFile(draftFile)
      #expect(wipedHandle.contents(secret.count) == secret, "the descriptor reads the snapshot before the wipe")

      // A scratch file of the same partition left by an interrupted save, and a symbolic link whose
      // target must never be opened.
      let digest = wiped.partitionDigest
      let scratch = store.folder.appendingPathComponent(".tmp-\(digest)-\(UUID().uuidString).safetensors")
      try secret.write(to: scratch)
      let outside = state.appendingPathComponent("outside.bin")
      try Data("must stay".utf8).write(to: outside)
      let linkName = store.folder.appendingPathComponent(wiped.partitionDigest + "-" + String(repeating: "a", count: 64) + ".safetensors")
      #expect(symlink(outside.path, linkName.path) == 0)

      let receipt = try store.wipe(partition: PromptCachePartition(key: "session-to-wipe", salt: nil))
      #expect(receipt.files == 3, "main, draft and the scratch file; a symbolic link is not a file")
      #expect(receipt.scratchFiles == 1 && receipt.shared == 0)
      #expect(receipt.verifiedZero == 3 && receipt.failed == 0)
      #expect(receipt.bytes == UInt64(secret.count) * 3)

      #expect(wipedHandle.contents(secret.count) == Data(count: secret.count), "overwritten in place, not merely unlinked")
      #expect(draftHandle.contents(secret.count) == Data(count: secret.count))
      #expect(!FileManager.default.fileExists(atPath: wipedFile.path))
      #expect(!FileManager.default.fileExists(atPath: draftFile.path))
      #expect(!FileManager.default.fileExists(atPath: scratch.path))
      #expect((try? FileManager.default.destinationOfSymbolicLink(atPath: linkName.path)) == nil, "the symbolic link itself was removed")
      #expect(try Data(contentsOf: outside) == Data("must stay".utf8), "a link target is never overwritten")

      #expect(try Data(contentsOf: otherFile) == secret, "another partition's snapshot is untouched")
      #expect(try store.list().count == 1)
    }
  }

  @Test func aHardLinkedUserFileIsNeverWrittenOnlyTheEngineNameIsRemoved() throws {
    try withStore { store, state in
      let item = identity("m", partition: "linked")
      let user = state.appendingPathComponent("my-notes.txt")
      let notes = Data("the user's own notes, which must survive".utf8)
      try store.save(item, estimatedBytes: UInt64(notes.count)) { try notes.write(to: $0) }
      let file = try #require(try store.existing(item))
      // Something outside the engine gave the snapshot's inode another name.
      #expect(link(file.path, user.path) == 0)
      let receipt = try store.wipe(partition: PromptCachePartition(key: "linked", salt: nil))
      #expect(receipt.files == 1 && receipt.shared == 1)
      #expect(receipt.verifiedZero == 0 && receipt.bytes == 0 && receipt.failed == 0)
      #expect(!FileManager.default.fileExists(atPath: file.path), "the engine's own name is unlinked")
      #expect(try Data(contentsOf: user) == notes, "the other name's content is intact")
    }
  }

  @Test func aFileSwappedBetweenInspectionAndOpenIsNeverWritten() throws {
    try withStore { store, state in
      let item = identity("m", partition: "swapped")
      try store.save(item, estimatedBytes: 4) { try Data("snap".utf8).write(to: $0) }
      let file = try #require(try store.existing(item))
      let foreign = state.appendingPathComponent("foreign.bin")
      let foreignBytes = Data("not the engine's file".utf8)
      try foreignBytes.write(to: foreign)
      let foreignHandle = OpenFile(foreign)
      // Between lstat and open, the name is made to point at a different inode.
      store.wipeOpenHookForTesting = { url in
        guard url.path == file.path else { return }
        _ = unlink(url.path)
        _ = link(foreign.path, url.path)
        _ = unlink(foreign.path)
      }
      let receipt = try store.wipe(partition: PromptCachePartition(key: "swapped", salt: nil))
      #expect(receipt.files == 1 && receipt.failed == 1 && receipt.verifiedZero == 0)
      #expect(foreignHandle.contents(foreignBytes.count) == foreignBytes, "the inode that was not inspected was not written")
    }
  }

  @Test func wipingEveryPartitionAndAnEmptyFolderAreMeasuredHonestly() throws {
    try withStore { store, _ in
      let empty = try store.wipe(partition: nil)
      #expect(empty == AutomaticPromptCacheStore.WipeReceipt())
      for index in 0..<3 {
        try store.save(identity("m", partition: "p\(index)"), estimatedBytes: 4) { try Data("data".utf8).write(to: $0) }
      }
      let receipt = try store.wipe(partition: nil)
      #expect(receipt.files == 3 && receipt.verifiedZero == 3 && receipt.bytes == 12)
      #expect(try store.list().isEmpty)
    }
  }

  @Test func aFileThatCannotBeOverwrittenIsCountedAsFailedAndStillRemoved() throws {
    try withStore { store, _ in
      let item = identity("m", partition: "readonly")
      try store.save(item, estimatedBytes: 6) { try Data("secret".utf8).write(to: $0) }
      let file = try #require(try store.existing(item))
      let handle = OpenFile(file)
      #expect(chmod(file.path, 0o400) == 0)
      let receipt = try store.wipe(partition: PromptCachePartition(key: "readonly", salt: nil))
      #expect(receipt.files == 1 && receipt.failed == 1 && receipt.verifiedZero == 0 && receipt.bytes == 0)
      #expect(!FileManager.default.fileExists(atPath: file.path), "an unverifiable file is still unlinked")
      #expect(handle.contents(6) == Data("secret".utf8), "the receipt does not claim an overwrite that did not happen")
    }
  }

  // MARK: In-memory key/value buffers

  private static func filledCache(_ tokens: Int, seed: Float) -> [KVCache] {
    let layer = KVCacheSimple()
    let values = MLXArray((0..<(tokens * 8)).map { Float($0 % 97) + seed }, [1, 2, tokens, 4])
    _ = layer.update(keys: values + 1, values: values + 2)
    eval(layer.innerState())
    return [layer]
  }

  private static func keep(_ store: NativePromptReuse, _ partition: PromptCachePartition, _ cache: [KVCache], tokens: Int,
    governor: EngineGovernor) {
    let admission = store.begin(partition: partition)
    _ = store.take(admission: admission, key: "model/upstream", partition: partition, prompt: Array(0..<tokens),
      schedule: NativePromptSchedule.standard(tokens: tokens))
    #expect(store.stage(admission: admission, key: "model/upstream", partition: partition, prompt: Array(0..<tokens),
      cache: cache, boundary: CacheAndReasoningTests.boundary(tokens: tokens)))
    #expect(store.commit(reserve: CacheAndReasoningTests.reserve(governor)))
  }

  private static func bytes(_ array: MLXArray) -> [UInt8] {
    array.asData(access: .copy).data.map { $0 }
  }

  @Test func keptKeyValueBuffersAreZeroedInPlaceBeforeRelease() throws {
    let governor = EngineGovernor(observeSystem: false)
    let store = NativePromptReuse()
    let wiped = PromptCachePartition(key: "wiped", salt: nil)
    let kept = PromptCachePartition(key: "kept", salt: nil)
    let wipedCache = Self.filledCache(64, seed: 3)
    let keptCache = Self.filledCache(64, seed: 5)
    Self.keep(store, wiped, wipedCache, tokens: 64, governor: governor)
    Self.keep(store, kept, keptCache, tokens: 64, governor: governor)
    // The test keeps its own references to the very arrays the store holds.
    let wipedArrays = wipedCache[0].innerState()
    let keptBefore = keptCache[0].innerState().map(Self.bytes)
    #expect(wipedArrays.allSatisfy { Self.bytes($0).contains { $0 != 0 } })

    let taken = store.takeForWipe(wiped)
    #expect(taken.cleared == 1 && !taken.inUse)
    let zeroed = NativeKVZeroizer.zero(taken.removed, retained: taken.retained)
    // 2 KV arrays + 1 retained raw boundary logit row are all zeroed and verified in place.
    let expectedBoundaryBytes = CacheAndReasoningTests.boundary(tokens: 64).bytes
    #expect(zeroed.arrays == 3 && zeroed.verifiedArrays == 3 && zeroed.skippedShared == 0 && zeroed.skippedNonContiguous == 0)
    #expect(zeroed.bytes == UInt64(wipedArrays.reduce(0) { $0 + $1.nbytes }) + expectedBoundaryBytes)
    for array in wipedArrays {
      #expect(Self.bytes(array).allSatisfy { $0 == 0 }, "the array's own buffer now holds zeros")
    }
    #expect(keptCache[0].innerState().map(Self.bytes) == keptBefore, "another partition's buffers are untouched")
    #expect(store.retained(wiped) == nil && store.retained(kept) != nil)
  }

  @Test func aBufferAnotherRetainedCacheSharesIsReleasedWithoutBeingWritten() throws {
    let governor = EngineGovernor(observeSystem: false)
    let store = NativePromptReuse()
    let wiped = PromptCachePartition(key: "wiped-shared", salt: nil)
    let other = PromptCachePartition(key: "other-shared", salt: nil)
    let shared = Self.filledCache(32, seed: 7)
    // Two partitions retain cache objects backed by the same arrays.
    let alias = KVCacheSimple()
    alias.state = shared[0].state
    Self.keep(store, wiped, shared, tokens: 32, governor: governor)
    Self.keep(store, other, [alias], tokens: 32, governor: governor)
    let before = shared[0].innerState().map(Self.bytes)
    let taken = store.takeForWipe(wiped)
    let zeroed = NativeKVZeroizer.zero(taken.removed, retained: taken.retained)
    // The wiped entry's own boundary logit row is zeroed (1); the 2 shared KV arrays are skipped.
    #expect(zeroed.arrays == 1 && zeroed.verifiedArrays == 1 && zeroed.skippedShared == 2)
    #expect(shared[0].innerState().map(Self.bytes) == before, "the other partition still reads its data")
  }

  @Test func aRunningRequestOfThePartitionIsNeverWrittenUnder() throws {
    let governor = EngineGovernor(observeSystem: false)
    let store = NativePromptReuse()
    let busy = PromptCachePartition(key: "busy", salt: nil)
    let cache = Self.filledCache(16, seed: 9)
    Self.keep(store, busy, cache, tokens: 16, governor: governor)
    let before = cache[0].innerState().map(Self.bytes)
    _ = store.begin(partition: busy)
    let taken = store.takeForWipe(busy)
    #expect(taken.inUse)
    #expect(cache[0].innerState().map(Self.bytes) == before)
  }

  // MARK: Route

  @Test func theWipeRouteReturnsCountsOnlyAndValidatesItsBody() async throws {
    let partition = PromptCachePartition(key: "task", salt: nil)
    let controller = WipeFixtureController(
      receipt: {
        var receipt = EngineCacheWipeReceipt()
        receipt.result.cleared = 1
        receipt.result.tokens = 128
        receipt.result.retainedBytesBefore = 4096
        receipt.result.disk = .init(files: 2, bytes: 8192, verifiedZero: 2, failed: 0, scratchFiles: 1, shared: 1)
        receipt.result.removedArrays = 4
        receipt.result.zeroedArrays = 4
        receipt.result.verifiedZeroArrays = 4
        receipt.result.zeroedBytes = 4096
        receipt.mlxActiveBytesBefore = 900
        receipt.mlxActiveBytesAfter = 500
        return receipt
      }())
    let server = LocalModelServer(responder: controller, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    let ok = try await http(port, "POST", path: EngineCacheAPI.wipeRoute, token: Self.token,
      body: Data("{\"partition\":\"\(partition.id)\"}".utf8), contentType: "application/json")
    #expect(ok.status == 200)
    let body = (try JSONSerialization.jsonObject(with: ok.body) as? [String: Any]) ?? [:]
    #expect(body["object"] as? String == "orvlet.cache_wipe")
    let memory = body["memory"] as? [String: Any]
    #expect(memory?["kept_entries_dropped"] as? Int == 1 && memory?["kept_tokens_dropped"] as? Int == 128)
    #expect(memory?["retained_bytes_before"] as? Int == 4096 && memory?["retained_bytes_after"] as? Int == 0)
    #expect(memory?["mlx_active_bytes_before"] as? Int == 900 && memory?["mlx_active_bytes_after"] as? Int == 500)
    #expect(memory?["zeroed_arrays"] as? Int == 4 && memory?["zeroed_bytes"] as? Int == 4096 && memory?["verified_zero_arrays"] as? Int == 4)
    #expect(memory?["skipped_shared"] as? Int == 0 && memory?["skipped_in_use"] as? Int == 0 && memory?["gguf_zeroed"] as? Int == 0 && memory?["gguf_not_zeroed"] as? Int == 0)
    #expect(memory?["overwritten"] as? Bool == true, "every array of every dropped entry was zeroed and verified")
    let disk = body["disk"] as? [String: Any]
    #expect(disk?["files"] as? Int == 2 && disk?["bytes"] as? Int == 8192 && disk?["verified_zero"] as? Int == 2)
    #expect(disk?["scratch_files"] as? Int == 1 && disk?["shared"] as? Int == 1 && disk?["overwritten_and_verified"] as? Bool == true)
    #expect(await controller.lastTarget() == .some(.some(partition)))
    let text = String(decoding: ok.body, as: UTF8.self)
    #expect(!text.contains(partition.id) && !text.contains("task"), "the reply names no partition, key or path")

    let all = try await http(port, "POST", path: EngineCacheAPI.wipeRoute, token: Self.token, body: Data(), contentType: "application/json")
    #expect(all.status == 200)
    #expect(await controller.lastTarget() == .some(.none), "an empty body wipes every partition")

    let unknown = try await http(port, "POST", path: EngineCacheAPI.wipeRoute, token: Self.token,
      body: Data("{\"force\":true}".utf8), contentType: "application/json")
    #expect(unknown.status == 400)
    let wrongMethod = try await http(port, "GET", path: EngineCacheAPI.wipeRoute, token: Self.token)
    #expect(wrongMethod.status == 405)
    let noToken = try await http(port, "POST", path: EngineCacheAPI.wipeRoute, token: nil, body: Data("{}".utf8), contentType: "application/json")
    #expect(noToken.status == 401)
  }

  @Test func anIncompleteWipeAnswersAnErrorThatStillCarriesTheMeasurements() async throws {
    var receipt = EngineCacheWipeReceipt()
    receipt.result.disk = .init(files: 2, bytes: 100, verifiedZero: 1, failed: 1, scratchFiles: 0, shared: 0)
    let server = LocalModelServer(responder: WipeFixtureController(receipt: receipt), port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let reply = try await http(port, "POST", path: EngineCacheAPI.wipeRoute, token: Self.token, body: Data("{}".utf8), contentType: "application/json")
    #expect(reply.status == 500)
    let body = (try JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
    #expect((body["error"] as? [String: Any])?["code"] as? String == "wipe_incomplete")
    let disk = body["disk"] as? [String: Any]
    #expect(disk?["failed"] as? Int == 1 && disk?["overwritten_and_verified"] as? Bool == false)
  }

  @Test func anEngineWithoutWipeSupportRefusesInsteadOfClaimingSuccess() async throws {
    let server = LocalModelServer(responder: NoWipeController(), port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let reply = try await http(port, "POST", path: EngineCacheAPI.wipeRoute, token: Self.token, body: Data("{}".utf8), contentType: "application/json")
    #expect(reply.status == 404)
  }

  // MARK: Real model

  private static let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]
  private static let modelPrefix = "mlx-community/Qwen3-0.6B-4bit"
  private static let messages: [[String: String]] = [
    ["role": "system", "content": (1...24).map {
      "Rule \($0): answer in plain English, stay brief, and never invent facts about item \($0)."
    }.joined(separator: " ")],
    ["role": "user", "content": "Where do ships dock?"],
  ]

  private func chat(_ port: UInt16, model: String, key: String) async throws -> (status: Int, cached: Int, text: String) {
    let body: [String: Any] = ["model": model, "temperature": 0, "max_tokens": 16, "prompt_cache_key": key,
      "orvlet_prompt_cache_eligible": true, "messages": Self.messages]
    let response = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    let json = (try? JSONSerialization.jsonObject(with: response.body) as? [String: Any]) ?? [:]
    let usage = json["usage"] as? [String: Any]
    let message = ((json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
    return (response.status, ((usage?["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int) ?? -1,
      message["content"] as? String ?? "")
  }

  private func snapshots(in state: URL) throws -> [URL] {
    let folder = state.appendingPathComponent(AutomaticPromptCacheStore.folderName, isDirectory: true)
    guard FileManager.default.fileExists(atPath: folder.path) else { return [] }
    return try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
      .filter { $0.pathExtension == AutomaticPromptCacheStore.fileExtension }
  }

  @Test func aRealModelSessionIsWipedWhileAnotherSessionKeepsItsCache() async throws {
    guard let home = Self.home else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME for the real-model session wipe acceptance")
      return
    }
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-session-wipe-model-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: state) }
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    var options = EngineOptions()
    options.home = home
    options.promptReuse = true
    options.stateDirectory = state.path
    options.automaticPromptCachePersistence = true
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let model = await host.models().first(where: {
      $0.kind == "chat" && ($0.id == Self.modelPrefix || $0.id.hasPrefix(Self.modelPrefix + "/"))
    })?.id else {
      print("skipped: the supplied model home has no \(Self.modelPrefix) model")
      await host.shutdown()
      return
    }
    _ = try await host.load(model)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    let port = UInt16(try #require(server.endpoint?.port))
    defer { try? server.stop() }

    let wipedKey = "row-1219-session-to-wipe", keptKey = "row-1219-session-to-keep"
    #expect(try await chat(port, model: model, key: wipedKey).cached == 0)
    let keptFirst = try await chat(port, model: model, key: keptKey)
    #expect(keptFirst.cached == 0)
    let hot = try await chat(port, model: model, key: wipedKey)
    #expect(hot.status == 200 && hot.cached >= 100, "the session's kept KV cache serves its next request: \(hot.cached)")
    let before = try snapshots(in: state)
    #expect(before.count == 2, "each eligible session wrote its own opaque cold snapshot")
    let partitionID = PromptCachePartition(key: wipedKey, salt: nil).id
    let digest = AutomaticPromptCacheIdentity(
      partition: PromptCachePartition(key: wipedKey, salt: nil), cacheKey: "unused").partitionDigest
    let wipedFile = try #require(before.first { $0.lastPathComponent.hasPrefix(digest + "-") })
    let size = try #require(FileManager.default.attributesOfItem(atPath: wipedFile.path)[.size] as? Int)
    #expect(size > 1_000)
    let handle = OpenFile(wipedFile)
    #expect(handle.contents(size).contains(where: { $0 != 0 }), "the snapshot holds real KV bytes before the wipe")

    let reply = try await http(port, "POST", path: EngineCacheAPI.wipeRoute, token: Self.token,
      body: try JSONSerialization.data(withJSONObject: ["prompt_cache_key": wipedKey]), contentType: "application/json")
    #expect(reply.status == 200, "\(String(decoding: reply.body, as: UTF8.self))")
    let body = (try JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
    let memory = body["memory"] as? [String: Any]
    let disk = body["disk"] as? [String: Any]
    #expect((memory?["kept_entries_dropped"] as? Int ?? 0) >= 1)
    #expect((memory?["retained_bytes_before"] as? Int ?? 0) > 0 && memory?["retained_bytes_after"] as? Int == 0)
    #expect((memory?["zeroed_arrays"] as? Int ?? 0) > 0 && (memory?["zeroed_bytes"] as? Int ?? 0) > 0)
    #expect(memory?["zeroed_arrays"] as? Int == memory?["verified_zero_arrays"] as? Int)
    #expect(memory?["skipped_shared"] as? Int == 0 && memory?["skipped_in_use"] as? Int == 0)
    #expect(memory?["overwritten"] as? Bool == true, "the kept KV buffers were zeroed in memory: \(String(describing: memory))")
    #expect(disk?["files"] as? Int == 1 && disk?["verified_zero"] as? Int == 1 && disk?["failed"] as? Int == 0)
    #expect(disk?["bytes"] as? Int == size && disk?["overwritten_and_verified"] as? Bool == true)
    #expect(!String(decoding: reply.body, as: UTF8.self).contains(partitionID), "the receipt names no partition")

    let zeroed = handle.contents(size)
    #expect(zeroed.count == size && !zeroed.contains(where: { $0 != 0 }), "the cold snapshot's own blocks were overwritten with zeros")
    #expect(try snapshots(in: state).count == 1, "only the other session's snapshot remains")
    let after = try await chat(port, model: model, key: wipedKey)
    #expect(after.status == 200 && after.cached == 0, "neither the hot nor the cold copy survives the wipe: \(after.cached)")
    let kept = try await chat(port, model: model, key: keptKey)
    #expect(kept.status == 200 && kept.cached >= 100, "another session's cache is intact: \(kept.cached)")
    #expect(kept.text == keptFirst.text, "zeroing one session's buffers cannot change another session's temperature-0 answer")
    await host.shutdown()
  }
}

private actor WipeTargets {
  var last: PromptCachePartition??
  func record(_ target: PromptCachePartition?) { last = .some(target) }
}

private struct WipeFixtureController: LocalModelResponding, EngineCacheControlling {
  let receipt: EngineCacheWipeReceipt
  private let targets = WipeTargets()

  init(receipt: EngineCacheWipeReceipt) { self.receipt = receipt }

  func lastTarget() async -> PromptCachePartition?? { await targets.last }
  func wipePromptCache(_ partition: PromptCachePartition?) async throws -> EngineCacheWipeReceipt {
    await targets.record(partition)
    return receipt
  }

  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "This fixture does not complete requests.")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "This fixture does not stream requests.")
  }
  func promptCacheStats() async -> PromptCacheStats { NativePromptReuse().stats(enabled: true) { UInt64($0) } }
  func clearPromptCache(_ partition: PromptCachePartition?) async throws -> (cleared: Int, tokens: Int) { (0, 0) }
  func listCacheSlots() async throws -> [PromptCacheSlots.Info] { [] }
  func saveCacheSlot(_ name: String, partition: PromptCachePartition) async throws -> PromptCacheSlots.Info {
    throw EngineAPIFailure.notFound("No cache slots are available.")
  }
  func restoreCacheSlot(_ name: String, partition: PromptCachePartition) async throws -> Int {
    throw EngineAPIFailure.notFound("No cache slots are available.")
  }
  func eraseCacheSlot(_ name: String) async throws {}
  func parsers() async -> EngineParsers { EngineParsers(loaded: nil, available: EngineParsers.available) }
}

/// Uses the protocol's default `wipePromptCache`, which must refuse.
private struct NoWipeController: LocalModelResponding, EngineCacheControlling {
  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "This fixture does not complete requests.")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "This fixture does not stream requests.")
  }
  func promptCacheStats() async -> PromptCacheStats { NativePromptReuse().stats(enabled: true) { UInt64($0) } }
  func clearPromptCache(_ partition: PromptCachePartition?) async throws -> (cleared: Int, tokens: Int) { (0, 0) }
  func listCacheSlots() async throws -> [PromptCacheSlots.Info] { [] }
  func saveCacheSlot(_ name: String, partition: PromptCachePartition) async throws -> PromptCacheSlots.Info {
    throw EngineAPIFailure.notFound("No cache slots are available.")
  }
  func restoreCacheSlot(_ name: String, partition: PromptCachePartition) async throws -> Int {
    throw EngineAPIFailure.notFound("No cache slots are available.")
  }
  func eraseCacheSlot(_ name: String) async throws {}
  func parsers() async -> EngineParsers { EngineParsers(loaded: nil, available: EngineParsers.available) }
}
