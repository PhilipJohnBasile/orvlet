// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Testing
@testable import OrvletEngine

struct QuantizationMatrixRequestV153Row1097Tests {
  private func model(_ id: String, _ quantization: String?, format: String = "gguf", kind: String = "chat") -> EngineCatalogEntry {
    var entry = EngineCatalogEntry(id: id, name: id, source: "lmstudio", format: format,
      path: "/models/\(id)", sizeBytes: 1_000, quantization: quantization)
    entry.kind = kind
    return entry
  }

  @Test func validatesExactDistinctInstalledQuantizationsAndOrdersTheMatrix() throws {
    let catalog = [model("bf16", "bf16", format: "safetensors"), model("q8", "Q8_0"), model("q4", "Q4-K-M")]
    let candidates = try QuantizationMatrixRequestV153Row1097.validate(modelIDs: ["q4", "q8", "bf16"], catalog: catalog)
    #expect(candidates.map(\.quantization) == ["Q4_K_M", "Q8_0", "BF16"])
    #expect(candidates.map(\.model.id) == ["q4", "q8", "bf16"])
    // An artifact in another quantization's column is refused, not silently reordered.
    #expect(throws: (any Error).self) {
      try QuantizationMatrixRequestV153Row1097.validate(modelIDs: ["q8", "bf16", "q4"], catalog: catalog)
    }
  }

  @Test func rejectsMissingDuplicateUnsupportedOrNonChatCandidates() {
    let catalog = [model("q4", "Q4_K_M"), model("q8", "Q8_0"), model("other", "Q6_K")]
    #expect(throws: (any Error).self) {
      try QuantizationMatrixRequestV153Row1097.validate(modelIDs: ["q4", "q8", "other"], catalog: catalog)
    }
    #expect(throws: (any Error).self) {
      try QuantizationMatrixRequestV153Row1097.validate(modelIDs: ["q4", "q4", "other"], catalog: catalog)
    }
    #expect(throws: (any Error).self) {
      try QuantizationMatrixRequestV153Row1097.validate(modelIDs: ["q4", "missing", "other"], catalog: catalog)
    }
    let wrongKind = model("bf16", "BF16", format: "safetensors", kind: "unsupported")
    #expect(throws: (any Error).self) {
      try QuantizationMatrixRequestV153Row1097.validate(modelIDs: ["q4", "q8", "bf16"], catalog: catalog + [wrongKind])
    }
  }

  @Test func requiresIdenticalSampleTokenizationForPerplexityComparison() throws {
    let tokens = [1, 22, 8, 304]
    #expect(try QuantizationMatrixRequestV153Row1097.validateTokenSequences([tokens, tokens, tokens]) == tokens)
    #expect(throws: (any Error).self) {
      try QuantizationMatrixRequestV153Row1097.validateTokenSequences([tokens, [1, 22, 9, 304], tokens])
    }
    #expect(throws: (any Error).self) {
      try QuantizationMatrixRequestV153Row1097.validateTokenSequences([tokens, tokens])
    }
  }
}
