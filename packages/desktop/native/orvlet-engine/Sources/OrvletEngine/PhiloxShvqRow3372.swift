// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the row 3372 reference contracts in
// `packages/shared/src/wave-a3/spec-arbitrator-copyro-and-qwg.ts`:
// Random123 Philox4x32-10 (little-endian word order) with its
// uniform stream, and SHVQ manifest admission. No networking or I/O.

import Foundation

/// Philox4x32-10 over a 128-bit counter and 64-bit key, returned as
/// four little-endian words. Counter and key are supplied as word
/// arrays so the full address range stays representable.
func philox3372(counter: [UInt32], key: [UInt32]) throws -> [UInt32] {
  guard counter.count == 4, key.count == 2 else {
    throw CoreFailure(code: "invalid_philox", message: "Invalid Philox address")
  }
  var a = counter[0]
  var b = counter[1]
  var c = counter[2]
  var d = counter[3]
  var k0 = key[0]
  var k1 = key[1]
  for _ in 0..<10 {
    let left = a.multipliedFullWidth(by: 0xd2511f53)
    let right = c.multipliedFullWidth(by: 0xcd9e8d57)
    let nextA = right.high ^ b ^ k0
    let nextB = right.low
    let nextC = left.high ^ d ^ k1
    let nextD = left.low
    a = nextA
    b = nextB
    c = nextC
    d = nextD
    k0 &+= 0x9e3779b9
    k1 &+= 0xbb67ae85
  }
  return [a, b, c, d]
}

/// Uniform stream over `[0, 1)`: each block is one Philox output
/// mapped as `(word + 0.5) / 2^32`, counters advancing per block.
struct PhiloxRandomStream: Sendable {
  private let seed: [UInt32]
  private var counter: [UInt32]
  private var block: [UInt32] = []
  private var index = 0

  init(seed: [UInt32]) {
    precondition(seed.count == 2, "Philox seed must be two words")
    self.seed = seed
    self.counter = [0, 0, 0, 0]
  }

  mutating func next() throws -> Double {
    if index == block.count {
      block = try philox3372(counter: counter, key: seed)
      index = 0
      // Advance the 128-bit counter by one, little-endian.
      for word in counter.indices {
        counter[word] &+= 1
        if counter[word] != 0 { break }
      }
    }
    let word = block[index]
    index += 1
    return (Double(word) + 0.5) / 4294967296.0
  }
}

struct ShvqAdmission: Equatable, Sendable {
  let experts: String
  let groupSize: Int
  let trunkGroupSize: Int
}

/// Admits an SHVQ manifest: `SHVQ15_G64`/`SHVQ3_G64` experts with
/// `HQ8_G32`/`HQ4_G32` dense, attention, and head roles.
func admitShvq3372(manifest: [String: String]) throws -> ShvqAdmission {
  guard let experts = manifest["experts"],
        experts == "SHVQ15_G64" || experts == "SHVQ3_G64" else {
    throw CoreFailure(code: "invalid_shvq", message: "Unsupported expert format")
  }
  for role in ["dense", "attention", "head"] {
    guard let format = manifest[role], format == "HQ8_G32" || format == "HQ4_G32" else {
      throw CoreFailure(code: "invalid_shvq", message: "Unsupported trunk format")
    }
  }
  return ShvqAdmission(experts: experts, groupSize: 64, trunkGroupSize: 32)
}
