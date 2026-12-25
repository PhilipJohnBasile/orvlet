// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

struct NativeHy4BF16EngramTests {
  private func withShard(_ offsets: [Int] = [0, 8], body: (URL) throws -> Void) throws {
    let header = try JSONSerialization.data(withJSONObject: [
      "model.layers.1.engram_layer.multi_head_embedding.embedding.weight":
        ["dtype": "BF16", "shape": [2, 2], "data_offsets": offsets] as [String: Any]
    ])
    var length = UInt64(header.count).littleEndian
    var bytes = withUnsafeBytes(of: &length) { Data($0) }
    bytes.append(header)
    bytes.append(contentsOf: [0x80, 0x3f, 0, 0xc0, 0, 0x3f, 0x80, 0xbe])
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: url) }
    try bytes.write(to: url)
    try body(url)
  }

  @Test func positionalBF16AndWarmFit() throws {
    try withShard { url in
      let reader = try NativeHy4FlashBF16Engram(url: url, layer: 1, rows: 2, width: 2)
      #expect(try reader.fetch(row: 1) == [0.5, -0.25])
      #expect(try reader.fetch(row: 0) == [1, -2])
      #expect(throws: CoreFailure.self) { try reader.fetch(row: 2) }
      #expect(throws: CoreFailure.self) { try reader.fetch(row: -1) }
      let cache = KVCacheCost(bytesPerToken: 3, windowBytesPerToken: 2, windowTokens: 40, fixedBytes: 10)
      let total: UInt64 = 600_000 + 80 + 10 + 1000 + 200 + 16 + 12
      func price(_ limit: UInt64) throws -> UInt64 {
        try reader.warmBytes(context: 200_000, cache: cache, residentBytes: 1000,
          draftBytes: 200, hotRows: 2, inFlightRows: 1, limit: limit)
      }
      #expect(try price(total) == total)
      #expect(throws: CoreFailure.self) { try price(total - 1) }
      let writer = try FileHandle(forWritingTo: url)
      defer { try? writer.close() }
      try writer.truncate(atOffset: 8)
      #expect(throws: CoreFailure.self) { try reader.fetch(row: 0) }
    }
    for offsets in [[-1, 7], [0, 7], [0, 9]] {
      try withShard(offsets) { url in
        #expect(throws: CoreFailure.self) { try NativeHy4FlashBF16Engram(url: url, layer: 1, rows: 2, width: 2) }
      }
    }
  }

  @Test func draftBindsTargetAndSchema() throws {
    let target = NativeHy4LightningMTP.Target(modelType: "hy_v4_flash", quantization: "oQ4e",
      checkpointSHA256: String(repeating: "1", count: 64), tokenizerSHA256: String(repeating: "2", count: 64),
      hiddenSize: 8, vocabSize: 16)
    let schema = ["mtp.proj.weight": [8, 16]]
    try NativeHy4LightningMTP.admit(target: target, trainedFor: target, expectedShapes: schema,
      draftShapes: schema, verifiesWithTarget: true)
    #expect(throws: CoreFailure.self) {
      try NativeHy4LightningMTP.admit(target: target, trainedFor: target, expectedShapes: schema,
        draftShapes: ["mtp.proj.weight": [16, 8]], verifiesWithTarget: true)
    }
    #expect(throws: CoreFailure.self) {
      try NativeHy4LightningMTP.admit(target: target, trainedFor: target, expectedShapes: schema,
        draftShapes: schema, verifiesWithTarget: false)
    }
  }
}
