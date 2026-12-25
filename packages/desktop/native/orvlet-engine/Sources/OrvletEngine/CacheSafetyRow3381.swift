// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the row 3381 cache-safety contracts in
// `packages/shared/src/wave-a3/long-context-wal-and-cache-safety.ts`:
// global sequence-length agreement across cache members, write
// savings accounting, boundary-snapshot skip rules, and Engram
// read-ahead row collection. No networking or I/O.

import Foundation

enum CacheMemberKind3381: String, Sendable {
  case kvCache = "KVCache"
  case batchKVCache = "BatchKVCache"
  case rotatingKVCache = "RotatingKVCache"
}

struct CacheMember3381: Equatable, Sendable {
  let kind: CacheMemberKind3381
  let rank: Int
  let length: Int
  let absoluteOffset: Int?
}

private func isCount3381(_ value: Int, _ minimum: Int = 0) -> Bool {
  value >= minimum
}

private func check3381(_ condition: Bool, _ message: String) throws {
  guard condition else {
    throw CoreFailure(code: "invalid_cache_safety", message: message)
  }
}

func cachedSequenceLength3381(members: [CacheMember3381], previousLength: Int = 0) throws -> Int {
  try check3381(isCount3381(previousLength), "Invalid prior sequence length")
  var lengths = Set<Int>()
  for member in members {
    try check3381(isCount3381(member.length), "Invalid cache length or absolute offset")
    if let offset = member.absoluteOffset {
      try check3381(isCount3381(offset, member.length), "Invalid cache length or absolute offset")
    }
    switch member.kind {
    case .rotatingKVCache:
      if let offset = member.absoluteOffset { lengths.insert(offset) }
    case .kvCache, .batchKVCache:
      if let offset = member.absoluteOffset {
        try check3381(offset == member.length, "Full cache and absolute offset disagree")
      }
      lengths.insert(member.length)
    }
  }
  guard let length = lengths.first, lengths.count == 1, length >= previousLength,
        members.allSatisfy({ $0.length <= length }) else {
    throw CoreFailure(code: "invalid_cache_safety", message: "Missing, inconsistent or regressed global sequence length")
  }
  return length
}

struct WriteSavings3381: Equatable, Sendable {
  let writtenBytes: Int
  let avoidedBytes: Int
  let avoidedFraction: Double
}

func writeSavings3381(baselineBytes: Int, writtenBytes: Int) throws -> WriteSavings3381 {
  try check3381(isCount3381(baselineBytes) && isCount3381(writtenBytes) && writtenBytes <= baselineBytes,
                "Invalid cache write accounting")
  let avoidedBytes = baselineBytes - writtenBytes
  return WriteSavings3381(
    writtenBytes: writtenBytes, avoidedBytes: avoidedBytes,
    avoidedFraction: baselineBytes == 0 ? 0 : Double(avoidedBytes) / Double(baselineBytes))
}

struct BoundarySnapshot3381: Equatable, Sendable {
  let skip: Bool
  let writtenBytes: Int
  let avoidedBytes: Int
  let avoidedFraction: Double
}

func boundarySnapshot3381(members: [CacheMember3381], durableDeltas: Bool, snapshotBytes: Int, deltaBytes: Int) throws -> BoundarySnapshot3381 {
  _ = try cachedSequenceLength3381(members: members)
  let skip = durableDeltas && members.allSatisfy { member in
    member.rank == 4 && (member.kind == .kvCache || member.kind == .batchKVCache)
  }
  try check3381(isCount3381(snapshotBytes) && isCount3381(deltaBytes), "Invalid snapshot or delta size")
  let baselineBytes = snapshotBytes + deltaBytes
  let savings = try writeSavings3381(baselineBytes: baselineBytes, writtenBytes: skip ? deltaBytes : baselineBytes)
  return BoundarySnapshot3381(
    skip: skip, writtenBytes: savings.writtenBytes,
    avoidedBytes: savings.avoidedBytes, avoidedFraction: savings.avoidedFraction)
}

func engramReadAhead3381(verifyRows: [[Int]], start: Int, count: Int) throws -> [Int] {
  try check3381(isCount3381(start) && isCount3381(count, 1) && count <= verifyRows.count - start,
                "Invalid Engram verify window")
  var rows = Set<Int>()
  for position in verifyRows[start..<(start + count)] {
    for row in position {
      try check3381(isCount3381(row), "Invalid Engram row")
      rows.insert(row)
    }
  }
  return rows.sorted()
}
