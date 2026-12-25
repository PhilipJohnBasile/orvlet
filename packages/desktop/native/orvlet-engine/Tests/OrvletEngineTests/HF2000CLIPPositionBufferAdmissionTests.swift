// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Foundation-only original CLIP buffer admission; no arrays, neural model or Metal initialization.
import Foundation
import Testing
@testable import OrvletEngine

struct HF2000CLIPPositionBufferAdmissionTests {
  private let source = URL(fileURLWithPath: "/original-clip.safetensors")
  private let canonical = "text_model.embeddings.position_ids"
  private let prefixless = "embeddings.position_ids"

  private func header(name: String, positions: Int) -> [String: Any] {
    ["text_model.embeddings.position_embedding.weight": ["dtype": "F32", "shape": [2], "data_offsets": [0, 8]],
      name: ["dtype": "I64", "shape": [1, positions], "data_offsets": [8, 8 + positions * 8]]]
  }
  private func positions(_ values: [Int64]) -> Data {
    var payload = Data()
    for value in values { var bits = value.littleEndian; withUnsafeBytes(of: &bits) { payload.append(contentsOf: $0) } }
    return payload
  }
  private func write(_ header: [String: Any], payload: Data, directory: URL, name: String) throws -> URL {
    let metadata = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
    var length = UInt64(metadata.count).littleEndian
    var data = withUnsafeBytes(of: &length) { Data($0) }; data.append(metadata); data.append(payload)
    let url = directory.appendingPathComponent(name + ".safetensors")
    try data.write(to: url, options: .withoutOverwriting); return url
  }

  @Test func originalAliasesAndOptionalAbsence() throws {
    for count in [1, 2, 77, 1024] {
      for name in [canonical, prefixless] {
        #expect(try DiffusionLoRAsV153.largestFloat32WeightBytes(header: header(name: name, positions: count),
          dataBytes: UInt64(8 + count * 8), source: source, clipPositionCount: count) == 8)
        try DiffusionLoRAsV153.validateCLIPPositionPayload(positions((0..<count).map(Int64.init)), positions: count, source: source)
      }
    }
    let learned: [String: Any] = ["text_model.embeddings.position_embedding.weight": ["dtype": "F32", "shape": [2], "data_offsets": [0, 8]]]
    #expect(try DiffusionLoRAsV153.largestFloat32WeightBytes(header: learned, dataBytes: 8, source: source, clipPositionCount: 77) == 8)
    #expect(try DiffusionLoRAsV153.largestFloat32WeightBytes(header: learned, dataBytes: 8, source: source) == 8)
    #expect(throws: (any Error).self) {
      _ = try DiffusionLoRAsV153.largestFloat32WeightBytes(header: header(name: canonical, positions: 77), dataBytes: 624, source: source)
    }
  }

  @Test func malformedOrUnknownMetadataRemainsRefused() {
    let original = header(name: canonical, positions: 77)
    var cases: [[String: Any]] = []
    for (key, value) in [("dtype", "F32" as Any), ("dtype", "I32"), ("shape", [77]),
      ("shape", [1, 76]), ("shape", [true, 77]), ("shape", [1, 77.5]),
      ("data_offsets", [8, 623]), ("data_offsets", [7, 623]),
      ("data_offsets", [9, 625]), ("data_offsets", [true, 624])] {
      var changed = original; var buffer = changed[canonical] as! [String: Any]
      buffer[key] = value; changed[canonical] = buffer; cases.append(changed)
    }
    var extra = original; var buffer = extra[canonical] as! [String: Any]
    buffer["unvalidated"] = true; extra[canonical] = buffer; cases.append(extra)
    var unknown = original; unknown["other.position_ids"] = unknown.removeValue(forKey: canonical); cases.append(unknown)
    var duplicate = original; duplicate[prefixless] = ["dtype": "I64", "shape": [1, 77], "data_offsets": [624, 1240]]; cases.append(duplicate)
    for candidate in cases {
      #expect(throws: (any Error).self) {
        _ = try DiffusionLoRAsV153.largestFloat32WeightBytes(header: candidate, dataBytes: 624, source: source, clipPositionCount: 77)
      }
    }
    for count in [Int.min, -1, 0, 1025, Int.max] {
      #expect(throws: (any Error).self) {
        _ = try DiffusionLoRAsV153.largestFloat32WeightBytes(header: original, dataBytes: 624, source: source, clipPositionCount: count)
      }
    }
    #expect(throws: (any Error).self) {
      _ = try DiffusionLoRAsV153.largestFloat32WeightBytes(header: original, dataBytes: 625, source: source, clipPositionCount: 77)
    }
  }

  @Test func completeSequentialPayloadRequired() {
    for data in [positions([0, 0]), positions([1, 0]), positions([-1, 1]), positions([0, 2]),
      positions([0]), positions([0, 1, 2]), Data()] {
      #expect(throws: (any Error).self) {
        try DiffusionLoRAsV153.validateCLIPPositionPayload(data, positions: 2, source: source)
      }
    }
    for count in [Int.min, -1, 0, 1025, Int.max] {
      #expect(throws: (any Error).self) {
        try DiffusionLoRAsV153.validateCLIPPositionPayload(Data(), positions: count, source: source)
      }
    }
  }

  @Test func filePreflightReadsPayloadAndRefusesDuplicateShards() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let validPayload = Data(repeating: 0, count: 8) + positions([0, 1])
    let valid = try write(header(name: canonical, positions: 2), payload: validPayload, directory: directory, name: "valid")
    #expect(try DiffusionLoRAsV153.largestFloat32WeightBytes(in: [valid], clipPositionCount: 2) == 8)
    #expect(throws: (any Error).self) { _ = try DiffusionLoRAsV153.largestFloat32WeightBytes(in: [valid]) }
    let invalid = try write(header(name: canonical, positions: 2),
      payload: Data(repeating: 0, count: 8) + positions([0, 0]), directory: directory, name: "repeated")
    #expect(throws: (any Error).self) {
      _ = try DiffusionLoRAsV153.largestFloat32WeightBytes(in: [invalid], clipPositionCount: 2)
    }
    let truncated = try write(header(name: canonical, positions: 2),
      payload: validPayload.dropLast(), directory: directory, name: "truncated")
    #expect(throws: (any Error).self) {
      _ = try DiffusionLoRAsV153.largestFloat32WeightBytes(in: [truncated], clipPositionCount: 2)
    }
    let alias = try write(header(name: prefixless, positions: 2), payload: validPayload, directory: directory, name: "alias")
    #expect(throws: (any Error).self) {
      _ = try DiffusionLoRAsV153.largestFloat32WeightBytes(in: [valid, alias], clipPositionCount: 2)
    }
  }
}
