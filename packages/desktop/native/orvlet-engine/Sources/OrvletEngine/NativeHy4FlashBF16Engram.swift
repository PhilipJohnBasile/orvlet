// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation

/// One admitted physical layer in a safetensors shard. Header and payload reads share the same fd.
final class NativeHy4FlashBF16Engram {
  private let handle: FileHandle
  private let start: Int
  let rows: Int
  let width: Int

  private static func invalid(_ reason: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: "Invalid Hy4 BF16 Engram: " + reason)
  }

  init(url: URL, layer: Int, rows: Int, width: Int) throws {
    guard layer >= 0, rows > 0, (1...65536).contains(width) else { throw Self.invalid("table dimensions") }
    let handle = try FileHandle(forReadingFrom: url)
    let fd = handle.fileDescriptor
    var info = stat()
    guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size >= 10 else {
      throw Self.invalid("expected regular shard")
    }
    let length = try Self.read(fd, count: 8, offset: 0).withUnsafeBytes {
      UInt64(littleEndian: $0.loadUnaligned(as: UInt64.self))
    }
    guard length > 1, length <= UInt64(NativeSafetensorsHeaders.maximumHeaderBytes),
      length <= UInt64(info.st_size - 8) else { throw Self.invalid("header length") }
    let base = 8 + Int(length)
    let payloadBytes = Int(info.st_size) - base
    let header = try Self.read(fd, count: Int(length), offset: 8)
    guard let entries = try JSONSerialization.jsonObject(with: header) as? [String: Any] else {
      throw Self.invalid("header dictionary")
    }
    let name = "model.layers.\(layer).engram_layer.multi_head_embedding.embedding"
    let prefixes = [name, "language_model." + name]
    let matches = prefixes.filter { entries[$0 + ".weight"] != nil }
    guard matches.count == 1, let prefix = matches.first,
      entries[prefix + ".scales"] == nil, entries[prefix + ".biases"] == nil
    else { throw Self.invalid("missing, ambiguous or quantized table") }

    struct Entry: Decodable {
      let dtype: String
      let shape: [Int]
      let data_offsets: [Int]
    }
    var ranges: [Range<Int>] = []
    var tableStart: Int?
    let expected = rows.multipliedReportingOverflow(by: width * 2)
    for (key, raw) in entries where key != "__metadata__" {
      guard let object = raw as? [String: Any] else { throw Self.invalid("tensor entry") }
      let entry = try JSONDecoder().decode(Entry.self, from: JSONSerialization.data(withJSONObject: object))
      let offsets = entry.data_offsets
      guard offsets.count == 2, offsets[0] >= 0, offsets[0] <= offsets[1], offsets[1] <= payloadBytes else {
        throw Self.invalid("tensor byte interval")
      }
      if offsets[1] > offsets[0] { ranges.append(offsets[0]..<offsets[1]) }
      if key == prefix + ".weight" {
        guard entry.dtype == "BF16", entry.shape == [rows, width], !expected.overflow,
          offsets[1] - offsets[0] == expected.partialValue else { throw Self.invalid("BF16 table geometry") }
        tableStart = base + offsets[0]
      }
    }
    var end = 0
    for range in ranges.sorted(by: { $0.lowerBound < $1.lowerBound }) {
      guard range.lowerBound == end else { throw Self.invalid("overlapping or sparse payload") }
      end = range.upperBound
    }
    guard end == payloadBytes, let tableStart else { throw Self.invalid("payload length") }
    self.handle = handle
    self.rows = rows
    self.width = width
    self.start = tableStart
  }

  private static func read(_ fd: Int32, count: Int, offset: Int) throws -> Data {
    var data = Data(count: count)
    try data.withUnsafeMutableBytes { (buffer: UnsafeMutableRawBufferPointer) in
      var done = 0
      while done < count {
        let n = pread(fd, buffer.baseAddress!.advanced(by: done), count - done, off_t(offset + done))
        if n < 0 && errno == EINTR { continue }
        guard n > 0 else { throw invalid("incomplete positional read") }
        done += n
      }
    }
    return data
  }

  func fetch(row: Int) throws -> [Float] {
    guard (0..<rows).contains(row) else { throw Self.invalid("row index") }
    let bytes = try Self.read(handle.fileDescriptor, count: width * 2, offset: start + row * width * 2)
    return bytes.withUnsafeBytes { buffer in
      (0..<width).map { column in
        let word = buffer.loadUnaligned(fromByteOffset: column * 2, as: UInt16.self)
        return Float(bitPattern: UInt32(UInt16(littleEndian: word)) << 16)
      }
    }
  }

  func warmBytes(context: Int, cache: KVCacheCost, residentBytes: UInt64, draftBytes: UInt64,
    hotRows: UInt64, inFlightRows: UInt64, limit: UInt64) throws -> UInt64 {
    guard (196_000...262_144).contains(context), inFlightRows > 0, cache.windowTokens >= 0 else {
      throw Self.invalid("context or staging reservation")
    }
    let hot = try LocalMLXModel.checkedProduct([UInt64(width), 4, hotRows])
    let staging = try LocalMLXModel.checkedProduct([UInt64(width), 6, inFlightRows])
    return try NativeWarmMemoryReservation.admit([residentBytes, draftBytes, cache.bytes(tokens: context), hot, staging], limit: limit)
  }
}

enum NativeWarmMemoryReservation {
  static func admit(_ components: [UInt64], limit: UInt64) throws -> UInt64 {
    try components.reduce(0) { used, bytes in
      guard bytes <= limit - used else {
        throw CoreFailure(code: "resource_pressure", message: "The warm memory reservation exceeds its budget.")
      }
      return used + bytes
    }
  }
}

/// The schema comes from the target adapter. Imported metadata cannot choose its own expected shapes.
enum NativeHy4LightningMTP {
  struct Target: Equatable {
    let modelType: String
    let quantization: String
    let checkpointSHA256: String
    let tokenizerSHA256: String
    let hiddenSize: Int
    let vocabSize: Int
  }

  static func admit(target: Target, trainedFor: Target, expectedShapes: [String: [Int]],
    draftShapes: [String: [Int]], verifiesWithTarget: Bool) throws {
    func digest(_ text: String) -> Bool {
      text.utf8.count == 64 && text.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }
    guard verifiesWithTarget, target == trainedFor, target.modelType == "hy_v4_flash",
      target.quantization == "oQ4e", target.hiddenSize > 0, target.vocabSize > 1,
      digest(target.checkpointSHA256), digest(target.tokenizerSHA256), !expectedShapes.isEmpty,
      expectedShapes.allSatisfy({ !$0.key.isEmpty && !$0.value.isEmpty && $0.value.allSatisfy { $0 > 0 } }),
      draftShapes == expectedShapes else {
      throw CoreFailure(code: "invalid_model", message: "Incompatible Hy4 Lightning MTP target or draft geometry.")
    }
  }
}
