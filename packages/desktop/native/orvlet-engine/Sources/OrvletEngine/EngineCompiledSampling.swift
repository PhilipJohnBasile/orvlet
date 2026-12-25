// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// The per-token MLX penalty stage for models loaded with compiled graphs
/// (specs/orvlet-engine-compiled-graph-cache-row-1111.md). `EngineCompiledPenaltyStage` replaces the
/// pinned `PenaltyProcessor` (repetition, presence and frequency penalties over the request's full
/// prompt history) at the head of the processor chain. Only its fusion-exact step (presence: gather,
/// subtract, scatter) runs as a compiled graph; the others repeat the pinned arithmetic uncompiled.
/// Sampling (temperature, softmax, filters, categorical) keeps the pinned sampler.
///
/// The reference functions repeat the pinned mlx-swift-lm arithmetic operation for operation. Penalty
/// values are part of each graph's name (they are traced constants), so a request with other values
/// never reuses another request's graph.
enum EngineCompiledSampling {
  static func floatName(_ value: Float) -> String { String(value.bitPattern, radix: 16) }
}

/// The pinned `TokenRing` with a fixed-shape view: valid slots are `[0, count)` until the ring wraps.
struct EngineFixedTokenRing {
  private(set) var buffer: MLXArray
  private(set) var count = 0
  private var writeIndex = 0
  let capacity: Int
  private let positions: MLXArray

  init(capacity: Int) {
    precondition(capacity > 0)
    self.capacity = capacity
    buffer = MLXArray.zeros([capacity], type: Int32.self)
    positions = MLXArray.arange(capacity)
  }

  mutating func loadPrompt(_ prompt: MLXArray) {
    let tokens = prompt.asType(.int32).flattened()
    let n = tokens.count
    if n <= capacity {
      buffer = n < capacity ? concatenated([tokens, MLXArray.zeros([capacity - n], type: Int32.self)]) : tokens
      count = n
      writeIndex = n % capacity
    } else {
      buffer = tokens[(-capacity)...]
      count = capacity
      writeIndex = 0
    }
  }

  mutating func append(_ token: MLXArray) {
    let mask = positions .== Int32(writeIndex)
    buffer = MLX.where(mask, token.asType(.int32), buffer)
    writeIndex = (writeIndex + 1) % capacity
    count = min(count + 1, capacity)
  }
}

struct EngineCompiledPenaltyStage: LogitProcessor {
  struct Settings: Equatable, Sendable {
    var repetition: (penalty: Float, size: Int)?
    var presence: (penalty: Float, size: Int)?
    var frequency: (penalty: Float, size: Int)?

    /// The same activation rules as `GenerateParameters.processor()`.
    init(_ parameters: GenerateParameters) {
      if let value = parameters.repetitionPenalty, value != 0, parameters.repetitionContextSize > 0 {
        repetition = (value, parameters.repetitionContextSize)
      }
      if let value = parameters.presencePenalty, value != 0, parameters.presenceContextSize > 0 {
        presence = (value, parameters.presenceContextSize)
      }
      if let value = parameters.frequencyPenalty, value != 0, parameters.frequencyContextSize > 0 {
        frequency = (value, parameters.frequencyContextSize)
      }
    }

    var isEmpty: Bool { repetition == nil && presence == nil && frequency == nil }

    static func == (a: Self, b: Self) -> Bool {
      a.repetition?.penalty == b.repetition?.penalty && a.repetition?.size == b.repetition?.size
        && a.presence?.penalty == b.presence?.penalty && a.presence?.size == b.presence?.size
        && a.frequency?.penalty == b.frequency?.penalty && a.frequency?.size == b.frequency?.size
    }
  }

  let settings: Settings
  /// The whole prompt; the iterator may prefill only the uncached suffix.
  let promptTokens: [Int]
  private var repetitionRing: EngineFixedTokenRing?
  private var presenceRing: EngineFixedTokenRing?
  private var frequencyRing: EngineFixedTokenRing?

  init(settings: Settings, promptTokens: [Int]) {
    self.settings = settings
    self.promptTokens = promptTokens
    repetitionRing = settings.repetition.map { EngineFixedTokenRing(capacity: $0.size) }
    presenceRing = settings.presence.map { EngineFixedTokenRing(capacity: $0.size) }
    frequencyRing = settings.frequency.map { EngineFixedTokenRing(capacity: $0.size) }
  }

