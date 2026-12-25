// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct PromptBoundaryStoreTests {
  init() { MetalLibraryAnchor.register }

  @Test func exactRowsAreIndependentValidatedAndChargedUntilClear() throws {
    let source = MLXArray([Float(1), 2, 3, 4], [1, 1, 4])
    let row = try #require(NativePromptBoundaryRow(source))
    source[0, 0, 0] = MLXArray(Float(99))
    #expect(row.logits.asArray(Float.self) == [1, 2, 3, 4])
    #expect(row.bytes == 16)
    #expect(NativePromptBoundaryRow(MLXArray.zeros([1, 2, 4])) == nil)
    #expect(NativePromptBoundaryRow(MLXArray.zeros([1, 1, 4], dtype: .int32)) == nil)
    #expect(NativePromptBoundaryRow(MLXArray([Float.nan], [1, 1, 1])) == nil)
    #expect(NativePromptBoundaryRow(row.logits, vocabularySize: 5) == nil)
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    let prompt = [1, 2, 3]
    let admission = store.begin(partition: .default)
    _ = store.take(admission: admission, key: "v2", prompt: prompt)
    _ = store.stage(admission: admission, key: "v2", prompt: prompt, cache: CacheAndReasoningTests.cache(3), boundary: row)
    store.commit(reserve: CacheAndReasoningTests.reserve(governor))
    #expect(governor.reservedBytes == 3 * 1024 + 16)
    #expect(store.stats(enabled: true) { UInt64($0) * 1024 }.bytes == governor.reservedBytes)
    let nextAdmission = store.begin(partition: .default)
    let exact = try #require(store.take(admission: nextAdmission, key: "v2", prompt: prompt))
    #expect(exact.tokens == prompt.count && exact.boundary?.bytes == 16)
    #expect(exact.cache.allSatisfy { $0.offset == prompt.count })
    #expect(governor.reservedBytes == 0, "The active request replaces the retained reservation")
    _ = store.stage(admission: nextAdmission, key: "v2", prompt: prompt, cache: exact.cache, boundary: exact.boundary)
    store.clear()
    store.commit(reserve: CacheAndReasoningTests.reserve(governor))
    #expect(store.retainedTokens == 0 && governor.reservedBytes == 0)
  }

  @Test func partialHitsRequireIdenticalForwardSchedulesAndNeverReplayAnotherPromptsRow() throws {
    for count in [33, 511, 512, 513, 1024, 1025] {
      let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
      let previous = Array(0..<count)
      CacheAndReasoningTests.turn(store, .default, previous, governor: governor, key: "v2")
      let changed = previous + [42]
      let next = try #require(NativePromptSchedule.standard(tokens: changed.count))
      let prefix = store.take(key: "v2", prompt: changed, schedule: next)
      let previousPlan = try #require(NativePromptSchedule.standard(tokens: count))
      let expected = previousPlan.sharedPrefix(with: next, maximum: count)
      #expect((prefix?.tokens ?? 0) == expected)
      #expect(prefix?.boundary == nil)
      #expect(prefix?.cache.allSatisfy { $0.offset == expected } ?? (expected == 0))
    }
  }

  @Test func allLayerOffsetsAndPairedReplayModeMustMatch() {
    let main = NativePromptReuse(), draft = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    let prompt = Array(0..<513)
    let mainAdmission = main.begin(partition: .default)
    _ = main.stage(admission: mainAdmission, key: "v2", prompt: prompt,
      cache: CacheAndReasoningTests.cache(513) + CacheAndReasoningTests.cache(512),
      boundary: CacheAndReasoningTests.boundary())
    main.commit(reserve: CacheAndReasoningTests.reserve(governor))
    #expect(main.retainedTokens == 0)
    CacheAndReasoningTests.turn(main, .default, prompt, governor: governor, key: "v2")
    let draftAdmission = draft.begin(partition: .default)
    _ = draft.stage(admission: draftAdmission, key: "v2", prompt: prompt, cache: CacheAndReasoningTests.cache(513))
    draft.commit(reserve: CacheAndReasoningTests.reserve(governor))
    #expect(NativePromptReuse.takePaired(main: main, draft: draft, key: "v2", partition: .default, prompt: prompt) == nil)
    #expect(main.lastReusedTokens == 0 && draft.lastReusedTokens == 0)
    #expect(governor.reservedBytes == 0)
  }

  @Test func fixedBoundaryScheduleSharesEveryCompleteChunkOfAGrowingPrompt() throws {
    // fixed-boundary-v4: chunk edges sit at multiples of the step from position 0, whatever the
    // length; a prompt the boundary prepares itself ends with a reserved 1-token forward.
    func plan(_ tokens: Int) throws -> NativePromptSchedule {
      try #require(NativePromptSchedule.standard(tokens: tokens, reservesFinalToken: true))
    }
    #expect(try plan(562).chunks == [512, 49, 1])
    #expect(try plan(429).chunks == [429], "a prompt within one step is one forward, as before")
    #expect(try plan(1024).chunks == [512, 511, 1])
    #expect(NativePromptSchedule.standard(tokens: 562)?.chunks == [512, 50], "the runtime's native remainder shape")
    for (old, new, expected) in [(511, 512, 0), (512, 513, 512), (513, 514, 513), (1024, 1025, 512),
      (1300, 2000, 1024), (1600, 1700, 1536), (3815, 3845, 3584)] {
      let previous = try plan(old), next = try plan(new)
      #expect(previous.sharedPrefix(with: next, maximum: old) == expected, "\(old) -> \(new)")
      // The resumed tail is exactly the cold schedule's tail: a warm run forwards the same shapes.
      if expected > 0 {
        let tail = try #require(next.remaining(after: expected))
        #expect(Array(next.chunks.suffix(tail.count)) == tail && tail.reduce(0, +) == new - expected)
      }
    }
    let shape = try plan(562)
    #expect(shape.sharedPrefix(with: shape, maximum: 561) == 561)
    #expect(shape.remaining(after: 512) == [49, 1])
    #expect(shape.remaining(after: 281) == nil)
    #expect(NativePromptSchedule(encoded: shape.encoded, tokens: 562) == shape)
    for invalid in ["", "0", "-1", "512,,50", "0512,50", "512,51", String(Int.max)] {
      #expect(NativePromptSchedule(encoded: invalid, tokens: 562) == nil)
    }
    #expect(NativePromptBoundary.policy == "fixed-boundary-v4")
    #expect(NativePromptBoundary.prefill.chunking == .remainder)
  }

  @Test func cancellationAndAdmissionRefusalKeepNoUnchargedRawRows() {
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    let admission = store.begin(partition: .default)
    _ = store.take(admission: admission, key: "v2", prompt: [1])
    _ = store.stage(admission: admission, key: "v2", prompt: [1], cache: CacheAndReasoningTests.cache(1), boundary: CacheAndReasoningTests.boundary())
    store.discardRunning()
    store.commit(reserve: CacheAndReasoningTests.reserve(governor))
    #expect(store.retainedTokens == 0)
    let refusedAdmission = store.begin(partition: .default)
    _ = store.stage(admission: refusedAdmission, key: "v2", prompt: [1], cache: CacheAndReasoningTests.cache(1), boundary: CacheAndReasoningTests.boundary())
    var requestedBytes: UInt64 = 0
    store.commit { _, bytes in
      requestedBytes = bytes
      throw CoreFailure(code: "resource_pressure", message: "Fixture reservation refusal.")
    }
    #expect(requestedBytes == CacheAndReasoningTests.boundary().bytes)
    #expect(store.retainedTokens == 0 && governor.reservedBytes == 0)
  }

  @Test func snapshotCarriesOnlyTheRawRowAndPreservesTheSavedFile() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-boundary-slot-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let slots = PromptCacheSlots(stateDirectory: root), row = CacheAndReasoningTests.boundary()
    _ = try slots.save(name: "boundary", cache: CacheAndReasoningTests.cache(3), metadata: ["orvlet.tokenCount": "3"],
      estimatedBytes: 3 * 1024 + row.bytes, boundary: row)
    let file = try slots.existing("boundary")
    let before = try Data(contentsOf: file)
    let metadata = PromptCacheSlots.readMetadata(file)
    #expect(metadata["orvlet.format"] == "3" && PromptCacheSlots.hasBoundaryState(metadata))
    let snapshot = try loadPromptCacheSnapshot(url: file)
    let restored = try #require(snapshot.state?[NativePromptBoundaryRow.stateKey])
    let plan = try PromptCacheSlotAdmission.inspect(file, metadata: metadata, vocabularySize: 16)
    #expect(plan.rowBytes == row.bytes && plan.cacheBytes == 3 * 4 * 4 * 2)
    try plan.validateLoaded(snapshot.cache, row: restored, source: file)
    #expect(restored.asArray(Float.self) == row.logits.asArray(Float.self))
    var extra = metadata; extra["__mlx_lm_state_count"] = "2"
    #expect(!PromptCacheSlots.hasBoundaryState(extra))
    #expect(try Data(contentsOf: file) == before)
    // Every full-precision attention-cache family accepted by preflight retains its
    // public snapshot round trip, including nested CacheList metadata.
    let values = MLXArray.zeros([1, 1, 3, 4])
    let rotating = RotatingKVCache(maxSize: 1024), chunked = ChunkedKVCache()
    let childA = KVCacheSimple(), childB = RotatingKVCache(maxSize: 1024)
    let leaves: [any KVCache] = [rotating, chunked, childA, childB]
    for cache in leaves { _ = cache.update(keys: values, values: values) }
    let variants: [any KVCache] = [rotating, chunked, CacheList(childA, childB)]
    for (index, selected) in variants.enumerated() {
      let name = "attention-\(index)"
      _ = try slots.save(name: name, cache: [selected], metadata: ["orvlet.tokenCount": "3"], estimatedBytes: 4096, boundary: row)
      let saved = try slots.existing(name), stored = PromptCacheSlots.readMetadata(saved)
      let admission = try PromptCacheSlotAdmission.inspect(saved, metadata: stored, vocabularySize: 16)
      let loaded = try loadPromptCacheSnapshot(url: saved)
      try admission.validateLoaded(loaded.cache, row: try #require(loaded.state?[NativePromptBoundaryRow.stateKey]), source: saved)
    }
  }

  @Test func malformedSlotHeadersAreRejectedBeforeAnyTensorLoad() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-slot-header-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let file = root.appendingPathComponent("fixture.safetensors")
    let metadata = ["__mlx_lm_state_version": "1", "__mlx_lm_state_count": "1",
      "__mlx_lm_state_0_key": NativePromptBoundaryRow.stateKey.id]
    var stored = Dictionary(uniqueKeysWithValues: metadata.map { ("1." + $0.key, $0.value) })
    stored["0.0.0"] = ""; stored["2.0"] = "__mlx_lm_state_v1__:KVCacheSimple"
    let valid: [String: Any] = ["__metadata__": stored,
      "0.0": ["dtype": "F32", "shape": [1, 1, 1, 1], "data_offsets": [0, 4]],
      "0.1": ["dtype": "F32", "shape": [1, 1, 1, 1], "data_offsets": [4, 8]],
      "__mlx_lm_state_tensor_0": ["dtype": "F32", "shape": [1, 1, 4], "data_offsets": [8, 24]]]
    func write(_ header: [String: Any], bytes: Int = 24) throws {
      let json = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
      var data = Data((0..<8).map { UInt8(truncatingIfNeeded: UInt64(json.count) >> (8 * $0)) })
      data.append(json); data.append(Data(repeating: 0, count: bytes))
      try data.write(to: file)
    }
    try write(valid)
    #expect(try PromptCacheSlotAdmission.inspect(file, metadata: metadata, vocabularySize: 4).payloadBytes == 24)
    for bad: [String: Any] in [
      ["dtype": "F32", "shape": [1, true, 4], "data_offsets": [8, 24]],
      ["dtype": "F32", "shape": [1, 1, -4], "data_offsets": [8, 24]],
      ["dtype": "F32", "shape": [1, 1, 4], "data_offsets": [0, 16]],
      ["dtype": "U64", "shape": [1, 1, 4], "data_offsets": [8, 24]],
      ["dtype": "F32", "shape": [4_294_967_296, 4_294_967_296], "data_offsets": [8, 24]],
    ] {
      var header = valid; header["__mlx_lm_state_tensor_0"] = bad
      try write(header)
      #expect(throws: EngineAPIFailure.self) { try PromptCacheSlotAdmission.inspect(file, metadata: metadata, vocabularySize: 4) }
    }
    try write(valid, bytes: 23)
    #expect(throws: EngineAPIFailure.self) { try PromptCacheSlotAdmission.inspect(file, metadata: metadata, vocabularySize: 4) }
  }

  @Test func flattenedAndNestedMetadataCannotExpandSparseOrInvalidIndices() throws {
    let tag = "__mlx_lm_state_v1__:"
    let valid = ["0.0.0": "", "2.0": tag + "KVCacheSimple"]
    try PromptCacheSlotMetadata.validate(valid, tensorShapes: ["0.0": [1, 1, 3, 4], "0.1": [1, 1, 3, 4]])
    for key in ["0.9999999999.0", "0.0.9999999999", "2.9999999999", "0.-1.0", "0.0.-1", "2.-1", "0.0.2", "0.00.0"] {
      var metadata = valid; metadata[key] = ""
      #expect(throws: EngineAPIFailure.self) { try PromptCacheSlotMetadata.validate(metadata, tensorShapes: ["0.0": [1, 1, 3, 4], "0.1": [1, 1, 3, 4]]) }
    }
    func nested(_ fields: [String]) -> [String: String] {
      var metadata = Dictionary(uniqueKeysWithValues: fields.enumerated().map { ("0.0.\($0.offset)", $0.element) })
      metadata["2.0"] = tag + "CacheList"
      return metadata
    }
    try PromptCacheSlotMetadata.validate(nested(["1", "KVCacheSimple", "2", "1", ""]), tensorShapes: ["0.0": [1, 1, 3, 4], "0.1": [1, 1, 3, 4]])
    for fields in [["-1"], ["1", "KVCacheSimple", "-1", "1", ""],
      ["1", "KVCacheSimple", "2", String(Int.max), ""], ["1", "KVCacheSimple", "2", "-1", ""],
      ["1", "MambaCache", "2", "1", ""]] {
      #expect(throws: EngineAPIFailure.self) { try PromptCacheSlotMetadata.validate(nested(fields), tensorShapes: ["0.0": [1, 1, 3, 4], "0.1": [1, 1, 3, 4]]) }
    }
    let rotation = ["0", "1024", "256", "3", "3", "modelNative", "false"]
    func rotating(_ fields: [String]) -> [String: String] {
      var result = nested(fields); result["2.0"] = tag + "RotatingKVCache"; return result
    }
    let shapes = ["0.0": [1, 1, 3, 4], "0.1": [1, 1, 3, 4]]
    try PromptCacheSlotMetadata.validate(rotating(rotation), tensorShapes: shapes)
    for field in 0..<5 {
      var corrupt = rotation; corrupt[field] = String(Int.max)
      #expect(throws: EngineAPIFailure.self) { try PromptCacheSlotMetadata.validate(rotating(corrupt), tensorShapes: shapes) }
    }
    for (field, value) in [(0, "4"), (1, "3"), (2, "0"), (2, "257"), (3, "4"), (4, "4"), (6, "true")] {
      var corrupt = rotation; corrupt[field] = value
      #expect(throws: EngineAPIFailure.self) { try PromptCacheSlotMetadata.validate(rotating(corrupt), tensorShapes: shapes) }
    }
    #expect(throws: EngineAPIFailure.self) {
      try PromptCacheSlotMetadata.validate(valid, tensorShapes: ["0.0": [1, 1, 3, 4], "0.1": [1, 2, 3, 4]])
    }
  }

  @Test func metadataReadsRefuseFifosAndSymlinksWithoutFollowingThem() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-slot-metadata-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let fifo = root.appendingPathComponent("fifo")
    #expect(mkfifo(fifo.path, 0o600) == 0)
    #expect(PromptCacheSlots.readMetadata(fifo).isEmpty)
    let link = root.appendingPathComponent("link")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: fifo)
    #expect(PromptCacheSlots.readMetadata(link).isEmpty)
  }

  @Test func admittedRestoreTransfersOneLeaseAndFailuresPreservePreviousEntry() throws {
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    CacheAndReasoningTests.turn(store, .default, [1, 2], governor: governor, key: "old")
    let oldBytes = governor.reservedBytes
    do {
      let lease = try governor.reserveModelMemory(.init(cacheBytes: 4096, overheadBytes: 64), job: "restore")
      #expect(!store.installAdmitted(key: "new", partition: .default, tokens: [1, 2, 3],
        cache: CacheAndReasoningTests.cache(2), boundary: CacheAndReasoningTests.boundary(), lease: lease))
      #expect(store.retained(.default)?.key == "old" && governor.reservedBytes == oldBytes + lease.bytes)
    }
    #expect(governor.reservedBytes == oldBytes)
    do {
      let lease = try governor.reserveModelMemory(.init(cacheBytes: 4096, overheadBytes: 64), job: "restore")
      #expect(store.installAdmitted(key: "new", partition: .default, tokens: [1, 2, 3],
        cache: CacheAndReasoningTests.cache(3), boundary: CacheAndReasoningTests.boundary(), lease: lease))
      #expect(governor.reservedBytes == lease.bytes)
      #expect(store.stats(enabled: true) { _ in 0 }.bytes == lease.bytes)
    }
    #expect(governor.reservedBytes == 4160)
    store.clear()
    #expect(governor.reservedBytes == 0)
  }
}
