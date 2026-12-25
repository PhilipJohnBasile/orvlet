// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Safetensors headers as untrusted input: tensor names, dtypes, shapes and byte ranges, read
/// without mapping or decoding a single weight. Foundation only, so format admission can be
/// compiled and exercised with plain `swiftc` (scripts/parity/engine-foundation-proof.mjs).
enum NativeSafetensorsHeaders {
  static let maximumHeaderBytes = 64 << 20

  struct Tensor: Sendable, Equatable {
    let dtype: String
    let shape: [Int]
    let file: String
    let start: Int
    let end: Int
    var byteCount: Int { end - start }
    /// Product of the declared shape, saturating at Int.max instead of trapping on hostile input.
    var elementCount: Int {
      shape.reduce(1) { total, dimension in
        let (product, overflow) = total.multipliedReportingOverflow(by: dimension)
        return overflow ? Int.max : product
      }
    }
  }

  struct Header: Sendable {
    let file: String
    let dataStart: Int
    let tensors: [String: Tensor]
  }

  static func read(_ url: URL) throws -> Header {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    guard let lengthData = try handle.read(upToCount: 8), lengthData.count == 8 else {
      throw CoreFailure(code: "invalid_model", message: "\(url.lastPathComponent) is not a safetensors file.")
    }
    var length: UInt64 = 0
    for (index, byte) in lengthData.enumerated() { length |= UInt64(byte) << (8 * UInt64(index)) }
    let fileSize = (try FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.intValue ?? 0
    guard length > 1, length <= UInt64(maximumHeaderBytes), 8 + Int(length) <= fileSize else {
      throw CoreFailure(code: "invalid_model", message: "\(url.lastPathComponent) has an invalid header length \(length).")
    }
    guard let data = try handle.read(upToCount: Int(length)), data.count == Int(length),
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else {
      throw CoreFailure(code: "invalid_model", message: "\(url.lastPathComponent) has an unreadable safetensors header.")
    }
    let dataStart = 8 + Int(length)
    let dataBytes = fileSize - dataStart
    var tensors: [String: Tensor] = [:]
    for (key, value) in object where key != "__metadata__" {
      guard let entry = value as? [String: Any], let dtype = entry["dtype"] as? String,
        let shape = entry["shape"] as? [Int], shape.allSatisfy({ $0 >= 0 }),
        let offsets = entry["data_offsets"] as? [Int], offsets.count == 2,
        offsets[0] >= 0, offsets[0] <= offsets[1], offsets[1] <= dataBytes
      else {
        throw CoreFailure(code: "invalid_model",
          message: "Tensor \(key) in \(url.lastPathComponent) has a malformed or out-of-range header entry.")
      }
      tensors[key] = Tensor(dtype: dtype, shape: shape, file: url.lastPathComponent,
        start: dataStart + offsets[0], end: dataStart + offsets[1])
    }
    guard !tensors.isEmpty else {
      throw CoreFailure(code: "invalid_model", message: "\(url.lastPathComponent) declares no tensors.")
    }
    return Header(file: url.lastPathComponent, dataStart: dataStart, tensors: tensors)
  }

  /// Every `.safetensors` header in the folder. A tensor named in two shards is refused: the folder
  /// would be ambiguous.
  static func all(in directory: URL) throws -> [Header] {
    let names = ((try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? [])
      .filter { $0.hasSuffix(".safetensors") }.sorted()
    guard !names.isEmpty else {
      throw CoreFailure(code: "model_not_found", message: "The checkpoint folder has no .safetensors weights.")
    }
    var headers: [Header] = []
    var seen: Set<String> = []
    for name in names {
      let header = try read(directory.appendingPathComponent(name))
      for key in header.tensors.keys {
        guard seen.insert(key).inserted else {
          throw CoreFailure(code: "invalid_model", message: "Tensor \(key) appears in more than one shard.")
        }
      }
      headers.append(header)
    }
    return headers
  }

  /// Name → (header, tensor) across the folder, so a caller can read one payload by name.
  static func index(in directory: URL) throws -> [String: (Header, Tensor)] {
    var index: [String: (Header, Tensor)] = [:]
    for header in try all(in: directory) {
      for (name, tensor) in header.tensors { index[name] = (header, tensor) }
    }
    return index
  }

  static func read(directory: URL, tensor: Tensor, header: Header) throws -> Data {
    let handle = try FileHandle(forReadingFrom: directory.appendingPathComponent(header.file))
    defer { try? handle.close() }
    try handle.seek(toOffset: UInt64(tensor.start))
    guard let data = try handle.read(upToCount: tensor.byteCount), data.count == tensor.byteCount else {
      throw CoreFailure(code: "invalid_model", message: "Tensor \(tensor.file) could not be read at its declared offsets.")
    }
    return data
  }
}