  mutating func prompt(_ prompt: MLXArray) {
    let tokens = MLXArray(promptTokens.map { Int32($0) })
    repetitionRing?.loadPrompt(tokens)
    presenceRing?.loadPrompt(tokens)
    frequencyRing?.loadPrompt(tokens)
  }

  mutating func didSample(token: MLXArray) {
    repetitionRing?.append(token)
    presenceRing?.append(token)
    frequencyRing?.append(token)
  }

  func process(logits: MLXArray) -> MLXArray {
    // A ring with no tokens leaves the logits unchanged, as `TokenRing.validTokens == nil` does.
    var logits = logits
    if let (penalty, ring) = active(settings.repetition, repetitionRing) {
      // Multiply and divide: not fusion-exact, so this step stays uncompiled.
      logits = Self.reference(repetition: penalty, presence: nil, frequency: nil)([logits, ring.buffer, MLXArray(Int32(ring.count))])[0]
    }
    if let (penalty, ring) = active(settings.presence, presenceRing) {
      // Gather, subtract and scatter: fusion-exact, so it runs as a compiled graph.
      logits = EngineCompiledGraphCache.shared.run("sampling.penalties.presence.p\(EngineCompiledSampling.floatName(penalty))",
        inputs: [logits, ring.buffer, MLXArray(Int32(ring.count))],
        reference: Self.reference(repetition: nil, presence: penalty, frequency: nil)).outputs[0]
    }
    if let (penalty, ring) = active(settings.frequency, frequencyRing) {
      // A multiply followed by a subtraction can be contracted when fused: uncompiled.
      logits = Self.reference(repetition: nil, presence: nil, frequency: penalty)([logits, ring.buffer, MLXArray(Int32(ring.count))])[0]
    }
    return logits
  }

  private func active(_ setting: (penalty: Float, size: Int)?, _ ring: EngineFixedTokenRing?) -> (Float, EngineFixedTokenRing)? {
    guard let setting, let ring, ring.count > 0 else { return nil }
    return (setting.penalty, ring)
  }

  /// Valid ring slots, with the padding slots repeating slot 0 (a valid token once count > 0): a
  /// repeated index scatters the same value, and padding contributes zero to a histogram.
  private static func indices(_ buffer: MLXArray, _ count: MLXArray) -> (indices: MLXArray, valid: MLXArray) {
    let valid = MLXArray.arange(buffer.dim(0)) .< count
    return (MLX.where(valid, buffer, buffer[0]), valid)
  }

  /// `PenaltyProcessor.process` (repetition → presence → frequency) over fixed-shape rings.
  static func reference(repetition: Float?, presence: Float?, frequency: Float?) -> @Sendable ([MLXArray]) -> [MLXArray] {
    { inputs in
      var logits = inputs[0]
      var next = 1
      if let repetitionPenalty = repetition {
        let indices = Self.indices(inputs[next], inputs[next + 1]).indices.asType(.uint32)
        next += 2
        let broadcastIndices = indices[.newAxis, 0...]
        var selectedLogits = takeAlong(logits, broadcastIndices, axis: -1)
        selectedLogits = MLX.where(
          selectedLogits .< 0, selectedLogits * repetitionPenalty, selectedLogits / repetitionPenalty)
        logits = putAlong(logits, broadcastIndices, values: selectedLogits, axis: -1)
      }
      if let presencePenalty = presence {
        let indices = Self.indices(inputs[next], inputs[next + 1]).indices.asType(.uint32)
        next += 2
        let broadcastIndices = indices[.newAxis, 0...]
        let selectedLogits = takeAlong(logits, broadcastIndices, axis: -1) - presencePenalty
        logits = putAlong(logits, broadcastIndices, values: selectedLogits, axis: -1)
      }
      if let frequencyPenalty = frequency {
        let (indices, valid) = Self.indices(inputs[next], inputs[next + 1])
        let vocabSize = logits.dim(-1)
        let weights = valid.asType(.float32)
        let histogram = MLXArray.zeros([vocabSize], type: Float32.self).at[indices.asType(.int32)].add(weights)
        logits = logits - (histogram * frequencyPenalty).reshaped(1, -1)
      }
      return [logits]
    }
  }

  func copy() -> Self { self }
}
