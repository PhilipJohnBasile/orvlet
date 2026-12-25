// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// Overwrites the key/value buffers of caches the engine has just taken out of its prompt-cache
/// store, before they are released (specs/orvlet-engine-cache-and-reasoning.md, "Session wipe").
///
/// MLX arrays on Apple silicon live in unified memory that the CPU can address. After the arrays are
/// evaluated and the GPU stream is idle, each contiguous backing buffer is written with zeros through
/// its own data pointer and read back. An array whose backing range overlaps an array of a cache the
/// store still retains is never written: its bytes still belong to someone else.
enum NativeKVZeroizer {
  struct Result: Sendable, Equatable {
    /// Distinct arrays of the removed caches.
    var removedArrays = 0
    var arrays = 0
    var bytes: UInt64 = 0
    var verifiedArrays = 0
    var skippedShared = 0
    var skippedNonContiguous = 0
  }

  private struct Span {
    let start: UInt
    let end: UInt
    func overlaps(_ other: Span) -> Bool { start < other.end && other.start < end }
  }

  /// The byte range an array's elements occupy in its buffer, from its data pointer and strides.
  private static func span(_ array: MLXArray) -> (span: Span, pointer: UnsafeMutableRawPointer, contiguous: Bool)? {
    let data = array.asData(access: .noCopy)
    guard let base = data.data.withUnsafeBytes({ $0.baseAddress }) else { return nil }
    let item = array.itemSize
    let shape = data.shape
    let strides = data.strides
    guard !shape.isEmpty, shape.allSatisfy({ $0 > 0 }) else {
      let start = UInt(bitPattern: base)
      return (Span(start: start, end: start + UInt(max(item, array.nbytes))), UnsafeMutableRawPointer(mutating: base), true)
    }
    var contiguousStrides = Array(repeating: 1, count: shape.count)
    for index in stride(from: shape.count - 2, through: 0, by: -1) {
      contiguousStrides[index] = contiguousStrides[index + 1] * shape[index + 1]
    }
    let lastElement = zip(shape, strides).reduce(0) { $0 + ($1.0 - 1) * max(0, $1.1) }
    let start = UInt(bitPattern: base)
    let end = start + UInt((lastElement + 1) * item)
    return (Span(start: start, end: end), UnsafeMutableRawPointer(mutating: base), strides == contiguousStrides)
  }

  static func arrays(_ caches: [[KVCache]]) -> [MLXArray] {
    caches.flatMap { $0.flatMap { $0.innerState() } }
  }

  /// Zeroes and verifies every removed array that no retained array shares. Never throws: anything it
  /// cannot write is counted instead.
  static func zero(_ removed: [[KVCache]], retained: [[KVCache]]) -> Result {
    var result = Result()
    let targets = arrays(removed)
    guard !targets.isEmpty else { return result }
    // Pending work producing these arrays finishes before their bytes are read or written.
    eval(targets)
    let retainedSpans = arrays(retained).compactMap { span($0)?.span }
    Stream.gpu.synchronize()
    var seen = Set<UInt>()
    for array in targets {
      guard let (target, pointer, contiguous) = span(array) else { continue }
      guard seen.insert(target.start).inserted else { continue }
      result.removedArrays += 1
      guard contiguous else { result.skippedNonContiguous += 1; continue }
      guard !retainedSpans.contains(where: { $0.overlaps(target) }) else { result.skippedShared += 1; continue }
      let count = Int(target.end - target.start)
      memset(pointer, 0, count)
      result.arrays += 1
      result.bytes += UInt64(count)
      if UnsafeRawBufferPointer(start: pointer, count: count).allSatisfy({ $0 == 0 }) { result.verifiedArrays += 1 }
    }
    return result
  }
}
