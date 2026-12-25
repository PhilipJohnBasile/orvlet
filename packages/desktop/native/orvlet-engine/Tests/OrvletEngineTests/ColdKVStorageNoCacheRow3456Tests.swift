// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 3456: cold-KV F_NOCACHE storage policy and uncached cold-KV I/O verification
// (specs/dec-2026-audit-council-upgrades.md). Strictly pure-CPU (`Device.withDefaultDevice(.cpu)`).

import CryptoKit
import Darwin
import Foundation
import MLX
import MLXLMCommon
import Testing

@testable import OrvletEngine

@Suite(.serialized)
struct ColdKVStorageNoCacheRow3456Tests {
  @Test func policyResolutionMirrorsSharedTensorDeltaContract() {
    let macActive = NativeColdKVStoragePolicy.resolve(
      isDarwin: true, isExternalOrNetworkVolume: false, coldKvActive: true)
    #expect(macActive.useFNocache == true)
    #expect(macActive.segmentBytes == 4 * 1024 * 1024)
    #expect(macActive.prewarmInitialWeightPages == false)
    #expect(macActive.reason.contains("F_NOCACHE"))

    let macExternal = NativeColdKVStoragePolicy.resolve(
      isDarwin: true, isExternalOrNetworkVolume: true, coldKvActive: true)
    #expect(macExternal.useFNocache == true)
    #expect(macExternal.prewarmInitialWeightPages == true)

    let macInactive = NativeColdKVStoragePolicy.resolve(
      isDarwin: true, isExternalOrNetworkVolume: false, coldKvActive: false)
    #expect(macInactive.useFNocache == false)
    #expect(macInactive.prewarmInitialWeightPages == false)

    let linuxActive = NativeColdKVStoragePolicy.resolve(
      isDarwin: false, isExternalOrNetworkVolume: false, coldKvActive: true)
    #expect(linuxActive.useFNocache == false)
  }

  @Test func applyNoCacheSucceedsOnRealDescriptorAndLogsCleanlyOnFailure() throws {
    let tempFile = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row3456-fd-\(UUID().uuidString).bin")
    defer { try? FileManager.default.removeItem(at: tempFile) }

    let fd = Darwin.open(tempFile.path, O_CREAT | O_RDWR | O_TRUNC | O_NOFOLLOW | O_CLOEXEC, 0o600)
    #expect(fd >= 0)
    defer { if fd >= 0 { Darwin.close(fd) } }

    let recorded = LockedBox([NativeColdKVStoragePolicy.Event]())
    let logs = LockedBox([String]())
    let before = NativeColdKVStoragePolicy.metrics

    NativeColdKVStoragePolicy.withObserverForTesting(
      { event in recorded.value.append(event) },
      errorLogger: { line in logs.value.append(line) }
    ) {
      let ok = NativeColdKVStoragePolicy.applyNoCache(to: fd, role: .readWrite, scope: "unit-test-valid")
      #if os(macOS)
      #expect(ok == true)
      #endif
      // Invalid descriptor (-1) exercises non-fatal EBADF error logging without leaking any path/secret.
      let failed = NativeColdKVStoragePolicy.applyNoCache(to: -1, role: .write, scope: "unit-test-invalid")
      #expect(failed == false)
    }

    #if os(macOS)
    let events = recorded.value
    #expect(events.count == 2)
    #expect(events[0] == .init(role: .readWrite, scope: "unit-test-valid", succeeded: true, errnoValue: 0))
    #expect(events[1].scope == "unit-test-invalid" && !events[1].succeeded && events[1].errnoValue == EBADF)
    #expect(logs.value.count == 1)
    #expect(logs.value[0].contains("cold-kv F_NOCACHE failed"))
    #expect(logs.value[0].contains("unit-test-invalid"))
    #expect(!logs.value[0].contains(tempFile.path))
    let after = NativeColdKVStoragePolicy.metrics
    #expect(after.appliedReadWrites >= before.appliedReadWrites + 1)
    #expect(after.failures >= before.failures + 1)
    #endif
  }

  @Test func pagedKVSpillStoreAppliesFNoCacheAndRoundTripsOnCPU() throws {
    try Device.withDefaultDevice(.cpu) {
      let dir = FileManager.default.temporaryDirectory
        .appendingPathComponent("orvlet-row3456-spill-\(UUID().uuidString)", isDirectory: true)
      defer { try? FileManager.default.removeItem(at: dir) }

      let events = LockedBox([NativeColdKVStoragePolicy.Event]())
      let geometry = LabPagedKVSpillStore.Geometry(pageSize: 16, kvHeads: 2, headDim: 32, dtype: .float16)

      let store = try NativeColdKVStoragePolicy.withObserverForTesting({ events.value.append($0) }) {
        try LabPagedKVSpillStore(directory: dir, name: "spill-3456", geometry: geometry)
      }
      defer { store.close() }

      #if os(macOS)
      #expect(store.noCacheEnabled == true)
      #expect(events.value.contains(where: { $0.scope == "paged-kv-spill" && $0.role == .readWrite && $0.succeeded }))
      #endif

      let count = 2 * 2 * 16 * 32
      let keys = MLXArray((0..<count).map { Float($0 % 29) * 0.125 }, [2, 2, 16, 32]).asType(.float16)
      let values = MLXArray((0..<count).map { Float(($0 * 3) % 31) * 0.25 }, [2, 2, 16, 32]).asType(.float16)
      let segment = store.write(keys: keys, values: values)
      let loaded = try #require(store.read(segment))
      #expect(loaded.keys.allClose(keys, rtol: 0, atol: 0).item(Bool.self))
      #expect(loaded.values.allClose(values, rtol: 0, atol: 0).item(Bool.self))
    }
  }

