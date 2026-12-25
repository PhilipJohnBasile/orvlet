// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreFoundation
import Darwin
import Foundation
import MLX
import MLXLMCommon

/// Bounded metadata inspection before the public MLX loader may allocate slot tensors.
struct PromptCacheSlotAdmission {
  private struct Tensor {
    let shape: [Int]
    let dtype: DType
    let start: UInt64
    let end: UInt64
  }
  private struct Identity: Equatable {
    let device: Int32
    let inode: UInt64
    let size: Int64
    let seconds: Int
    let nanoseconds: Int
    init(_ value: stat) {
      device = value.st_dev; inode = value.st_ino; size = value.st_size
      seconds = value.st_mtimespec.tv_sec; nanoseconds = value.st_mtimespec.tv_nsec
    }
  }
  private static let rowName = "__mlx_lm_state_tensor_0"
  private static let dtypes: [String: (DType, UInt64)] = [
    "BOOL": (.bool, 1), "U8": (.uint8, 1), "I8": (.int8, 1), "U16": (.uint16, 2), "I16": (.int16, 2),
    "U32": (.uint32, 4), "I32": (.int32, 4), "U64": (.uint64, 8), "I64": (.int64, 8),
    "F16": (.float16, 2), "BF16": (.bfloat16, 2), "F32": (.float32, 4), "F64": (.float64, 8),
  ]
  /// The inspected file, or nil for an authenticated in-memory snapshot that cannot change underneath.
  private let identity: Identity?
  private let tensors: [String: Tensor]
  let payloadBytes: UInt64
  let rowBytes: UInt64
  var cacheBytes: UInt64 { payloadBytes - rowBytes }

