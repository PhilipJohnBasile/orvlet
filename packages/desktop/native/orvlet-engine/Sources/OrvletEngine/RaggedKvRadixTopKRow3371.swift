// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the row 3371 reference contracts in
// `packages/shared/src/wave-a4/ragged-kv-radix-topk-and-qlsa.ts`:
// per-row speculative KV tail rollback (`RaggedKvBatch`) and the
// three-pass radix-histogram Float32 top-k (`radixFloat32TopK`).
// No MLX, Metal, or I/O: callers own the physical KV buffers and
// restart writes at each row's logical end after a settle.

import Foundation

private func bounded3371(_ value: Int, minimum: Int, maximum: Int = Int.max) throws -> Int {
  guard value >= minimum, value <= maximum else {
    throw CoreFailure(code: "invalid_kv_batch", message: "Value outside admitted integer bounds")
  }
  return value
}

/// One row's KV ends after a settle: `writtenEnd` never regresses below
/// the drafted end, so `rollbackOffset` counts the rejected positions
/// that stay masked until the next write restarts at `logicalEnd`.
struct RaggedKvRowSnapshot: Equatable, Sendable {
  let logicalEnd: Int
  let writtenEnd: Int
  let rollbackOffset: Int
}

/// Ragged per-row speculative KV state. A single epoch admits a bounded
/// draft (1...8 positions) per row and settles all of its rows
/// atomically; a failed settle leaves every row untouched.
struct RaggedKvBatch: Sendable {
  private struct Row {
    var logicalEnd: Int
    var writtenEnd: Int
  }

  private var rows: [String: Row]
  private var draft: [String: Int]?
  private var epoch = 0

  init(rows initial: [String: Int]) throws {
    guard !initial.isEmpty else {
      throw CoreFailure(code: "invalid_kv_batch", message: "Empty KV batch")
    }
    var parsed: [String: Row] = [:]
    for (id, end) in initial {
      guard !id.isEmpty else {
        throw CoreFailure(code: "invalid_kv_batch", message: "Missing KV row identity")
      }
      let admitted = try bounded3371(end, minimum: 0)
      parsed[id] = Row(logicalEnd: admitted, writtenEnd: admitted)
    }
    self.rows = parsed
  }

  /// Admits one speculative draft. Returns the epoch and, per row, the
  /// logical end at which the draft's writes start.
  mutating func begin(lengths: [String: Int]) throws -> (epoch: Int, writes: [String: Int]) {
    guard draft == nil, !lengths.isEmpty else {
      throw CoreFailure(code: "invalid_kv_batch", message: "Cannot begin KV draft")
    }
    var writes: [String: Int] = [:]
    for (id, length) in lengths {
      guard let row = rows[id] else {
        throw CoreFailure(code: "invalid_kv_batch", message: "Unknown KV draft row")
      }
      let admitted = try bounded3371(length, minimum: 1, maximum: 8)
      _ = try bounded3371(row.logicalEnd + admitted, minimum: 1)
      writes[id] = row.logicalEnd
    }
    epoch = try bounded3371(epoch + 1, minimum: 1)
    draft = lengths
    return (epoch: epoch, writes: writes)
  }

  /// Settles every drafted row against its accepted count. All counts
  /// are validated before any row moves, so a stale epoch, an
  /// incomplete result set, or an over-accept leaves state unchanged.
  mutating func settle(epoch expectedEpoch: Int, accepted: [String: Int]) throws {
    guard let activeDraft = draft, expectedEpoch == epoch, accepted.count == activeDraft.count else {
      throw CoreFailure(code: "invalid_kv_batch", message: "Stale or incomplete KV settlement")
    }
    var updates: [String: Row] = [:]
    for (id, length) in activeDraft {
      guard let row = rows[id], let count = accepted[id] else {
        throw CoreFailure(code: "invalid_kv_batch", message: "Missing KV row result")
      }
      let admitted = try bounded3371(count, minimum: 0, maximum: length)
      updates[id] = Row(
        logicalEnd: row.logicalEnd + admitted,
        writtenEnd: max(row.writtenEnd, row.logicalEnd + length)
      )
    }
    for (id, row) in updates {
      rows[id] = row
    }
    draft = nil
  }

  func snapshot() -> [String: RaggedKvRowSnapshot] {
    rows.mapValues { row in
      RaggedKvRowSnapshot(
        logicalEnd: row.logicalEnd,
        writtenEnd: row.writtenEnd,
        rollbackOffset: row.writtenEnd - row.logicalEnd
      )
    }
  }
}

/// Radix digits, least-significant first: 11 bits, 11 bits, 10 bits.
private let radixDigits3371: [(shift: UInt32, mask: UInt32)] = [
  (shift: 0, mask: 2047), (shift: 11, mask: 2047), (shift: 22, mask: 1023),
]

/// Float32 top-k by descending score, stable by ascending index.
/// Three MSD threshold histograms find the k-th key, then three
/// stable counting-sort passes order the selected indices. Positive
/// and negative zero tie; non-finite scores fail closed, including
/// when `k == 0`.
func radixFloat32TopK(scores: [Float], k: Int) throws -> [UInt32] {
  _ = try bounded3371(k, minimum: 0, maximum: scores.count)
  var keys = [UInt32](repeating: 0, count: scores.count)
  for (index, score) in scores.enumerated() {
    let bits = score.bitPattern
    guard (bits & 0x7f800000) != 0x7f800000 else {
      throw CoreFailure(code: "invalid_topk", message: "Non-finite sparse score")
    }
    // Normalize -0.0 to +0.0 so the two zeros tie.
    let normalized: UInt32 = bits == 0x80000000 ? 0 : bits
    // Complement the ascending key so the smallest key denotes the
    // largest score.
    keys[index] = normalized & 0x80000000 != 0 ? normalized : ~(normalized ^ 0x80000000)
  }
  guard k > 0 else { return [] }

  var rank = k - 1
  var threshold: UInt32 = 0
  var prefixMask: UInt32 = 0
  for (shift, mask) in radixDigits3371.reversed() {
    var counts = [UInt32](repeating: 0, count: Int(mask) + 1)
    for key in keys where (key & prefixMask) == threshold {
      counts[Int((key >> shift) & mask)] += 1
    }
    for (digit, count) in counts.enumerated() {
      if rank < Int(count) {
        threshold |= UInt32(digit) << shift
        break
      }
      rank -= Int(count)
    }
    prefixMask |= mask << shift
  }

  var selected = [UInt32](repeating: 0, count: k)
  var scratch = [UInt32](repeating: 0, count: k)
  var offsets = radixDigits3371.map { digit in [UInt32](repeating: 0, count: Int(digit.mask) + 1) }
  var length = 0
  var ties = rank + 1
  for (index, key) in keys.enumerated() {
    if key > threshold {
      continue
    }
    if key == threshold {
      let current = ties
      ties -= 1
      if current <= 0 { continue }
    }
    selected[length] = UInt32(index)
    length += 1
    for (pass, digit) in radixDigits3371.enumerated() {
      offsets[pass][Int((key >> digit.shift) & digit.mask)] += 1
    }
  }
  for (pass, digit) in radixDigits3371.enumerated() {
    var start: UInt32 = 0
    for d in offsets[pass].indices {
      let count = offsets[pass][d]
      offsets[pass][d] = start
      start += count
    }
    for index in selected {
      let d = Int((keys[Int(index)] >> digit.shift) & digit.mask)
      let offset = offsets[pass][d]
      scratch[Int(offset)] = index
      offsets[pass][d] = offset + 1
    }
    swap(&selected, &scratch)
  }
  return selected
}
