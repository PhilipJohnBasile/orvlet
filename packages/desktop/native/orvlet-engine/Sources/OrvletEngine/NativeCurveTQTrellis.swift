// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

/// Research quarantine (M10). This fixture codec has no serving consumers.
/// One rotation-free expert matrix. The packed factors are reused for every activation batch.
struct NativeCurveTQTrellis {
  enum InvalidInput: Error, Equatable {
    case header
    case dimensions
    case length
    case codebook
    case scale
    case startState
    case activations
  }

  static let blockWidth = 64
  static let residualStripe = 256

  let rows: Int
  let columns: Int
  let groups: Int
  let factors: MLXArray
  let table: MLXArray
  // Four path words and one metadata word per block. Metadata joins the start and residual code.
  let packed: MLXArray

  init(_ data: Data) throws {
    guard data.count >= 16, data.prefix(8).elementsEqual("ORVCTQ01".utf8) else {
      throw InvalidInput.header
    }
    (rows, columns, groups, factors, table, packed) = try data.withUnsafeBytes { bytes in
      func readUInt16(at offset: Int) -> UInt16 {
        UInt16(littleEndian: bytes.loadUnaligned(fromByteOffset: offset, as: UInt16.self))
      }
      func readUInt32(at offset: Int) -> UInt32 {
        UInt32(littleEndian: bytes.loadUnaligned(fromByteOffset: offset, as: UInt32.self))
      }

      let rows = Int(readUInt32(at: 8))
      let columns = Int(readUInt32(at: 12))
      guard rows > 0, columns > 0, rows <= Int(Int32.max), columns <= Int(Int32.max) else {
        throw InvalidInput.dimensions
      }
      let groups = (columns + Self.blockWidth - 1) / Self.blockWidth
      let blocks = rows * groups
      guard blocks <= (data.count - 16) / 18 else { throw InvalidInput.length }
      let stripes = (blocks + Self.residualStripe - 1) / Self.residualStripe
      let factorCount = rows + groups + stripes
      let factorOffset = 16 + 128
      let residualOffset = factorOffset + factorCount * 2
      let blockOffset = residualOffset + (blocks + 1) / 2
      guard data.count == blockOffset + blocks * 18 else { throw InvalidInput.length }

      let table = try (16..<factorOffset).map { offset in
        let entry = Int8(bitPattern: bytes[offset])
        guard entry != .min else { throw InvalidInput.codebook }
        return Float(entry) / 127
      }
      let factors = try (0..<factorCount).map { index in
        let factor = Float(Float16(bitPattern: readUInt16(at: factorOffset + index * 2)))
        guard factor.isFinite, factor > 0 else { throw InvalidInput.scale }
        return factor
      }

      var packed: [UInt32] = []
      packed.reserveCapacity(blocks * 5)
      for block in 0..<blocks {
        let offset = blockOffset + block * 18
        let start = readUInt16(at: offset)
        guard start < 1 << 14 else { throw InvalidInput.startState }
        let shift = (block % 2) * 4
        let residual = (UInt32(bytes[residualOffset + block / 2]) >> shift) & 15
        packed.append(UInt32(start) | (residual << 16))
        for word in 0..<4 {
          packed.append(readUInt32(at: offset + 2 + word * 4))
        }
      }

      return (rows, columns, groups, MLXArray(factors), MLXArray(table), MLXArray(packed))
    }
  }

  /// Dense reference. Replay the state sequentially to independently check the SIMD windows.
  func dequantized() -> MLXArray {
    let words = packed.asArray(UInt32.self)
    let scaleFactors = factors.asArray(Float.self)
    let levels = table.asArray(Float.self)
    var values: [Float] = []
    values.reserveCapacity(rows * columns)
    for row in 0..<rows {
      for group in 0..<groups {
        let block = row * groups + group
        let blockStart = block * 5
        let metadata = words[blockStart]
        var state = metadata & 0x3FFF
        let residual = Float(metadata >> 16) * scaleFactors[rows + groups + block / Self.residualStripe]
        let scale = (scaleFactors[row] * scaleFactors[rows + group]) * residual
        let count = min(Self.blockWidth, columns - group * Self.blockWidth)
        for column in 0..<count {
          let word = words[blockStart + 1 + column / 16]
          let code = (word >> (30 - (column % 16) * 2)) & 3
          let window = (state << 2) | code
          let index = ((window ^ (window >> 7)) &* 0x9E37_79B1) >> 25
          values.append(levels[Int(index)] * scale)
          state = window & 0x3FFF
        }
      }
    }
    return MLXArray(values, [rows, columns])
  }

  /// Returns [activation batch, expert rows] for float32 activations.
  func matmul(_ activations: MLXArray) throws -> MLXArray {
    guard activations.ndim == 2, activations.dim(0) > 0, activations.dim(1) == columns,
      activations.dtype == .float32
    else { throw InvalidInput.activations }
    return Self.dispatch([activations, packed, factors, table],
      batch: activations.dim(0), rows: rows, columns: columns)
  }

  static let simdWidth = 32

  /// Shared by the matrix entry point and the row 1704 source contract.
  static func dispatch(_ inputs: [MLXArray], batch: Int, rows: Int, columns: Int) -> MLXArray {
    let groups = (columns + blockWidth - 1) / blockWidth
    return kernel(inputs,
      template: [("ROWS", rows), ("COLS", columns), ("GROUPS", groups)],
      grid: (simdWidth, rows, batch), threadGroup: (simdWidth, 1, 1),
      outputShapes: [[batch, rows]], outputDTypes: [.float32])[0]
  }

  private static let kernel = registration.make()
  static let registration = NativeRegisteredMetalKernel(
    name: "orvlet_curvetq_2bit_gemv_v1",
    inputNames: ["x", "packed", "factors", "table"],
    outputNames: ["y"],
    source: """
      #pragma clang fp reassociate(off)
      #pragma clang fp contract(off)
      const uint lane = thread_index_in_simdgroup;
      const size_t row = thread_position_in_grid.y;
      const size_t batch = thread_position_in_grid.z;
      const uint local = lane * 2;
      const uint wordIndex = local / 16;
      const uint shift = 30 - 2 * (local % 16);
      float sum = 0.0f;
      for (uint group = 0; group < GROUPS; ++group) {
        const uint column = group * 64 + local;
        if (column < COLS) {
          const size_t block = row * GROUPS + group;
          const size_t offset = block * 5;
          const uint meta = packed[offset];
          const float residual = float(meta >> 16) * factors[size_t(ROWS) + GROUPS + block / 256];
          const float scale = (factors[row] * factors[size_t(ROWS) + group]) * residual;
          const uint word = packed[offset + 1 + wordIndex];
          const uint previous = wordIndex == 0 ? (meta & 0x3FFFu) : packed[offset + wordIndex];

          // Each lane reconstructs a 16-bit emission window directly from packed codes.
          uint window = ((word >> shift) | (previous << (32 - shift))) & 0xFFFFu;
          uint index = ((window ^ (window >> 7)) * 0x9E3779B1u) >> 25;
          sum += x[batch * COLS + column] * (table[index] * scale);
          if (column + 1 < COLS) {
            window = ((window << 2) | ((word >> (shift - 2)) & 3u)) & 0xFFFFu;
            index = ((window ^ (window >> 7)) * 0x9E3779B1u) >> 25;
            sum += x[batch * COLS + column + 1] * (table[index] * scale);
          }
        }
      }
      const float total = simd_sum(sum);
      if (lane == 0) {
        y[batch * ROWS + row] = total;
      }
      """)
}
