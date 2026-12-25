// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 1974: a GGUF mixture of experts larger than the budget. These tests read real GGUF headers
/// (synthetic, tiny) and never load a model or touch the GPU.
struct NativeGGUFExpertStreamingRow1974Tests {
  private enum Value {
    case string(String), integer(UInt64)
  }

  /// A valid GGUF container whose tensors are 8 F32 values each (32 bytes). Tensor names are the
  /// only thing under test; every tensor is zero-filled.
  private func fixture(_ values: [String: Value], tensors: [String]) throws -> URL {
    var bytes = Data("GGUF".utf8)
    func integer(_ value: UInt64, _ count: Int) {
      for index in 0..<count { bytes.append(UInt8(truncatingIfNeeded: value >> (index * 8))) }
    }
    func string(_ value: String) { let data = Data(value.utf8); integer(UInt64(data.count), 8); bytes.append(data) }
    integer(3, 4)
    integer(UInt64(tensors.count), 8)
    integer(UInt64(values.count), 8)
    for (key, value) in values.sorted(by: { $0.key < $1.key }) {
      string(key)
      switch value {
      case .string(let value): integer(8, 4); string(value)
      case .integer(let value): integer(10, 4); integer(value, 8)
      }
    }
    for (index, tensor) in tensors.enumerated() {
      string(tensor); integer(1, 4); integer(8, 8); integer(0, 4); integer(UInt64(index * 32), 8)
    }
    while !bytes.count.isMultiple(of: 32) { bytes.append(0) }
    bytes.append(Data(repeating: 0, count: tensors.count * 32))
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("row1974-\(UUID().uuidString).gguf")
    try bytes.write(to: url)
    return url
  }

  private func moeHeader(blocks: Int = 2, dense: UInt64 = 0, experts: UInt64 = 8) -> [String: Value] {
    [
      "general.architecture": .string("qwen3moe"),
      "qwen3moe.block_count": .integer(UInt64(blocks)),
      "qwen3moe.expert_count": .integer(experts),
      "qwen3moe.expert_used_count": .integer(4),
      "qwen3moe.leading_dense_block_count": .integer(dense),
    ]
  }

