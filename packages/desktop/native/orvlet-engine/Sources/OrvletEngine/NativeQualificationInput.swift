// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation

/// Pure bounds for one explicitly owned local stdio literal-input cell.
enum NativeQualificationInput {
  static func validated(_ ids: [Int], maxTokens: Int) throws -> [Int] {
    guard (1...32768).contains(ids.count), (1...4096).contains(maxTokens),
      ids.allSatisfy({ $0 >= 0 && $0 <= Int(Int32.max) }) else {
      throw CoreFailure(code: "invalid_input", message: "Literal token IDs or output allowance exceed qualification bounds.")
    }
    return ids
  }
  /// The MLX loaders a literal-input cell runs on: the text loader, and the vision loader, whose
  /// language path prefills the cell's text-only ids with text positions (a cell has no messages, so
  /// no image, video or audio part) (specs/orvlet-engine-performance-qualification.md).
  static func acceptsMLXLoader(_ loader: NativeModelLoader) -> Bool {
    loader == .language || loader == .vision
  }
  static func validateRuntime(_ ids: [Int], maxTokens: Int, contextTokens: Int,
    vocabularySize: Int?, serial: Bool, capture: Bool) throws {
    _ = try validated(ids, maxTokens: maxTokens)
    guard serial, capture, let vocabularySize, vocabularySize > 0 else {
      throw CoreFailure(code: "unavailable_capability", message: "Literal input qualification requires a serial MLX or GGUF turn and a declared vocabulary.")
    }
    guard ids.allSatisfy({ $0 < vocabularySize }) else {
      throw CoreFailure(code: "invalid_input", message: "Literal input contains an ID outside the loaded model vocabulary.")
    }
    guard contextTokens > 0, ids.count <= contextTokens, maxTokens <= contextTokens - ids.count else {
      throw CoreFailure(code: "context_too_large", message: "The complete literal input and output allowance must fit context without truncation.")
    }
  }
}
