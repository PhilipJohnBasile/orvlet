// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// NVFP4 header admission (specs/mlx-nvfp4-row-1584.md) treats safetensors headers as untrusted:
/// shapes whose size products overflow are refused with an error, never a runtime trap that would
/// take down the engine process.
@Suite struct NativeNVFP4HeaderOverflowRow1584Tests {
  func checkpoint(_ header: String) throws -> URL {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("nvfp4-header-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    try #"{"model_type":"qwen3","quantization":{"mode":"nvfp4","bits":4,"group_size":16}}"#
      .write(to: dir.appendingPathComponent("config.json"), atomically: true, encoding: .utf8)
    let bytes = Data(header.utf8)
    var length = UInt64(bytes.count).littleEndian
    var data = Data(bytes: &length, count: 8)
    data.append(bytes)
    data.append(Data(count: 64))
    try data.write(to: dir.appendingPathComponent("model.safetensors"))
    return dir
  }

  @Test func hugePackedWidthIsRefused() throws {
    let dir = try checkpoint(#"{"a.weight":{"dtype":"U32","shape":[1,2305843009213693952],"data_offsets":[0,0]},"a.scales":{"dtype":"U8","shape":[1,4],"data_offsets":[0,0]}}"#)
    defer { try? FileManager.default.removeItem(at: dir) }
    #expect(throws: CoreFailure.self) { _ = try NativeNVFP4Checkpoint.validate(directory: dir) }
  }

  @Test func hugeGroupCountIsRefused() throws {
    let dir = try checkpoint(#"{"a.weight":{"dtype":"U32","shape":[1,4],"data_offsets":[0,0]},"a.scales":{"dtype":"U8","shape":[1,9223372036854775807],"data_offsets":[0,0]}}"#)
    defer { try? FileManager.default.removeItem(at: dir) }
    #expect(throws: CoreFailure.self) { _ = try NativeNVFP4Checkpoint.validate(directory: dir) }
  }

  @Test func consistentSmallLayerIsAdmitted() throws {
    let dir = try checkpoint(#"{"a.weight":{"dtype":"U32","shape":[1,2],"data_offsets":[0,8]},"a.scales":{"dtype":"U8","shape":[1,1],"data_offsets":[8,9]}}"#)
    defer { try? FileManager.default.removeItem(at: dir) }
    #expect(try NativeNVFP4Checkpoint.validate(directory: dir)?.layers == 1)
  }
}