  /// A published split set's metadata shard has no tensors and no alignment padding: the file ends
  /// at its metadata. The inspector must accept it instead of demanding a data section.
  @Test func aZeroTensorMetadataShardWithoutPaddingIsAccepted() throws {
    enum Typed { case string(String), uint16(UInt16), uint32(UInt32) }
    func container(_ values: [(String, Typed)], tensors: [String]) -> Data {
      var bytes = Data("GGUF".utf8)
      func integer(_ value: UInt64, _ count: Int) {
        for index in 0..<count { bytes.append(UInt8(truncatingIfNeeded: value >> (index * 8))) }
      }
      func string(_ value: String) { let data = Data(value.utf8); integer(UInt64(data.count), 8); bytes.append(data) }
      integer(3, 4); integer(UInt64(tensors.count), 8); integer(UInt64(values.count), 8)
      for (key, value) in values {
        string(key)
        switch value {
        case .string(let text): integer(8, 4); string(text)
        case .uint16(let number): integer(2, 4); integer(UInt64(number), 2)
        case .uint32(let number): integer(5, 4); integer(UInt64(number), 4)
        }
      }
      for (index, tensor) in tensors.enumerated() {
        string(tensor); integer(1, 4); integer(8, 8); integer(0, 4); integer(UInt64(index * 32), 8)
      }
      return bytes
    }
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("row1974-split-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let first = container([
      ("general.architecture", .string("qwen3moe")),
      ("split.no", .uint16(0)), ("split.count", .uint16(2)), ("split.tensors.count", .uint32(1)),
    ], tensors: [])
    let second = container([
      ("general.architecture", .string("qwen3moe")),
      ("split.no", .uint16(1)), ("split.count", .uint16(2)), ("split.tensors.count", .uint32(1)),
    ], tensors: ["blk.0.ffn_gate_exps.weight"])
    var padded = second
    while !padded.count.isMultiple(of: 32) { padded.append(0) }
    padded.append(Data(repeating: 0, count: 32))
    let firstURL = folder.appendingPathComponent("m-00001-of-00002.gguf")
    try first.write(to: firstURL)
    try padded.write(to: folder.appendingPathComponent("m-00002-of-00002.gguf"))
    let artifacts = try GGUFArtifactSet.inspect(firstURL)
    #expect(artifacts.tensorNames == ["blk.0.ffn_gate_exps.weight"])
    #expect(artifacts.strings["general.architecture"] == "qwen3moe")
  }

  @Test func classifiesRoutedSharedAndDenseTensors() {
    #expect(NativeGGUFMoEGeometry.isRoutedExpertTensor("blk.0.ffn_gate_exps.weight"))
    #expect(NativeGGUFMoEGeometry.isRoutedExpertTensor("blk.31.ffn_up_exps.weight"))
    #expect(NativeGGUFMoEGeometry.isRoutedExpertTensor("blk.7.ffn_down_exps.weight"))
    #expect(NativeGGUFMoEGeometry.isRoutedExpertTensor("blk.7.ffn_gate_up_exps.weight"))
    #expect(!NativeGGUFMoEGeometry.isRoutedExpertTensor("blk.0.ffn_gate_shexp.weight"))
    #expect(!NativeGGUFMoEGeometry.isRoutedExpertTensor("blk.0.ffn_gate_inp.weight"))
    #expect(!NativeGGUFMoEGeometry.isRoutedExpertTensor("blk.0.ffn_down.weight"))
    #expect(!NativeGGUFMoEGeometry.isRoutedExpertTensor("blk.0.attn_q.weight"))
    #expect(NativeGGUFMoEGeometry.layerIndex("blk.12.ffn_gate_exps.weight") == 12)
    #expect(NativeGGUFMoEGeometry.layerIndex("token_embd.weight") == nil)
  }

  @Test func geometrySplitsRoutedBytesFromDenseBytesPerLayer() throws {
    let tensors = [
      "token_embd.weight", "blk.0.ffn_gate_inp.weight", "blk.0.ffn_gate_shexp.weight",
      "blk.0.ffn_gate_exps.weight", "blk.0.ffn_up_exps.weight", "blk.0.ffn_down_exps.weight",
      "blk.1.ffn_gate_exps.weight", "blk.1.ffn_up_exps.weight", "blk.1.ffn_down_exps.weight",
    ]
    let url = try fixture(moeHeader(), tensors: tensors)
    defer { try? FileManager.default.removeItem(at: url) }
    let artifacts = try GGUFArtifactSet.inspect(url)
    let geometry = try #require(try NativeGGUFMoEGeometry.make(
      architecture: "qwen3moe", numbers: artifacts.numbers, tensorBytes: artifacts.tensorByteSizes))
    #expect(geometry.expertCount == 8 && geometry.expertUsedCount == 4)
    #expect(geometry.blockCount == 2 && geometry.leadingDenseBlocks == 0)
    #expect(geometry.expertBytes == 6 * 32, "three routed tensors on each of two layers")
    #expect(geometry.denseBytes == 3 * 32, "the embedding, the router and the shared expert stay dense")
    #expect(geometry.layerExpertBytes == [96, 96])
    #expect(geometry.largestLayerExpertBytes == 96)
    #expect(geometry.isMoE)
  }

  @Test func leadingDenseLayersCarryNoRoutedBytesAndAreRefusedWithExperts() throws {
    let tensors = [
      "blk.0.ffn_gate_exps.weight", "blk.1.ffn_gate_exps.weight",
    ]
    let url = try fixture(moeHeader(dense: 1), tensors: tensors)
    defer { try? FileManager.default.removeItem(at: url) }
    let artifacts = try GGUFArtifactSet.inspect(url)
    #expect(throws: CoreFailure.self) {
      _ = try NativeGGUFMoEGeometry.make(
        architecture: "qwen3moe", numbers: artifacts.numbers, tensorBytes: artifacts.tensorByteSizes)
    }
    let denseOnly = try fixture(moeHeader(dense: 1), tensors: ["blk.1.ffn_gate_exps.weight"])
    defer { try? FileManager.default.removeItem(at: denseOnly) }
    let denseArtifacts = try GGUFArtifactSet.inspect(denseOnly)
    let geometry = try #require(try NativeGGUFMoEGeometry.make(
      architecture: "qwen3moe", numbers: denseArtifacts.numbers, tensorBytes: denseArtifacts.tensorByteSizes))
    #expect(geometry.layerExpertBytes == [0, 32])
  }

  @Test func aDeclaredMoEWithNoExpertTensorsIsRefused() throws {
    let url = try fixture(moeHeader(), tensors: ["token_embd.weight", "blk.0.ffn_gate_inp.weight"])
    defer { try? FileManager.default.removeItem(at: url) }
    let artifacts = try GGUFArtifactSet.inspect(url)
    do {
      _ = try NativeGGUFMoEGeometry.make(
        architecture: "qwen3moe", numbers: artifacts.numbers, tensorBytes: artifacts.tensorByteSizes)
      Issue.record("A mixture of experts without routed tensors must be refused.")
    } catch {
      #expect((error as? CoreFailure)?.message.contains("no routed-expert tensors") == true)
    }
  }

  @Test func aDenseCheckpointHasNoGeometry() throws {
    var values: [String: Value] = ["general.architecture": .string("qwen3"), "qwen3.block_count": .integer(2)]
    values["qwen3.expert_count"] = .integer(0)
    let url = try fixture(values, tensors: ["token_embd.weight", "blk.0.ffn_down.weight"])
    defer { try? FileManager.default.removeItem(at: url) }
    let artifacts = try GGUFArtifactSet.inspect(url)
    #expect(try NativeGGUFMoEGeometry.make(
      architecture: "qwen3", numbers: artifacts.numbers, tensorBytes: artifacts.tensorByteSizes) == nil)
  }

  private func geometry(expertBytes: UInt64 = 4096, layer: UInt64 = 512, dense: UInt64 = 8192) -> NativeGGUFMoEGeometry {
    NativeGGUFMoEGeometry(
      architecture: "qwen3moe", expertCount: 8, expertUsedCount: 2, blockCount: 8, leadingDenseBlocks: 0,
      expertBytes: expertBytes, denseBytes: dense,
      layerExpertBytes: Array(repeating: layer, count: 8))
  }

  @Test func thePlanFitsExactlyAtTheFloorAndRefusesOneByteShort() throws {
    let geometry = geometry()
    let kv: UInt64 = 1024
    let exact = geometry.denseBytes + geometry.largestLayerExpertBytes + kv
      + NativeGGUFExpertStreaming.turnMarginBytes
    let plan = try NativeGGUFExpertStreaming.plan(geometry: geometry, budgetBytes: exact, kvReserveBytes: kv)
    #expect(plan.deviceCacheBytes == geometry.largestLayerExpertBytes)
    #expect(plan.reservedWeightBytes == geometry.denseBytes + geometry.largestLayerExpertBytes)
    #expect(plan.streamedExpertBytes == geometry.expertBytes - geometry.largestLayerExpertBytes)
    do {
      _ = try NativeGGUFExpertStreaming.plan(geometry: geometry, budgetBytes: exact - 1, kvReserveBytes: kv)
      Issue.record("One byte below the floor must be refused.")
    } catch {
      let failure = error as? CoreFailure
      #expect(failure?.code == "resource_pressure")
      #expect(failure?.message.contains("GiB") == true)
      #expect(failure?.message.contains("Raise the memory budget") == true)
    }
  }

  @Test func aBudgetAboveEveryExpertCachesThemAll() throws {
    let geometry = geometry()
    let plan = try NativeGGUFExpertStreaming.plan(
      geometry: geometry, budgetBytes: geometry.denseBytes + geometry.expertBytes + (8 << 30), kvReserveBytes: 0)
    #expect(plan.deviceCacheBytes == geometry.expertBytes)
    #expect(plan.streamedExpertBytes == 0)
  }

  @Test func aBudgetBetweenLayersRoundsDownToWholeLayers() throws {
    let geometry = geometry(layer: 512)
    let budget = geometry.denseBytes + 3 * 512 + 512 - 1 + NativeGGUFExpertStreaming.turnMarginBytes
    let plan = try NativeGGUFExpertStreaming.plan(geometry: geometry, budgetBytes: budget, kvReserveBytes: 0)
    #expect(plan.deviceCacheBytes == 3 * 512)
  }

  @Test func aDenseModelIsRefusedForStreamingNotPlanned() {
    let dense = NativeGGUFMoEGeometry(
      architecture: "qwen3", expertCount: 0, expertUsedCount: 0, blockCount: 4, leadingDenseBlocks: 4,
      expertBytes: 0, denseBytes: 1 << 30, layerExpertBytes: [0, 0, 0, 0])
    do {
      _ = try NativeGGUFExpertStreaming.plan(geometry: dense, budgetBytes: 1 << 20, kvReserveBytes: 0)
      Issue.record("A dense model has nothing to stream.")
    } catch {
      #expect((error as? CoreFailure)?.message.contains("no routed experts") == true)
    }
  }

  @Test func mistralLarge4IsAdmittedByTheLeChonkPin() {
    // b12015 knows both the checkpoint's `mistral-large4` name and llama.cpp's earlier `mistral4`.
    #expect(GGUFModelMetadata.chatArchitectures.contains("mistral-large4"))
    #expect(GGUFModelMetadata.chatArchitectures.contains("mistral4"))
    // A genuinely unknown graph still gets the generic refusal, with no stale Le Chonk text.
    let message = GGUFModelMetadata.architectureRefusal(declared: "not-a-graph")
    #expect(message.contains("not-a-graph"))
    #expect(!message.contains("tekken-num3"))
  }

  @Test func theStreamingOptionsReachLlamaCpp() {
    let streaming = NativeGGUFPerformance(moeCacheBytes: 1 << 30)
    #expect(streaming.nativeOptions.moe_cache_bytes == 1 << 30)
    #expect(streaming.nativeOptions.expert_pattern == nil)
    #expect(!streaming.isDefault, "a device cache is never the default load")
    #expect(NativeGGUFPerformance(gpuLayers: 8).nativeOptions.moe_cache_bytes == 0)
    // Row 2289: one prompt chunk is one micro-batch when grouping is asked for; the measurement
    // override (`0`, -1 on the wire) keeps a streamed load's 128-token slices, and nil defers to the
    // load default (0, which a streamed load turns into grouping).
    #expect(NativeGGUFPerformance(groupedPrefill: true).nativeOptions.grouped_prefill == 1)
    #expect(NativeGGUFPerformance(groupedPrefill: false).nativeOptions.grouped_prefill == -1)
    #expect(NativeGGUFPerformance(groupedPrefill: nil).nativeOptions.grouped_prefill == 0)
    #expect(!NativeGGUFPerformance(groupedPrefill: true).isDefault)
  }

  @Test func theHostExpertPatternKeepsSharedExpertsAndRoutersOnMetal() throws {
    let pattern = try NSRegularExpression(pattern: NativeGGUFExpertStreaming.hostExpertPattern)
    func matches(_ name: String) -> Bool {
      pattern.firstMatch(in: name, range: NSRange(location: 0, length: name.utf16.count)) != nil
    }
    #expect(matches("blk.12.ffn_gate_exps.weight"))
    #expect(matches("blk.0.ffn_up_exps.weight"))
    #expect(matches("blk.0.ffn_down_exps.weight"))
    #expect(matches("blk.0.ffn_gate_up_exps.weight"))
    #expect(!matches("blk.0.ffn_gate_shexp.weight"))
    #expect(!matches("blk.0.ffn_gate_inp.weight"))
    #expect(!matches("blk.0.ffn_down.weight"))
    #expect(!matches("token_embd.weight"))
  }
}
