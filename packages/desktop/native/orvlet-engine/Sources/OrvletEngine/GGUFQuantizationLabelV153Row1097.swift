// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The quantization label of a GGUF artifact, read from its own metadata
/// (specs/quantization-matrix-v153-row-1097.md). The pinned runtime's `general.file_type` names the
/// intended type, and the tensor encodings must agree with it; filenames and repository tags are
/// never evidence. Mixed or unrecognized encodings stay unlabeled.
enum GGUFQuantizationLabelV153Row1097 {
  // ggml_type values in the pinned llama.cpp.
  static let f32: UInt32 = 0, f16: UInt32 = 1, q4_0: UInt32 = 2, q4_1: UInt32 = 3, q5_0: UInt32 = 6,
    q5_1: UInt32 = 7, q8_0: UInt32 = 8, q4K: UInt32 = 12, q5K: UInt32 = 13, q6K: UInt32 = 14, bf16: UInt32 = 30
  // llama_ftype values in the pinned llama.cpp.
  static let fileTypeQ8_0: UInt64 = 7, fileTypeQ4_K_M: UInt64 = 15, fileTypeBF16: UInt64 = 32

  static func label(fileType: UInt64?, tensorTypeCounts counts: [UInt32: Int]) -> String? {
    guard let fileType else { return nil }
    // F32 holds norms and biases in every llama.cpp quantization; it never decides the label.
    let weights = counts.filter { $0.key != f32 && $0.value > 0 }
    guard !weights.isEmpty else { return nil }
    switch fileType {
    case fileTypeQ8_0:
      return Set(weights.keys) == [q8_0] ? "Q8_0" : nil
    case fileTypeBF16:
      return Set(weights.keys) == [bf16] ? "BF16" : nil
    case fileTypeQ4_K_M:
      // llama.cpp's Q4_K_M recipe: mostly Q4_K, with Q6_K (and Q5_K) for sensitive tensors and
      // legacy block types only where a row length is not a multiple of the K-quant block.
      let allowed: Set<UInt32> = [q4K, q5K, q6K, q8_0, q4_0, q4_1, q5_0, q5_1]
      guard Set(weights.keys).isSubset(of: allowed), let q4 = weights[q4K],
        q4 * 2 > weights.values.reduce(0, +) else { return nil }
      return "Q4_K_M"
    default:
      return nil
    }
  }
}
