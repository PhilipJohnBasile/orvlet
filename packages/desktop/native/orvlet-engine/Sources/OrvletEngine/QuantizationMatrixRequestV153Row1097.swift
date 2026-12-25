// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Validates the three explicit local artifacts, given in Q4_K_M, Q8_0, BF16 order, before any
/// quantization evaluation starts.
enum QuantizationMatrixRequestV153Row1097 {
  static let quantizations = ["Q4_K_M", "Q8_0", "BF16"]

  struct Candidate: Sendable, Equatable {
    let quantization: String
    let model: EngineCatalogEntry
  }

  static func validate(modelIDs: [String], catalog: [EngineCatalogEntry]) throws -> [Candidate] {
    guard modelIDs.count == quantizations.count, Set(modelIDs).count == modelIDs.count,
      modelIDs.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && $0.utf8.count <= 2048 }) else {
      throw invalid("Choose three different local model artifacts, one for each required quantization.")
    }
    let byID = Dictionary(grouping: catalog, by: \.id)
    var byQuantization: [String: EngineCatalogEntry] = [:]
    for id in modelIDs {
      guard let matches = byID[id], matches.count == 1, let model = matches.first else {
        throw invalid("A selected local model is missing or ambiguous. Refresh the model list and choose it again.")
      }
      guard model.kind == "chat", ["mlx", "gguf", "safetensors"].contains(model.format.lowercased()) else {
        throw invalid("Quantization comparisons require a discovered local MLX or GGUF chat model.")
      }
      guard let raw = model.quantization, let quantization = canonical(raw), quantizations.contains(quantization) else {
        throw invalid("A selected model's discovered quantization does not match Q4_K_M, Q8_0 or BF16.")
      }
      guard byQuantization.updateValue(model, forKey: quantization) == nil else {
        throw invalid("Choose exactly one model for each of Q4_K_M, Q8_0 and BF16.")
      }
    }
    guard quantizations.allSatisfy({ byQuantization[$0] != nil }) else {
      throw invalid("Choose exactly one model for each of Q4_K_M, Q8_0 and BF16.")
    }
    // The ids name the Q4_K_M, Q8_0 and BF16 columns in that order; an artifact in another column is refused.
    guard zip(quantizations, modelIDs).allSatisfy({ byQuantization[$0.0]?.id == $0.1 }) else {
      throw invalid("Each selected model must match its column: Q4_K_M, Q8_0, then BF16.")
    }
    return quantizations.compactMap { quantization in
      byQuantization[quantization].map { Candidate(quantization: quantization, model: $0) }
    }
  }

  static func validateTokenSequences(_ sequences: [[Int]]) throws -> [Int] {
    guard sequences.count == quantizations.count, let first = sequences.first,
      (2...QuantizationEvaluationSampleV153Row1097.maximumScoredTokens).contains(first.count),
      sequences.dropFirst().allSatisfy({ $0 == first }) else {
      throw invalid("The selected models do not produce the same token IDs for the evaluation sample; perplexity is not comparable.")
    }
    return first
  }

  private static func canonical(_ value: String) -> String? {
    let normalized = value.trimmingCharacters(in: .whitespacesAndNewlines).uppercased().replacingOccurrences(of: "-", with: "_")
    return quantizations.contains(normalized) ? normalized : nil
  }

  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: message)
  }
}
