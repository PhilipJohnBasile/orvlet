// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2237: the cold tier shares content-keyed KV blocks across the turns of one conversation.
struct NativeColdKVBlocksRow2237Tests {
  init() { MetalLibraryAnchor.register }

  private func cache(tokens: Int, salt: Float) -> [KVCache] {
    (0..<2).map { layer in
      let keys = MLXArray((0..<(tokens * 4)).map { Float($0) + salt + Float(layer) }, [1, 1, tokens, 4])
      let values = MLXArray((0..<(tokens * 4)).map { Float($0) * 0.5 + salt + Float(layer) }, [1, 1, tokens, 4])
      let cache = KVCacheSimple()
      cache.state = [keys, values]
      return cache
    }
  }

  private func metadata(_ tokens: [Int], identity: String = "model|upstream|runtime|KVCacheSimple") -> [String: String] {
    [
      "orvlet.format": PromptCacheSlots.formatVersion,
      "orvlet.model": "model",
      "orvlet.cacheMode": "upstream",
      "orvlet.tokenCount": String(tokens.count),
      "orvlet.tokens": tokens.map(String.init).joined(separator: ","),
      "orvlet.coldBlocksTest": identity,
    ]
  }

  /// The cold-tier folder itself (`<state>/prompt-cache-tier`), so block files land in the shared
  /// sibling `<state>/blocks` as they do in the engine.
  private func directory() throws -> URL {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row2237-\(UUID().uuidString)", isDirectory: true)
    let tier = root.appendingPathComponent(AutomaticPromptCacheStore.folderName, isDirectory: true)
    try FileManager.default.createDirectory(at: tier, withIntermediateDirectories: true)
    return tier
  }

  @Test func turnTwoWritesAtMostThirtyPercentOfTurnOne() throws {
    let directory = try directory()
    defer { try? FileManager.default.removeItem(at: directory.deletingLastPathComponent()) }
    try Device.withDefaultDevice(.cpu) {
      let first = Array(0..<16_384)
      let second = first + Array(16_384..<16_896)
      let url = directory.appendingPathComponent("snapshot.safetensors")
      let one = try NativeColdKVBlocks.write(
        cache: cache(tokens: first.count, salt: 0), tokens: first, identity: "m|upstream|r|layout",
        metadata: metadata(first), state: nil, to: url)
      #expect(one.blocks == 32)
      #expect(one.reusedBlocks == 0)
      let two = try NativeColdKVBlocks.write(
        cache: cache(tokens: second.count, salt: 0), tokens: second, identity: "m|upstream|r|layout",
        metadata: metadata(second), state: nil, to: url)
      #expect(two.blocks == 33)
      #expect(two.reusedBlocks == 32)
      print("ROW2237 hybrid: turn1 total=\(one.totalBytes) bytes (32 blocks); turn2 written=\(two.bytesWritten) "
        + "(\(String(format: "%.1f", 100 * Double(two.bytesWritten) / Double(one.totalBytes)))% of turn 1), "
        + "reused=\(two.reusedBlocks)/\(two.blocks)")
      #expect(Double(two.bytesWritten) <= 0.30 * Double(one.totalBytes))
    }
  }

  @Test func restoreRebuildsTheSameArraysAndTokenCount() throws {
    let directory = try directory()
    defer { try? FileManager.default.removeItem(at: directory.deletingLastPathComponent()) }
    try Device.withDefaultDevice(.cpu) {
      let tokens = Array(0..<1_024)
      let original = cache(tokens: tokens.count, salt: 7)
      let url = directory.appendingPathComponent("snapshot.safetensors")
      _ = try NativeColdKVBlocks.write(
        cache: original, tokens: tokens, identity: "m|upstream|r|layout",
        metadata: metadata(tokens), state: nil, to: url)
      // The manifest is a metadata-only safetensors file: the cold tier's metadata readers work.
      let read = PromptCacheSlots.readMetadata(url)
      #expect(read["orvlet.tokens"] == tokens.map(String.init).joined(separator: ","))
      let restored = try #require(try NativeColdKVBlocks.restore(url: url, metadata: read))
      #expect(restored.cache.count == 2)
      #expect(restored.cache.allSatisfy { $0.offset == tokens.count })
      for (layer, cache) in restored.cache.enumerated() {
        let expected = original[layer].state
        #expect(cache.state[0].shape == expected[0].shape)
        #expect(cache.state[0].asArray(Float16.self) == expected[0].asArray(Float16.self))
        #expect(cache.state[1].asArray(Float16.self) == expected[1].asArray(Float16.self))
      }
    }
  }

