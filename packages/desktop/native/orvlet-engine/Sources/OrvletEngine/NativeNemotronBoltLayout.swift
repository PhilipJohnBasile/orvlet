// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Block-level layout and byte pricing for the two quantized formats a Nemotron 3.5 Bolt 74B-A9B
/// pack mixes (row 2146, specs/orvlet-engine-nemotron-bolt-row-2146.md).
///
/// `NativeNemotronBoltAdmission` classifies tensors by name and refuses a foreign format before a
/// weight byte is read; these layouts state the exact on-disk block geometry of the two quantized
/// formats so a tensor's declared shape and stored byte count must agree. Both are GGUF/MLX block
/// formats, not the JANGH2 codebook banks (`NativeJANGHFormat.swift`).
enum NativeNemotronBoltLayout {
  /// GGUF IQ2_XXS: 256 weights per super-block — 64 bytes of 2-bit codes plus a 2-byte fp16 block
  /// scale = 66 bytes per block, 2.0625 bits per weight.
  enum IQ2XXS {
    static let weightsPerBlock = 256
    static let codeBytesPerBlock: UInt64 = 64
    static let scaleBytesPerBlock: UInt64 = 2
    static let bytesPerBlock: UInt64 = 66
    static let bitsPerWeight = Double(bytesPerBlock) * 8 / Double(weightsPerBlock)  // 2.0625

    /// Whole super-blocks `weights` occupies, rounding a partial block up.
    static func blocks(_ weights: UInt64) -> UInt64 {
      weights == 0 ? 0 : (weights + UInt64(weightsPerBlock) - 1) / UInt64(weightsPerBlock)
    }

    /// Exact stored bytes for `weights` weights: one 66-byte block per 256 weights.
    static func storedBytes(_ weights: UInt64) -> UInt64 {
      blocks(weights) * bytesPerBlock
    }

    /// Refuses a stored byte count that does not match `weights` under the 256-weight block layout.
    static func validate(stored: UInt64, weights: UInt64, tensor: String) throws {
      let expected = Self.storedBytes(weights)
      guard stored == expected else {
        throw CoreFailure(
          code: "invalid_model",
          message: "IQ2_XXS expert `\(tensor)` stores \(stored) bytes for \(weights) weights; the 256-weight block layout expects \(expected).")
      }
    }
  }

  /// MLX NVFP4: 4-bit E2M1 values packed eight per U32 (8 bytes per 16 weights) plus one E4M3
  /// scale byte per group of 16 = 9 bytes per 16 weights, 4.5 bits per weight.
  enum NVFP4 {
    static let valuesPerGroup = 16
    static let dataBytesPerGroup: UInt64 = 8
    static let scaleBytesPerGroup: UInt64 = 1
    static let bytesPerGroup: UInt64 = 9
    static let bitsPerWeight = Double(bytesPerGroup) * 8 / Double(valuesPerGroup)  // 4.5

    /// Whole groups of 16 `weights` occupies, rounding a partial group up.
    static func groups(_ weights: UInt64) -> UInt64 {
      weights == 0 ? 0 : (weights + UInt64(valuesPerGroup) - 1) / UInt64(valuesPerGroup)
    }

    /// Exact stored bytes for `weights` weights: one 9-byte group per 16 weights.
    static func storedBytes(_ weights: UInt64) -> UInt64 {
      groups(weights) * bytesPerGroup
    }

    /// Refuses a stored byte count that does not match `weights` under the 16-weight group layout.
    static func validate(stored: UInt64, weights: UInt64, tensor: String) throws {
      let expected = Self.storedBytes(weights)
      guard stored == expected else {
        throw CoreFailure(
          code: "invalid_model",
          message: "NVFP4 Mamba tensor `\(tensor)` stores \(stored) bytes for \(weights) weights; the 16-weight group layout expects \(expected).")
      }
    }
  }
}
