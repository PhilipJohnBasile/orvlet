// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2249: the streamed-expert cache keeps decode-hot experts through a one-touch prompt sweep.
struct NativeJANGHExpertCachePolicyRow2249Tests {
  init() { MetalLibraryAnchor.register }

  private static let experts = 4, output = 2, words = 3

  private func makePack(layers: [Int]) throws -> URL {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row2249-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    var header: [String: Any] = [:]
    var payload = Data()
    for layer in layers {
      for projection in NativeJANGHExpertStore.projectionNames {
        let module = "model.layers.\(layer).mlp.switch_mlp.\(projection)"
        for (suffix, dtype, shape, itemBytes) in [
          (".tq2_packed", "U32", [Self.experts, Self.output, Self.words], 4),
          (".tq2_scales", "F16", [Self.experts, Self.output], 2),
        ] {
          let count = shape.reduce(1, *) * itemBytes
          header[module + suffix] = ["dtype": dtype, "shape": shape, "data_offsets": [payload.count, payload.count + count]]
          payload.append(Data(repeating: 0x11, count: count))
        }
      }
    }
    var json = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
    while json.count % 8 != 0 { json.append(0x20) }
    var file = Data()
    var length = UInt64(json.count).littleEndian
    withUnsafeBytes(of: &length) { file.append(contentsOf: $0) }
    file.append(json)
    file.append(payload)
    try file.write(to: directory.appendingPathComponent("model-00001-of-00001.safetensors"))
    try JSONSerialization.data(withJSONObject: ["weight_map": Dictionary(uniqueKeysWithValues: header.keys.map {
      ($0, "model-00001-of-00001.safetensors")
    })]).write(to: directory.appendingPathComponent("model.safetensors.index.json"))
    return directory
  }

  private func layerBytes() -> UInt64 {
    UInt64(3 * Self.experts * (Self.output * Self.words * 4 + Self.output * 2))
  }

  /// 2 layers of slots (8) for a 3-layer pack: a sweep of the later layers needs victims.
  private func makeStore(_ directory: URL, policy: NativeJANGHExpertStore.ReplacementPolicy) throws
    -> NativeJANGHExpertStore
  {
    try NativeJANGHExpertStore(
      directory: directory, layers: [1, 2, 3], streamableBytes: 8 * layerBytes(), policy: policy)
  }

  private func ids(_ values: [UInt32]) -> MLXArray { MLXArray(values, [1, values.count]) }

  private func sweepAndDecode(policy: NativeJANGHExpertStore.ReplacementPolicy) throws -> (hot: UInt64, protected: Int?) {
    let directory = try makePack(layers: [1, 2, 3])
    defer { try? FileManager.default.removeItem(at: directory) }
    return try Device.withDefaultDevice(.cpu) {
      let store = try makeStore(directory, policy: policy)
      #expect(store.slotCount == 8)
      // Warm the decode-hot set of layer 1 (two calls: the second records hits and, under the
      // scan-resistant policy, protects all four).
      _ = try store.compactBanks(layer: 1, indices: ids([0, 1, 2, 3]))
      _ = try store.compactBanks(layer: 1, indices: ids([0, 1, 2, 3]))
      // A 16K-token-style prompt sweep: every expert of every later layer, once.
      _ = try store.compactBanks(layer: 2, indices: ids([0, 1, 2, 3]))
      _ = try store.compactBanks(layer: 3, indices: ids([0, 1, 2, 3]))
      let protected = store.statistics().protectedExperts
      let hitsBefore = store.statistics().hits
      _ = try store.compactBanks(layer: 1, indices: ids([0, 1, 2, 3]))
      let hot = store.statistics().hits - hitsBefore
      return (hot, protected)
    }
  }

  @Test func aPromptSweepKeepsDecodeHotExpertsHotterThanLru() throws {
    let scan = try sweepAndDecode(policy: .scanResistant)
    let lru = try sweepAndDecode(policy: .lru)
    // The sweep evicted every decode-hot expert under the old policy and none under the new one.
    #expect(lru.hot == 0)
    #expect(scan.hot == 4)
    #expect((scan.protected ?? 0) >= 4)
    #expect((lru.protected ?? 0) == 0)
  }

  @Test func protectionIsBoundedSoANewExpertIsAlwaysAdmitted() throws {
    let directory = try makePack(layers: [1, 2, 3])
    defer { try? FileManager.default.removeItem(at: directory) }
    try Device.withDefaultDevice(.cpu) {
      let store = try makeStore(directory, policy: .scanResistant)
      // Fill all eight slots, then hit every one: at most six stay protected.
      _ = try store.compactBanks(layer: 1, indices: ids([0, 1, 2, 3]))
      _ = try store.compactBanks(layer: 2, indices: ids([0, 1, 2, 3]))
      _ = try store.compactBanks(layer: 1, indices: ids([0, 1, 2, 3]))
      _ = try store.compactBanks(layer: 2, indices: ids([0, 1, 2, 3]))
      #expect(store.statistics().protectedExperts == 6)
      let statistics = store.statistics()
      guard let remapped = try? store.compactBanks(layer: 3, indices: ids([0])).0 else {
        Issue.record("a new expert was refused because every slot was protected")
        return
      }
      #expect(remapped.size == 1)
      let after = store.statistics()
      #expect(after.evictions == statistics.evictions + 1)
      #expect(after.residentExperts == 8)
    }
  }

  @Test func thePolicyDefaultsToScanResistant() {
    #expect(NativeJANGHExpertStore.ReplacementPolicy.fromEnvironment == .scanResistant)
    #expect(NativeJANGHExpertStore.ReplacementPolicy(rawValue: "lru") == .lru)
  }
}
