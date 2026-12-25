// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The quality-aware search as a control op (row 2927, specs/task-knob-tuning.md): one request runs the staged
// baseline → one-knob sweep → merge → confirmation search for one suite category and answers the measured report.
// Settings and the command-line runner call this instead of re-implementing the search outside the engine.
import Foundation
import MLX

struct EngineQualitySearchResult: Codable, Equatable, Sendable {
  let model: String
  let category: String
  /// The number of suite tasks in the category, for the client's noise band.
  let total: Int
  let report: EngineQualitySearch.Report
}

extension EngineModelHost {
  func searchQuality(model: String?, category rawCategory: String?, budgetSeconds: Double?, repeats: Int?, tolerance: Double?,
    thinking: Bool?, thinkingBudget: Bool?, maxTokensScale: Int?) async throws -> EngineQualitySearchResult {
    guard let model, !model.isEmpty, model.utf8.count <= 2048 else { throw CoreFailure(code: "invalid_input", message: "qualitySearch needs a model.") }
    guard let rawCategory, let category = EngineQualityCategory(rawValue: rawCategory) else {
      throw CoreFailure(code: "invalid_input", message: "category must be math, instruction, toolJSON, code or needle.")
    }
    let slots = await residentSlots()
    guard let slot = slots.first(where: { $0.id == model }) ?? slots.first else {
      throw CoreFailure(code: "invalid_input", message: "Load the model before searching its settings.")
    }
    let tasks = EngineQualitySuite.tasks(maxContextTokens: slot.contextTokens).filter { $0.category == category }
    guard !tasks.isEmpty else { throw CoreFailure(code: "unavailable_capability", message: "No \(rawCategory) tasks fit this model's context window.") }
    let budget = budgetSeconds.map { min(max($0, 30), 900) }
    var capabilities = EngineQualitySearch.Capabilities()
    let reasoningInfo: EngineParsers.Reasoning? = if let loadedSlot = self.slots[slot.id] { await loadedSlot.engine.parserInfo()?.reasoning } else { nil }
    capabilities.canDisableThinking = thinking ?? (reasoningInfo?.switchable ?? false)
    capabilities.supportsThinkingBudget = thinkingBudget ?? (reasoningInfo != nil)
    // The baseline is what the model card recommends (row 2927), not an arbitrary greedy run.
    var baseline = EngineQualityConfig()
    if let entry = await models().first(where: { $0.id == slot.id }), entry.format != "gguf",
      let card = await EngineCheckpointDefaults.load(directory: URL(fileURLWithPath: entry.path)) {
      baseline.temperature = card.temperature
      baseline.topP = card.topP
      baseline.topK = card.topK
      baseline.repetitionPenalty = card.repetitionPenalty
    }
    let scale = max(1, min(maxTokensScale ?? 1, 8))
    qualitySearchDepth += 1
    defer { qualitySearchDepth = max(0, qualitySearchDepth - 1) }
    return await EngineSelfTuning.$isInternalProbe.withValue(true) {
      let warmupTasks = Array(tasks.prefix(min(2, tasks.count)))
      if let temp = baseline.temperature, temp > 0 {
        var greedyWarmup = baseline
        greedyWarmup.temperature = 0
        _ = await EngineQualitySuite.run(model: slot.id, responder: self, config: greedyWarmup, tasks: warmupTasks, maxTokensScale: scale)
      }
      _ = await EngineQualitySuite.run(model: slot.id, responder: self, config: baseline, tasks: warmupTasks, maxTokensScale: scale)
      MLX.Memory.peakMemory = 0
      let report = await EngineQualitySearch.run(model: slot.id, responder: self, tasks: tasks, capabilities: capabilities,
        repeats: max(1, min(repeats ?? 2, 6)), tolerance: max(0, tolerance ?? 0), budgetSeconds: budget, maxTokensScale: scale,
        baseline: baseline)
      return EngineQualitySearchResult(model: slot.id, category: rawCategory, total: tasks.count, report: report)
    }
  }
}