  static func inspect(_ url: URL, metadata: [String: String], vocabularySize: Int) throws -> Self {
    let descriptor = Darwin.open(url.path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
    guard descriptor >= 0 else { throw invalid() }
    let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    defer { try? handle.close() }
    var status = stat()
    guard fstat(descriptor, &status) == 0, status.st_mode & S_IFMT == S_IFREG,
      status.st_size >= 8, UInt64(status.st_size) <= PromptCacheSlots.maximumSlotBytes,
      let prefix = try handle.read(upToCount: 8), prefix.count == 8 else { throw invalid() }
    let length = prefix.enumerated().reduce(UInt64(0)) { $0 | UInt64($1.element) << (8 * UInt64($1.offset)) }
    guard length > 0, length <= 16 << 20, length <= UInt64(status.st_size) - 8,
      let header = try handle.read(upToCount: Int(length)), header.count == Int(length) else { throw invalid() }
    return try inspect(header: header, totalBytes: UInt64(status.st_size), identity: Identity(status),
      metadata: metadata, vocabularySize: vocabularySize)
  }

  /// The same inspection over a snapshot held in memory (a decrypted sealed snapshot).
  static func inspect(data: Data, metadata: [String: String], vocabularySize: Int) throws -> Self {
    guard data.count >= 8, UInt64(data.count) <= PromptCacheSlots.maximumSlotBytes else { throw invalid() }
    let base = data.startIndex
    let length = data[base..<(base + 8)].enumerated().reduce(UInt64(0)) { $0 | UInt64($1.element) << (8 * UInt64($1.offset)) }
    guard length > 0, length <= 16 << 20, length <= UInt64(data.count) - 8 else { throw invalid() }
    let header = data.subdata(in: (base + 8)..<(base + 8 + Int(length)))
    return try inspect(header: header, totalBytes: UInt64(data.count), identity: nil,
      metadata: metadata, vocabularySize: vocabularySize)
  }

  private static func inspect(header: Data, totalBytes: UInt64, identity: Identity?,
    metadata: [String: String], vocabularySize: Int) throws -> Self {
    let length = UInt64(header.count)
    guard let object = try JSONSerialization.jsonObject(with: header) as? [String: Any],
      object.count > 1, object.count <= 8193,
      let stored = object["__metadata__"] as? [String: String], stored.count <= 32768 else { throw invalid() }
    let userMetadata = Dictionary(uniqueKeysWithValues: stored.filter { $0.key.hasPrefix("1.") }.map { (String($0.key.dropFirst(2)), $0.value) })
    guard userMetadata == metadata, PromptCacheSlots.hasBoundaryState(userMetadata) else { throw invalid() }
    let payload = totalBytes - 8 - length
    var tensors: [String: Tensor] = [:]
    for (name, value) in object where name != "__metadata__" {
      let cacheName = name.split(separator: ".")
      guard name == rowName || (cacheName.count == 2 && cacheName.allSatisfy { Int($0).map { (0..<8192).contains($0) } == true }),
        let entry = value as? [String: Any], entry.count == 3,
        let shape = entry["shape"] as? [Any], !shape.isEmpty, shape.count <= 8,
        let dtypeName = entry["dtype"] as? String, let (dtype, width) = dtypes[dtypeName],
        let offsets = entry["data_offsets"] as? [Any], offsets.count == 2,
        let start = integer(offsets[0], maximum: payload), let end = integer(offsets[1], maximum: payload), end >= start else { throw invalid() }
      var bytes = width, dimensions: [Int] = []
      for raw in shape {
        guard let dimension = integer(raw, maximum: PromptCacheSlots.maximumSlotBytes), dimension > 0 else { throw invalid() }
        let product = bytes.multipliedReportingOverflow(by: dimension)
        guard !product.overflow, product.partialValue <= payload else { throw invalid() }
        bytes = product.partialValue; dimensions.append(Int(dimension))
      }
      guard bytes == end - start else { throw invalid() }
      tensors[name] = Tensor(shape: dimensions, dtype: dtype, start: start, end: end)
    }
    var cursor: UInt64 = 0
    for tensor in tensors.values.sorted(by: { $0.start < $1.start }) {
      guard tensor.start == cursor else { throw invalid() }
      cursor = tensor.end
    }
    guard cursor == payload, let row = tensors[rowName], row.shape == [1, 1, vocabularySize],
      [.float16, .bfloat16, .float32].contains(row.dtype), row.end - row.start <= UInt64(NativePromptBoundaryRow.maximumBytes) else { throw invalid() }
    try PromptCacheSlotMetadata.validate(stored,
      tensorShapes: tensors.filter { $0.key != rowName }.mapValues { $0.shape })
    return .init(identity: identity, tensors: tensors, payloadBytes: payload, rowBytes: row.end - row.start)
  }

  /// Checks the loaded arrays against the inspected header. For a file (`source`), also that it is
  /// still the inspected file; an in-memory snapshot (`source` nil) cannot change.
  func validateLoaded(_ cache: [KVCache], row: MLXArray, source: URL?) throws {
    var loaded: [String: MLXArray] = [Self.rowName: row]
    for (layer, entry) in cache.enumerated() {
      for (index, value) in entry.state.enumerated() { loaded["\(layer).\(index)"] = value }
    }
    guard loaded.count == tensors.count else { throw Self.invalid() }
    for (name, value) in loaded {
      guard let expected = tensors[name], value.shape == expected.shape, value.dtype == expected.dtype,
        UInt64(value.nbytes) == expected.end - expected.start else { throw Self.invalid() }
    }
    guard let source else { return }
    var current = stat()
    guard lstat(source.path, &current) == 0, current.st_mode & S_IFMT == S_IFREG,
      let identity, Identity(current) == identity else { throw EngineAPIFailure.conflict("The saved slot changed while it was being restored. No cache was replaced.") }
  }

  private static func integer(_ value: Any, maximum: UInt64) -> UInt64? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    let value = number.doubleValue
    guard value.isFinite, value >= 0, value <= Double(maximum), value.rounded(.towardZero) == value else { return nil }
    return UInt64(value)
  }

  private static func invalid() -> EngineAPIFailure {
    .invalid("The saved slot has an invalid or unsupported tensor header. No cache was replaced.")
  }
}
