// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the row 3378 numeric contracts in
// `packages/shared/src/wave-a4/grammar-specdec-dspine-and-arena.ts`:
// DSpine schedule validation, VQ2/VQ4 PLE packing/unpacking, and
// decode-arena offset planning. The JSON-grammar forced-span NFA and
// the Metal cache key remain TypeScript-only. No networking or I/O.

import Foundation

private func integer3378(_ value: Int, _ minimum: Int, _ maximum: Int = Int.max) throws -> Int {
  guard value >= minimum, value <= maximum else {
    throw CoreFailure(code: "invalid_integer", message: "Value outside admitted integer bounds")
  }
  return value
}

struct DSpineSchedule3378: Equatable, Sendable {
  let backend: String
  let batchWidth: Int
  let draftTokens: Int
  let verifyPositions: Int
}

func validateDSpine3378(backend: String, batchWidth: Int, draftTokens: Int, verifyPositions: Int) throws -> DSpineSchedule3378 {
  guard backend == "DSpine" else {
    throw CoreFailure(code: "unknown_backend", message: "Unknown speculative backend")
  }
  _ = try integer3378(batchWidth, 2, 16)
  _ = try integer3378(draftTokens, 1, batchWidth - 1)
  guard verifyPositions == draftTokens + 1 else {
    throw CoreFailure(code: "invalid_verify_positions", message: "DSpine verification must include the target bonus position")
  }
  return DSpineSchedule3378(backend: backend, batchWidth: batchWidth, draftTokens: draftTokens, verifyPositions: verifyPositions)
}

private func codebookWidth3378(bits: Int, codebook: [[Double]]) throws -> Int {
  guard bits == 2 || bits == 4 else {
    throw CoreFailure(code: "invalid_ple_bits", message: "Invalid PLE bit width")
  }
  _ = try integer3378(codebook.count, 1, 1 << bits)
  guard let first = codebook.first, !first.isEmpty else {
    throw CoreFailure(code: "invalid_codebook", message: "Invalid PLE codebook vector")
  }
  let width = first.count
  for vector in codebook {
    guard vector.count == width, vector.allSatisfy({ $0.isFinite }) else {
      throw CoreFailure(code: "invalid_codebook", message: "Invalid PLE codebook vector")
    }
  }
  return width
}

func packPle3378(bits: Int, codebook: [[Double]], indices: [Int], originals: [[Double]], tolerance: Double) throws -> [UInt8] {
  let width = try codebookWidth3378(bits: bits, codebook: codebook)
  guard tolerance.isFinite, tolerance >= 0, originals.count == indices.count else {
    throw CoreFailure(code: "invalid_ple_contract", message: "Invalid PLE reconstruction contract")
  }
  let perByte = 8 / bits
  var packed = [UInt8](repeating: 0, count: (indices.count + perByte - 1) / perByte)
  for (position, index) in indices.enumerated() {
    _ = try integer3378(index, 0, codebook.count - 1)
    let vector = codebook[index]
    let original = originals[position]
    guard original.count == width else {
      throw CoreFailure(code: "invalid_ple_geometry", message: "Invalid PLE embedding geometry")
    }
    for dimension in 0..<width {
      let error = abs(original[dimension] - vector[dimension])
      guard error.isFinite, error <= tolerance else {
        throw CoreFailure(code: "ple_tolerance_exceeded", message: "PLE reconstruction exceeds tolerance")
      }
    }
    let byte = position / perByte
    packed[byte] |= UInt8(index << ((position % perByte) * bits))
  }
  return packed
}

func unpackPle3378(bits: Int, codebook: [[Double]], packed: [UInt8], count: Int) throws -> (indices: [Int], vectors: [[Double]]) {
  _ = try codebookWidth3378(bits: bits, codebook: codebook)
  _ = try integer3378(count, 0)
  let perByte = 8 / bits
  let spare = count % perByte
  guard packed.count == (count + perByte - 1) / perByte,
        spare == 0 || (packed.last ?? 0) >> UInt8(spare * bits) == 0 else {
    throw CoreFailure(code: "noncanonical_ple_bytes", message: "Noncanonical PLE packed bytes")
  }
  var indices: [Int] = []
  var vectors: [[Double]] = []
  for position in 0..<count {
    let byte = packed[position / perByte]
    let index = Int((byte >> UInt8((position % perByte) * bits)) & UInt8((1 << bits) - 1))
    guard index >= 0, index < codebook.count else {
      throw CoreFailure(code: "ple_index_out_of_range", message: "PLE index exceeds codebook")
    }
    indices.append(index)
    vectors.append(codebook[index])
  }
  return (indices, vectors)
}

struct DecodeArenaRegion3378: Sendable {
  let name: String
  let bytes: Int
  let alignment: Int
}

struct DecodeArenaPlan3378: Equatable, Sendable {
  let capacity: Int
  let offsets: [String: Int]
  let regionBytes: [String: Int]
}

func planDecodeArena3378(regions: [DecodeArenaRegion3378], budget: Int) throws -> DecodeArenaPlan3378 {
  _ = try integer3378(budget, 0)
  var offsets: [String: Int] = [:]
  var regionBytes: [String: Int] = [:]
  var capacity = 0
  for region in regions {
    _ = try integer3378(region.bytes, 1)
    _ = try integer3378(region.alignment, 1, 1 << 30)
    guard !region.name.isEmpty, offsets[region.name] == nil, region.alignment & (region.alignment - 1) == 0 else {
      throw CoreFailure(code: "invalid_arena_region", message: "Invalid or duplicate decode arena region")
    }
    let offset = try integer3378(((capacity + region.alignment - 1) / region.alignment) * region.alignment, 0, budget)
    capacity = try integer3378(offset + region.bytes, 1, budget)
    offsets[region.name] = offset
    regionBytes[region.name] = region.bytes
  }
  return DecodeArenaPlan3378(capacity: capacity, offsets: offsets, regionBytes: regionBytes)
}
