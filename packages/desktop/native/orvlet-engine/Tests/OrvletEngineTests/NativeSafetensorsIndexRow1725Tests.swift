// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 1725: the memory estimate counts a checkpoint's safetensors payload per shard, not its
/// files' lengths. Synthetic shards carry headers and unindexed tails so the two differ.
struct NativeSafetensorsIndexRow1725Tests {
  private func writeShard(_ directory: URL, name: String, tensors: [(String, Int)],
    tail: Int = 0) throws -> UInt64 {
    var header: [String: Any] = [:]
    var payload = Data()
    for (tensor, bytes) in tensors {
      header[tensor] = [
        "dtype": "F16", "shape": [bytes / 2], "data_offsets": [payload.count, payload.count + bytes],
      ]
      payload.append(Data(repeating: 0, count: bytes))
    }
    var json = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
    while json.count % 8 != 0 { json.append(0x20) }
    var file = Data()
    var length = UInt64(json.count).littleEndian
    withUnsafeBytes(of: &length) { file.append(contentsOf: $0) }
    file.append(json)
    file.append(payload)
    file.append(Data(repeating: 0, count: tail))
    try file.write(to: directory.appendingPathComponent(name))
    return UInt64(payload.count)
  }

  private func makeCheckpoint(_ shards: [(name: String, tensors: [(String, Int)], tail: Int)],
    index: [String: String]) throws -> URL
  {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row1725-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    for shard in shards { _ = try writeShard(directory, name: shard.name, tensors: shard.tensors, tail: shard.tail) }
    let data = try JSONSerialization.data(withJSONObject: ["weight_map": index])
    try data.write(to: directory.appendingPathComponent("model.safetensors.index.json"))
    return directory
  }

  @Test func payloadPerShardIsCountedNotFileLength() throws {
    let directory = try makeCheckpoint([
      ("model-00001-of-00002.safetensors", [("model.layers.0.mlp.gate_proj.weight", 1_000)], 4_096),
      ("model-00002-of-00002.safetensors", [("model.layers.0.mlp.up_proj.weight", 2_000)], 8_192),
    ], index: [
      "model.layers.0.mlp.gate_proj.weight": "model-00001-of-00002.safetensors",
      "model.layers.0.mlp.up_proj.weight": "model-00002-of-00002.safetensors",
    ])
    defer { try? FileManager.default.removeItem(at: directory) }
    let residency = try #require(try NativeSafetensorsIndex.inspect(directory: directory))
    #expect(residency.totalBytes == 3_000)
    #expect(residency.tensors == 2)
    #expect(residency.shards["model-00001-of-00002.safetensors"] == 1_000)
    #expect(residency.shards["model-00002-of-00002.safetensors"] == 2_000)
    // The files are larger than their tensors: a length-based estimate over-reserves.
    let lengths = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
      .filter { $0.pathExtension == "safetensors" }
      .map { (try $0.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0) }
    #expect(lengths.reduce(0, +) > Int(residency.totalBytes) + 10_000)
  }

  @Test func noIndexKeepsTheFileLengthEstimate() throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row1725-none-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    _ = try writeShard(directory, name: "model.safetensors", tensors: [("a", 64)], tail: 1_024)
    #expect(try NativeSafetensorsIndex.inspect(directory: directory) == nil)
  }

  @Test func anIndexedTensorMissingFromItsShardIsRefused() throws {
    let directory = try makeCheckpoint([
      ("model-00001-of-00001.safetensors", [("model.layers.0.mlp.gate_proj.weight", 128)], 0)
    ], index: [
      "model.layers.0.mlp.gate_proj.weight": "model-00001-of-00001.safetensors",
      "model.layers.0.mlp.up_proj.weight": "model-00001-of-00001.safetensors",
    ])
    defer { try? FileManager.default.removeItem(at: directory) }
    #expect(throws: CoreFailure.self) { _ = try NativeSafetensorsIndex.inspect(directory: directory) }
  }

  @Test func overlappingTensorRangesAreRefused() throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row1725-overlap-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let header: [String: Any] = [
      "a": ["dtype": "F16", "shape": [4], "data_offsets": [0, 8]],
      "b": ["dtype": "F16", "shape": [4], "data_offsets": [4, 12]],
    ]
    var json = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
    while json.count % 8 != 0 { json.append(0x20) }
    var file = Data()
    var length = UInt64(json.count).littleEndian
    withUnsafeBytes(of: &length) { file.append(contentsOf: $0) }
    file.append(json)
    file.append(Data(repeating: 0, count: 12))
    try file.write(to: directory.appendingPathComponent("model.safetensors"))
    try JSONSerialization.data(withJSONObject: ["weight_map": [
      "a": "model.safetensors", "b": "model.safetensors",
    ]]).write(to: directory.appendingPathComponent("model.safetensors.index.json"))
    #expect(throws: CoreFailure.self) { _ = try NativeSafetensorsIndex.inspect(directory: directory) }
  }

  /// The admission arithmetic keeps using the indexed payload: a streaming reservation subtracts
  /// routed-bank ranges from it, so header padding can no longer be mistaken for dense weights.
  @Test func streamingAdmissionUsesTheIndexedPayload() throws {
    let routed = UInt64(4_000)
    let dense = UInt64(6_000)
    let reserve = NativeExpertStreaming.streamingWeightBytes(weights: dense + routed, streamable: routed)
    #expect(reserve == dense + routed / 4)
  }
}
