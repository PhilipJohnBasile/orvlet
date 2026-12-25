// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXEmbedders
import MLXLMCommon

/// Serialized public MLXEmbedders execution; EngineModelHost owns selection and request admission.
final class NativeDecoderEmbeddingModel: NativeSentenceEncoder, Sendable {
  let selection: NativeDecoderEmbeddingSelection
  private let container: EmbedderModelContainer
  private let resident: NativeMemoryLease
  private let poolLease: EngineMLXMemoryPool.Lease
  private let core: EngineGovernor
  var dimensions: Int { selection.geometry.dimensions }

  private init(selection: NativeDecoderEmbeddingSelection, container: EmbedderModelContainer,
    resident: NativeMemoryLease, poolLease: EngineMLXMemoryPool.Lease, core: EngineGovernor) {
    self.selection = selection; self.container = container; self.resident = resident
    self.poolLease = poolLease; self.core = core
  }

  static func load(_ selection: NativeDecoderEmbeddingSelection, core: EngineGovernor) async throws -> Self {
    try Task.checkCancellation(); try await selection.validate()
    let resident = try core.reserveModelMemory(.init(weightsBytes: selection.weightsBytes, overheadBytes: 128 << 20), job: UUID().uuidString)
    let transient = try core.reserveModelMemory(.init(scratchBytes: selection.weightsBytes, overheadBytes: 128 << 20), job: UUID().uuidString)
    defer { withExtendedLifetime(transient) {} }
    let poolLease = EngineMLXMemoryPool.shared.acquire()
    defer { withExtendedLifetime(poolLease) {} }
    let container = try await EmbedderModelFactory.shared.loadContainer(from: selection.directory, using: NativeMLXTokenizerLoader())
    try await selection.validate(); try Task.checkCancellation()
    return Self(selection: selection, container: container, resident: resident, poolLease: poolLease, core: core)
  }

  static func admittedTokenCount(_ count: Int, policy: NativeEmbeddingInputPolicy, contextTokens: Int?) throws -> Int {
    let capacity = min(contextTokens ?? NativeDecoderEmbeddingSelection.maximumTokens, NativeDecoderEmbeddingSelection.maximumTokens)
    guard count > 0, capacity > 0 else { throw NativeDecoderEmbeddingSelection.invalid("Decoder embeddings require a nonempty token sequence and a positive context limit.") }
    if count > capacity, policy != .truncate {
      throw NativeDecoderEmbeddingSelection.invalid("Decoder embedding input exceeds its \(capacity)-token native window. Use an explicit truncation policy or a shorter input; causal windows are not averaged.")
    }
    return min(count, capacity)
  }

  static func validateTokenIDs(_ tokens: [Int], geometry: NativeDecoderEmbeddingSelection.Geometry = .small) throws {
    guard tokens.allSatisfy({ (0..<geometry.vocabulary).contains($0) }) else {
      throw NativeDecoderEmbeddingSelection.invalid("Decoder embedding tokenizer emitted an out-of-vocabulary token.")
    }
  }

  /// Conservatively prices the unpadded attention matrix and intermediate activations for one layer.
  static func scratchBytes(tokenCount: Int, geometry: NativeDecoderEmbeddingSelection.Geometry = .small) throws -> UInt64 {
    guard (1...NativeDecoderEmbeddingSelection.maximumTokens).contains(tokenCount) else { throw NativeDecoderEmbeddingSelection.invalid("Invalid decoder embedding token count.") }
    let attention = try LocalMLXModel.checkedProduct([UInt64(tokenCount), UInt64(tokenCount), UInt64(geometry.attentionHeads), 8])
    let activations = try LocalMLXModel.checkedProduct([UInt64(tokenCount), UInt64(geometry.intermediate), 64])
    let sum = attention.addingReportingOverflow(activations)
    guard !sum.overflow else { throw NativeDecoderEmbeddingSelection.invalid("Decoder embedding scratch memory exceeds its bound.") }
    return max(256 << 20, sum.partialValue)
  }

  func sentenceVector(_ text: String, policy: NativeEmbeddingInputPolicy, contextTokens: Int?) async throws -> (vector: [Double], promptTokens: Int)? {
    guard text.utf8.count <= 65_536 else { throw NativeDecoderEmbeddingSelection.invalid("Embedding input exceeds 64 KB. Use a smaller excerpt.") }
    if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      if policy == .completeWindows { return nil }
      throw NativeDecoderEmbeddingSelection.invalid("Decoder embeddings cannot encode an empty input.")
    }
    try await selection.validate(); try Task.checkCancellation()
    let result: (vector: [Double], promptTokens: Int) = try await container.perform { context in
      try Task.checkCancellation()
      // Qwen embeddings use the supplied instruction text, not the chat template or BERT boundaries.
      let raw = context.tokenizer.encode(text: text, addSpecialTokens: false)
      try Self.validateTokenIDs(raw, geometry: self.selection.geometry)
      let count = try Self.admittedTokenCount(raw.count, policy: policy, contextTokens: contextTokens)
      let lease = try self.core.reserveModelMemory(.init(scratchBytes: try Self.scratchBytes(tokenCount: count, geometry: self.selection.geometry)), job: UUID().uuidString)
      defer { withExtendedLifetime((self.resident, self.poolLease, lease)) {} }
      let input = MLXArray(Array(raw.prefix(count))).reshaped(1, count)
      let output = context.model(input, positionIds: nil, tokenTypeIds: nil, attentionMask: MLXArray.ones([1, count], dtype: .int32))
      guard let hidden = output.hiddenStates, hidden.shape == [1, count, self.dimensions] else {
        throw NativeDecoderEmbeddingSelection.invalid("Decoder embedding returned an unexpected hidden-state shape.")
      }
      let pooled = hidden[0..., count - 1, 0...]
      pooled.eval()
      let values = pooled.asArray(Float.self).map(Double.init)
      let norm = sqrt(values.reduce(0) { $0 + $1 * $1 })
      guard values.count == self.dimensions, values.allSatisfy(\.isFinite), norm.isFinite, norm > 1e-10 else {
        throw NativeDecoderEmbeddingSelection.invalid("Decoder embedding returned an empty or non-finite vector.")
      }
      return (values.map { $0 / norm }, count)
    }
    try Task.checkCancellation(); try await selection.validate()
    return result
  }

  func compatibilityIdentity(policy: NativeEmbeddingInputPolicy, contextTokens: Int?, checkpoint: Bool) -> KnowledgeEmbeddingIdentity? {
    guard !checkpoint else { return nil }
    return policy.identity(selection.identity, contextTokens: contextTokens.map { min($0, NativeDecoderEmbeddingSelection.maximumTokens) })
  }
}