  @Test func coldKVBlocksAndCarriersApplyFNoCacheOnReadAndWrite() throws {
    try Device.withDefaultDevice(.cpu) {
      let root = FileManager.default.temporaryDirectory
        .appendingPathComponent("orvlet-row3456-blocks-\(UUID().uuidString)", isDirectory: true)
      let tier = root.appendingPathComponent(AutomaticPromptCacheStore.folderName, isDirectory: true)
      try FileManager.default.createDirectory(at: tier, withIntermediateDirectories: true)
      defer { try? FileManager.default.removeItem(at: root) }

      let tokens = Array(0..<1024)
      let kv = KVCacheSimple()
      let keys = MLXArray((0..<(tokens.count * 4)).map { Float($0 % 61) * 0.5 }, [1, 1, tokens.count, 4])
      let values = MLXArray((0..<(tokens.count * 4)).map { Float(($0 * 5) % 59) * 0.25 }, [1, 1, tokens.count, 4])
      kv.state = [keys, values]
      let mamba = MambaCache()
      mamba[0] = MLXArray((0..<32).map { Float($0) * 0.5 }, [1, 8, 4])
      mamba[1] = MLXArray((0..<18).map { Float($0) * 0.25 }, [1, 2, 3, 3])
      let cache: [KVCache] = [kv, mamba]
      let metadata: [String: String] = [
        "orvlet.format": PromptCacheSlots.formatVersion,
        "orvlet.model": "row3456-model",
        "orvlet.cacheMode": "upstream",
        "orvlet.tokenCount": String(tokens.count),
        "orvlet.tokens": tokens.map(String.init).joined(separator: ","),
      ]
      let url = tier.appendingPathComponent("snapshot.safetensors")

      let events = LockedBox([NativeColdKVStoragePolicy.Event]())
      try NativeColdKVStoragePolicy.withObserverForTesting({ events.value.append($0) }) {
        let written = try NativeColdKVBlocks.write(
          cache: cache, tokens: tokens, identity: "row3456|upstream|r|layout",
          metadata: metadata, state: nil, to: url)
        #expect(written.blocks == 2)
        let readMeta = PromptCacheSlots.readMetadata(url)
        let restored = try #require(try NativeColdKVBlocks.restore(url: url, metadata: readMeta))
        #expect(restored.cache.count == 2)
        #expect(restored.cache[0].state[0].asArray(Float16.self) == keys.asArray(Float16.self))
        #expect(restored.cache[0].state[1].asArray(Float16.self) == values.asArray(Float16.self))
        #expect(restored.cache[1].state[0].asArray(Float.self) == mamba.state[0].asArray(Float.self))
      }

      #if os(macOS)
      let scopes = events.value.filter(\.succeeded).map(\.scope)
      #expect(scopes.filter { $0 == "cold-kv-block-write" }.count == 2)
      #expect(scopes.filter { $0 == "cold-kv-carrier-write" }.count == 1)
      #expect(scopes.filter { $0 == "cold-kv-block-read" }.count == 2)
      #expect(scopes.filter { $0 == "cold-kv-carrier-read" }.count == 1)
      #endif
    }
  }

  @Test func sealedColdSnapshotsAndMultiSegmentIOApplyFNoCache() throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row3456-seal-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    // 1. Sealed cold-KV snapshot read & write apply F_NOCACHE.
    let key = try #require(PromptCacheSealingKey(keyId: "0123456789abcdef", key: SymmetricKey(size: .bits256)))
    let binding = PromptCacheSnapshotBinding(
      role: "main", cacheIdentityDigest: "digest", modelIdentity: "model",
      cacheMode: "upstream", partition: "default", owner: "owner")
    let payload = Data((0..<65_536).map { UInt8($0 & 0xFF) })
    let sealedURL = dir.appendingPathComponent("cold.sealed")

    let events = LockedBox([NativeColdKVStoragePolicy.Event]())
    try NativeColdKVStoragePolicy.withObserverForTesting({ events.value.append($0) }) {
      try PromptCacheSnapshotSeal.seal(payload, key: key, binding: binding, to: sealedURL, maximumPlaintext: 1 << 20)
      let opened = try PromptCacheSnapshotSeal.open(sealedURL, key: key, binding: binding, maximumPlaintext: 1 << 20)
      #expect(opened == payload)

      // 2. Multi-segment uncached writeData/readData round-trip (uses small segmentBytes to verify loop).
      let rawURL = dir.appendingPathComponent("segmented.bin")
      let largePayload = Data((0..<20_000).map { UInt8(($0 * 13) & 0xFF) })
      try NativeColdKVStoragePolicy.writeData(largePayload, to: rawURL, exclusive: true, scope: "segmented-test", segmentBytes: 4096)
      let readBack = try NativeColdKVStoragePolicy.readData(from: rawURL, scope: "segmented-test", segmentBytes: 4096)
      #expect(readBack == largePayload)

      // Symlink refusal (O_NOFOLLOW).
      let linkURL = dir.appendingPathComponent("link.bin")
      try FileManager.default.createSymbolicLink(at: linkURL, withDestinationURL: rawURL)
      #expect(throws: CoreFailure.self) {
        _ = try NativeColdKVStoragePolicy.readData(from: linkURL, scope: "symlink-refusal")
      }
    }

    #if os(macOS)
    let scopes = events.value.filter(\.succeeded).map(\.scope)
    #expect(scopes.contains("sealed-cold-kv-write"))
    #expect(scopes.contains("sealed-cold-kv-read"))
    #expect(scopes.filter { $0 == "segmented-test" }.count == 2)
    #endif
  }
}
