// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

/// Row 2927 (specs/task-knob-tuning.md): scores one category of the 40-task quality suite on a loaded model with
/// the given knobs, so a per-task search can compare candidates. Nothing is saved or applied.
struct EngineQualityRunResult: Codable, Equatable, Sendable {
  let model: String
  let category: String
  let rate: Double
  let passed: Int
  let total: Int
  let seconds: Double
  let outputTokens: Int
  let tokensPerSecond: Double
  /// MLX peak memory (bytes) reset before the run; 0 for a GGUF model.
  let peakMemoryBytes: Int64
  let rejected: Bool
  let items: [EngineQualityScore.Item]
}

extension EngineModelHost {
  func runQualityCategory(model: String?, category rawCategory: String?, configJSON: String?, maxTokensScale: Int?) async throws -> EngineQualityRunResult {
    guard let model, !model.isEmpty, model.utf8.count <= 2048 else { throw CoreFailure(code: "invalid_input", message: "qualityRun needs a model.") }
    guard let rawCategory, let category = EngineQualityCategory(rawValue: rawCategory) else {
      throw CoreFailure(code: "invalid_input", message: "category must be math, instruction, toolJSON, code or needle.")
    }
    var config = EngineQualityConfig()
    if let configJSON, !configJSON.isEmpty {
      guard configJSON.utf8.count <= 4096, let data = configJSON.data(using: .utf8),
        let decoded = try? JSONDecoder().decode(EngineQualityConfig.self, from: data) else {
        throw CoreFailure(code: "invalid_input", message: "qualityConfig must be JSON of at most 4096 bytes with temperature, topP, topK, minP, repetitionPenalty, presencePenalty, thinking, thinkingBudget or profile.")
      }
      config = decoded
    }
    let scale = max(1, min(maxTokensScale ?? 1, 8))
    let slots = await residentSlots()
    guard let slot = slots.first(where: { $0.id == model }) ?? slots.first else {
      throw CoreFailure(code: "invalid_input", message: "Load the model before scoring it.")
    }
    let tasks = EngineQualitySuite.tasks(maxContextTokens: slot.contextTokens).filter { $0.category == category }
    guard !tasks.isEmpty else { throw CoreFailure(code: "unavailable_capability", message: "No \(rawCategory ?? "") tasks fit this model's context window.") }
    qualitySearchDepth += 1
    defer { qualitySearchDepth = max(0, qualitySearchDepth - 1) }
    MLX.Memory.peakMemory = 0
    let score = await EngineSelfTuning.$isInternalProbe.withValue(true) {
      await EngineQualitySuite.run(model: slot.id, responder: self, config: config, tasks: tasks, maxTokensScale: scale)
    }
    let tokensPerSecond = score.seconds > 0 ? Double(score.outputTokens) / score.seconds : 0
    return EngineQualityRunResult(model: slot.id, category: rawCategory ?? "", rate: score.rate, passed: score.passed, total: score.total,
      seconds: score.seconds, outputTokens: score.outputTokens, tokensPerSecond: tokensPerSecond,
      peakMemoryBytes: Int64(MLX.Memory.peakMemory), rejected: score.rejected, items: score.items)
  }
}