  @Test func anotherModelDoesNotReuseBlocks() throws {
    let directory = try directory()
    defer { try? FileManager.default.removeItem(at: directory.deletingLastPathComponent()) }
    try Device.withDefaultDevice(.cpu) {
      let tokens = Array(0..<512)
      let url = directory.appendingPathComponent("snapshot.safetensors")
      let one = try NativeColdKVBlocks.write(
        cache: cache(tokens: 512, salt: 0), tokens: tokens, identity: "model-a",
        metadata: metadata(tokens), state: nil, to: url)
      let two = try NativeColdKVBlocks.write(
        cache: cache(tokens: 512, salt: 0), tokens: tokens, identity: "model-b",
        metadata: metadata(tokens), state: nil, to: url)
      #expect(one.reusedBlocks == 0 && two.reusedBlocks == 0)
      #expect(two.blocks == 1)
    }
  }

  @Test func onlyPlainKeyValueCachesAreEligible() {
    let plain = KVCacheSimple()
    plain.state = [MLXArray.zeros([1, 1, 4, 2]), MLXArray.zeros([1, 1, 4, 2])]
    #expect(NativeColdKVBlocks.isEligible([plain]))
    #expect(!NativeColdKVBlocks.isEligible([]))
    let arrays = ArraysCache(size: 2)
    arrays[0] = MLXArray.zeros([1, 2])
    arrays[1] = MLXArray.zeros([1, 2])
    #expect(!NativeColdKVBlocks.isEligible([arrays]))
  }

  @Test func unreferencedBlocksAreCollectedAtStartup() throws {
    let directory = try directory()
    defer { try? FileManager.default.removeItem(at: directory.deletingLastPathComponent()) }
    try Device.withDefaultDevice(.cpu) {
      let tokens = Array(0..<1_024)
      let url = directory.appendingPathComponent("snapshot.safetensors")
      _ = try NativeColdKVBlocks.write(
        cache: cache(tokens: tokens.count, salt: 1), tokens: tokens, identity: "m",
        metadata: metadata(tokens), state: nil, to: url)
      let folder = NativeColdKVBlocks.folder(for: url)
      let blocks = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
      #expect(blocks.count == 2)
      // A manifest that no longer references either block leaves them unreachable.
      try FileManager.default.removeItem(at: url)
      #expect(NativeColdKVBlocks.removeUnreferencedBlocks(in: directory) == 2)
    }
  }
}

/// Row 2237 on a hybrid cache: the key/value layers share blocks while the recurrent layers travel
/// in one carrier, which is the shape the real Qwen3.5/3.6 and Qwen3.8 models have.
extension NativeColdKVBlocksRow2237Tests {
  private func hybridCache(tokens: Int, salt: Float) -> [KVCache] {
    (0..<6).map { layer in
      if layer % 3 == 2 {
        let mamba = MambaCache()
        mamba[0] = MLXArray((0..<32).map { Float($0) + salt }, [1, 8, 4])
        mamba[1] = MLXArray((0..<18).map { Float($0) * 0.25 + salt }, [1, 2, 3, 3])
        return mamba
      }
      let keys = MLXArray((0..<(tokens * 2)).map { Float($0) + salt + Float(layer) }, [1, 2, tokens, 1])
      let values = MLXArray((0..<(tokens * 2)).map { Float($0) * 0.5 + salt + Float(layer) }, [1, 2, tokens, 1])
      let cache = KVCacheSimple()
      cache.state = [keys, values]
      return cache
    }
  }

