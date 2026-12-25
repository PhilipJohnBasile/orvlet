// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Why the disk prompt-cache option cannot apply to a loaded model, reported as one line when the
/// model starts (specs/orvlet-engine-cache-and-reasoning.md, "Inert disk-cache option").
enum PromptCachePersistenceNotice {
  struct Inputs: Sendable {
    var promptReuse: Bool
    var isGGUF: Bool
    var recurrentLayers: Bool
    var fullPrecisionKV: Bool
    var adapterLoaded: Bool
    var languageLoader: Bool
    var hasVocabulary: Bool
    var hasCacheLayout: Bool
  }

  /// nil when the model can write cold snapshots; otherwise the reason it cannot.
  static func inertReason(_ input: Inputs) -> String? {
    if input.isGGUF { return "GGUF models have no cold cache format" }
    if !input.promptReuse { return "prompt reuse is off" }
    // A qualified hybrid cache (attention + exact Mamba layers) does have one: its attention keys and
    // values and each recurrent layer's state at the prompt's end (row 2143).
    if !input.fullPrecisionKV { return "a quantized or paged KV cache has no cold cache format" }
    if input.adapterLoaded { return "a loaded adapter changes its cache identity" }
    if !input.languageLoader || !input.hasVocabulary { return "this model type has no cold cache format" }
    if !input.hasCacheLayout { return "its cache layers have no reviewed cold cache layout" }
    return nil
  }

  static func line(model: String, reason: String) -> String {
    "disk prompt cache is inert for \(model): \(reason); its prompt cache stays in memory only."
  }
}
