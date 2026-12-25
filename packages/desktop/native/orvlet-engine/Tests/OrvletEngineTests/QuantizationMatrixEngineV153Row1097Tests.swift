// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

struct QuantizationMatrixEngineV153Row1097Tests {
  typealias Label = GGUFQuantizationLabelV153Row1097

  @Test func labelsComeFromFileTypeAndAgreeingTensorEncodings() {
    // Tensor type counts of unsloth/Qwen3-0.6B-GGUF at 50968a44 (F32 norms plus weights).
    #expect(Label.label(fileType: 15, tensorTypeCounts: [Label.f32: 113, Label.q6K: 29, Label.q4K: 168]) == "Q4_K_M")
    #expect(Label.label(fileType: 7, tensorTypeCounts: [Label.f32: 113, Label.q8_0: 197]) == "Q8_0")
    #expect(Label.label(fileType: 32, tensorTypeCounts: [Label.f32: 113, Label.bf16: 197]) == "BF16")
  }

  @Test func disagreeingMixedOrUndeclaredArtifactsStayUnlabeled() {
    // A Q8_0 file type with a stray F16 weight, or a BF16 claim over F16 weights.
    #expect(Label.label(fileType: 7, tensorTypeCounts: [Label.q8_0: 10, Label.f16: 1]) == nil)
    #expect(Label.label(fileType: 32, tensorTypeCounts: [Label.f16: 10]) == nil)
    // Q4_K_M needs Q4_K for most weights and no unquantized ones.
    #expect(Label.label(fileType: 15, tensorTypeCounts: [Label.q4K: 4, Label.q6K: 6]) == nil)
    #expect(Label.label(fileType: 15, tensorTypeCounts: [Label.q4K: 10, Label.bf16: 1]) == nil)
    #expect(Label.label(fileType: nil, tensorTypeCounts: [Label.q8_0: 10]) == nil)
    #expect(Label.label(fileType: 7, tensorTypeCounts: [Label.f32: 10]) == nil)
    // Q4_K_S (14) and other file types are not offered columns.
    #expect(Label.label(fileType: 14, tensorTypeCounts: [Label.q4K: 10]) == nil)
  }

  @Test func nativeLossesAccumulateLikeLogits() throws {
    var fromLogits = QuantizationPerplexityAccumulator()
    try fromLogits.score(logits: [0, 0], targetToken: 0)
    try fromLogits.score(logits: [2, 0, 0], targetToken: 1)
    var fromLosses = QuantizationPerplexityAccumulator()
    try fromLosses.add(loss: log(2))
    try fromLosses.add(loss: log(exp(2) + 2))
    let expected = try fromLogits.measurement(corpusRevision: "fixture-v1")
    let measured = try fromLosses.measurement(corpusRevision: "fixture-v1")
    #expect(measured.scoredTokens == 2)
    #expect(abs(measured.perplexity - expected.perplexity) < 1e-12)
    #expect(throws: (any Error).self) { try fromLosses.add(loss: -0.5) }
    #expect(throws: (any Error).self) { try fromLosses.add(loss: .infinity) }
  }

  @Test func benchCommandParsesAnExplicitMatrix() throws {
    let parsed = try EngineBenchCommand.parse(["--quantization-matrix", "a,b,c", "--runs", "2", "--context", "4096"])
    #expect(parsed.quantizationMatrix == ["a", "b", "c"])
    #expect(parsed.model == nil)
    #expect(parsed.settings.runs == 2)
    #expect(parsed.contextTokens == 4096)
  }

  @Test func receiptEncodesAbsentMetricsAsNull() throws {
    let row = QuantizationMatrixReceipt.Row(modelId: "m", quantization: "Q8_0", format: "gguf", weightsBytes: 10,
      artifactSHA256: nil, loadedWeightsBytes: 10, contextTokens: 4096, runtimeMemoryBytes: 20,
      runtimeMemorySource: "process-footprint", perplexity: 2, meanNegativeLogLikelihood: log(2), scoredTokens: 1,
      corpusRevision: "fixture-v1", medianGenerationTokensPerSecond: nil, medianPromptTokensPerSecond: 1,
      medianTimeToFirstTokenMs: 1, generationTokensPerSecond: [nil], measuredAt: "now")
    let object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(row)) as? [String: Any]
    // Swift omits nil optionals; the shared schema treats an omitted metric as not measured.
    #expect(object?["medianGenerationTokensPerSecond"] == nil)
    #expect((object?["generationTokensPerSecond"] as? [Any])?.first is NSNull)
  }

  /// Real downloaded artifacts: `ORVLET_QMATRIX_GGUF_DIR` holds Qwen3-0.6B-{Q4_K_M,Q8_0,BF16}.gguf.
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_QMATRIX_GGUF_DIR"] != nil))
  func realArtifactsAreLabeledFromTheirOwnMetadata() throws {
    let folder = URL(fileURLWithPath: ProcessInfo.processInfo.environment["ORVLET_QMATRIX_GGUF_DIR"]!)
    for level in ["Q4_K_M", "Q8_0", "BF16"] {
      let metadata = try GGUFModelMetadata.inspect(folder.appendingPathComponent("Qwen3-0.6B-\(level).gguf"))
      #expect(metadata.quantization == level)
    }
  }
}