  @Test func aHybridCacheSharesKeyValueBlocksAndCarriesTheRecurrentState() throws {
    let directory = try directory()
    defer { try? FileManager.default.removeItem(at: directory.deletingLastPathComponent()) }
    try Device.withDefaultDevice(.cpu) {
      let first = Array(0..<16_384)
      let second = first + Array(16_384..<16_896)
      let url = directory.appendingPathComponent("snapshot.safetensors")
      let original = hybridCache(tokens: first.count, salt: 3)
      let one = try NativeColdKVBlocks.write(
        cache: original, tokens: first, identity: "hybrid|upstream|r|layout",
        metadata: metadata(first), state: nil, to: url)
      #expect(one.blocks == 32)
      let two = try NativeColdKVBlocks.write(
        cache: hybridCache(tokens: second.count, salt: 3), tokens: second, identity: "hybrid|upstream|r|layout",
        metadata: metadata(second), state: nil, to: url)
      #expect(two.blocks == 33)
      #expect(two.reusedBlocks == 32)
      print("ROW2237 hybrid: turn1 total=\(one.totalBytes) bytes (32 blocks); turn2 written=\(two.bytesWritten) "
        + "(\(String(format: "%.1f", 100 * Double(two.bytesWritten) / Double(one.totalBytes)))% of turn 1), "
        + "reused=\(two.reusedBlocks)/\(two.blocks)")
      #expect(Double(two.bytesWritten) <= 0.30 * Double(one.totalBytes))

      let read = PromptCacheSlots.readMetadata(url)
      let restored = try #require(try NativeColdKVBlocks.restore(url: url, metadata: read))
      #expect(restored.cache.count == original.count)
      for (layer, cache) in restored.cache.enumerated() {
        #expect(type(of: cache) == type(of: original[layer]))
        if let plain = cache as? KVCacheSimple {
          #expect(plain.offset == second.count)
        } else {
          #expect(cache.state[0].asArray(Float.self) == original[layer].state[0].asArray(Float.self))
          #expect(cache.state[1].asArray(Float.self) == original[layer].state[1].asArray(Float.self))
        }
      }

      // The carrier is referenced by the manifest and survives collection; with the manifest gone
      // both block and carrier files are unreachable.
      let folder = NativeColdKVBlocks.folder(for: url)
      let files = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
      #expect(files.count == 35)
      #expect(NativeColdKVBlocks.removeUnreferencedBlocks(in: directory) == 1)
      try FileManager.default.removeItem(at: url)
      #expect(NativeColdKVBlocks.removeUnreferencedBlocks(in: directory) == 34)
    }
  }

  @Test func qwen35MoEAndHybridColdLayoutGatesAdmitQualifiedCheckpointsOnly() throws {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row2237-qwen35moe-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let config: [String: Any] = [
      "architectures": ["Qwen3_5MoeForConditionalGeneration"],
      "model_type": "qwen3_5_moe",
      "text_config": [
        "model_type": "qwen3_5_moe_text",
        "layer_types": ["linear_attention", "linear_attention", "linear_attention", "full_attention"],
      ],
    ]
    let data = try JSONSerialization.data(withJSONObject: config)
    try data.write(to: root.appendingPathComponent("config.json"))
    #expect(NativeQwen35PromptReuse.declares(directory: root))

    #expect(NativeMLXEngine.supportsHybridColdPromptCache(
      layout: ["MambaCache", "MambaCache", "MambaCache", "KVCacheSimple"], pagesKVCache: false))
    #expect(!NativeMLXEngine.supportsHybridColdPromptCache(
      layout: ["MambaCache", "KVCacheSimple"], pagesKVCache: true))
    #expect(!NativeMLXEngine.supportsHybridColdPromptCache(
      layout: ["KVCacheSimple", "KVCacheSimple"], pagesKVCache: false))
    #expect(!NativeMLXEngine.supportsHybridColdPromptCache(
      layout: ["MambaCache", "RotatingKVCache:max=512:keep=0"], pagesKVCache: false))
    #expect(!NativeMLXEngine.supportsHybridColdPromptCache(layout: nil, pagesKVCache: false))
  }
}
