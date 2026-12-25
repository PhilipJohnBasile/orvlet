// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// The bounded routed-expert store (row 1269) on a synthetic JANGH-shaped pack: two routed layers,
/// four experts, every bank row a distinct byte pattern so a wrong offset cannot pass.
struct NativeJANGHExpertStoreRow1269Tests {
  init() { MetalLibraryAnchor.register }

  private static let experts = 4, output = 2, words = 3

  /// Writes the pack and returns its directory and each tensor's raw bytes.
  private func makePack(layers: [Int], wideLayers: Set<Int> = []) throws -> (URL, [String: [UInt8]]) {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row1269-store-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    var header: [String: Any] = [:]
    var payload = Data()
    var raw: [String: [UInt8]] = [:]
    var seed: UInt8 = 1
    for layer in layers {
      for projection in NativeJANGHExpertStore.projectionNames {
        let module = "model.layers.\(layer).mlp.switch_mlp.\(projection)"
        for (suffix, dtype, shape, itemBytes) in [
          (".tq2_packed", "U32", [Self.experts, Self.output, wideLayers.contains(layer) ? 2 * Self.words : Self.words], 4),
          (".tq2_scales", "F16", [Self.experts, Self.output], 2),
        ] {
          let count = shape.reduce(1, *) * itemBytes
          let bytes = (0..<count).map { UInt8(truncatingIfNeeded: Int(seed) &* 31 &+ $0) }
          seed &+= 1
          header[module + suffix] = ["dtype": dtype, "shape": shape, "data_offsets": [payload.count, payload.count + count]]
          payload.append(contentsOf: bytes)
          raw[module + suffix] = bytes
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
    let index: [String: Any] = ["weight_map": Dictionary(uniqueKeysWithValues: raw.keys.map { ($0, "model-00001-of-00001.safetensors") })]
    try JSONSerialization.data(withJSONObject: index).write(to: directory.appendingPathComponent("model.safetensors.index.json"))
    return (directory, raw)
  }

  private func layerBytes() -> UInt64 {
    UInt64(3 * Self.experts * (Self.output * Self.words * 4 + Self.output * 2))
  }

  @Test func compactBanksHoldExactlyTheRoutedExpertRows() throws {
    let (directory, raw) = try makePack(layers: [1, 2])
    defer { try? FileManager.default.removeItem(at: directory) }
    try Device.withDefaultDevice(.cpu) {
      // A quarter of 16 layers' bytes is more than both layers: the pool holds all 8 experts.
      let store = try NativeJANGHExpertStore(directory: directory, layers: [1, 2], streamableBytes: 16 * layerBytes())
      #expect(store.totalBytes == 2 * layerBytes())
      #expect(store.maximumLayerBytes == layerBytes())
      #expect(store.slotCount == 2 * Self.experts)
      let routed = MLXArray([UInt32(3), 1, 3, 0, 1, 3], [3, 2])
      let (remapped, banks) = try store.compactBanks(layer: 2, indices: routed)
      // Order of first use: 3, 1, 0 -> free slots 0, 1, 2; the bank is the whole pool (row 1547).
      #expect(remapped.asArray(UInt32.self) == [0, 1, 0, 2, 1, 0])
      #expect(banks.experts == 2 * Self.experts)
      let packedRow = Self.output * Self.words * 4, scalesRow = Self.output * 2
      let gate = raw["model.layers.2.mlp.switch_mlp.gate_proj.tq2_packed"]!
      let down = raw["model.layers.2.mlp.switch_mlp.down_proj.tq2_scales"]!
      let gateBytes = banks.gatePacked.asArray(UInt32.self).withUnsafeBytes { Array($0) }
      let downBytes = banks.downScales.asArray(Float16.self).withUnsafeBytes { Array($0) }
      for (slot, expert) in [3, 1, 0].enumerated() {
        #expect(Array(gateBytes[slot * packedRow..<(slot + 1) * packedRow])
          == Array(gate[expert * packedRow..<(expert + 1) * packedRow]))
        #expect(Array(downBytes[slot * scalesRow..<(slot + 1) * scalesRow])
          == Array(down[expert * scalesRow..<(expert + 1) * scalesRow]))
      }
      let stats = store.statistics()
      #expect(stats.misses == 3 && stats.hits == 0 && stats.readBytes == UInt64(3) * layerBytes() / UInt64(Self.experts))
      _ = try store.compactBanks(layer: 2, indices: MLXArray([UInt32(1)], [1, 1]))
      #expect(store.statistics().hits == 1)
      #expect(throws: CoreFailure.self) { _ = try store.compactBanks(layer: 2, indices: MLXArray([UInt32(4)], [1, 1])) }
    }
  }

  @Test func theCacheEvictsLeastRecentlyUsedExpertsToItsCapacity() throws {
    let (directory, _) = try makePack(layers: [1, 2])
    defer { try? FileManager.default.removeItem(at: directory) }
    try Device.withDefaultDevice(.cpu) {
      // Capacity = streamable / 4 = exactly one layer: four slots.
      let store = try NativeJANGHExpertStore(directory: directory, layers: [1, 2], streamableBytes: 4 * layerBytes())
      #expect(store.capacityBytes == layerBytes())
      #expect(store.slotCount == Self.experts)
      _ = try store.compactBanks(layer: 1, indices: MLXArray([UInt32(0), 1, 2, 3], [1, 4]))
      #expect(store.statistics().residentBytes == layerBytes())
      // Experts 2 and 3 are used again, so 0 and 1 are the least recently used.
      _ = try store.compactBanks(layer: 1, indices: MLXArray([UInt32(2), 3], [1, 2]))
      _ = try store.compactBanks(layer: 2, indices: MLXArray([UInt32(0), 1], [1, 2]))
      let stats = store.statistics()
      #expect(stats.residentBytes <= stats.capacityBytes)
      #expect(stats.evictions == 2)
      // Layer 1's least recently used experts went first; a later call re-reads one.
      _ = try store.compactBanks(layer: 1, indices: MLXArray([UInt32(0)], [1, 1]))
      #expect(store.statistics().misses == 7)
    }
  }

  @Test func theAtlasPinPlanKeepsItsExpertsResidentThroughChurn() throws {
    let (directory, _) = try makePack(layers: [1, 2])
    defer { try? FileManager.default.removeItem(at: directory) }
    let plan = directory.appendingPathComponent("pins.json")
    try Data(#"{"format":"orvlet.expert-pin-order","warmFraction":1.0,"layers":{"1":[0],"2":[0]}}"#.utf8).write(to: plan)
    setenv("ORVLET_ENGINE_EXPERT_PINS", plan.path, 1)
    defer { unsetenv("ORVLET_ENGINE_EXPERT_PINS") }
    try Device.withDefaultDevice(.cpu) {
      // Capacity 1.5 layers = six slots; one whole layer (four) stays unpinned, so two slots may pin: one per layer.
      let store = try NativeJANGHExpertStore(directory: directory, layers: [1, 2], streamableBytes: 6 * layerBytes())
      #expect(store.slotCount == 6)
      _ = try store.compactBanks(layer: 1, indices: MLXArray([UInt32(0)], [1, 1]))
      _ = try store.compactBanks(layer: 2, indices: MLXArray([UInt32(0)], [1, 1]))
      _ = try store.compactBanks(layer: 1, indices: MLXArray([UInt32(1), 2, 3], [1, 3]))
      _ = try store.compactBanks(layer: 2, indices: MLXArray([UInt32(1), 2, 3], [1, 3]))
      _ = try store.compactBanks(layer: 1, indices: MLXArray([UInt32(1), 2, 3], [1, 3]))
      let before = store.statistics()
      #expect(before.pinnedExperts == 2)
      _ = try store.compactBanks(layer: 1, indices: MLXArray([UInt32(0)], [1, 1]))
      _ = try store.compactBanks(layer: 2, indices: MLXArray([UInt32(0)], [1, 1]))
      #expect(store.statistics().hits == before.hits + 2)
      #expect(store.statistics().misses == before.misses)
    }
  }

  @Test func aBudgetBelowOneLayerOfExpertsIsRefused() throws {
    let (directory, _) = try makePack(layers: [1, 2])
    defer { try? FileManager.default.removeItem(at: directory) }
    do {
      _ = try NativeJANGHExpertStore(directory: directory, layers: [1, 2], streamableBytes: 3 * layerBytes())
      Issue.record("a store without room for one layer was created")
    } catch let failure as CoreFailure {
      #expect(failure.code == "unavailable_capability")
    }
  }

  @Test func onlySupportedJANGHArchitecturesStream() throws {
    let (directory, _) = try makePack(layers: [1])
    defer { try? FileManager.default.removeItem(at: directory) }
    #expect(!NativeJANGHExpertStore.supports(directory: directory))
    try JSONSerialization.data(withJSONObject: ["model_type": "qwen3_moe"])
      .write(to: directory.appendingPathComponent("config.json"))
    #expect(!NativeJANGHExpertStore.supports(directory: directory))
  }

  /// Row 1547: a streaming load asks the loader to skip exactly the banks the store serves.
  @Test func onlyRoutedBanksAreSkippedOnAStreamingLoad() {
    for projection in ["gate_proj", "up_proj", "down_proj"] {
      #expect(NativeJANGHExpertStore.isStreamedBank("model.layers.7.mlp.switch_mlp.\(projection).tq2_packed"))
      #expect(NativeJANGHExpertStore.isStreamedBank("model.layers.7.mlp.switch_mlp.\(projection).tq2_scales"))
    }
    for name in [
      "model.layers.7.mlp.gate.weight", "model.layers.7.mlp.shared_experts.gate_proj.tq2_packed",
      "model.layers.7.self_attn.q_proj.weight", "model.layers.7.mlp.switch_mlp.gate_proj.weight",
      "model.embed_tokens.weight", "lm_head.tq2_packed",
    ] {
      #expect(!NativeJANGHExpertStore.isStreamedBank(name))
    }
    let directory = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("skip-\(UUID().uuidString)")
    NativeJANGHExpertStore.registerSkippedBanks(directory: directory)
    #expect(OrvletSkippedWeights.predicate(for: directory)?("model.layers.1.mlp.switch_mlp.up_proj.tq2_scales") == true)
    OrvletSkippedWeights.unregister(directory: directory)
    #expect(OrvletSkippedWeights.predicate(for: directory) == nil)
  }

  @Test func capacityIsTheReservedQuarterAndHoldsOneLayer() {
    #expect(NativeJANGHExpertStore.capacity(streamableBytes: 400, maximumLayerBytes: 10) == 100)
    #expect(NativeJANGHExpertStore.capacity(streamableBytes: 40, maximumLayerBytes: 20) == 0)
  }

  @Test func spareBudgetAddsSlotsAndAReusedSlotServesItsNewExpert() throws {
    let (directory, raw) = try makePack(layers: [1, 2])
    defer { try? FileManager.default.removeItem(at: directory) }
    try Device.withDefaultDevice(.cpu) {
      let store = try NativeJANGHExpertStore(directory: directory, layers: [1, 2], streamableBytes: 4 * layerBytes())
      let governor = EngineGovernor(observeSystem: false)
      let extra = UInt64(store.expertBytes)
      let lease = try governor.reserveModelMemory(NativeMemoryEstimate(weightsBytes: extra), job: "row1547-test")
      store.expand(by: extra, lease: lease)
      store.allocatePool()
      #expect(store.slotCount == Self.experts + 1)
      #expect(store.statistics().capacityBytes == UInt64(5 * store.expertBytes))
      // Fill all five slots, then route layer 2's expert 3: the oldest slot (layer 1, expert 0) is reused.
      _ = try store.compactBanks(layer: 1, indices: MLXArray([UInt32(0), 1, 2, 3], [1, 4]))
      _ = try store.compactBanks(layer: 2, indices: MLXArray([UInt32(0)], [1, 1]))
      let (remapped, banks) = try store.compactBanks(layer: 2, indices: MLXArray([UInt32(3)], [1, 1]))
      let slot = Int(remapped.asArray(UInt32.self)[0])
      let packedRow = Self.output * Self.words * 4
      let pool = banks.gatePacked.asArray(UInt32.self).withUnsafeBytes { Array($0) }
      let expected = raw["model.layers.2.mlp.switch_mlp.gate_proj.tq2_packed"]!
      #expect(Array(pool[slot * packedRow..<(slot + 1) * packedRow]) == Array(expected[3 * packedRow..<4 * packedRow]))
      #expect(store.statistics().evictions == 1)
      #expect(store.statistics().residentExperts == 5)
    }
  }

  @Test func layersWithDifferentBankShapesGetSeparatePoolsOfAtLeastOneLayer() throws {
    // Mixed precision (row 1547): layer 2 packs twice the words per row, so it cannot share a pool.
    let (directory, raw) = try makePack(layers: [1, 2], wideLayers: [2])
    defer { try? FileManager.default.removeItem(at: directory) }
    try Device.withDefaultDevice(.cpu) {
      let narrow = UInt64(Self.experts * 3 * (Self.output * Self.words * 4 + Self.output * 2))
      let wide = UInt64(Self.experts * 3 * (Self.output * 2 * Self.words * 4 + Self.output * 2))
      // Exactly one layer of each shape: four slots in each pool.
      let store = try NativeJANGHExpertStore(directory: directory, layers: [1, 2], streamableBytes: 4 * (narrow + wide))
      #expect(store.slotCount == 2 * Self.experts)
      let (narrowIds, narrowBanks) = try store.compactBanks(layer: 1, indices: MLXArray([UInt32(2)], [1, 1]))
      let (wideIds, wideBanks) = try store.compactBanks(layer: 2, indices: MLXArray([UInt32(1)], [1, 1]))
      #expect(narrowBanks.gatePacked.shape == [Self.experts, Self.output, Self.words])
      #expect(wideBanks.gatePacked.shape == [Self.experts, Self.output, 2 * Self.words])
      let row = Self.output * 2 * Self.words * 4
      let slot = Int(wideIds.asArray(UInt32.self)[0])
      let pool = wideBanks.gatePacked.asArray(UInt32.self).withUnsafeBytes { Array($0) }
      let expected = raw["model.layers.2.mlp.switch_mlp.gate_proj.tq2_packed"]!
      #expect(Array(pool[slot * row..<(slot + 1) * row]) == Array(expected[row..<2 * row]))
      #expect(narrowIds.asArray(UInt32.self).count == 1)
      // A budget below one layer of each shape is refused.
      #expect(throws: CoreFailure.self) {
        _ = try NativeJANGHExpertStore(directory: directory, layers: [1, 2], streamableBytes: 4 * (narrow + wide) - 4)
      }
    }
  }
}
